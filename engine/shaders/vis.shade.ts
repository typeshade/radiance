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
// - voxels (one workgroup a list entry: up to 64 bricks of a cluster) and bricks (a thread a list entry). A workgroup of
//   `voxels` first takes its bricks, a thread each: where the wind has one this frame, whether it is in the view, and whether
//   the depth pyramid hides it. Then its threads share the voxels of the bricks that are left: a voxel of low coverage has
//   no sample more often than not, so this step reads the coverage only and lists the voxels that have one. The last step
//   shares that list, so no thread waits for a voxel that draws nothing.
// - The occlusion culling of the bricks has the two phases of the clusters' (clusters.shade.ts): phase 1 tests against the last
//   frame's pyramid and keeps the bricks it holds back as a mask of 64 bits a list entry, at the end of `list`. Phase 2
//   tests those against this frame's pyramid, with the bricks of the clusters that waited.
// The samples of a pixel are those of WebGPU's 4-sample targets, and a voxel's coverage takes them as in the hardware draw
// (voxelSamples, the same random number), so the two paths give the same crown.
import { Frame, rndNow, windOffset } from "./lib-common.shade.ts";
import { Inst, Part, VIS_TILE, VisSet, seedOf, visKey, voxelCover, voxelGain, voxelSamples } from "./lib-plant.shade.ts";
import { bits, cubePlace, hasBit, nthBit } from "./math/bits.shade.ts";
import { shorts3, unorm } from "./math/packed.shade.ts";
import { Quat } from "./math/quat.shade.ts";
import { randomOf } from "./math/random.shade.ts";
import { evenTexels } from "./math/penumbra.shade.ts";

class Xform {
  rx: vec4;      // rows of the matrix from a cluster's grid to the world
  ry: vec4;
  rz: vec4;
  m: vec4u;      // x: half a voxel's edge (m) and the gain of its opacity (voxelGain), as two half floats, y: first word of the bricks, z: of the voxels, w: bricks | log2 of the edge << 8 | moves in the wind << 15 | draw << 16
}
declare const frame: uniform<Frame>;
declare const vset: uniform<VisSet>;
declare const parts: storage<array<Part>>;
declare const insts: storage<array<Inst>>;
declare const pinst: storage<array<vec4>>;
declare const pages: storage<array<u32>>;
declare const found: storage<array<vec4u>>;
declare const list: storage<array<u32>>;
declare const lists: storage<array<u32>, "read_write">;      // the same buffer; its end holds the runs with bricks that wait for phase 2: the entry and the mask of 64
declare const work: storage<array<u32>>;       // the cut's: [0] the end of its list entries, [1] the phase's first entry in found, [6] the end of its entries, the last word: the list entries asked for, those that wait for phase 2 too
declare const dstart: storage<array<u32>>;
declare const vargsOut: storage<array<u32>, "read_write">;   // [0..2] dispatch of voxels, [3..5] of bricks, [6] first list entry of the voxel runs, [7] their number, [8], [9] of the bricks, [10] 1 when the bricks are tested, [12..15] the resolve's draw (none when nothing was written), [16..20] in phase 2: phase 1's [6..10], [21] its runs that wait
declare const vargs: storage<array<u32>>;
declare const xfOut: storage<array<Xform>, "read_write">;
declare const xf: storage<array<Xform>>;
declare const cbox: storage<array<vec4>>;      // the boxes of the clusters (clusters.shade.ts)
declare const tile: storage<array<atomic<u32>>, "read_write">;   // 1: a cluster of this phase may reach the tile; the last word: the runs with bricks that wait
declare const vis: storage<array<atomic<vec2u>>, "read_write">;
class Occ {
  vp: mat4;      // world -> clip of the depth pyramid's picture
  pyr: vec4;     // x, y: texels of its level 0, z: 1 to test the bricks against it
}
declare const occ: uniform<Occ>;
declare const hzb: texture_2d<f32>;            // the depth pyramid (hzb.shade.ts): the farthest depth under a texel

@compute([1, 1, 1])
export function args(): void {
  const nd = vset.size.w;
  // the last two kinds of draws end the list, one after the other (clusters.shade.ts sort), as far as it has room
  const room = list.length;
  const b0 = min(dstart[2 * nd], room);
  const f0 = min(dstart[3 * nd], room);
  const few = min(work[0], room) - f0;
  const brick = f0 - b0;
  // phase 2 also looks at phase 1's runs with bricks that waited
  const again = select(u32(0), vargsOut[21], vset.depth.w > 0.5 && vargsOut[20] != 0);
  const groups = few + again;
  vargsOut[0] = min(groups, 1024);
  vargsOut[1] = (groups + 1023) / 1024;
  vargsOut[2] = 1;
  const wg = (brick + 63) / 64;
  vargsOut[3] = min(wg, 1024);
  vargsOut[4] = (wg + 1023) / 1024;
  vargsOut[5] = 1;
  vargsOut[6] = f0;
  vargsOut[7] = few;
  vargsOut[8] = b0;
  vargsOut[9] = brick;
  // the runs that wait take three words each at the end of the list: no room beside all the entries asked for, no test
  const asked = work[work.length - 1];
  vargsOut[10] = select(u32(0), u32(1), occ.pyr.z > 0.5 && asked + 3 * few <= list.length);
  const tiles = ((vset.size.x + VIS_TILE - 1) / VIS_TILE) * ((vset.size.y + VIS_TILE - 1) / VIS_TILE);
  vargsOut[12] = select(u32(0), tiles * 6, groups + brick > 0);
  vargsOut[13] = 1;
  vargsOut[14] = 0;
  vargsOut[15] = 0;
}

// the transform of entry i of `found`, a voxel cluster. to: the direction it is seen from, the eye's or the sun's
function xformOf(i: u32, to: vec3): void {
  const f = found[i];
  const d = f.z % vset.size.w;
  const it = insts[f.x];
  const tag = f.w >> 8;
  const ip = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4], tag > 0);
  const iq = Quat.of(select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4 + 1], tag > 0));
  const qmin = parts[d].qmin;
  const qstep = parts[d].qstep;
  const base = (f.y >> 8) * 16384;
  const r = base + 4 + (f.y & 255) * 16;
  const w13 = pages[r + 13];
  const s = ip.w * it.p.w;
  const q = Quat.of(it.q.xyzw);   // (one read of the buffer for the four)
  const ax = q.rotate(iq.rotate(vec3(qstep.x * s, 0., 0.)));
  const ay = q.rotate(iq.rotate(vec3(0., qstep.y * s, 0.)));
  const az = q.rotate(iq.rotate(vec3(0., 0., qstep.z * s)));
  const o = it.p.xyz + q.rotate((ip.xyz + iq.rotate(qmin.xyz * ip.w)) * it.p.w);
  const sh = bits(w13, 8, 8);
  const half = 0.5 * f32(u32(1) << sh) * qstep.x * s;
  const windy = select(u32(0), u32(1), frame.opts.z * (qstep.w + parts[d].mat.z) > 0. && parts[d].shape.z > 0.5);
  const gain = voxelGain(pages[r + 14], vec3(dot(ax, to), dot(ay, to), dot(az, to)) / (qstep.x * s));
  xfOut[i] = { rx: vec4(ax.x, ay.x, az.x, o.x), ry: vec4(ax.y, ay.y, az.y, o.y), rz: vec4(ax.z, ay.z, az.z, o.z),
    m: vec4u(pack2x16float(vec2(half, gain)), base + pages[r + 11] / 4, base + pages[r + 12] / 4, (w13 & 255) | (sh << 8) | (windy << 15) | (d << 16)) };
}
// the same for a shadow cascade's clusters
@compute([64, 1, 1])
export function setupSun(gid: builtin<"global_invocation_id">): void {
  if (gid.x < work[6] && found[gid.x].z >= 3 * vset.size.w) {
    xformOf(gid.x, frame.sun.xyz);
  }
}
@compute([64, 1, 1])
export function setup(gid: builtin<"global_invocation_id">): void {
  const i = gid.x + work[1];
  if (i >= work[6]) {
    return;
  }
  const f = found[i];
  if (f.z < 2 * vset.size.w) {
    return;   // triangles, cards, and voxels large enough for the hardware
  }
  const d = f.z % vset.size.w;
  const it = insts[f.x];
  const tag = f.w >> 8;
  const ip = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4], tag > 0);
  const iq = Quat.of(select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4 + 1], tag > 0));
  const qstep = parts[d].qstep;
  const s = ip.w * it.p.w;
  const bx = ((f.y >> 8) * 128 + (f.y & 255)) * 2;
  const q = Quat.of(it.q.xyzw);
  const middleOf = it.p.xyz + q.rotate((ip.xyz + iq.rotate(cbox[bx].xyz * ip.w)) * it.p.w);
  xformOf(i, normalize(frame.eye.xyz - middleOf));
  // the tiles under the outline of its box, wider by what the wind and a splat may add
  const bh = cbox[bx + 1].xyz * s;
  const g = frame.viewProj * vec4(middleOf, 1.);
  const gx = frame.viewProj * vec4(q.rotate(iq.rotate(vec3(bh.x, 0., 0.))), 0.);
  const gy = frame.viewProj * vec4(q.rotate(iq.rotate(vec3(0., bh.y, 0.))), 0.);
  const gz = frame.viewProj * vec4(q.rotate(iq.rotate(vec3(0., 0., bh.z))), 0.);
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
  const local = it.q.inverse().rotate(world - it.p.xyz) / it.p.w;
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
    if (hasBit(mask, s)) {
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

// the tiles of a brick whose middle is at g in clip space: r from reachOf, wider by a voxel's least square
function mark(g: vec4, r: vec3): void {
  const size = vec2(f32(vset.size.x), f32(vset.size.y));
  const wn = max(g.w - r.z, 0.2);
  const e = (r.xy + abs(g.xy / g.w) * r.z) / wn * 0.5 * size + 2.;
  const p = (vec2(g.x, -g.y) / g.w * 0.5 + 0.5) * size;
  const lo = vec2u(clamp(p - e, vec2(0.), size - 1.)) / VIS_TILE;
  const hi = vec2u(clamp(p + e, vec2(0.), size - 1.)) / VIS_TILE;
  const across = (vset.size.x + VIS_TILE - 1) / VIS_TILE;
  for (let y: u32 = lo.y; y <= hi.y; y++) {
    for (let x: u32 = lo.x; x <= hi.x; x++) {
      atomicStore(tile[y * across + x], 1);
    }
  }
}

// what the threads of a workgroup of `voxels` share
// (a workgroup's memory is set to 0 before it runs, and that costs: 4 KB of table in place of 2 KB took 0.8 ms in a wood)
let brick: workgroup<array<vec2u, 64>>;      // the mask of a brick's voxels (docs/scene.md "Cluster geometry")
let corner: workgroup<array<vec4, 64>>;      // its corner in the world, moved by the wind, and the bits of the number of its first voxel
let ends: workgroup<array<u32, 64>>;         // the voxels of the bricks up to it
let held: workgroup<array<atomic<u32>, 2>>;  // the bricks that wait for phase 2
let kept: workgroup<atomic<u32>>;            // the voxels that have a sample
let table: workgroup<array<atomic<u32>, 512>>;   // these, two a word: brick | voxel of the brick << 6 | samples << 12

// The reach of a brick's voxels from its middle in the clip space of the pyramid's picture: x, y and w. rx, ry, rz: the rows of
// its cluster's transform, half: half a voxel's edge. A voxel's square is up to 1.5 of its half edges wide, its front one near
function reachOf(rx: vec3, ry: vec3, rz: vec3, edge: f32, half: f32): vec3 {
  const x = vec3(occ.vp[0].x, occ.vp[1].x, occ.vp[2].x);
  const y = vec3(occ.vp[0].y, occ.vp[1].y, occ.vp[2].y);
  const w = vec3(occ.vp[0].w, occ.vp[1].w, occ.vp[2].w);
  const ex = abs(rx * x.x + ry * x.y + rz * x.z);
  const ey = abs(rx * y.x + ry * y.y + rz * y.z);
  const ew = abs(rx * w.x + ry * w.y + rz * w.z);
  return vec3(ex.x + ex.y + ex.z, ey.x + ey.y + ey.z, ew.x + ew.y + ew.z) * (1.5 * edge) + vec3(1.5 * length(x), 1.5 * length(y), 1.) * half;
}
// whether a brick at c lies behind the pyramid's picture. Phase 1 does not judge one that reaches past the picture's edge:
// nothing is known there
function behind(c: vec3, r: vec3): bool {
  const g = occ.vp * vec4(c, 1.);
  const wn = g.w - r.z;
  if (wn < 0.2) {
    return false;
  }
  const e = (r.xy + abs(g.xy / g.w) * r.z) / wn;
  const a = g.xy / g.w - e;
  const b = g.xy / g.w + e;
  if (vset.depth.w < 0.5 && (a.x < -1. || a.y < -1. || b.x > 1. || b.y > 1.)) {
    return false;
  }
  const t0 = clamp(vec2(a.x * 0.5 + 0.5, 0.5 - b.y * 0.5) * occ.pyr.xy, vec2(0.), occ.pyr.xy - 1.);
  const t1 = clamp(vec2(b.x * 0.5 + 0.5, 0.5 - a.y * 0.5) * occ.pyr.xy, vec2(0.), occ.pyr.xy - 1.);
  const lv = u32(ceil(log2(max(max(t1.x - t0.x, t1.y - t0.y) / 2., 1.))));
  const top = textureDimensions(hzb, lv) - vec2u(1, 1);
  const p0 = min(vec2u(t0) >> vec2u(lv, lv), top);
  const p1 = min(vec2u(t1) >> vec2u(lv, lv), top);
  let far: f32 = 0.;
  for (let y: u32 = p0.y; y <= p1.y; y++) {
    for (let x: u32 = p0.x; x <= p1.x; x++) {
      far = max(far, textureLoad(hzb, vec2u(x, y), lv).x);
    }
  }
  return vset.depth.x + vset.depth.y / wn > far;
}
// the seed of the cluster of an entry of `found`: voxel or brick n of it has the random number randomOf(seed + n)
function seedAt(f: vec4u): u32 {
  const r = (f.y >> 8) * 16384 + 4 + (f.y & 255) * 16;
  return seedOf(insts[f.x].p.xyz, pages[r], pages[r + 1], f.w >> 8);
}
// The middle of voxel ix of brick b in the world
function middle(b: u32, ix: u32, m: vec4u, rx: vec3, ry: vec3, rz: vec3): vec3 {
  const w = brick[b];
  const n0 = countOneBits(w.x);
  const bit = select(32 + nthBit(w.y, max(ix, n0) - n0), nthBit(w.x, min(ix, n0)), ix < n0);
  const q = (vec3(cubePlace(bit, 2)) + 0.5) * f32(u32(1) << bits(m.w, 8, 7));
  return corner[b].xyz + vec3(dot(rx, q), dot(ry, q), dot(rz, q));
}
function put(fi: u32, b: u32, ix: u32, mask: u32, seed: u32, m: vec4u, rx: vec3, ry: vec3, rz: vec3): void {
  const vk = bitcast<u32>(corner[b].w) + ix;
  splat((fi << 14) | vk, middle(b, ix, m, rx, ry, rz), unpack2x16float(m.x).x, mask, randomOf(seed + vk));
}
// Brick bi of the cluster of entry fi, into place lid of the workgroup: its record, and its corner moved by the wind. Its middle
function take(lid: u32, bi: u32, fi: u32, m: vec4u, rx: vec4, ry: vec4, rz: vec4): vec3 {
  const bw = m.y + bi * 4;
  const w = vec4u(pages[bw], pages[bw + 1], pages[bw + 2], pages[bw + 3]);
  const o = vec4(shorts3(w.x, w.y), 1.);
  const mid = o + vec4(vec3(2. * f32(u32(1) << bits(m.w, 8, 7))), 0.);
  const rest = vec3(dot(rx, mid), dot(ry, mid), dot(rz, mid));
  let c: vec3 = rest;
  if (hasBit(m.w, 15)) {
    c = c + windAt(fi, m.w >> 16, rest);
  }
  brick[lid] = w.zw;
  corner[lid] = vec4(vec3(dot(rx, o), dot(ry, o), dot(rz, o)) + c - rest, bitcast<f32>(w.y >> 16));
  return c;
}
function voxelsIn(lid: u32): u32 {
  return countOneBits(brick[lid].x) + countOneBits(brick[lid].y);
}
// from the voxels of each brick to those of the bricks up to it (each thread of the workgroup calls it)
function sumEnds(lid: u32): void {
  workgroupBarrier();
  let sum: u32 = 0;
  for (let i: u32 = 0; i <= lid; i++) {
    sum = sum + ends[i];
  }
  workgroupBarrier();
  ends[lid] = sum;
  workgroupBarrier();
}
// the brick that holds voxel v of the workgroup
function brickOf(v: u32): u32 {
  let b: u32 = 0;
  for (let h: u32 = 32; h > 0; h = h / 2) {
    b = select(b, b + h, ends[b + h - 1] <= v);
  }
  return b;
}

@compute([64, 1, 1])
export function voxels(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const phase2 = vset.depth.w > 0.5;
  const few = vargs[7];
  const again = select(u32(0), vargs[21], phase2 && vargs[20] != 0);
  let at = wid.x + wid.y * 1024;
  if (at >= few + again) {
    return;
  }
  // in phase 2, after its own runs: phase 1's with bricks that waited (the list entry, the mask of the bricks)
  const second = at >= few;
  const rec = lists.length - 3 * (max(at, few) - few + 1);
  const l = lists[select(vargs[6] + at, rec, second)];
  const fi = l >> 8;
  const m = xf[fi].m;
  const rx = xf[fi].rx;
  const ry = xf[fi].ry;
  const rz = xf[fi].rz;
  const f = found[fi];
  const bi = (l & 255) * 64 + lid;
  // 1. the bricks
  let many: u32 = 0;
  if (bi < (m.w & 255) && (!second || hasBit(lists[rec + 1 + lid / 32], lid & 31))) {
    const c = take(lid, bi, fi, m, rx, ry, rz);
    const r = reachOf(rx.xyz, ry.xyz, rz.xyz, f32(u32(1) << bits(m.w, 8, 7)), unpack2x16float(m.x).x);
    const g: vec4 = frame.viewProj * vec4(c, 1.);
    const past = abs(g.xy) - g.w - 1.2 * (r.xy + r.z);   // (last frame's camera may have turned: a little wider)
    if (g.w > -r.z && !(g.w > r.z + 0.2 && max(past.x, past.y) > 0.)) {
      many = voxelsIn(lid);
      if (select(vargs[10], u32(1), phase2) != 0 && behind(c, r)) {
        many = 0;
        atomicOr(held[lid / 32], u32(1) << (lid & 31));
      } else if (second) {
        mark(g, r);   // its cluster was marked for the resolve of phase 1
      }
    }
  }
  ends[lid] = many;
  sumEnds(lid);
  if (!phase2 && lid == 0) {
    const h0 = atomicLoad(held[0]);
    const h1 = atomicLoad(held[1]);
    if ((h0 | h1) != 0) {
      const at3 = lists.length - 3 * (atomicAdd(tile[tile.length - 1], 1) + 1);
      lists[at3] = l;
      lists[at3 + 1] = h0;
      lists[at3 + 2] = h1;
    }
  }
  // 2. their voxels: which have a sample
  const seed = seedAt(f);
  const gain = unpack2x16float(m.x).y;
  const total = ends[63];
  for (let v: u32 = lid; v < total; v = v + 64) {
    const b = brickOf(v);
    const ix = v - select(u32(0), ends[max(b, 1) - 1], b > 0);
    const vk = bitcast<u32>(corner[b].w) + ix;
    const mask = voxelSamples(voxelCover(pages[m.z + vk], gain), rndNow(randomOf(seed + vk), frame.jit.z)) & select(u32(1), u32(15), vset.size.z > 1);
    if (mask != 0) {
      const k = atomicAdd(kept, 1);
      if (k < 1024) {
        atomicOr(table[k / 2], (b | (ix << 6) | (mask << 12)) << ((k & 1) * 16));   // (a workgroup's memory starts at 0)
      } else {
        put(fi, b, ix, mask, seed, m, rx.xyz, ry.xyz, rz.xyz);
      }
    }
  }
  workgroupBarrier();
  // 3. those
  const n = min(atomicLoad(kept), 1024);
  for (let i: u32 = lid; i < n; i = i + 64) {
    const t = atomicLoad(table[i / 2]) >> ((i & 1) * 16);
    put(fi, t & 63, bits(t, 6, 6), bits(t, 12, 4), seed, m, rx.xyz, ry.xyz, rz.xyz);
  }
}

// The voxels of a shadow cascade. Its map is the first vset.size.x * vset.size.y words of the visibility buffer, which the
// camera's raster clears afterwards: 1 - depth, the largest stays. frame: the cascade's (its viewProj, camUp.w its texel).
// A voxel is there whole or not at all (its coverage against its random number), as a square of its mean outline's area. With the soft shadow it takes a
// whole number of texels along each axis, that stays while it moves (its random number rounds up or down: the mean is the outline). The texels
// whose middle the outline holds are one more or one less at each step of a leaf in the wind, and its shadow blinks.
declare const sunMap: storage<array<atomic<u32>>, "read_write">;
declare const sunDepth: storage<array<u32>>;   // the same buffer, for fsSun
function putSun(b: u32, ix: u32, seed: u32, m: vec4u, rx: vec3, ry: vec3, rz: vec3): void {
  const half = unpack2x16float(m.x).x;
  const c = frame.viewProj * vec4(middle(b, ix, m, rx, ry, rz) + frame.sun.xyz * half, 1.);
  const size = vec2(f32(vset.size.x), f32(vset.size.y));
  const p = vec2(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5) * size;
  const h = min(half * 1.2247 / frame.camUp.w, 24.);
  let from = ceil(p - h - 0.5);
  let to = ceil(p + h - 0.5);
  if (frame.was.z > 0.5) {
    const r = (seed + bitcast<u32>(corner[b].w) + ix) * 31;
    const t = evenTexels(p, 2. * h, vec2(randomOf(r + 7), randomOf(r + 19)));
    from = t.xy;
    to = t.zw;
  }
  const a = max(from, vec2(0.));
  const e = min(to, size);
  const key = bitcast<u32>(1. - clamp(c.z, 0., 1.));
  for (let y: u32 = u32(a.y); f32(y) < e.y; y++) {
    for (let x: u32 = u32(a.x); f32(x) < e.x; x++) {
      atomicMax(sunMap[y * vset.size.x + x], key);
    }
  }
}
@compute([64, 1, 1])
export function voxelsSun(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const at = wid.x + wid.y * 1024;
  if (at >= vargs[7]) {
    return;
  }
  const l = list[vargs[6] + at];
  const fi = l >> 8;
  const m = xf[fi].m;
  const rx = xf[fi].rx;
  const ry = xf[fi].ry;
  const rz = xf[fi].rz;
  const seed = seedAt(found[fi]);
  const bi = (l & 255) * 64 + lid;
  let many: u32 = 0;
  if (bi < (m.w & 255)) {
    const g: vec4 = frame.viewProj * vec4(take(lid, bi, fi, m, rx, ry, rz), 1.);
    const r = unpack2x16float(m.x).x * 7. / (frame.camUp.w * 0.5 * f32(vset.size.x));
    if (abs(g.x) < 1. + r && abs(g.y) < 1. + r) {
      many = voxelsIn(lid);
    }
  }
  ends[lid] = many;
  sumEnds(lid);
  const gain = unpack2x16float(m.x).y;
  const total = ends[63];
  for (let v: u32 = lid; v < total; v = v + 64) {
    const b = brickOf(v);
    const ix = v - select(u32(0), ends[max(b, 1) - 1], b > 0);
    const vk = bitcast<u32>(corner[b].w) + ix;
    if (voxelCover(pages[m.z + vk], gain) >= randomOf(seed + vk)) {
      const k = atomicAdd(kept, 1);
      if (k < 1024) {
        atomicOr(table[k / 2], (b | (ix << 6)) << ((k & 1) * 16));
      } else {
        putSun(b, ix, seed, m, rx.xyz, ry.xyz, rz.xyz);
      }
    }
  }
  workgroupBarrier();
  const n = min(atomicLoad(kept), 1024);
  for (let i: u32 = lid; i < n; i = i + 64) {
    const t = atomicLoad(table[i / 2]) >> ((i & 1) * 16);
    putSun(t & 63, bits(t, 6, 6), seed, m, rx.xyz, ry.xyz, rz.xyz);
  }
}
// that map into the cascade's depth texture: the pass's first draw
interface Full {
  clip: builtin<"position">;
}
@vertex
export function vsSun(vi: builtin<"vertex_index">): Full {
  return { clip: vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.) };
}
interface Depth {
  depth: builtin<"frag_depth">;
}
@fragment
export function fsSun(v: Full): Depth {
  const px = vec2u(v.clip.xy);
  const k = sunDepth[px.y * vset.size.x + px.x];
  if (k == 0) {
    discard;
  }
  return { depth: 1. - bitcast<f32>(k) };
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
    depth = depth - log(1. - min(unorm(pages[m.z + (b1 >> 16) + i], 28, 4), 0.967));
  }
  const f = found[fi];
  const rnd = randomOf(seedAt(f) + brick);
  const size = unpack2x16float(m.x);
  const mask = voxelSamples(1. - exp(-depth / 24. * select(size.y, 1., size.y == 0.)), rndNow(rnd, frame.jit.z));
  if (mask == 0 || (vset.size.z == 1 && (mask & 1) == 0)) {
    return;
  }
  const edge = f32(u32(4) << bits(m.w, 8, 7));
  const q = vec4(shorts3(b0, b1) + 0.5 * edge, 1.);
  let centre = vec3(dot(xf[fi].rx, q), dot(xf[fi].ry, q), dot(xf[fi].rz, q));
  if (hasBit(m.w, 15)) {
    centre = centre + windAt(fi, m.w >> 16, centre);
  }
  splat((fi << 14) | brick, centre, 4. * size.x, mask, rnd);
}
