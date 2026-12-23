"use typeshade";

// Stage vis: the compute rasteriser of the camera's view. The cut (clusters.shade.ts) lists the voxels and the bricks that
// are about a pixel wide; the hardware spends a triangle's setup on each of them, and this program writes them into the
// visibility buffer instead: one 64-bit key a sample, kept by atomicStoreMax. High word: 1 / w (the nearest is the
// largest), a tie break, the phase of the occlusion culling (lib-plant.shade.ts visKey). Low word: the entry of `found` << 14 | the voxel (or brick) of its
// cluster. No voxel is shaded here:
// mesh.shade.ts fsResolve shades each sample's nearest one, once, and writes its depth for the hardware draws.
// - args (one thread): the dispatches of `voxels` and `bricks` from the cut's draw records.
// - setup (one thread an entry of `found`): the transform of a voxel cluster's grid to the world, once a cluster, and the
//   tiles of the picture its box reaches (the resolve draws those only: a view of few voxels pays for few).
// - voxels (one workgroup a list entry: a run of 64 voxels, a thread each) and bricks (a thread a list entry).
// The samples of a pixel are those of WebGPU's 4-sample targets, and a voxel's coverage takes them as in the hardware draw
// (voxelSamples, the same random number), so the two paths give the same crown.
import { Frame, quatRotate, windOffset } from "./lib-common.shade.ts";
import { Inst, Part, VIS_TILE, VisSet, hashU, nthBit, visKey, voxelSamples } from "./lib-plant.shade.ts";

class Xform {
  rx: vec4;      // rows of the matrix from a cluster's grid to the world
  ry: vec4;
  rz: vec4;
  m: vec4u;      // x: the bits of half a voxel's edge (m), y: first word of the bricks, z: of the voxels, w: bricks | log2 of the edge << 8 | moves in the wind << 15 | draw << 16
}
declare const frame: uniform<Frame>;
declare const vset: uniform<VisSet>;
declare const parts: storage<array<Part>>;
declare const insts: storage<array<Inst>>;
declare const pinst: storage<array<vec4>>;
declare const pages: storage<array<u32>>;
declare const found: storage<array<vec4u>>;
declare const list: storage<array<u32>>;
declare const work: storage<array<u32>>;       // the cut's: [1] the phase's first entry in found, [6] the end of its entries
declare const dstart: storage<array<u32>>;
declare const dargs: storage<array<u32>>;
declare const vargsOut: storage<array<u32>, "read_write">;   // [0..2] dispatch of voxels, [3..5] of bricks, [6] first list entry of the voxel runs, [7] their number, [8], [9] of the bricks, [12..15] the resolve's draw (none when nothing was written)
declare const vargs: storage<array<u32>>;
declare const xfOut: storage<array<Xform>, "read_write">;
declare const xf: storage<array<Xform>>;
declare const cbox: storage<array<vec4>>;      // the boxes of the clusters (clusters.shade.ts)
declare const tile: storage<array<atomic<u32>>, "read_write">;   // 1: a cluster of this phase may reach the tile
declare const vis: storage<array<atomic<vec2u>>, "read_write">;

@compute([1, 1, 1])
export function args(): void {
  const nd = vset.size.w;
  let few: u32 = 0;
  let brick: u32 = 0;
  for (let i: u32 = 0; i < nd; i++) {
    brick = brick + dargs[(2 * nd + i) * 4 + 1];
    few = few + dargs[(3 * nd + i) * 4 + 1];
  }
  vargsOut[0] = min(few, 1024);
  vargsOut[1] = (few + 1023) / 1024;
  vargsOut[2] = 1;
  const wg = (brick + 63) / 64;
  vargsOut[3] = min(wg, 1024);
  vargsOut[4] = (wg + 1023) / 1024;
  vargsOut[5] = 1;
  vargsOut[6] = dstart[3 * nd];
  vargsOut[7] = few;
  vargsOut[8] = dstart[2 * nd];
  vargsOut[9] = brick;
  const tiles = ((vset.size.x + VIS_TILE - 1) / VIS_TILE) * ((vset.size.y + VIS_TILE - 1) / VIS_TILE);
  vargsOut[12] = select(u32(0), tiles * 6, few + brick > 0);
  vargsOut[13] = 1;
  vargsOut[14] = 0;
  vargsOut[15] = 0;
}

@compute([64, 1, 1])
export function setup(gid: builtin<"global_invocation_id">): void {
  const i = gid.x + work[1];
  if (i >= work[6]) {
    return;
  }
  const f = found[i];
  const nd = vset.size.w;
  if (f.z < 2 * nd) {
    return;   // triangles, cards, and voxels large enough for the hardware
  }
  const d = f.z % nd;
  const it = insts[f.x];
  const tag = f.w >> 8;
  const ip = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4], tag > 0);
  const iq = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4 + 1], tag > 0);
  const qmin = parts[d].qmin;
  const qstep = parts[d].qstep;
  const base = (f.y >> 8) * 16384;
  const r = base + 4 + (f.y & 255) * 16;
  const w13 = pages[r + 13];
  const s = ip.w * it.p.w;
  const ax = quatRotate(it.q, quatRotate(iq, vec3(qstep.x * s, 0., 0.)));
  const ay = quatRotate(it.q, quatRotate(iq, vec3(0., qstep.y * s, 0.)));
  const az = quatRotate(it.q, quatRotate(iq, vec3(0., 0., qstep.z * s)));
  const o = it.p.xyz + quatRotate(it.q, (ip.xyz + quatRotate(iq, qmin.xyz * ip.w)) * it.p.w);
  const sh = (w13 >> 8) & 255;
  const half = 0.5 * f32(u32(1) << sh) * qstep.x * s;
  const windy = select(u32(0), u32(1), frame.opts.z * (qstep.w + parts[d].mat.z) > 0. && parts[d].shape.z > 0.5);
  xfOut[i] = { rx: vec4(ax.x, ay.x, az.x, o.x), ry: vec4(ax.y, ay.y, az.y, o.y), rz: vec4(ax.z, ay.z, az.z, o.z),
    m: vec4u(bitcast<u32>(half), base + pages[r + 11] / 4, base + pages[r + 12] / 4, (w13 & 255) | (sh << 8) | (windy << 15) | (d << 16)) };
  // the tiles under the outline of its box, wider by what the wind and a splat may add
  const bx = ((f.y >> 8) * 128 + (f.y & 255)) * 2;
  const bh = cbox[bx + 1].xyz * s;
  const g = frame.viewProj * vec4(it.p.xyz + quatRotate(it.q, (ip.xyz + quatRotate(iq, cbox[bx].xyz * ip.w)) * it.p.w), 1.);
  const gx = frame.viewProj * vec4(quatRotate(it.q, quatRotate(iq, vec3(bh.x, 0., 0.))), 0.);
  const gy = frame.viewProj * vec4(quatRotate(it.q, quatRotate(iq, vec3(0., bh.y, 0.))), 0.);
  const gz = frame.viewProj * vec4(quatRotate(it.q, quatRotate(iq, vec3(0., 0., bh.z))), 0.);
  const reach = (1.21 * parts[d].mat.z + 1.46 * qstep.w) * frame.opts.z;
  const near = g.w - abs(gx.w) - abs(gy.w) - abs(gz.w) - reach;
  let a = vec2(4.);
  let b = vec2(-4.);
  for (let k: u32 = 0; k < 8; k++) {
    const p = g + gx * select(-1., 1., (k & 1) != 0) + gy * select(-1., 1., (k & 2) != 0) + gz * select(-1., 1., (k & 4) != 0);
    a = min(a, p.xy / p.w);
    b = max(b, p.xy / p.w);
  }
  if (near < 0.2) {
    a = vec2(-1.);   // at the lens: anywhere
    b = vec2(1.);
  }
  const size = vec2(f32(vset.size.x), f32(vset.size.y));
  const grow = 9. + reach * vset.depth.z / max(near, 0.2);
  const lo = clamp((vec2(a.x, -b.y) * 0.5 + 0.5) * size - grow, vec2(0.), size);
  const hi = clamp((vec2(b.x, -a.y) * 0.5 + 0.5) * size + grow, vec2(0.), size);
  const across = (vset.size.x + VIS_TILE - 1) / VIS_TILE;
  for (let y: u32 = u32(lo.y) / VIS_TILE; y * VIS_TILE < u32(ceil(hi.y)); y++) {
    for (let x: u32 = u32(lo.x) / VIS_TILE; x * VIS_TILE < u32(ceil(hi.x)); x++) {
      atomicStore(tile[y * across + x], 1);
    }
  }
}

// how far the wind moves a point of a plant (mesh.shade.ts placeWith): q the grid point of the cluster of entry fi, world its place
function windAt(fi: u32, d: u32, world: vec3): vec3 {
  const it = insts[found[fi].x];
  const local = quatRotate(vec4(-it.q.xyz, it.q.w), world - it.p.xyz) / it.p.w;
  const shape = parts[d].shape;
  const hrel = clamp(local.y * shape.x, 0., 1.);
  const rad = clamp(length(local.xz) * shape.y, 0., 1.);
  const free = select(hrel ** 1.3 * (0.55 + 0.45 * rad), hrel ** 1.6 * (0.5 + 0.5 * rad), shape.z > 1.5);
  return windOffset(world, free, it.m.y, parts[d].qstep.w, frame.eye.w, parts[d].mat.z) * frame.opts.z;
}

// A cube of half edge `half` at `centre` as a square of its mean outline's area (1.5 faces), into the samples of `mask`: the
// depth is that of its front. The hardware draw's shape faces the eye; its picture grows with the angle off the view's axis,
// and so does the square here. tie: the voxel's random number, which decides between voxels at one depth.
function splat(id: u32, centre: vec3, half: f32, mask: u32, tie: f32): void {
  const c = frame.viewProj * vec4(centre, 1.);
  const w = c.w - half;
  if (w < 0.15) {
    return;
  }
  const size = vec2(f32(vset.size.x), f32(vset.size.y));
  const p = (vec2(c.x, -c.y) / c.w * 0.5 + 0.5) * size;
  const h = min(half * 1.2247 * vset.depth.z / c.w * sqrt(distance(centre, frame.eye.xyz) / c.w), 8.);
  if (p.x < -h || p.y < -h || p.x > size.x + h || p.y > size.y + h) {
    return;
  }
  // the lowest bit: the phase that wrote it (each phase's resolve shades its own samples)
  const key = vec2u(id, visKey(w, tie, u32(vset.depth.w)));
  const ns = vset.size.z;
  // the sample places of a pixel (one sample: its middle)
  const sx = select(vec4(0.5), vec4(0.375, 0.875, 0.125, 0.625), ns > 1);
  const sy = select(vec4(0.5), vec4(0.125, 0.375, 0.625, 0.875), ns > 1);
  const x0 = ceil(vec4(p.x - h) - sx);
  const x1 = ceil(vec4(p.x + h) - sx);
  const y0 = ceil(vec4(p.y - h) - sy);
  const y1 = ceil(vec4(p.y + h) - sy);
  for (let s: u32 = 0; s < ns; s++) {
    if (((mask >> s) & 1) != 0) {
      const xb = u32(min(x1[s], size.x));
      const yb = u32(min(y1[s], size.y));
      for (let y: u32 = u32(max(y0[s], 0.)); y < yb; y++) {
        for (let x: u32 = u32(max(x0[s], 0.)); x < xb; x++) {
          atomicStoreMax(vis[(y * vset.size.x + x) * ns + s], key);
        }
      }
    }
  }
}

@compute([64, 1, 1])
export function voxels(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const at = wid.x + wid.y * 1024;
  if (at >= vargs[7]) {
    return;
  }
  const l = list[vargs[6] + at];
  const fi = l >> 8;
  const run = l & 255;
  const vk = run * 64 + lid;
  const m = xf[fi].m;
  // most of a sparse voxel's samples are empty: whether it draws at all comes first, its place after
  const f = found[fi];
  const cov = 1. - (1. - f32(pages[m.z + vk] >> 28) / 15.) ** 0.6667;
  const rnd = hashU((f.y * 16411 + vk) ^ ((f.w >> 8) * 2654435761) ^ ((f.x | (run << 24)) * 40503));
  const mask = voxelSamples(cov, rnd);
  if (mask == 0 || (vset.size.z == 1 && (mask & 1) == 0)) {
    return;
  }
  const bricks = m.y;
  // the last brick whose first voxel is not after this one
  let lo: u32 = 0;
  let hi = m.w & 255;
  while (hi - lo > 1) {
    const mid = (lo + hi) / 2;
    if ((pages[bricks + mid * 4 + 1] >> 16) <= vk) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const b0 = pages[bricks + lo * 4];
  const b1 = pages[bricks + lo * 4 + 1];
  const m0 = pages[bricks + lo * 4 + 2];
  const m1 = pages[bricks + lo * 4 + 3];
  const n0 = countOneBits(m0);
  const ix = vk - (b1 >> 16);
  if (ix >= n0 + countOneBits(m1)) {
    return;   // past the cluster's last voxel
  }
  const bit = select(32 + nthBit(m1, max(ix, n0) - n0), nthBit(m0, min(ix, n0)), ix < n0);
  const edge = f32(u32(1) << ((m.w >> 8) & 127));
  const q = vec4(vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + (vec3(f32(bit & 3), f32((bit >> 2) & 3), f32(bit >> 4)) + 0.5) * edge, 1.);
  let centre = vec3(dot(xf[fi].rx, q), dot(xf[fi].ry, q), dot(xf[fi].rz, q));
  if (((m.w >> 15) & 1) != 0) {
    centre = centre + windAt(fi, m.w >> 16, centre);
  }
  splat((fi << 14) | vk, centre, bitcast<f32>(m.x), mask, rnd);
}

// a brick that projects to two pixels at most, as one square: its voxels' optical depths over its outline
@compute([64, 1, 1])
export function bricks(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const at = (wid.x + wid.y * 1024) * 64 + lid;
  if (at >= vargs[9]) {
    return;
  }
  const l = list[vargs[8] + at];
  const fi = l >> 8;
  const brick = l & 255;
  const m = xf[fi].m;
  const bw = m.y + brick * 4;
  const b0 = pages[bw];
  const b1 = pages[bw + 1];
  const nv = countOneBits(pages[bw + 2]) + countOneBits(pages[bw + 3]);
  let depth = 0.;
  for (let i: u32 = 0; i < nv; i++) {
    depth = depth - log(1. - min(f32(pages[m.z + (b1 >> 16) + i] >> 28) / 15., 0.967));
  }
  const f = found[fi];
  const rnd = hashU((f.y * 977 + brick) ^ (f.x * 40503));
  const mask = voxelSamples(1. - exp(-depth / 24.), rnd);
  if (mask == 0 || (vset.size.z == 1 && (mask & 1) == 0)) {
    return;
  }
  const edge = f32(u32(4) << ((m.w >> 8) & 127));
  const q = vec4(vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + 0.5 * edge, 1.);
  let centre = vec3(dot(xf[fi].rx, q), dot(xf[fi].ry, q), dot(xf[fi].rz, q));
  if (((m.w >> 15) & 1) != 0) {
    centre = centre + windAt(fi, m.w >> 16, centre);
  }
  splat((fi << 14) | brick, centre, 4. * bitcast<f32>(m.x), mask, rnd);
}
