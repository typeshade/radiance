"use typeshade";

// The texture tiles of the scanned rocks (src/units/tiles.ts, docs/convert.md "The textures of the rocks").
// - join, halve: the two decoded pictures of a tile as the two images of the pool, with two coarser levels:
//   joinedA = colour (gamma encoded), and the normal's z or the occlusion. joinedB = the normal's x and y.
//   bcenc.shade.ts then makes BC3 of the first and BC5 of the second. A block of four numbers on one line (BC7 mode 6) has a mean
//   error of 2.8 degrees in these normals, three lines of their own 0.7.
// - ask: which tiles the picture asks for: a few of the drawn triangles of each cluster, by the same rule as fsRock.
import { Inst, Part } from "./lib-plant.shade.ts";
import { bits, byteOf, hasBit, nthBit } from "./math/bits.shade.ts";
import { shorts2, shorts3 } from "./math/packed.shade.ts";
import { Quat } from "./math/quat.shade.ts";
import { randomOf } from "./math/random.shade.ts";

class Job {
  p: vec4u;   // x: 1 for a tile of the finest level: the normal is a slope in the frame of the surface and blue the occlusion, 0: a normal in the model's space whose length holds the occlusion
}
declare const job: uniform<Job>;
declare const colorIn: texture_2d<f32>;
declare const normalIn: texture_2d<f32>;    // of the colour's size, or half of it
declare const smp: sampler;                 // bilinear
declare const outA: texture_storage_2d<"rgba8unorm", "write">;
declare const outB: texture_storage_2d<"rgba8unorm", "write">;

@compute([8, 8, 1])
export function join(gid: builtin<"global_invocation_id">): void {
  const size: vec2u = textureDimensions(outA);
  if (gid.x >= size.x || gid.y >= size.y) {
    return;
  }
  const n = textureSampleLevel(normalIn, smp, (vec2(gid.xy) + 0.5) / vec2(size), 0.);
  textureStore(outA, gid.xy, vec4(textureLoad(colorIn, gid.xy, 0).rgb, n.z));
  textureStore(outB, gid.xy, vec4(n.xy, 0., 1.));
}

declare const srcA: texture_2d<f32>;
declare const srcB: texture_2d<f32>;

@compute([8, 8, 1])
export function halve(gid: builtin<"global_invocation_id">): void {
  const size: vec2u = textureDimensions(outA);
  if (gid.x >= size.x || gid.y >= size.y) {
    return;
  }
  let light = vec3(0.);
  let v = vec3(0.);
  let long = 0.;
  for (let k: u32 = 0; k < 4; k++) {
    const at = gid.xy * 2 + vec2u(k & 1, k >> 1);
    const a = textureLoad(srcA, at, 0);
    const n = vec3(textureLoad(srcB, at, 0).xy, a.w);
    light = light + a.rgb ** vec3(2.2);
    v = v + n;
    long = long + length(n * 255. - 128.);
  }
  v = v * 0.25;
  if (job.p.x == 0) {
    // the mean way, with the mean length: the length is the occlusion, and normals that disagree do not darken it
    const w = v * 255. - 128.;
    v = (128. + w * (long * 0.25 / max(length(w), 1.))) / 255.;
  }
  textureStore(outA, gid.xy, vec4((light * 0.25) ** vec3(1. / 2.2), v.z));
  textureStore(outB, gid.xy, vec4(v.xy, 0., 1.));
}

class Ask {
  now: mat4;      // world -> clip of the picture
  size: vec4;     // x, y: its pixels, z: a number of the frame, w: factor on the footprint of a texture read (Frame jit.w)
  how: vec4u;     // x: 1 when `tris` names the drawn triangles (clusters.shade.ts trim), 0: every triangle of the clusters in found
}
declare const view: uniform<Ask>;
declare const insts: storage<array<Inst>>;
declare const parts: storage<array<Part>>;
declare const pages: storage<array<u32>>;
declare const pinst: storage<array<vec4>>;
declare const found: storage<array<vec4u>>;
declare const tris: storage<array<u32>>;
declare const work: storage<array<u32>>;
declare const asks: storage<array<atomic<u32>>, "read_write">;   // per tile: the pixels that ask for it, in sixteenths

const LOOKS: u32 = 3;   // triangles of a cluster a frame

function placed(i: u32, vb: u32, p: Part, it: Inst, ip: vec4, iq: Quat): vec4 {
  const w0 = pages[vb + i * 3];
  const local = p.qmin.xyz + shorts3(w0, pages[vb + i * 3 + 1]) * p.qstep.xyz;
  return view.now * vec4(it.p.xyz + it.q.rotate((ip.xyz + iq.rotate(local * ip.w)) * it.p.w), 1.);
}
function uvAt(i: u32, vb: u32, p: Part): vec2 {
  const w = pages[vb + i * 3 + 2];
  return p.uvo.xy + shorts2(w) / 65535. * p.uvo.zw;
}

@compute([64, 1, 1])
export function ask(gid: builtin<"global_invocation_id">): void {
  const trimmed = view.how.x > 0;
  const t = gid.x + select(work[1], 0, trimmed);
  if (t >= select(work[6], work[work.length - 2], trimmed)) {
    return;
  }
  const f = found[select(t, tris[select(u32(0), t, trimmed)], trimmed)];
  const p = parts[f.z];
  const size = p.csz.y;
  const base = (f.y >> 8) * 16384;
  const r = base + 4 + (f.y & 255) * 16;
  const w13 = pages[r + 13];
  if (size < 1. || hasBit(w13, 24) || hasBit(w13, 27)) {
    return;   // no tiles, or voxels or cards
  }
  const nt = bits(w13, 8, 8);
  let mask = vec4u(0, 0, 0, 0);
  let n: u32 = 0;
  for (let k: u32 = 0; k < 4; k++) {
    if (trimmed) {
      const m = tris.length / 9 + 8 * t + k;
      mask[k] = tris[m] | tris[m + 4];
    } else if (nt > k * 32) {
      mask[k] = select((u32(1) << (nt & 31)) - 1, u32(0xFFFFFFFF), nt >= k * 32 + 32);
    }
    n = n + countOneBits(mask[k]);
  }
  if (n == 0) {
    return;
  }
  const it = insts[f.x];
  const tag = f.w >> 8;
  const ip = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4], tag > 0);
  const iq = Quat.of(select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4 + 1], tag > 0));
  const vb = base + pages[r + 11] / 4;
  const seed = t * 2654435761 + u32(view.size.z) * 40503;
  for (let s: u32 = 0; s < LOOKS; s++) {
    let j = min(u32(randomOf(seed + s * 7919) * f32(n)), n - 1);
    let w: u32 = 0;
    while (w < 3 && j >= countOneBits(mask[w])) {
      j = j - countOneBits(mask[w]);
      w = w + 1;
    }
    const ib = pages[r + 12] + (w * 32 + nthBit(mask[w], j)) * 3;
    const i0 = byteOf(pages[base + ib / 4], ib);
    const i1 = byteOf(pages[base + (ib + 1) / 4], ib + 1);
    const i2 = byteOf(pages[base + (ib + 2) / 4], ib + 2);
    const a: vec4 = placed(i0, vb, p, it, ip, iq);
    const b: vec4 = placed(i1, vb, p, it, ip, iq);
    const c: vec4 = placed(i2, vb, p, it, ip, iq);
    if (min(min(a.w, b.w), c.w) < 0.1) {
      continue;
    }
    const half = view.size.xy * 0.5;
    const pa: vec2 = a.xy / a.w * half;
    const e1: vec2 = b.xy / b.w * half - pa;
    const e2: vec2 = c.xy / c.w * half - pa;
    const area: f32 = e1.x * e2.y - e1.y * e2.x;
    if (abs(area) < 0.0001 || (!trimmed && area < 0. && p.info.y == 0)) {
      continue;
    }
    // a place of the triangle by chance, on the picture
    const h1: f32 = sqrt(randomOf(seed + s * 7919 + 1));
    const h2: f32 = randomOf(seed + s * 7919 + 2);
    const u: f32 = h1 * (1. - h2);
    const v: f32 = h1 * h2;
    const at: vec2 = abs(pa + e1 * u + e2 * v);
    if (at.x > half.x || at.y > half.y) {
      continue;
    }
    // the texels of the finest level that a pixel spans (as fsRock has them from the derivatives)
    const ua: vec2 = uvAt(i0, vb, p);
    const t1: vec2 = uvAt(i1, vb, p) - ua;
    const t2: vec2 = uvAt(i2, vb, p) - ua;
    const lx: f32 = length(t1 * e2.y - t2 * e1.y);
    const ly: f32 = length(t2 * e1.x - t1 * e2.x);
    const rho = max(min(lx, ly), max(lx, ly) * 0.125) / abs(area) * size * view.size.w;
    const l = u32(clamp(floor(log2(max(rho, 0.000001))), 0., p.csz.z));
    const N = u32(size) / 512;
    const T = N >> l;
    // (the corners' depths weigh the place on the triangle)
    const ka = (1. - u - v) / a.w;
    const kb = u / b.w;
    const kc = v / c.w;
    const uv = fract(ua + (t1 * kb + t2 * kc) / (ka + kb + kc));
    const xy = min(vec2u(uv * f32(T)), vec2u(T - 1, T - 1));
    atomicAdd(asks[u32(p.csz.x) + (N * N - T * T) * 4 / 3 + xy.y * T + xy.x], u32(min(abs(area) * 0.5, view.size.x * view.size.y) * f32(n) / f32(LOOKS) * 16. + 0.5));
  }
}
