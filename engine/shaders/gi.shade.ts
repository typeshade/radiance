"use typeshade";

// Indirect light that follows a moving sun (docs/gi.md): two nested volumes round the camera, 128 x 64 x 128 voxels of the scene and 64 x 32 x
// 64 cells of light each, the coarse one a few times larger. src/units/gi.ts says which blocks of a volume are filled and which cells are
// traced; a block is 16 x 16 x 16 voxels, 8 x 8 x 8 cells.
// - splat, ground: the triangles and voxels of the resident cluster pages, and the terrain, as area, colour and normal into `acc`.
// - resolve: a voxel is empty, solid (a wall with a normal) or a mist of leaves (an optical depth).
// - trace: from each cell near a surface RAYS ways through the voxels. What a way meets is kept (`rays`): a voxel, the sky or nothing. It is
//   done once for a place: a sun that moves changes the light of the voxels, not what the ways meet.
// - relight: the light that each voxel gives: the sun (the engine's far shadow map) and the light of the cells of the last round. So each
//   round adds a bounce.
// - gather, spread: the light of each cell from its ways, then the mean with the cells round it that it sees. 27 neighbours have 27 different
//   sets of ways, so together they look into 864 evenly spread directions.
// - finer: the cells that the picture reads (gisee.shade.ts) look along some sets of other ways, once. What they say of the sky goes into the light by steps (lib-gifine.shade.ts).
import { terrainHeight, terrainHeightGrad } from "./lib-common.shade.ts";
import { Inst, Part, voxelColour, voxelLeaf } from "./lib-plant.shade.ts";
import { DARK, GiPlace, giRead, giFacing } from "./lib-gi.shade.ts";
import { cellAt, learned, packSky, setAt, setsOf, setsOfCell, skyOf, unpackSky } from "./lib-gifine.shade.ts";
import { bits, byteOf, cubeIndex, cubePlace, hasBit } from "./math/bits.shade.ts";
import { valueNoise } from "./math/noise.shade.ts";
import { Octahedral } from "./math/octahedral.shade.ts";
import { bytes2, Rgb565, Rgb9e5, shorts3, unorm } from "./math/packed.shade.ts";
import { Quat } from "./math/quat.shade.ts";
import { randomOf } from "./math/random.shade.ts";
import { evenly, onSpiral, spiralTurn, turnedBy } from "./math/sphere.shade.ts";

class Gi {
  sun: vec4;            // xyz toward the sun
  sunCol: vec4;         // rgb the sun, w how strong the sky is
  sky: vec4;            // rgb the light of the sky (times its strength)
  shadow: mat4;         // world -> clip of the far shadow map
  map: vec4;            // x: metres a texel of it, y: the depth bias, z: 1 there is a map
  land: vec4;           // x: metres across the terrain, y: number of grounds, z: the share of the last round's light that the voxels take, w: how much less a cell takes of the cells round it (spread)
}
class Run {
  a: vec4u;             // what a dispatch works on (each entry says)
}
declare const u: uniform<Gi>;
declare const giAt: uniform<GiPlace>;
declare const run: uniform<Run>;
declare const insts: storage<array<Inst>>;
declare const parts: storage<array<Part>>;
declare const pages: storage<array<u32>>;
declare const jobs: storage<array<vec4u>>;      // the clusters to splat: page slot << 8 | cluster, instance, draw, place of the block in `blocks` | (1 + the part instance, or 0) << 8
declare const pinst: storage<array<vec4>>;      // the part instances of the assemblies (clusters.shade.ts)
declare const blocks: storage<array<vec4<i32>>>;   // the blocks at work: their lowest voxel, and volume << 8 | the block's place in the volume.
declare const acc: storage<array<atomic<i32>>, "read_write">;   // per voxel of the blocks at work: area of walls, of leaves, colour (3), normal (3) and place (3) of the walls
declare const mats: storage<array<vec4>, "read_write">;         // per draw: the mean colour of its material and its opacity; then per ground
declare const matsR: storage<array<vec4>>;
declare const volW: storage<array<u32>, "read_write">;    // per voxel: colour (565) | normal << 16 (5 + 5 bits, octahedral) | then a wall: where its plane lies << 26 (4 bits) | 1 << 30: no one normal | 1 << 31; or a mist: its density << 26 (5 bits)
declare const vol: storage<array<u32>>;
declare const lampW: storage<array<u32>, "read_write">;   // per voxel: the light it gives (rgb9e5)
declare const lamp: storage<array<u32>>;
declare const fullW: storage<array<u32>, "read_write">;   // per 4 x 4 x 4 voxels: a bit for each that is not empty
declare const full: storage<array<u32>>;
declare const raysW: storage<array<u32>, "read_write">;   // per cell: its ways, 24 bits each (HIT, SKY or 0)
declare const rays: storage<array<u32>>;
declare const cellW: storage<array<u32>, "read_write">;   // per cell: bit 31 open, bits 27..30 the share of leaves among what its ways meet, bits 0..26 the neighbours it sees
declare const cells: storage<array<u32>>;
declare const rawW: storage<array<vec4u>, "read_write">;  // per cell: light (rgb9e5), the ways of red, green and blue (snorm8 x 4 each; w of the first: the share of its ways that is known, of the last: the share of leaves)
declare const raw: storage<array<vec4u>>;
declare const moreW: storage<array<vec2u>, "read_write">; // per cell: what the sets of other ways say of the sky beyond its own (lib-gifine.shade.ts learned)
declare const more: storage<array<vec2u>>;
declare const mendW: storage<array<vec2u>, "read_write">; // per cell: how much of that its light has taken so far
declare const doneW: storage<array<u32>, "read_write">;   // per cell: how many sets of other ways it took (lib-gifine.shade.ts)
declare const seen: storage<array<u32>>;                  // the cells that take the next one (gisee.shade.ts)
declare const giAW: texture_storage_3d<"rgba16float", "write">;   // the four textures that giA, giR, giG and giB read: `spread` writes them
declare const giRW: texture_storage_3d<"rgba8snorm", "write">;
declare const giGW: texture_storage_3d<"rgba8snorm", "write">;
declare const giBW: texture_storage_3d<"rgba8snorm", "write">;
declare const wipes: storage<array<u32>>;     // the blocks to clear: volume << 8 | the block's place in the volume
declare const accW: storage<array<u32>, "read_write">;    // acc, for the kernel that clears it
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giG: texture_3d<f32>;
declare const giB: texture_3d<f32>;
declare const giSmp: sampler;
declare const colorTex: texture_2d<f32>;
declare const groundTex: texture_2d_array<f32>;
declare const smp: sampler;
declare const heightTex: texture_2d<f32>;
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;

const RAYS: u32 = 32;
const ACC: u32 = 11;         // words of acc per voxel
const UNIT: f32 = 1024.;     // of an area of a voxel's face
const WORDS: u32 = 24;       // of rays per cell
const CELLS: u32 = 131072;   // of a volume
const HALF: f32 = 0.5;       // the share of a voxel that a wall covers at least
const HIT: u32 = 4194304;    // rays: 1 << 22 a voxel (its place below), 1 << 23 the sky, 0 nothing
const SKY: u32 = 8388608;
const BACK: u32 = 16777216;  // the back of a wall
const NEW: u32 = 4160749568; // lamp: a voxel that was filled after the last round of the light. It reads as black, and black has another code
const FRESH: u32 = 512;      // blocks: no way was traced at this place before
const ANEW: u32 = 1024;      // blocks: something came or went next to it, so its cells begin again with the sets of other ways
const SHUT: u32 = 1;         // cells: traced, and it lies in a wall, in the rock or under the ground. 0: nobody has looked, or nothing is near
const DIM: u32 = 12582912;   // HIT and SKY: it came to a block that is not filled yet, so nobody knows what it meets

// ---- the volumes' storage: block by block, in a block 4 x 4 x 4 bricks, in a brick 4 x 4 x 4 voxels
function wrapped(v: vec3<i32>): vec3u {
  return vec3u(u32(v.x & 127), u32(v.y & 63), u32(v.z & 127));
}
function voxelAt(lv: u32, v: vec3<i32>): u32 {
  const w = wrapped(v);
  const block = (w.x >> 4) + (w.y >> 4) * 8 + (w.z >> 4) * 32;
  return ((lv * 256 + block) * 64 + cubeIndex((w >> vec3u(2)) & vec3u(3), 2)) * 64 + cubeIndex(w & vec3u(3), 2);
}
function normalOf(a: u32): vec3 {
  return Octahedral.unpack(a, 16, 5);
}
function albedoOf(a: u32): vec3 {
  const c = Rgb565.unpack(a);
  return c * c;
}
function isWall(a: u32): bool {
  return (a >> 31) != 0;
}
// a wall with one normal
function isPlane(a: u32): bool {
  return (a >> 30) == 2;
}
// where the plane of a wall lies: voxels from the middle along the normal
function planeOf(a: u32): f32 {
  return (f32(bits(a, 26, 4)) - 7.5) * 0.11;
}

// ---- the mean colour of a material: its image at a level of about 32 texels a side, by its opacity. run.a: x the place in mats, y 1 a ground (its layer in z)
@compute([1, 1, 1])
export function mean(): void {
  let c = vec3(0.);
  let o = 0.;
  for (let y: u32 = 0; y < 16; y++) {
    for (let x: u32 = 0; x < 16; x++) {
      const uv = (vec2(f32(x), f32(y)) + 0.5) / 16.;
      let t = vec4(0.);
      if (run.a.y == 1) {
        t = vec4(textureSampleLevel(groundTex, smp, uv, i32(run.a.z), max(log2(f32(textureDimensions(groundTex, 0).x)) - 4., 0.)).rgb, 1.);
      } else {
        t = textureSampleLevel(colorTex, smp, uv, max(log2(f32(textureDimensions(colorTex, 0).x)) - 4., 0.));
      }
      c = c + t.rgb ** vec3(2.2) * t.a;
      o = o + t.a;
    }
  }
  mats[run.a.x] = vec4(c / max(o, 0.001), o / 256.);
}

// ---- before a block is filled, and when it holds nothing any more
@compute([128, 1, 1])
export function wipe(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const b = wipes[wid.x];
  for (let k = lid; k < 4096; k = k + 128) {
    volW[b * 4096 + k] = 0;
    lampW[b * 4096 + k] = 0;
  }
  for (let k = lid; k < 512; k = k + 128) {
    cellW[b * 512 + k] = 0;
    moreW[b * 512 + k] = vec2u(0, 0);
    mendW[b * 512 + k] = vec2u(0, 0);
  }
  fullW[b * 128 + lid] = 0;
}
// the places of acc that resolve reads: as many groups as it has
@compute([64, 1, 1])
export function empty(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const k = ((wid.y * 64 + wid.x) * 64 + lid) * ACC;
  for (let i: u32 = 0; i < ACC; i++) {
    accW[k + i] = 0;
  }
}

// ---- the scene into the voxels of the blocks at work
// area (of a voxel's face) of a wall or of leaves at the place g (voxels) with the colour c and the normal n
function put(b: vec4<i32>, at: u32, g: vec3, area: f32, leaf: f32, c: vec3, n: vec3): void {
  const v = vec3i(floor(g)) - b.xyz;
  if (v.x < 0 || v.y < 0 || v.z < 0 || v.x > 15 || v.y > 15 || v.z > 15) {
    return;
  }
  const q = vec3u(u32(v.x), u32(v.y), u32(v.z));
  const k = ((at * 64 + cubeIndex(q >> vec3u(2), 2)) * 64 + cubeIndex(q & vec3u(3), 2)) * ACC;
  const a = area * UNIT;
  atomicAdd(acc[k], i32(a * (1. - leaf) + 0.5));
  atomicAdd(acc[k + 1], i32(a * leaf + 0.5));
  atomicAdd(acc[k + 2], i32(a * c.r + 0.5));
  atomicAdd(acc[k + 3], i32(a * c.g + 0.5));
  atomicAdd(acc[k + 4], i32(a * c.b + 0.5));
  const m = n * (a * (1. - leaf));
  atomicAdd(acc[k + 5], i32(round(m.x)));
  atomicAdd(acc[k + 6], i32(round(m.y)));
  atomicAdd(acc[k + 7], i32(round(m.z)));
  const e = (fract(g) - 0.5) * (a * (1. - leaf));
  atomicAdd(acc[k + 8], i32(round(e.x)));
  atomicAdd(acc[k + 9], i32(round(e.y)));
  atomicAdd(acc[k + 10], i32(round(e.z)));
}
function touches(lo: vec3, hi: vec3, b: vec4<i32>): bool {
  const m = vec3(f32(b.x), f32(b.y), f32(b.z));
  return hi.x >= m.x && hi.y >= m.y && hi.z >= m.z && lo.x <= m.x + 16. && lo.y <= m.y + 16. && lo.z <= m.z + 16.;
}
// run.a.x: the first job
@compute([64, 1, 1])
export function splat(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const jb = jobs[run.a.x + wid.x];
  const to = jb.w & 255;
  const b = blocks[to];
  const vs = giAt.lo[u32(b.w) >> 8].w;
  const p = parts[jb.z];
  // the plant's place and turn, then the part instance's in it. (Values, not the record: a name for the record would write to it)
  let ip: vec4 = insts[jb.y].p;
  let iq = Quat.of(insts[jb.y].q.xyzw);
  if (jb.w > 255) {
    const k = ((jb.w >> 8) - 1) * 4;
    ip = vec4(ip.xyz + iq.rotate(pinst[k].xyz * ip.w), ip.w * pinst[k].w);
    iq = iq.times(Quat.of(pinst[k + 1]));
  }
  const base = (jb.x >> 8) * 16384;
  const r = base + 4 + (jb.x & 255) * 16;
  const w13 = pages[r + 13];
  if (hasBit(w13, 27)) {
    // leaf cards: a card is a square of its two half sides that faces some way
    const n = w13 & 255;
    const mt = matsR[jb.z] * vec4(select(vec3(1.), p.look.xyz, p.look.w > 0.5), 1.);
    const thr = p.mat.y * select(vec3(0.9, 1., 0.5), p.thru.xyz, p.look.w > 1.5);
    for (let c = lid; c < n; c = c + 64) {
      const cw = base + pages[r + 11] / 4 + c * 6;
      const w0 = pages[cw];
      const w1 = pages[cw + 1];
      const at = p.qmin.xyz + shorts3(w0, w1) * p.qstep.xyz;
      const hq = bytes2(w1, 16) / 255.;
      const half: vec2 = hq * hq * bitcast<f32>(pages[r + 12]);
      const g = (ip.xyz + iq.rotate(at * ip.w)) / vs;
      put(b, to, g, 4. * half.x * half.y * ip.w * ip.w * mt.w / (vs * vs), 1., mt.rgb * (1. + thr) * 0.5, vec3(0., 1., 0.));
    }
    return;
  }
  if (hasBit(w13, 24)) {
    // voxels: brick lid, lid + 64 ...
    const nb = w13 & 255;
    const sh = bits(w13, 8, 8);
    const edge = f32(u32(1) << sh);
    const face = edge * p.qstep.x * ip.w / vs;
    for (let k = lid; k < nb; k = k + 64) {
      const bw = base + pages[r + 11] / 4 + k * 4;
      const b0w = pages[bw];
      const b1w = pages[bw + 1];
      const corner = shorts3(b0w, b1w);
      let at = base + pages[r + 12] / 4 + (b1w >> 16);
      for (let i: u32 = 0; i < 64; i++) {
        if (!hasBit(pages[bw + 2 + (i >> 5)], i & 31)) {
          continue;
        }
        const vw = pages[at];
        at = at + 1;
        const q = corner + (vec3(cubePlace(i, 2)) + 0.5) * edge;
        const rgb = Rgb565.unpack(vw);
        const leafy = select(0., voxelLeaf(p, rgb), p.mat.y > 0.);
        const alb = voxelColour(p, rgb) * mix(vec3(1.), (1. + p.mat.y * select(vec3(0.9, 1., 0.5), p.thru.xyz, p.look.w > 1.5)) * 0.5, leafy);
        const cov = unorm(vw, 28, 4);
        const n = iq.rotate(Octahedral.unpack(vw, 16, 6));
        // the area in it: a covered share c of the face is an optical depth -ln(1 - c), and leaves show half of their area
        const depth = -log(1. - min(cov, 0.967));
        const g = (ip.xyz + iq.rotate((p.qmin.xyz + q * p.qstep.xyz) * ip.w)) / vs;
        const area = face * face * mix(min(cov * 1.5, 1.), 2. * depth, leafy);
        // a voxel wider than one of the volume fills all that it covers
        const m = u32(clamp(ceil(face * 1.1), 1., 4.));
        for (let z: u32 = 0; z < m * m * m; z++) {
          const o = ((vec3(f32(z % m), f32((z / m) % m), f32(z / (m * m))) + 0.5) / f32(m) - 0.5) * face;
          put(b, to, g + o, area / f32(m * m * m), leafy, alb, n);
        }
      }
    }
    return;
  }
  const nt = bits(w13, 8, 8);
  const mt = matsR[jb.z] * vec4(select(vec3(1.), p.look.xyz, p.look.w > 0.5), 1.);
  const leaf = select(0., 1., p.mat.x > 0. && p.mat.y > 0.);
  const alb = mt.rgb * mix(vec3(1.), (1. + p.mat.y * select(vec3(0.9, 1., 0.5), p.thru.xyz, p.look.w > 1.5)) * 0.5, leaf);
  for (let t = lid; t < nt; t = t + 64) {
    let c: array<vec3, 3> = [vec3(0.), vec3(0.), vec3(0.)];
    let n = vec3(0.);
    for (let k: u32 = 0; k < 3; k++) {
      const ib = pages[r + 12] + t * 3 + k;
      const ix = byteOf(pages[base + ib / 4], ib);
      const vw = base + (pages[r + 11] + ix * 12) / 4;
      const w0 = pages[vw];
      const w1 = pages[vw + 1];
      const q = p.qmin.xyz + shorts3(w0, w1) * p.qstep.xyz;
      c[k] = (ip.xyz + iq.rotate(q * ip.w)) / vs;
      n = n + Octahedral.fromBytes(w1, 16);
    }
    if (!touches(min(min(c[0], c[1]), c[2]), max(max(c[0], c[1]), c[2]), b)) {
      continue;
    }
    const e1 = c[1] - c[0];
    const e2 = c[2] - c[0];
    const area = 0.5 * length(cross(e1, e2)) * mt.w;
    n = iq.rotate(normalize(n + vec3(0., 0.00001, 0.)));
    const long = max(max(length(e1), length(e2)), length(e2 - e1));
    if (long > 16.) {
      // a triangle longer than the block: 40 x 40 places across the block, on the triangle's plane, along the axis it faces most
      const fn = cross(e1, e2);
      const k = select(select(u32(2), u32(1), abs(fn.y) >= abs(fn.z)), u32(0), abs(fn.x) >= max(abs(fn.y), abs(fn.z)));
      const ka = (k + 1) % 3;
      const kb = (k + 2) % 3;
      const lo = vec3(f32(b.x), f32(b.y), f32(b.z)) - c[0];
      const inv = 1. / fn[k];
      const spot = 0.16 * length(fn) * abs(inv) * mt.w;
      for (let i: u32 = 0; i < 1600; i++) {
        let q = vec3(0.);
        q[ka] = lo[ka] + (f32(i % 40) + 0.5) * 0.4;
        q[kb] = lo[kb] + (f32(i / 40) + 0.5) * 0.4;
        // the weights of the second and the third corner
        const s1 = (q[ka] * e2[kb] - q[kb] * e2[ka]) * inv;
        const s2 = (e1[ka] * q[kb] - e1[kb] * q[ka]) * inv;
        if (s1 < 0. || s2 < 0. || s1 + s2 > 1.) {
          continue;
        }
        put(b, to, c[0] + e1 * s1 + e2 * s2, spot, leaf, alb, n);
      }
      continue;
    }
    const m = u32(clamp(ceil(long * 2.5), 1., 40.));
    const s = 1. / f32(m);
    for (let i: u32 = 0; i < m; i++) {
      for (let j: u32 = 0; j < m - i; j++) {
        put(b, to, c[0] + e1 * ((f32(i) + 0.3333) * s) + e2 * ((f32(j) + 0.3333) * s), area * s * s, leaf, alb, n);
        if (i + j + 1 < m) {
          put(b, to, c[0] + e1 * ((f32(i) + 0.6667) * s) + e2 * ((f32(j) + 0.6667) * s), area * s * s, leaf, alb, n);
        }
      }
    }
  }
}
// the terrain: 3 x 3 places in each column of a block (2 x 2 groups a block)
@compute([8, 8, 1])
export function ground(gid: builtin<"global_invocation_id">): void {
  const b = blocks[gid.z];
  const vs = giAt.lo[u32(b.w) >> 8].w;
  const ng = u32(u.land.y);
  for (let k: u32 = 0; k < 9; k++) {
    const g = vec2(f32(b.x), f32(b.z)) + vec2(f32(gid.x), f32(gid.y)) + (vec2(f32(k % 3), f32(k / 3)) + 0.5) / 3.;
    const xz = g * vs;
    if (max(abs(xz.x), abs(xz.y)) > u.land.x * 0.5) {
      continue;
    }
    const h = terrainHeightGrad(heightTex, xz, u.land.x);
    const n = normalize(vec3(-h.y, 1., -h.z));
    let c = matsR[parts.length].rgb;
    for (let i: u32 = 1; i < ng; i++) {
      c = mix(c, matsR[parts.length + i].rgb, 1. / f32(i + 1));
    }
    c = c * (0.5 + 0.45 * valueNoise(xz * 0.13 + 5.) * valueNoise(xz * 0.031 + 9.));
    // a steep place fills the voxels down to the next place
    const drop = max(abs(h.y), abs(h.z)) / 3.;
    const m = u32(clamp(ceil(drop * 1.5), 1., 12.));
    for (let i: u32 = 0; i < m; i++) {
      put(b, gid.z, vec3(g.x, h.x / vs - 0.01 - drop * f32(i) / f32(m), g.y), 1. / (9. * n.y * f32(m)), 0., c, n);
    }
  }
}
// how far the place g (voxels of vs metres) lies under the terrain (voxels)
function under(g: vec3, vs: f32): f32 {
  const xz = g.xz * vs;
  if (max(abs(xz.x), abs(xz.y)) > u.land.x * 0.5) {
    return -1000.;
  }
  return terrainHeight(heightTex, xz, u.land.x) / vs - g.y;
}
// the voxels of the blocks at work: one brick a group (64 groups a block)
// the area of the cut of a plane through a voxel. n: its normal, d: how far from the voxel's middle it lies along n
function sectionOf(n: vec3, d: f32): f32 {
  const a = max(abs(n), vec3(0.03));
  const h = d + 0.5 * (a.x + a.y + a.z);
  let sum = 0.;
  for (let i: u32 = 0; i < 8; i++) {
    const c = vec3(cubePlace(i, 1));
    const x = max(h - dot(c, a), 0.);
    sum = sum + select(1., -1., ((i ^ (i >> 1) ^ (i >> 2)) & 1) != 0) * x * x;
  }
  return max(sum, 0.) / (2. * a.x * a.y * a.z);
}
@compute([64, 1, 1])
export function resolve(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const b = blocks[wid.y];
  const place = u32(b.w) * 4096 + wid.x * 64 + lid;
  const k = ((wid.y * 64 + wid.x) * 64 + lid) * ACC;
  const wall = f32(atomicLoad(acc[k])) / UNIT;
  const leaf = f32(atomicLoad(acc[k + 1])) / UNIT;
  const all = wall + leaf;
  // (what lies under the terrain is not seen, and the terrain is not in the shadow map: it would take the sun)
  const v = b.xyz + vec3i(cubePlace(wid.x, 2) * 4 + cubePlace(lid, 2));
  const deep = under(vec3f(v) + 0.5, giAt.lo[u32(b.w) >> 8].w) > 1.;
  if (lid < 2) {
    fullW[(u32(b.w) * 64 + wid.x) * 2 + lid] = bitsOf(((wid.y * 64 + wid.x) * 64 + lid * 32) * ACC);
  }
  lampW[place] = NEW;
  if (all < 0.02 || deep) {
    volW[place] = 0;
    return;
  }
  const c = clamp(vec3(f32(atomicLoad(acc[k + 2])), f32(atomicLoad(acc[k + 3])), f32(atomicLoad(acc[k + 4]))) / (all * UNIT), vec3(0.), vec3(1.));
  const n = vec3(f32(atomicLoad(acc[k + 5])), f32(atomicLoad(acc[k + 6])), f32(atomicLoad(acc[k + 7]))) / UNIT;
  // a wall through a voxel has about the area of a face; a corner of it less
  const m = vec3(f32(atomicLoad(acc[k + 8])), f32(atomicLoad(acc[k + 9])), f32(atomicLoad(acc[k + 10]))) / UNIT / max(wall, 0.0001);
  const face = normalize(n + vec3(0., 0.00001, 0.));
  const off = dot(m, face);
  const flat = length(n) >= 0.3 * wall;
  // a wall that ends in the voxel, at the rim of an opening, is there when it covers half of the voxel: else each opening is a voxel too small
  const solid = wall > 0.12 && (!flat || (u32(b.w) >> 8) == 0 || length(n) > HALF * sectionOf(face, off));
  const mixed = !solid || !flat;
  const depth = 0.5 * leaf + 0.5 * wall;
  const plane = u32(clamp(round(off / 0.11 + 7.5), 0., 15.));
  const kind = select(u32(clamp(round(sqrt(depth / 4.) * 31.), 1., 31.)), plane | select(u32(32), u32(48), mixed), solid);
  // no one normal: half of the colour (relight)
  // the light between the hollows of a rough wall: f is the share of its area that shows, and what comes out is the light that got out at once
  // or after more bounces inside
  const f = clamp(length(n) / max(wall, 0.0001), 0.3, 1.);
  const rough = select(c * f / (vec3(1.) - c * (1. - f)), c, mixed);
  const q = sqrt(rough * select(1., 0.5, mixed && wall > leaf));
  volW[place] = Rgb565.pack(q) | (Octahedral.pack(face, 5) << 16) | (kind << 26);
}
function bitsOf(k: u32): u32 {
  let m: u32 = 0;
  for (let i: u32 = 0; i < 32; i++) {
    const a = f32(atomicLoad(acc[k + i * ACC]) + atomicLoad(acc[k + i * ACC + 1])) / UNIT;
    m = m | select(u32(0), u32(1) << i, a >= 0.02);
  }
  return m;
}

// ---- the ways of the cells
// the way from p (metres) toward d, through volume lv and the coarser one after it, until something stops it. A block
// that is not filled yet ends it: what it meets is unknown (DIM)
function cast(lv: u32, p: vec3, d: vec3, seed: u32): u32 {
  const dd = select(d, vec3(0.00001), abs(d) < vec3(0.00001));
  let t = 0.;       // metres
  let left = -log(max(randomOf(seed), 0.0000001));   // the optical depth that this way goes through
  for (let l = lv; l < 2; l++) {
    const vs = giAt.lo[l].w;
    const lo = vec3i(giAt.lo[l].xyz);
    const g0 = p / vs;
    const inv = 1. / dd;
    let s = t / vs;
    let v = vec3i(floor(g0 + dd * s));
    for (let k: u32 = 0; k < 220; k++) {
      const q = v - lo;
      if (q.x < 0 || q.y < 0 || q.z < 0 || q.x > 127 || q.y > 63 || q.z > 127) {
        break;
      }
      const at = voxelAt(l, v);
      const m0 = full[(at >> 6) * 2];
      const m1 = full[(at >> 6) * 2 + 1];
      const empty = (m0 | m1) == 0;
      if (empty && giAt.dark.x > 0. && !known(at)) {
        return DIM;
      }
      const size: i32 = select(1, 4, empty);
      const lowest = v & vec3<i32>(-size, -size, -size);
      const edge = vec3f(lowest) + select(vec3(0.), vec3(f32(size)), dd > vec3(0.));
      const te = (edge - g0) * inv;
      const s1 = max(min(min(te.x, te.y), te.z), s);
      if (!empty && hasBit(select(m0, m1, (at & 32) != 0), at & 31)) {
        const a = vol[at];
        if (isPlane(a)) {
          // (what is behind the plane is rock: a way that stays in front of it goes on)
          const n = normalOf(a);
          const o = g0 - vec3f(v) - 0.5;
          const e = planeOf(a) + 0.08;
          if (min(dot(o + dd * s, n), dot(o + dd * s1, n)) < e) {
            return select(HIT | at, BACK, dot(n, d) > 0.05);
          }
        } else if (isWall(a)) {
          return HIT | at;
        } else {
          const od = unorm(a, 26, 5);
          left = left - od * od * 4. * (s1 - s);
          if (left <= 0.) {
            return HIT | at;
          }
        }
      }
      // into the next: the side that is left first, exactly
      s = s1 + 0.0005;
      v = vec3i(floor(g0 + dd * s));
    }
    t = s * vs;
  }
  return select(u32(0), SKY, d.y > 0.);
}
// whether the block of the voxel at `at` (voxelAt) was filled
function known(at: u32): bool {
  const b = at >> 12;
  return hasBit(giAt.known[b >> 7][bits(b, 5, 2)], b & 31);
}
function solidAt(lv: u32, v: vec3<i32>): bool {
  const q = v - vec3i(giAt.lo[lv].xyz);
  if (q.x < 0 || q.y < 0 || q.z < 0 || q.x > 127 || q.y > 63 || q.z > 127) {
    return false;
  }
  return isWall(vol[voxelAt(lv, v)]);
}
// the way k of RAYS of the cell c: 864 directions, evenly spread, dealt out to 27 cells
function wayOf(c: vec3<i32>, k: u32): vec3 {
  return evenly(k * 27 + dealtTo(c), 864);
}
function dealtTo(c: vec3<i32>): u32 {
  return u32((c.x + 3000000) % 3) + u32((c.y + 3000000) % 3) * 3 + u32((c.z + 3000000) % 3) * 9;
}
// where the cell whose lowest voxel is v0 looks from (voxels). w: 0 it does, 1 it lies in a wall or under the ground, -1 nothing is near it
function placeOf(lv: u32, v0: vec3<i32>): vec4 {
  // the walls in the cell, and whether anything is near it
  let near = false;
  let walls: u32 = 0;
  let mask: u32 = 0;
  let nsum = vec3(0.);
  let mid = vec3(0.);
  for (let i: u32 = 0; i < 8; i++) {
    const v = v0 + vec3i(cubePlace(i, 1));
    const a = vol[voxelAt(lv, v)];
    if (isWall(a)) {
      walls = walls + 1;
      mask = mask | (u32(1) << i);
      mid = mid + vec3f(v) + 0.5;
      if (isPlane(a)) { nsum = nsum + normalOf(a); }
    }
  }
  for (let i: u32 = 0; i < 27; i++) {
    // (bricks of 4 voxels: the cells round it lie in at most 8 of them, asked for by their corners)
    const v = v0 + (vec3<i32>(i32(i % 3), i32((i / 3) % 3), i32(i / 9)) - 1) * 3;
    const q = voxelAt(lv, v) >> 6;
    if ((full[q * 2] | full[q * 2 + 1]) != 0) { near = true; }
  }
  if (!near || walls == 8) {
    return vec4(0., 0., 0., select(-1., 1., near));
  }
  // the place: the middle, or the mean of the open voxels in front of the wall
  let p = vec3f(v0) + 1.;
  if (walls > 0) {
    mid = mid / f32(walls);
    let sum = vec3(0.);
    let k = 0.;
    for (let i: u32 = 0; i < 8; i++) {
      const q = vec3f(v0) + vec3(cubePlace(i, 1)) + 0.5;
      if (!hasBit(mask, i) && dot(q - mid, nsum) >= 0.) {
        sum = sum + q;
        k = k + 1.;
      }
    }
    if (k < 0.5) {
      return vec4(0., 0., 0., 1.);
    }
    p = sum / k;
    // (the mean may lie in a wall: then the open voxel nearest to it)
    if (solidAt(lv, vec3i(floor(p)))) {
      let best = 1e9;
      let to = p;
      for (let i: u32 = 0; i < 8; i++) {
        const q = vec3f(v0) + vec3(cubePlace(i, 1)) + 0.5;
        const e = distance(q, p);
        if (!hasBit(mask, i) && dot(q - mid, nsum) >= 0. && e < best) { best = e; to = q; }
      }
      p = to;
    }
  }
  return vec4(p, select(0., 1., under(p, giAt.lo[lv].w) > 0.));
}
// run.a.x: the first of the blocks; 8 groups a block
@compute([64, 1, 1])
export function trace(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const b = blocks[run.a.x + wid.y];
  const block = u32(b.w) & 511;
  const lv = block >> 8;
  const vs = giAt.lo[lv].w;
  const li = wid.x * 64 + lid;
  const c = vec3<i32>(b.x >> 1, b.y >> 1, b.z >> 1) + vec3i(cubePlace(li, 3));
  const at = block * 512 + li;
  if ((u32(b.w) & FRESH) != 0) {
    moreW[at] = vec2u(0, 0);
    mendW[at] = vec2u(0, 0);
  }
  if ((u32(b.w) & (FRESH | ANEW)) != 0) {
    doneW[at] = 0;
  }
  const v0 = c * 2;
  const from = placeOf(lv, v0);
  if (from.w != 0.) {
    cellW[at] = select(u32(0), SHUT, from.w > 0.);
    return;
  }
  const p: vec3 = from.xyz;
  let backs: u32 = 0;
  let w0: u32 = 0;   // the bits that wait for a whole word
  let met = 0.;
  let leaves = 0.;
  for (let k: u32 = 0; k < RAYS; k++) {
    const h0 = cast(lv, p * vs, wayOf(c, k), at * RAYS + k + 77);
    if (h0 == BACK) { backs = backs + 1; }
    const h = select(h0, u32(0), h0 == BACK);
    if ((h & DIM) == HIT) {
      met = met + 1.;
      leaves = leaves + select(1., 0., isWall(vol[h & (HIT - 1)]));
    }
    // four ways in three words
    const i = k & 3;
    const to = at * WORDS + (k >> 2) * 3 + i;
    if (i == 0) {
      w0 = h;
    } else {
      raysW[to - 1] = w0 | (h << (32 - i * 8));
      w0 = h >> (i * 8);
    }
  }
  if (backs * 3 > RAYS) {
    cellW[at] = SHUT;   // it lies in the rock
    return;
  }
  // the neighbours that no wall hides
  let sees: u32 = 0;
  for (let i: u32 = 0; i < 27; i++) {
    const o = vec3<i32>(i32(i % 3), i32((i / 3) % 3), i32(i / 9)) - 1;
    const q = vec3f(v0 + o * 2) + 1.;
    let open = true;
    for (let k: u32 = 1; k < 4; k++) {
      if (solidAt(lv, vec3i(floor(mix(p, q, f32(k) * 0.25))))) { open = false; }
    }
    if (open) { sees = sees | (u32(1) << i); }
  }
  cellW[at] = 2147483648 | sees | (u32(round(leaves / max(met, 1.) * 15.)) << 27);
}

// the cell whose light lies at i of volume lv
function cellOf(lv: u32, i: u32): vec3<i32> {
  const b = i >> 9;
  const w = vec3i(vec3u(b & 7, bits(b, 3, 2), b >> 5) * 8 + cubePlace(i & 511, 3));
  const lo = vec3i(giAt.lo[lv].xyz) / 2;
  return lo + ((w - lo) & vec3<i32>(63, 31, 63));
}
// the way k of the cell at `at`, as `trace` kept it
function keptAt(at: u32, k: u32): u32 {
  const i = at * WORDS + (k >> 2) * 3 + (k & 3);
  const s = (k & 3) * 8;
  return select((rays[i - min(k & 3, u32(1))] >> (32 - max(s, u32(1)))) | (rays[i] << s), rays[i], s == 0) & 16777215;
}
// ---- One more set of other ways for each cell on the list of the last look (gisee.shade.ts). A frame takes each n-th entry, so the frames of a look
// cost alike. A thread casts one way: a frame has few cells, and a cell in one thread would leave most of the GPU idle for as long as its ways take
// one after another. A group has two cells
let cellIs: workgroup<array<u32, 2>>;
let setIs: workgroup<array<u32, 2>>;
let fromIs: workgroup<array<vec4, 2>>;     // placeOf. w 0: it casts
let skyIs: workgroup<array<vec4, 64>>;     // by way: toward the sky it came to, w 1; nothing 0; w -1: unknown
let ownIs: workgroup<array<vec4, 64>>;     // the same of the way that `trace` kept
function begins(group: u32, lid: u32): void {
  if ((lid & 31) != 0) {
    return;
  }
  const g = lid >> 5;
  const i = group * 2 + g;
  fromIs[g] = vec4(0., 0., 0., 1.);
  if (i >= u32(giAt.dark.w)) {
    return;
  }
  const part = u32(giAt.dark.y);
  const at = seen[i * (part >> 8) + (part & 255)];
  const lv = at >> 17;
  const set = setsOfCell(doneW[at]);
  cellIs[g] = at;
  setIs[g] = set;
  if (set < setsOf(lv)) {
    fromIs[g] = placeOf(lv, cellOf(lv, at & (CELLS - 1)) * 2);
  }
}
// what a way says of the sky
function skyward(h: u32, d: vec3): vec4 {
  const kind = h & DIM;
  return select(select(vec4(0.), vec4(d, 1.), kind == SKY), vec4(0., 0., 0., -1.), kind == DIM);
}
function casts(lid: u32): void {
  const g = lid >> 5;
  const k = lid & 31;
  const from: vec4 = fromIs[g];
  if (from.w != 0.) {
    return;
  }
  const at: u32 = cellIs[g];
  const lv = at >> 17;
  const c = cellOf(lv, at & (CELLS - 1));
  const all = setsOf(lv);
  const set: u32 = setIs[g];
  const d = evenly((k * all + setAt(set, all)) * 27 + dealtTo(c), 864 * all);
  skyIs[lid] = skyward(cast(lv, from.xyz * giAt.lo[lv].w, d, (at * 9 + set + 1) * RAYS + k + 77), d);
  ownIs[lid] = skyward(keptAt(at, k), wayOf(c, k));
}
function learns(lid: u32): void {
  const g = lid >> 5;
  if ((lid & 31) != 0 || fromIs[g].w != 0.) {
    return;
  }
  let sky = vec4(0.);
  let own = vec4(0.);
  let n = 0.;
  let m = 0.;
  for (let k: u32 = 0; k < RAYS; k++) {
    const a: vec4 = skyIs[g * RAYS + k];
    const b: vec4 = ownIs[g * RAYS + k];
    if (a.w >= 0.) {
      sky = sky + a;
      n = n + 1.;
    }
    if (b.w >= 0.) {
      own = own + b;
      m = m + 1.;
    }
  }
  const at: u32 = cellIs[g];
  const set: u32 = setIs[g];
  if (n > 0. && m > 0.) {
    // (what an earlier place left there counts for nothing)
    const was = select(unpackSky(moreW[at]), vec4(0.), set == 0);
    moreW[at] = packSky(learned(was, set, sky / n, own / m));
  }
  doneW[at] = set + 1;
}
@compute([64, 1, 1])
export function finer(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  begins(wid.x, lid);
  workgroupBarrier();
  casts(lid);
  workgroupBarrier();
  learns(lid);
}

// ---- the light. run.a.x: the volume
// the sun at p: the mean of four places of a square of the half side r across n
function sunAt(p: vec3, n: vec3, r: f32): f32 {
  if (u.map.z < 0.5) {
    return 1.;
  }
  const t = normalize(cross(n, select(vec3(0., 1., 0.), vec3(1., 0., 0.), abs(n.y) > 0.9)));
  return sunOver(p, t * r, cross(n, t) * r, vec3(0.));
}
// the mean of four places: p, off it by a and b to both sides, and by c up at two and down at two
function sunOver(p: vec3, a: vec3, b: vec3, c1: vec3): f32 {
  let lit = 0.;
  for (let k: u32 = 0; k < 4; k++) {
    const i = select(-1., 1., (k & 1) != 0);
    const j = select(-1., 1., k > 1);
    const q = p + a * i + b * j + c1 * (i * j);
    const c = u.shadow * vec4(q, 1.);
    const uv = c.xy * vec2(0.5, -0.5) + 0.5;
    const inside = uv.x > 0. && uv.x < 1. && uv.y > 0. && uv.y < 1. && c.z < 1.;
    lit = lit + 0.25 * select(1., textureSampleCompareLevel(shadowMap, shadowSmp, uv, 1, c.z - u.map.y), inside);
  }
  return lit;
}
@compute([4, 4, 4])
export function relight(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const lv = run.a.x;
  // the place in the volume of the storage's brick
  const brick = (((wid.x >> 2) + (wid.y >> 2) * 8 + (wid.z >> 2) * 32 + lv * 256) * 64) + cubeIndex(wid & vec3u(3), 2);
  if (!hasBit(full[brick * 2 + (lid >> 5)], lid & 31)) {
    return;
  }
  const at = brick * 64 + lid;
  const a = vol[at];
  const lo = vec3i(giAt.lo[lv].xyz);
  const w = vec3i(wid * 4 + cubePlace(lid, 2));
  const v = lo + ((w - lo) & vec3<i32>(127, 63, 127));
  const vs = giAt.lo[lv].w;
  const p = (vec3f(v) + 0.5) * vs;
  const alb = albedoOf(a);
  let l = vec3(0.);
  if (isPlane(a)) {
    const n = normalOf(a);
    const q = p + n * (planeOf(a) * vs);
    const c = dot(n, u.sun.xyz);
    if (c > 0.) {
      l = u.sunCol.rgb * (c * sunAt(q + u.sun.xyz * (vs * 0.6), n, vs * 0.35));
    }
    const g = giRead(q + n * (vs * 0.25), n, vec4(giAt.gi.xyz, 0.5), giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giG, giB, giSmp);
    l = alb * (l + giFacing(g, n) * (g.w * u.land.z));
  } else {
    // leaves, or a wall seen from all its sides: half of the light of the sun goes back and half on. The leaves of a voxel shade each other:
    // four places in it say how much of it is lit
    let lit = 1.;
    if (u.map.z > 0.5) {
      if (isWall(a)) {
        lit = sunAt(p + u.sun.xyz * (vs * 0.6), u.sun.xyz, vs * 0.3);
      } else {
        lit = sunOver(p, vec3(vs * 0.27, 0., 0.), vec3(0., vs * 0.27, 0.), vec3(0., 0., vs * 0.27));
      }
    }
    l = u.sunCol.rgb * (0.5 * lit);
    const g = giRead(p, vec3(0.), giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giG, giB, giSmp);
    l = alb * (l + g.j * (2. * g.w * u.land.z));
  }
  lampW[at] = Rgb9e5.pack(l);
}
@compute([64, 1, 1])
export function gather(gid: builtin<"global_invocation_id">): void {
  const at = run.a.x * CELLS + gid.x;
  const st = cells[at];
  if ((st >> 31) == 0) {
    rawW[at] = vec4u(0, 0, 0, 0);
    return;
  }
  const c = cellOf(run.a.x, gid.x);   // (the cell's place gives its ways)
  let sky = vec4(0.);   // the ways to the sky, and how many
  let j = vec3(0.);
  let dr = vec3(0.);
  let dg = vec3(0.);
  let db = vec3(0.);
  let n = f32(RAYS);
  // (wayOf, with one sine and cosine a cell in place of one a way: each way turns the spiral by the same)
  const dealt = dealtTo(c);
  const step = spiralTurn(27.);
  let spin = spiralTurn(f32(dealt) - 27.);
  for (let k: u32 = 0; k < RAYS; k++) {
    spin = turnedBy(spin, step);
    const h = keptAt(at, k);
    if (h == 0) {
      continue;
    }
    if ((h & DIM) == DIM) {
      n = n - 1.;
      continue;
    }
    const way = onSpiral(spin, k * 27 + dealt, 864);
    if ((h & HIT) == 0) {
      sky = sky + vec4(way, 1.);
      continue;
    }
    const e = lamp[h & (HIT - 1)];
    if (e == NEW) {
      n = n - 1.;
      continue;
    }
    const l = Rgb9e5.unpack(e);
    j = j + l;
    dr = dr + way * l.r;
    dg = dg + way * l.g;
    db = db + way * l.b;
  }
  // the ways that nobody knows count as the mean of the others, never as the sky; with most of them unknown the cell says nothing
  if (n < f32(RAYS) * select(0.9, 0.25, run.a.x == 1)) {
    rawW[at] = vec4u(0, 0, 0, 0);
    return;
  }
  // what other ways know of the sky
  let add = unpackSky(mendW[at]);
  if (giAt.dark.z > 0.) {
    add = mix(add, unpackSky(more[at]), giAt.dark.z);
    mendW[at] = packSky(add);
  }
  const seen = skyOf(sky / n, add);
  const all = j / n + u.sky.rgb * seen.w;
  const m = max(all, vec3(0.0000001));
  const red = (dr / n + seen.xyz * u.sky.r) / m.r;
  const green = (dg / n + seen.xyz * u.sky.g) / m.g;
  const blue = (db / n + seen.xyz * u.sky.b) / m.b;
  rawW[at] = vec4u(Rgb9e5.pack(all), pack4x8snorm(vec4(red, n / f32(RAYS))), pack4x8snorm(vec4(green, 0.)), pack4x8snorm(vec4(blue, unorm(st, 27, 4))));
}
@compute([64, 1, 1])
export function spread(gid: builtin<"global_invocation_id">): void {
  const lv = run.a.x;
  const w = vec3<i32>(i32(gid.x & 63), i32(bits(gid.x, 6, 5)), i32(gid.x >> 11));
  const at = cellAt(lv, w);
  // a cell in rock takes the light of the open ones round it with a small weight: it shows only where a read finds no open cell
  const open = (cells[at] >> 31) != 0;
  const st = select(u32(134217727), cells[at], open);
  let j = vec3(0.);
  let dr = vec3(0.);
  let dg = vec3(0.);
  let db = vec3(0.);
  let thin = 0.;
  let s = 0.;
  for (let i: u32 = 0; i < 27; i++) {
    if (!hasBit(st, i)) {
      continue;
    }
    const o = vec3<i32>(i32(i % 3), i32((i / 3) % 3), i32(i / 9)) - 1;
    const r = raw[cellAt(lv, w + o)];
    if (r.y == 0) {
      continue;
    }
    // (a cell farther off says less of this place: its ways fill the gaps between the cell's own)
    const f = exp(-u.land.w * f32(o.x * o.x + o.y * o.y + o.z * o.z)) * unpack4x8snorm(r.y).w;
    const l = Rgb9e5.unpack(r.x) * f;
    j = j + l;
    dr = dr + unpack4x8snorm(r.y).xyz * l.r;
    dg = dg + unpack4x8snorm(r.z).xyz * l.g;
    db = db + unpack4x8snorm(r.w).xyz * l.b;
    thin = thin + f * unpack4x8snorm(r.w).w;
    s = s + f;
  }
  // (a cell of the coarse volume that was looked at and knows no light is dark. One that nobody has looked at has no weight: the rule stands in)
  const have = select(select(0., DARK, lv == 1 && cells[at] != 0), select(0.06, 1., open), s > 0.);
  const m = max(j, vec3(0.0000001));
  // The packed words and back: a float that a word holds goes into its texture as it is, whatever way the driver rounds. A direct store of a way may
  // round another way than pack4x8snorm (an earlier benchmark on an RTX 2080). The light keeps the clamp of Rgb9e5, so no infinity and no NaN gets
  // into the 16-bit floats, and a 16-bit float holds each number of Rgb9e5 exactly
  const light = vec4(Rgb9e5.unpack(Rgb9e5.pack(j * (have / max(s, 0.0001)))), 1.);
  const red = unpack4x8snorm(pack4x8snorm(vec4(dr / m.r, 1.) * have));
  const green = unpack4x8snorm(pack4x8snorm(vec4(dg / m.g, 1.) * have));
  const blue = unpack4x8snorm(pack4x8snorm(vec4(db / m.b, thin / max(s, 0.0001)) * have));
  // a volume has its 64 layers along z, before them the last one again and after them the first (lib-gi.shade.ts placeIn). The coarse one comes after
  const p = vec3<i32>(w.x, w.y, i32(lv) * 66 + 1 + w.z);
  show(p, light, red, green, blue);
  if (w.z == 63) {
    show(vec3<i32>(p.x, p.y, p.z - 64), light, red, green, blue);
  }
  if (w.z == 0) {
    show(vec3<i32>(p.x, p.y, p.z + 64), light, red, green, blue);
  }
}
function show(p: vec3<i32>, light: vec4, red: vec4, green: vec4, blue: vec4): void {
  textureStore(giAW, p, light);
  textureStore(giRW, p, red);
  textureStore(giGW, p, green);
  textureStore(giBW, p, blue);
}
