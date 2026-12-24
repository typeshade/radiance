"use typeshade";

// Load-time block compression for a device without the BC formats (src/units/ground.ts): phones have ETC2 and EAC. The same job as bcenc.shade.ts, with the same parameters and the same bytes a block, so a block of one
// takes the place of a block of the other:
// - etc2rgb: colour without alpha (8 bytes a block), in the place of bc1.
// - etc2rgba: colour with alpha (16 bytes: the alpha's EAC block, then the colour as in etc2rgb), in the place of bc3.
// - eac / eacba: two unrelated channels as EAC RG11 (16 bytes: a block each), in the place of bc5 / bc5ba.
// The colour's block tries the two halves side by side and one over the other, each with its own base colour and table
// (with a shared 5-bit base and its difference, else two 4-bit bases), and the plane through the 16 colours. The T and
// H modes are not tried.
// Texels outside a level smaller than a block repeat the edge.

class Enc {
  p: vec4u;   // x: blocks across, y: blocks down, z: words a row of blocks takes in the buffer, w: first word of the level
}
declare const enc: uniform<Enc>;
declare const src: texture_2d<f32>;
declare const out: storage<array<u32>, "read_write">;

// how far a half's colours lie from its base: the small and the large step of each table
const STEPS: array<vec2, 8> = [vec2(2., 8.), vec2(5., 17.), vec2(9., 29.), vec2(13., 42.), vec2(18., 60.), vec2(24., 80.), vec2(33., 106.), vec2(47., 183.)];
// the steps of an EAC block: below the base by these, above it by one less
const EAC: array<vec4, 16> = [
  vec4(3., 6., 9., 15.), vec4(3., 7., 10., 13.), vec4(2., 5., 8., 13.), vec4(2., 4., 6., 13.),
  vec4(3., 6., 8., 12.), vec4(3., 7., 9., 11.), vec4(4., 7., 8., 11.), vec4(3., 5., 8., 11.),
  vec4(2., 6., 8., 10.), vec4(2., 5., 8., 10.), vec4(2., 4., 8., 10.), vec4(2., 5., 7., 10.),
  vec4(3., 4., 7., 10.), vec4(1., 2., 3., 10.), vec4(4., 6., 8., 9.), vec4(3., 5., 7., 9.)];

// the 16 texels of a block, column after column (the order of the formats), 0 to 255
function texelsOf(gid: vec3u): array<vec4, 16> {
  const org = vec2i(i32(gid.x % enc.p.x) * 4, i32(gid.x / enc.p.x) * 4);
  const top = vec2i(textureDimensions(src, 0)) - vec2i(1, 1);
  const O = vec4(0.);
  let px: array<vec4, 16> = [O, O, O, O, O, O, O, O, O, O, O, O, O, O, O, O];
  for (let k: u32 = 0; k < 16; k++) {
    px[k] = textureLoad(src, clamp(org + vec2i(i32(k / 4), i32(k % 4)), vec2i(0, 0), top), 0) * 255.;
  }
  return px;
}

// a word of the format, highest byte first, as the buffer holds it
function turned(w: u32): u32 {
  return (w << 24) | ((w & 0xff00) << 8) | ((w >> 8) & 0xff00) | (w >> 24);
}

// texel n of a half. The halves lie side by side, or (over) one over the other
function placeOf(over: bool, second: u32, n: u32): u32 {
  if (over) {
    return (n / 2) * 4 + (n % 2) + second * 2;
  }
  return n + second * 8;
}

// the texels of a half
function halfOf(px: array<vec4, 16>, over: bool, second: u32): array<vec3, 8> {
  return [px[placeOf(over, second, 0)].rgb, px[placeOf(over, second, 1)].rgb, px[placeOf(over, second, 2)].rgb, px[placeOf(over, second, 3)].rgb,
    px[placeOf(over, second, 4)].rgb, px[placeOf(over, second, 5)].rgb, px[placeOf(over, second, 6)].rgb, px[placeOf(over, second, 7)].rgb];
}
function sum3(v: vec3): f32 {
  return v.x + v.y + v.z;
}

// the best table of a half with a base colour. A step moves the three channels alike, so the error of a step m is
// 3 m m - 2 m s over that of none, s the sum of what the base leaves (the ends of the range are not looked at here).
// x: the table, y: the squared error, z: the mean of the steps
function tableOf(h: array<vec3, 8>, base: vec3): vec3 {
  const s0 = vec4(sum3(h[0] - base), sum3(h[1] - base), sum3(h[2] - base), sum3(h[3] - base));
  const s1 = vec4(sum3(h[4] - base), sum3(h[5] - base), sum3(h[6] - base), sum3(h[7] - base));
  const a0 = abs(s0);
  const a1 = abs(s1);
  let least: f32 = 1e9;
  let best: u32 = 0;
  for (let t: u32 = 0; t < 8; t++) {
    const s = STEPS[t];
    const e = min(s.x * (3. * s.x - 2. * a0), s.y * (3. * s.y - 2. * a0)) + min(s.x * (3. * s.x - 2. * a1), s.y * (3. * s.y - 2. * a1));
    const all4 = dot(e, vec4(1.));
    if (all4 < least) {
      least = all4;
      best = t;
    }
  }
  const s = STEPS[best];
  const cut = vec4(1.5 * (s.x + s.y));
  const m = sign(s0) * mix(vec4(s.x), vec4(s.y), step(cut, a0)) + sign(s1) * mix(vec4(s.x), vec4(s.y), step(cut, a1));
  let own: f32 = 0.;
  for (let n: u32 = 0; n < 8; n++) {
    own = own + dot(h[n] - base, h[n] - base);
  }
  return vec3(f32(best), own + least, dot(m, vec4(0.125)));
}

// the texels' steps with a base and a table: x the table, y the sign of each at bit 16 + place and its size at bit
// place, z the squared error as the block shows it
function stepsOf(h: array<vec3, 8>, over: bool, second: u32, base: vec3, table: u32): vec4u {
  const s = STEPS[table];
  let bits: u32 = 0;
  let err: f32 = 0.;
  for (let n: u32 = 0; n < 8; n++) {
    const d = sum3(h[n] - base);
    let c: u32 = 0;
    let m = s.x;
    if (abs(d) > 1.5 * (s.x + s.y)) {
      c = 1;
      m = s.y;
    }
    if (d < 0.) {
      c = c | 0x10000;
      m = -m;
    }
    const e = h[n] - clamp(base + m, vec3(0.), vec3(255.));
    bits = bits | (c << placeOf(over, second, n));
    err = err + dot(e, e);
  }
  return vec4u(table, bits, u32(err), 0);
}

// a base colour of 5 bits a channel (top 31) or of 4 (top 15), 0 to 255
function wide(q: vec3u, top: u32): vec3 {
  if (top == 31) {
    return vec3((q << vec3u(3)) | (q >> vec3u(2)));
  }
  return vec3(q * 17);
}

// the base colour that fits a half: its mean, then twice the mean of what the chosen steps leave, kept when the error
// falls. x, y, z: the base, w: the table
function fit(h: array<vec3, 8>, top: u32): vec4u {
  const scale = f32(top) / 255.;
  let mean = vec3(0.);
  for (let n: u32 = 0; n < 8; n++) {
    mean = mean + h[n] * 0.125;
  }
  let q = vec3u(round(mean * scale));
  let t = tableOf(h, wide(q, top));
  for (let it = 0; it < 2; it++) {
    const r = vec3u(round(clamp(mean - t.z, vec3(0.), vec3(255.)) * scale));
    const g = tableOf(h, wide(r, top));
    if (g.y >= t.y) {
      break;
    }
    q = r;
    t = g;
  }
  return vec4u(q.x, q.y, q.z, u32(t.x));
}

// the plane through the colours: x, y the block's words, z the squared error
function planeOf(px: array<vec4, 16>): vec4u {
  let mean = vec3(0.);
  let dx = vec3(0.);
  let dy = vec3(0.);
  for (let k: u32 = 0; k < 16; k++) {
    const c = px[k].rgb;
    mean = mean + c / 16.;
    dx = dx + c * (f32(k / 4) - 1.5) / 20.;
    dy = dy + c * (f32(k % 4) - 1.5) / 20.;
  }
  const a = mean - (dx + dy) * 1.5;
  const top = vec3(63., 127., 63.);
  // the colours at the block's corner, 4 texels right of it and 4 below it
  const o = vec3u(round(clamp(a / 255., vec3(0.), vec3(1.)) * top));
  const h = vec3u(round(clamp((a + dx * 4.) / 255., vec3(0.), vec3(1.)) * top));
  const v = vec3u(round(clamp((a + dy * 4.) / 255., vec3(0.), vec3(1.)) * top));
  const fo = vec3(f32((o.x << 2) | (o.x >> 4)), f32((o.y << 1) | (o.y >> 6)), f32((o.z << 2) | (o.z >> 4)));
  const fh = vec3(f32((h.x << 2) | (h.x >> 4)), f32((h.y << 1) | (h.y >> 6)), f32((h.z << 2) | (h.z >> 4)));
  const fv = vec3(f32((v.x << 2) | (v.x >> 4)), f32((v.y << 1) | (v.y >> 6)), f32((v.z << 2) | (v.z >> 4)));
  let err: f32 = 0.;
  for (let k: u32 = 0; k < 16; k++) {
    const c = clamp(floor((f32(k / 4) * (fh - fo) + f32(k % 4) * (fv - fo) + 4. * fo + 2.) / 4.), vec3(0.), vec3(255.));
    const d = px[k].rgb - c;
    err = err + dot(d, d);
  }
  // the mode's sign is a blue base that runs over; red and green must not. Their free bit keeps them in
  let w0 = (o.x << 25) | ((o.y >> 6) << 24) | ((o.y & 63) << 17) | ((o.z >> 5) << 16) | (((o.z >> 3) & 3) << 11) | ((o.z & 7) << 7) | ((h.x >> 1) << 2) | 2 | (h.x & 1);
  const r = ((w0 >> 27) & 15) + (((w0 >> 24) & 7) ^ 4);
  if (r < 4) {
    w0 = w0 | 0x80000000;
  }
  const g = ((w0 >> 19) & 15) + (((w0 >> 16) & 7) ^ 4);
  if (g < 4) {
    w0 = w0 | 0x800000;
  }
  if (((w0 >> 11) & 3) + ((w0 >> 8) & 3) < 4) {
    w0 = w0 | 0x400;
  } else {
    w0 = w0 | 0xe000;
  }
  const w1 = (h.y << 25) | (h.z << 19) | (v.x << 13) | (v.y << 6) | v.z;
  return vec4u(w0, w1, u32(err), 0);
}

// the colour's 8 bytes
function colourOf(px: array<vec4, 16>): vec2u {
  let best = planeOf(px);
  for (let o: u32 = 0; o < 2; o++) {
    const over = o == 1;
    const a = fit(halfOf(px, over, 0), 31);
    const b = fit(halfOf(px, over, 1), 31);
    const d = vec3i(b.xyz) - vec3i(a.xyz);
    const near = clamp(d, vec3i(-4, -4, -4), vec3i(3, 3, 3));
    let q = b;
    if (!all(d == near)) {
      // the second base is out of reach: the nearest that is not, or two bases of 4 bits
      const r = vec3u(vec3i(a.xyz) + near);
      q = vec4u(r.x, r.y, r.z, u32(tableOf(halfOf(px, over, 1), wide(r, 31)).x));
      const c = fit(halfOf(px, over, 0), 15);
      const e = fit(halfOf(px, over, 1), 15);
      const c1 = stepsOf(halfOf(px, over, 0), over, 0, wide(c.xyz, 15), c.w);
      const e1 = stepsOf(halfOf(px, over, 1), over, 1, wide(e.xyz, 15), e.w);
      if (c1.z + e1.z < best.z) {
        best = vec4u((c.x << 28) | (e.x << 24) | (c.y << 20) | (e.y << 16) | (c.z << 12) | (e.z << 8) | (c.w << 5) | (e.w << 2) | o, c1.y | e1.y, c1.z + e1.z, 0);
      }
    }
    const a1 = stepsOf(halfOf(px, over, 0), over, 0, wide(a.xyz, 31), a.w);
    const b1 = stepsOf(halfOf(px, over, 1), over, 1, wide(q.xyz, 31), q.w);
    if (a1.z + b1.z < best.z) {
      const n = vec3u(near) & vec3u(7, 7, 7);
      best = vec4u((a.x << 27) | (n.x << 24) | (a.y << 19) | (n.y << 16) | (a.z << 11) | (n.z << 8) | (a.w << 5) | (q.w << 2) | 2 | o, a1.y | b1.y, a1.z + b1.z, 0);
    }
  }
  return vec2u(turned(best.x), turned(best.y));
}

// how well a table fits four values of a channel, `a` their distances from the middle: the steps lie alike on both sides
function away(a: vec4, u: vec4): vec4 {
  const d = min(min(abs(a - u.x), abs(a - u.y)), min(abs(a - u.z), abs(a - u.w)));
  return d * d;
}
// where the nearest step of a value lies: 0 to 3, by its distance from the middle
function stepAt(a: f32, u: vec4): u32 {
  if (a < (u.y + u.z) * 0.5) {
    if (a < (u.x + u.y) * 0.5) {
      return 0;
    }
    return 1;
  }
  if (a < (u.z + u.w) * 0.5) {
    return 2;
  }
  return 3;
}

// one channel as an EAC block: a base, and steps of a table, times a size. fine: of 11 bits (EAC RG11: a size may be an
// eighth, and the base lies half a step higher), else of 8 bits (the alpha of ETC2 RGBA). A table's steps are -u - 1/2 and
// u - 1/2 (u: EAC - 1/2), so they lie alike round the base less half a size.
function eacOf(px: array<vec4, 16>, ch: u32, fine: bool): vec2u {
  const O = vec4(0.);
  let v: array<vec4, 4> = [O, O, O, O];
  let half: f32 = 0.;
  let scale: f32 = 1.;
  if (fine) {
    half = 0.5;
    scale = 2047. / 2040.;
  }
  let lo: f32 = 1e9;
  let hi: f32 = -1e9;
  for (let k: u32 = 0; k < 4; k++) {
    const w = vec4(px[k * 4][ch], px[k * 4 + 1][ch], px[k * 4 + 2][ch], px[k * 4 + 3][ch]) * scale;
    v[k] = w;
    lo = min(lo, min(min(w.x, w.y), min(w.z, w.w)));
    hi = max(hi, max(max(w.x, w.y), max(w.z, w.w)));
  }
  let base: f32 = 0.;
  let table: u32 = 0;
  let times: f32 = 1.;
  let least: f32 = 1e9;
  for (let t: u32 = 0; t < 16; t++) {
    const most = clamp(round((hi - lo) / (EAC[t].w * 2. - 1.)), 1., 15.);
    for (let j = 0; j < 2; j++) {
      const m = most - f32(j);
      let size = m;
      if (m < 1.) {
        if (!fine) {
          break;
        }
        size = 0.125;
      }
      const u = (EAC[t] - 0.5) * size;
      const b = clamp(round((lo + hi + size) * 0.5 - half), 0., 255.);
      const mid = b + half - size * 0.5;
      const e = dot(away(abs(v[0] - mid), u) + away(abs(v[1] - mid), u) + away(abs(v[2] - mid), u) + away(abs(v[3] - mid), u), vec4(1.));
      if (e < least) {
        least = e;
        base = b;
        table = t;
        times = m;
      }
    }
  }
  let size = times;
  if (times < 1.) {
    size = 0.125;
  }
  const u = (EAC[table] - 0.5) * size;
  // the base that fits the chosen steps best, kept when the error falls
  for (let it = 0; it < 2; it++) {
    const mid = base + half - size * 0.5;
    let left: f32 = 0.;
    for (let k: u32 = 0; k < 16; k++) {
      const d = v[k / 4][k % 4] - mid;
      left = left + d - sign(d) * u[stepAt(abs(d), u)];
    }
    const b = clamp(round(base + left / 16.), 0., 255.);
    const at = b + half - size * 0.5;
    const e = dot(away(abs(v[0] - at), u) + away(abs(v[1] - at), u) + away(abs(v[2] - at), u) + away(abs(v[3] - at), u), vec4(1.));
    if (e >= least) {
      break;
    }
    least = e;
    base = b;
  }
  let w0 = (u32(base) << 24) | (u32(times) << 20) | (table << 16);
  let w1: u32 = 0;
  for (let k: u32 = 0; k < 16; k++) {
    const d = v[k / 4][k % 4] - (base + half - size * 0.5);
    let c = stepAt(abs(d), u);
    if (d >= 0.) {
      c = c + 4;
    }
    if (k < 5) {
      w0 = w0 | (c << (13 - 3 * k));
    } else {
      if (k == 5) {
        w0 = w0 | (c >> 2);
      }
      w1 = w1 | (c << (45 - 3 * k));
    }
  }
  return vec2u(turned(w0), turned(w1));
}

function wordAt(gid: vec3u, words: u32): u32 {
  return enc.p.w + (gid.x / enc.p.x) * enc.p.z + (gid.x % enc.p.x) * words;
}

@compute([64, 1, 1])
export function etc2rgb(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const c = colourOf(texelsOf(gid));
  const at = wordAt(gid, 2);
  out[at] = c.x;
  out[at + 1] = c.y;
}

function alphaColour(px: array<vec4, 16>): vec4u {
  const a = eacOf(px, 3, false);
  const c = colourOf(px);
  return vec4u(a.x, a.y, c.x, c.y);
}
function twoOf(px: array<vec4, 16>, ch: u32): vec4u {
  const r = eacOf(px, ch, true);
  const g = eacOf(px, ch + 1, true);
  return vec4u(r.x, r.y, g.x, g.y);
}
function put(gid: vec3u, w: vec4u): void {
  const at = wordAt(gid, 4);
  out[at] = w.x;
  out[at + 1] = w.y;
  out[at + 2] = w.z;
  out[at + 3] = w.w;
}

@compute([64, 1, 1])
export function etc2rgba(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  put(gid, alphaColour(texelsOf(gid)));
}

@compute([64, 1, 1])
export function eac(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  put(gid, twoOf(texelsOf(gid), 0));
}

@compute([64, 1, 1])
export function eacba(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  put(gid, twoOf(texelsOf(gid), 2));
}

// the check of the encoder, as in bcenc.shade.ts
@compute([64, 1, 1])
export function texels(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= enc.p.x * enc.p.y) {
    return;
  }
  const c = vec2i(i32(gid.x % enc.p.x), i32(gid.x / enc.p.x));
  out[enc.p.w + gid.x] = pack4x8unorm(textureLoad(src, c, 0));
}
