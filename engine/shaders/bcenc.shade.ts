"use typeshade";

// Load-time block compression (stage B2): one invocation per 4x4 block of one mip level of an image the load put
// together in rgba8 (texprep.shade.ts), written as the blocks of a block-compressed format into a buffer that is
// then copied into the texture. The store keeps its WebP files; only the GPU copy is compressed.
// - bc1: colour without alpha (8 bytes a block, 0.5 B a texel): two 5:6:5 end colours on the colour's main axis
//   (the principal axis of the 16 texels, by power iteration), 2-bit indices to the nearest of the four colours.
// - bc3: colour with alpha (16 bytes): the alpha as a BC4 block (two 8-bit ends, 3-bit indices to the nearest of
//   eight values), then the colour as in bc1.
// - bc7: four unrelated channels (normal x, y, roughness, occlusion) as BC7 mode 6 (16 bytes): two RGBA end points of
//   7 bits and a shared low bit each, 4-bit indices; one line through the 4-D points, its axis the principal one.
// - bc5 / bc5ba: two unrelated channels as BC5 (16 bytes, 1 B a texel): each channel its own BC4 block. bc5 takes the
//   image's red and green (the normal's x and y), bc5ba its blue and alpha (roughness and occlusion), so one rgba8 image
//   of the four planes gives the two BC5 images.
// Texels outside a level smaller than a block repeat the edge.

class Enc {
  p: vec4u;   // x: blocks across, y: blocks down, z: words a row of blocks takes in the buffer, w: first word of the level
}
declare const enc: uniform<Enc>;
declare const src: texture_2d<f32>;
declare const out: storage<array<u32>, "read_write">;

function texel(org: vec2i, k: u32): vec4 {
  const size = vec2i(textureDimensions(src, 0));
  const c = clamp(org + vec2i(i32(k % 4), i32(k / 4)), vec2i(0, 0), size - vec2i(1, 1));
  return textureLoad(src, c, 0);
}

// put the low `n` bits of v at bit `pos` of a 128-bit block (pos + n <= 128)
function putBits(w: vec4u, pos: u32, n: u32, v: u32): vec4u {
  const i = pos >> 5;
  const s = pos & 31;
  let r = w;
  r[i] = r[i] | (v << s);
  if (s + n > 32) {
    r[i + 1] = r[i + 1] | (v >> (32 - s));
  }
  return r;
}

// the main axis of the colours of a block (power iteration on the covariance), and their mean
function axis3(org: vec2i): array<vec3, 2> {
  let mean = vec3(0.);
  for (let k: u32 = 0; k < 16; k++) {
    mean = mean + texel(org, k).rgb;
  }
  mean = mean / 16.;
  let c0 = vec3(0.);
  let c1 = vec3(0.);
  let c2 = vec3(0.);
  let lo: vec3 = vec3(1., 1., 1.);
  let hi: vec3 = vec3(0., 0., 0.);
  for (let k: u32 = 0; k < 16; k++) {
    const t = texel(org, k).rgb;
    const d = t - mean;
    c0 = c0 + d * d.x;
    c1 = c1 + d * d.y;
    c2 = c2 + d * d.z;
    lo = min(lo, t);
    hi = max(hi, t);
  }
  let v = hi - lo;
  for (let j = 0; j < 8; j++) {
    const n = c0 * v.x + c1 * v.y + c2 * v.z;
    const nl: f32 = length(n);
    if (nl < 1e-12) {
      break;
    }
    v = n / nl;
  }
  if (length(v) < 1e-6) {
    v = vec3(0.57735, 0.57735, 0.57735);
  }
  return [mean, normalize(v)];
}

function to565(c: vec3): u32 {
  const q = vec3u(round(clamp(c, vec3(0.), vec3(1.)) * vec3(31., 63., 31.)));
  return (q.x << 11) | (q.y << 5) | q.z;
}
function from565(c: u32): vec3 {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  return vec3(f32((r << 3) | (r >> 2)), f32((g << 2) | (g >> 4)), f32((b << 3) | (b >> 2))) / 255.;
}

// the indices of a block for two 5:6:5 ends (e0 > e1: four colours): x the index bits, y the squared error (in 1/255 steps)
function assign565(org: vec2i, e0: u32, e1: u32): vec2u {
  const p0 = from565(e0);
  const p1 = from565(e1);
  const p2 = (p0 * 2. + p1) / 3.;
  const p3 = (p0 + p1 * 2.) / 3.;
  let bits: u32 = 0;
  let err: f32 = 0.;
  for (let k: u32 = 0; k < 16; k++) {
    const t = texel(org, k).rgb;
    const d0 = dot(t - p0, t - p0);
    const d1 = dot(t - p1, t - p1);
    const d2 = dot(t - p2, t - p2);
    const d3 = dot(t - p3, t - p3);
    let best: u32 = 0;
    let bd = d0;
    if (d1 < bd) {
      best = 1;
      bd = d1;
    }
    if (d2 < bd) {
      best = 2;
      bd = d2;
    }
    if (d3 < bd) {
      best = 3;
      bd = d3;
    }
    bits = bits | (best << (2 * k));
    err = err + bd;
  }
  return vec2u(bits, u32(err * 65025.));
}

// the share of the second end in each of the four colours (index 0: e0, 1: e1, 2: 1/3, 3: 2/3)
const T4: array<f32, 4> = [0., 1., 0.33333333, 0.66666667];

// the colour half of a block: word 0 the two ends, word 1 the indices. The ends start on the main axis (its extremes),
// then twice: the ends that fit the chosen indices best (least squares), kept when the error falls.
function colourBlock(org: vec2i): vec2u {
  const a = axis3(org);
  let tlo: f32 = 1e9;
  let thi: f32 = -1e9;
  for (let k: u32 = 0; k < 16; k++) {
    const t = dot(texel(org, k).rgb - a[0], a[1]);
    tlo = min(tlo, t);
    thi = max(thi, t);
  }
  let e0 = to565(a[0] + a[1] * thi);
  let e1 = to565(a[0] + a[1] * tlo);
  if (e0 < e1) {
    const t = e0;
    e0 = e1;
    e1 = t;
  }
  if (e0 == e1) {
    return vec2u(e0 | (e1 << 16), 0);
  }
  let best = assign565(org, e0, e1);
  for (let it = 0; it < 2; it++) {
    let sa: f32 = 0.;
    let sb: f32 = 0.;
    let sc: f32 = 0.;
    let v0: vec3 = vec3(0., 0., 0.);
    let v1: vec3 = vec3(0., 0., 0.);
    for (let k: u32 = 0; k < 16; k++) {
      const w = T4[(best.x >> (2 * k)) & 3];
      const x = texel(org, k).rgb;
      sa = sa + (1. - w) * (1. - w);
      sb = sb + (1. - w) * w;
      sc = sc + w * w;
      v0 = v0 + x * (1. - w);
      v1 = v1 + x * w;
    }
    const det = sa * sc - sb * sb;
    if (abs(det) < 1e-6) {
      break;
    }
    let f0 = to565((v0 * sc - v1 * sb) / det);
    let f1 = to565((v1 * sa - v0 * sb) / det);
    if (f0 < f1) {
      const t = f0;
      f0 = f1;
      f1 = t;
    }
    if (f0 == f1) {
      break;
    }
    const r = assign565(org, f0, f1);
    if (r.y >= best.y) {
      break;
    }
    best = r;
    e0 = f0;
    e1 = f1;
  }
  return vec2u(e0 | (e1 << 16), best.x);
}

function blockOrigin(gid: vec3u): vec2i {
  return vec2i(i32(gid.x % enc.p.x) * 4, i32(gid.x / enc.p.x) * 4);
}
function wordAt(gid: vec3u, words: u32): u32 {
  return enc.p.w + (gid.x / enc.p.x) * enc.p.z + (gid.x % enc.p.x) * words;
}

@compute([64, 1, 1])
export function bc1(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const c = colourBlock(blockOrigin(gid));
  const at = wordAt(gid, 2);
  out[at] = c.x;
  out[at + 1] = c.y;
}

// one channel of a block as a BC4 block (8 bytes: two 8-bit ends, 3-bit indices to the nearest of eight values): the
// ends start at the channel's extremes; then once, the ends that fit the chosen indices best (least squares), kept
// when the error falls. ch: the channel (0 red .. 3 alpha)
function bc4Indices(org: vec2i, ch: u32, a0: u32, a1: u32): vec4u {
  // x, y: the block's two words, z: the squared error (in 1/255 steps)
  let w = vec4u(a0 | (a1 << 8), 0, 0, 0);
  let err: f32 = 0.;
  if (a0 > a1) {
    for (let k: u32 = 0; k < 16; k++) {
      const t = texel(org, k)[ch] * 255.;
      // the eight values: a0, a1, then (6 a0 + a1) / 7 .. (a0 + 6 a1) / 7
      let best: u32 = 0;
      let bd: f32 = abs(t - f32(a0));
      if (abs(t - f32(a1)) < bd) {
        best = 1;
        bd = abs(t - f32(a1));
      }
      for (let i: u32 = 2; i < 8; i++) {
        const v = (f32(8 - i) * f32(a0) + f32(i - 1) * f32(a1)) / 7.;
        if (abs(t - v) < bd) {
          best = i;
          bd = abs(t - v);
        }
      }
      w = putBits(w, 16 + 3 * k, 3, best);
      err = err + bd * bd;
    }
  } else {
    for (let k: u32 = 0; k < 16; k++) {
      const d = texel(org, k)[ch] * 255. - f32(a0);
      err = err + d * d;
    }
  }
  return vec4u(w.x, w.y, u32(err), 0);
}

// the share of the second end in each of the eight values of a BC4 block with a0 > a1
const T8: array<f32, 8> = [0., 1., 0.14285714, 0.28571429, 0.42857143, 0.57142857, 0.71428571, 0.85714286];

// refine: try the least-squares ends (the planes' BC5); the colour's alpha (bc3) keeps the extremes, so the cut-out at
// 0.5 does not move
function bc4Block(org: vec2i, ch: u32, refine: bool): vec2u {
  let amin: f32 = 1.;
  let amax: f32 = 0.;
  for (let k: u32 = 0; k < 16; k++) {
    const ta = texel(org, k)[ch];
    amin = min(amin, ta);
    amax = max(amax, ta);
  }
  const a0 = u32(round(amax * 255.));
  const a1 = u32(round(amin * 255.));
  let best = bc4Indices(org, ch, a0, a1);
  if (refine && a0 > a1) {
    let sa: f32 = 0.;
    let sb: f32 = 0.;
    let sc: f32 = 0.;
    let v0: f32 = 0.;
    let v1: f32 = 0.;
    for (let k: u32 = 0; k < 16; k++) {
      const bit = 16 + 3 * k;
      let ix: u32 = 0;
      if (bit < 32) {
        ix = best.x >> bit;
        if (bit > 29) {
          ix = ix | (best.y << (32 - bit));
        }
      } else {
        ix = best.y >> (bit - 32);
      }
      const wt = T8[ix & 7];
      const x = texel(org, k)[ch] * 255.;
      sa = sa + (1. - wt) * (1. - wt);
      sb = sb + (1. - wt) * wt;
      sc = sc + wt * wt;
      v0 = v0 + x * (1. - wt);
      v1 = v1 + x * wt;
    }
    const det = sa * sc - sb * sb;
    if (abs(det) > 1e-6) {
      const f0 = u32(clamp(round((v0 * sc - v1 * sb) / det), 0., 255.));
      const f1 = u32(clamp(round((v1 * sa - v0 * sb) / det), 0., 255.));
      if (f0 > f1) {
        const r = bc4Indices(org, ch, f0, f1);
        if (r.z < best.z) {
          best = r;
        }
      }
    }
  }
  return vec2u(best.x, best.y);
}

@compute([64, 1, 1])
export function bc3(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const org = blockOrigin(gid);
  const a = bc4Block(org, 3, false);
  const c = colourBlock(org);
  const at = wordAt(gid, 4);
  out[at] = a.x;
  out[at + 1] = a.y;
  out[at + 2] = c.x;
  out[at + 3] = c.y;
}

// a BC5 block of channels ch and ch + 1: the first channel's BC4 block, then the second's
function bc5Of(gid: vec3u, ch: u32): void {
  const org = blockOrigin(gid);
  const r = bc4Block(org, ch, true);
  const g = bc4Block(org, ch + 1, true);
  const at = wordAt(gid, 4);
  out[at] = r.x;
  out[at + 1] = r.y;
  out[at + 2] = g.x;
  out[at + 3] = g.y;
}

@compute([64, 1, 1])
export function bc5(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  bc5Of(gid, 0);
}

@compute([64, 1, 1])
export function bc5ba(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  bc5Of(gid, 2);
}

const W7: array<f32, 16> = [0., 4., 9., 13., 17., 21., 26., 30., 34., 38., 43., 47., 51., 55., 60., 64.];

// an end point of 7 bits a channel and a shared low bit: the one of the two low bits that is nearer
function quant7(e: vec4): vec4u {
  const v = clamp(e, vec4(0.), vec4(1.)) * 255.;
  const q0 = vec4u(clamp(round(v / 2.), vec4(0.), vec4(127.)));
  const q1 = vec4u(clamp(round((v - 1.) / 2.), vec4(0.), vec4(127.)));
  const r0 = vec4(q0 * 2) - v;
  const r1 = vec4(q1 * 2 + 1) - v;
  if (dot(r1, r1) < dot(r0, r0)) {
    return q1 * 2 + 1;
  }
  return q0 * 2;
}

// the indices of a block for two BC7 end points (8-bit with their low bit): x, y the 4-bit indices (texel k at bit
// 4 (k % 8) of lane k / 8), z the squared error (in 1/255 steps)
function assign7(org: vec2i, e0: vec4u, e1: vec4u): vec4u {
  let idx = vec4u(0, 0, 0, 0);
  let err: f32 = 0.;
  for (let k: u32 = 0; k < 16; k++) {
    const t = texel(org, k) * 255.;
    let best: u32 = 0;
    let bd: f32 = 1e9;
    for (let i: u32 = 0; i < 16; i++) {
      const w = W7[i];
      const p = floor((vec4(e0) * (64. - w) + vec4(e1) * w + 32.) / 64.);
      const d = dot(t - p, t - p);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    idx[k / 8] = idx[k / 8] | (best << (4 * (k % 8)));
    err = err + bd;
  }
  return vec4u(idx.x, idx.y, u32(err), 0);
}

@compute([64, 1, 1])
export function bc7(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const org = blockOrigin(gid);
  let mean = vec4(0.);
  for (let k: u32 = 0; k < 16; k++) {
    mean = mean + texel(org, k);
  }
  mean = mean / 16.;
  let c0 = vec4(0.);
  let c1 = vec4(0.);
  let c2 = vec4(0.);
  let c3 = vec4(0.);
  let lo: vec4 = vec4(1., 1., 1., 1.);
  let hi: vec4 = vec4(0., 0., 0., 0.);
  for (let k: u32 = 0; k < 16; k++) {
    const t = texel(org, k);
    const d = t - mean;
    c0 = c0 + d * d.x;
    c1 = c1 + d * d.y;
    c2 = c2 + d * d.z;
    c3 = c3 + d * d.w;
    lo = min(lo, t);
    hi = max(hi, t);
  }
  let v = hi - lo;
  for (let j = 0; j < 8; j++) {
    const n = c0 * v.x + c1 * v.y + c2 * v.z + c3 * v.w;
    const nl: f32 = length(n);
    if (nl < 1e-12) {
      break;
    }
    v = n / nl;
  }
  if (length(v) < 1e-6) {
    v = vec4(0.5, 0.5, 0.5, 0.5);
  }
  v = normalize(v);
  let tlo: f32 = 1e9;
  let thi: f32 = -1e9;
  for (let k: u32 = 0; k < 16; k++) {
    const t = dot(texel(org, k) - mean, v);
    tlo = min(tlo, t);
    thi = max(thi, t);
  }
  let e0 = quant7(mean + v * tlo);
  let e1 = quant7(mean + v * thi);
  let best = assign7(org, e0, e1);
  // twice: the ends that fit the chosen indices best (least squares), kept when the error falls
  for (let it = 0; it < 2; it++) {
    let sa: f32 = 0.;
    let sb: f32 = 0.;
    let sc: f32 = 0.;
    let v0: vec4 = vec4(0., 0., 0., 0.);
    let v1: vec4 = vec4(0., 0., 0., 0.);
    for (let k: u32 = 0; k < 16; k++) {
      const w = W7[(u32(best[k / 8]) >> (4 * (k % 8))) & 15] / 64.;
      const x = texel(org, k);
      sa = sa + (1. - w) * (1. - w);
      sb = sb + (1. - w) * w;
      sc = sc + w * w;
      v0 = v0 + x * (1. - w);
      v1 = v1 + x * w;
    }
    const det = sa * sc - sb * sb;
    if (abs(det) < 1e-6) {
      break;
    }
    const f0 = quant7((v0 * sc - v1 * sb) / det);
    const f1 = quant7((v1 * sa - v0 * sb) / det);
    const r = assign7(org, f0, f1);
    if (r.z >= best.z) {
      break;
    }
    best = r;
    e0 = f0;
    e1 = f1;
  }
  let idx = vec4u(best.x, best.y, 0, 0);
  // the anchor (texel 0) must have a 0 high bit: else swap the ends and turn every index round
  if ((idx.x & 8) != 0) {
    const t = e0;
    e0 = e1;
    e1 = t;
    idx = vec4u(~idx.x, ~idx.y, 0, 0);
  }
  let w = vec4u(0x40, 0, 0, 0);   // mode 6: bit 6
  w = putBits(w, 7, 7, e0.x >> 1);
  w = putBits(w, 14, 7, e1.x >> 1);
  w = putBits(w, 21, 7, e0.y >> 1);
  w = putBits(w, 28, 7, e1.y >> 1);
  w = putBits(w, 35, 7, e0.z >> 1);
  w = putBits(w, 42, 7, e1.z >> 1);
  w = putBits(w, 49, 7, e0.w >> 1);
  w = putBits(w, 56, 7, e1.w >> 1);
  w = putBits(w, 63, 1, e0.x & 1);
  w = putBits(w, 64, 1, e1.x & 1);
  w = putBits(w, 65, 3, idx.x & 7);
  for (let k: u32 = 1; k < 16; k++) {
    w = putBits(w, 64 + 4 * k, 4, (idx[k / 8] >> (4 * (k % 8))) & 15);
  }
  const at = wordAt(gid, 4);
  out[at] = w.x;
  out[at + 1] = w.y;
  out[at + 2] = w.z;
  out[at + 3] = w.w;
}

// A check of the encoder (measurement only): the texels of one level as the sampler reads them, four 8-bit channels a
// word, row after row (enc.p.x: width, enc.p.y: height, enc.p.w: first word). Run on the block-compressed texture and
// on the rgba8 image it was made from, the two lists give the error the compression made.
@compute([64, 1, 1])
export function texels(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const c = vec2i(i32(gid.x % enc.p.x), i32(gid.x / enc.p.x));
  out[enc.p.w + gid.x] = pack4x8unorm(textureLoad(src, c, 0));
}
