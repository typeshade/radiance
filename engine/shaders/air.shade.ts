"use typeshade";

// The light in the air (docs/air.md): haze, and the sun's beams in it. After the scene is drawn and before the picture chain:
//   deepen    how far off the farthest point in each square of 16 x 16 pixels is: a ray ends there;
//   fill      the coarse volume: along each of its columns the air between the eye and each slice: how much light it lets through, and the light that
//             it has taken from around (the volumes of gi=1, else the sky);
//   march     the sun: a ray through each of 320 x 180 places of the picture asks the shadow maps once in every slice whether the place is lit: a bit;
//   gather    the share of lit bits of 4 x 4 rays in each slice, times what the slice adds, added up from the eye. The rays ask at 16 places of a slice,
//             each once in any 4 x 4 of them, so the pattern is gone from the sum, and no earlier frame takes part;
//   vs, fs..  each sample of the picture takes the light and the loss up to its own depth.
import { Frame, dithered, hazeFar, terrainHeight } from "./lib-common.shade.ts";
import { GiPlace } from "./lib-gi.shade.ts";
import { Air, depthOf, densityAt, giAir, phaseOf, skyAir, sliceOf } from "./lib-air.shade.ts";
import { bits, hasBit } from "./math/bits.shade.ts";
import { randomAt } from "./math/random.shade.ts";

declare const frame: uniform<Frame>;
declare const air: uniform<Air>;
declare const depthMs: texture_depth_multisampled_2d;
declare const depthOne: texture_2d<f32>;
declare const deepW: texture_storage_2d<"r32float", "write">;
declare const deepR: texture_2d<f32>;
declare const shadowMap: texture_2d_array<f32>;                         // (depths as numbers: one texel says yes or no)
declare const coverTex: texture_2d<f32>;
declare const heightTex: texture_2d<f32>;
declare const giAt: uniform<GiPlace>;
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giSmp: sampler;
declare const lin: sampler;                                             // bilinear, clamped
declare const wideW: texture_storage_2d_array<"rgba16float", "write">;  // layer k: up to the end of slice k. rgb: the light from around, a: what is lost (near 0 a half float is fine, near 1 it is coarse)
declare const wideR: texture_2d_array<f32>;
declare const litW: texture_storage_2d<"rg32uint", "write">;            // a bit a slice
declare const litR: texture_2d<u32>;
declare const sunW: texture_storage_2d_array<"rgba16float", "write">;   // layer l: the sun's part up to the slices 3 l, 3 l + 1, 3 l + 2 and 3 l + 3, so one read has both sides of any place
declare const sunR: texture_2d_array<f32>;

// ---- the frame's lens
/** the way of the picture's place ndc, a metre long along the view */
function wayOf(ndc: vec2): vec3 {
  return frame.camFwd.xyz + frame.camRight.xyz * ndc.x + frame.camUp.xyz * ndc.y;
}
/** the depth along the view of a depth buffer's value (near 0.15 m, far 3000 m) */
function awayOf(d: f32): f32 {
  return 0.15 * 3000. / max(3000. - d * (3000. - 0.15), 0.0001);
}
/** whether the sun is seen from the place, by the texel of the shadow map (the cascades as the surfaces take them) */
function sunSees(c0: vec4, c1: vec4, far: bool): bool {
  const c = select(c0, c1, far);
  const uv = c.xy * vec2(0.5, -0.5) + 0.5;
  if (uv.x <= 0. || uv.x >= 1. || uv.y <= 0. || uv.y >= 1. || c.z >= 1.) {
    return true;
  }
  return textureLoad(shadowMap, vec2i(uv * frame.shadowInfo.w), select(i32(frame.was.w), 1, far), 0).x >= c.z;
}

// ---- how far the rays go
@compute([8, 8, 1])
export function deepen(gid: builtin<"global_invocation_id">): void {
  const hi = vec2i(textureDimensions(depthMs)) - 1;
  let d = 0.;
  for (let k: u32 = 0; k < 64; k++) {
    d = max(d, textureLoad(depthMs, min(vec2i(gid.xy * 16 + vec2u((k & 7) * 2 + bits(k, 3, 1), (k >> 3) * 2)), hi), 0));
  }
  textureStore(deepW, gid.xy, vec4(awayOf(d), 0., 0., 1.));
}
@compute([8, 8, 1])
export function deepenOne(gid: builtin<"global_invocation_id">): void {
  const hi = vec2i(textureDimensions(depthOne)) - 1;
  let d = 0.;
  for (let k: u32 = 0; k < 64; k++) {
    d = max(d, textureLoad(depthOne, min(vec2i(gid.xy * 16 + vec2u((k & 7) * 2 + bits(k, 3, 1), (k >> 3) * 2)), hi), 0).x);
  }
  textureStore(deepW, gid.xy, vec4(awayOf(d), 0., 0., 1.));
}

// ---- the air and the light from around
/** past the edge of the map */
function offMap(p: vec3): bool {
  return max(abs(p.x), abs(p.z)) > frame.ground.x * 0.5;
}
/** The light of the air past the edge of the map on the way dir, as aroundAt gives it: nothing stands there that lights it or shades it, so it
 *  is the haze that the sky has at its horizon */
function aroundOff(dir: vec3): vec3 {
  return hazeFar(dir, frame.sun.xyz) / max(air.glow.rgb * air.look.x, vec3(0.01));
}
/** the light from around at p, seen in the direction dir */
function aroundAt(p: vec3, dir: vec3): vec3 {
  if (offMap(p)) {
    return aroundOff(dir);
  }
  let g = vec4(0.);
  if (giAt.gi.x > 0.5) {
    g = giAir(p, giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giSmp);
  }
  if (g.w >= 1.) {
    return g.rgb;
  }
  // (the crowns hide the sky under them, not over them)
  const at = p.xz / frame.ground.x + 0.5;
  const cover = textureSampleLevel(coverTex, lin, at, 0.).r * (1. - smoothstep(6., 22., p.y - terrainHeight(heightTex, p.xz, frame.ground.x)));
  return mix(skyAir(frame, cover, giAt.gi.x), g.rgb, g.w);
}
@compute([8, 8, 1])
export function fill(gid: builtin<"global_invocation_id">): void {
  const uv = (vec2(gid.xy) + 0.5) / air.wide.xy;
  const way = wayOf(uv * vec2(2., -2.) + vec2(-1., 1.));
  const long = length(way);
  let a = vec3(0.);
  let t = 1.;
  const n = u32(air.grid.w);
  let z0 = 0.;
  for (let k: u32 = 0; k < n; k++) {
    const z1 = depthOf(f32(k + 1), air.grid, air.wide);
    const p = frame.eye.xyz + way * (0.5 * (z0 + z1));
    // (a slice far off is thicker than a cloud of the dust: its density is the mean of a few places)
    const deep = (z1 - z0) * long / air.look.w;
    let od = 0.;
    for (let j = 0.5; j < air.look.w; j = j + 1.) {
      od = od + densityAt(frame.eye.xyz + way * mix(z0, z1, j / air.look.w), air, frame.sun.xyz, deep) * deep;
    }
    const t1 = t * exp(-od);
    a = a + aroundAt(p, way / long) * (t - t1);
    textureStore(wideW, gid.xy, k, vec4(a, 1. - t1));
    t = t1;
    z0 = z1;
  }
}

// ---- the sun
@compute([8, 8, 1])
export function march(gid: builtin<"global_invocation_id">): void {
  const at = (vec2(gid.xy) + 0.5) / air.grid.xy;
  const way = wayOf(at * vec2(2., -2.) + vec2(-1., 1.));
  // the farthest point in sight round here: this ray serves the pixels of its neighbours too
  const tiles = vec2i(textureDimensions(deepR));
  const q = vec2i(at * vec2(tiles));
  let end = 0.;
  for (let k = 0; k < 9; k++) {
    end = max(end, textureLoad(deepR, clamp(q + vec2i(k % 3 - 1, k / 3 - 1), vec2i(0, 0), tiles - 1), 0).x);
  }
  const eye = vec4(frame.eye.xyz, 1.);
  const a0 = frame.shadow0 * eye;
  const a1 = frame.shadow1 * eye;
  const w0 = frame.shadow0 * vec4(way, 0.);
  const w1 = frame.shadow1 * vec4(way, 0.);
  const split = frame.shadowInfo.x / length(way);
  // 16 places in a slice, one a ray, all of them in any 4 x 4 rays; another order in every slice
  const e = gid.x ^ gid.y;
  const turn = (f32(((e & 1) << 3) | ((gid.y & 1) << 2) | (e & 2) | ((gid.y & 2) >> 1)) + 0.5) / 16.;
  const n = u32(air.grid.w);
  let bits = vec2u(0, 0);
  for (let k: u32 = 0; k < n; k++) {
    if (depthOf(f32(k), air.grid, air.wide) >= end) {
      break;
    }
    const z = depthOf(f32(k) + fract(turn + f32(k) * 0.61803399), air.grid, air.wide);
    if (!offMap(frame.eye.xyz + way * z) && sunSees(a0 + w0 * z, a1 + w1 * z, z > split)) {
      if (k < 32) {
        bits.x = bits.x | (u32(1) << k);
      } else {
        bits.y = bits.y | (u32(1) << (k - 32));
      }
    }
  }
  textureStore(litW, gid.xy, vec4u(bits, 0, 0));
}
@compute([8, 8, 1])
export function gather(gid: builtin<"global_invocation_id">): void {
  const hi = vec2i(air.grid.xy) - 1;
  const no = vec2u(0, 0);
  let m: array<vec2u, 16> = [no, no, no, no, no, no, no, no, no, no, no, no, no, no, no, no];
  for (let i = 0; i < 16; i++) {
    m[i] = textureLoad(litR, clamp(vec2i(gid.xy) + vec2i((i & 3) - 2, (i >> 2) - 2), vec2i(0, 0), hi), 0).xy;
  }
  // (the middle of the 16 rays is a corner of this one: sunAt)
  const uv = vec2(gid.xy) / air.grid.xy;
  const n = u32(air.grid.w);
  let f = 0.;
  let lost = 0.;
  let four = vec4(0.);
  for (let k: u32 = 0; k < n; k++) {
    let c: u32 = 0;
    for (let i = 0; i < 16; i++) {
      c = c + bits(select(m[i].x, m[i].y, k > 31), k & 31, 1);
    }
    const lost1 = textureSampleLevel(wideR, lin, uv, k, 0.).a;
    f = f + f32(c) / 16. * (lost1 - lost);
    lost = lost1;
    const j = k % 3;
    if (j == 0) {
      four.y = f;
    } else if (j == 1) {
      four.z = f;
    } else {
      four.w = f;
      textureStore(sunW, gid.xy, k / 3, four);
      four.x = f;
    }
  }
}

// ---- the picture
/** what the volume holds up to the slice s: rgb the light from around, a what is lost */
function wideAt(uv: vec2, s: f32): vec4 {
  const k = min(i32(s), i32(air.grid.w) - 1);
  const far = textureSampleLevel(wideR, lin, uv, k, 0.);
  if (k == 0) {
    return far * s;
  }
  return mix(textureSampleLevel(wideR, lin, uv, k - 1, 0.), far, s - f32(k));
}
function sunAt(uv: vec2, s: f32): f32 {
  const l = min(i32(s / 3.), i32(air.grid.w) / 3 - 1);
  const v = textureSampleLevel(sunR, lin, uv + 0.5 / air.grid.xy, l, 0.);
  const f = s - f32(l) * 3.;
  return mix(mix(v.x, v.y, min(f, 1.)), mix(v.z, v.w, max(f - 2., 0.)), clamp(f - 1., 0., 1.));
}
/** the light of the air (rgb) from what it took of the light around and of the sun's, and the share that comes through (a) */
function airOf(way: vec3, around: vec3, sun: f32, through: f32): vec4 {
  const c = dot(normalize(way), frame.sun.xyz);
  return vec4(air.glow.rgb * (around * air.look.x + frame.sunCol.rgb * (sun * phaseOf(c, air.glow.w))), through);
}
/** the air before a point of the pixel p with the depth value d */
function airBefore(p: vec2, d: f32): vec4 {
  // (the volumes stand still while the filter shifts the picture)
  const ndc = p * air.size.zw * vec2(2., -2.) + vec2(-1., 1.) - frame.jit.xy;
  const uv = ndc * vec2(0.5, -0.5) + 0.5;
  const way = wayOf(ndc);
  const z = awayOf(d);
  const s = sliceOf(z, air.grid, air.wide);
  const w = wideAt(uv, s);
  const f = sunAt(uv, s);
  if (z <= air.grid.z) {
    return airOf(way, w.rgb, f, 1. - w.a);
  }
  // past the last slice: the rest of the air in closed form, in the light that the last three slices have in the mean. Where they
  // hold next to no air (a view up, an eye high over the ground) their share is a step or two of the half floats, and a mean over
  // it is noise: the mean over the whole way takes its place. And where the whole way holds none (hundreds of metres up), the open sky and the
  // sun light the air that comes after it
  const was = wideAt(uv, air.grid.w - 3.);
  const all = max(w.a, 0.000001);
  const lost = max(w.a - was.a, 0.000001);
  const own = smoothstep(0.01, 0.04, lost / all);
  const long = length(way);
  const p1 = frame.eye.xyz + way * air.grid.z;
  const k = air.dust.y * way.y;
  const kk = select(k, 0.00001, abs(k) < 0.00001);
  // (a way down where the map has ended goes on to the lowest ground and no deeper: under it the air would thicken without end)
  const rest = select(z - air.grid.z, min(z - air.grid.z, max(p1.y - air.dust.z, 0.) / max(-way.y, 0.00001)), way.y < 0.);
  // where that way is over the map (metres past the last slice): the air before and behind that part is off the map
  const over = overMap(p1, way);
  const goes = clamp(over.x, 0., rest);
  const ends = clamp(over.y, goes, rest);
  const thick = air.dust.x * exp(-air.dust.y * (p1.y - air.dust.z)) / kk * long;
  const t0 = 1. - w.a;
  const t1 = t0 * exp(-max(thick * (1. - exp(max(-kk * goes, -60.))), 0.));
  const t2 = t0 * exp(-max(thick * (1. - exp(max(-kk * ends, -60.))), 0.));
  const t = t0 * exp(-max(thick * (1. - exp(max(-kk * rest, -60.))), 0.));
  // (the last slices may lie off the map while the way comes to it later: they do not know its light, the open sky and the sun do)
  const some = smoothstep(0.00002, 0.0002, w.a) * clamp(-over.x / (0.13 * air.grid.z), 0., 1.);
  const around = mix(mix(skyAir(frame, 0., giAt.gi.x), w.rgb / all, some), max(w.rgb - was.rgb, vec3(0.)) / lost, own * some);
  const sun = mix(mix(1., f / all, some), max(f - sunAt(uv, air.grid.w - 3.), 0.) / lost, own * some);
  return airOf(way, w.rgb + around * (t1 - t2) + aroundOff(way / long) * (t0 - t1 + t2 - t), f + min(sun, 1.) * (t1 - t2), t);
}
/** the part of the line p + way * s that is over the map: s where it begins and where it ends (the end first: none is) */
function overMap(p: vec3, way: vec3): vec2 {
  const half = frame.ground.x * 0.5;
  const by = 1. / select(way.xz, vec2(0.000001), abs(way.xz) < vec2(0.000001));
  const a = (-half - p.xz) * by;
  const b = (half - p.xz) * by;
  return vec2(max(min(a.x, b.x), min(a.y, b.y)), min(max(a.x, b.x), max(a.y, b.y)));
}
/** the same by walking the way of the pixel in many short steps: what the volumes are measured against */
function airWalked(p: vec2, d: f32): vec4 {
  const way = wayOf(p * air.size.zw * vec2(2., -2.) + vec2(-1., 1.) - frame.jit.xy);
  const long = length(way);
  const end = min(awayOf(d), 1000.);
  const eye = vec4(frame.eye.xyz, 1.);
  const a0 = frame.shadow0 * eye;
  const a1 = frame.shadow1 * eye;
  const w0 = frame.shadow0 * vec4(way, 0.);
  const w1 = frame.shadow1 * vec4(way, 0.);
  let around = vec3(0.);
  let sun = 0.;
  let t = 1.;
  // (short steps near the eye: the square of the count, on a line as long)
  const n = air.test.y;
  let z0 = 0.;
  for (let k = 1.; k <= n; k = k + 1.) {
    const z1 = end * (0.3 * k / n + 0.7 * (k / n) * (k / n));
    const z = 0.5 * (z0 + z1);
    const q = frame.eye.xyz + way * z;
    const deep = (z1 - z0) * long;
    const t1 = t * exp(-densityAt(q, air, frame.sun.xyz, deep) * deep);
    around = around + aroundAt(q, way / long) * (t - t1);
    if (!offMap(q) && sunSees(a0 + w0 * z, a1 + w1 * z, z * long > frame.shadowInfo.x)) {
      sun = sun + (t - t1);
    }
    t = t1;
    z0 = z1;
  }
  return airOf(way, around, sun, t);
}
/** a test: the light of the air as two digits of its logarithm (red, green: 16 stops from 2^-14 in 4096 steps), and what is let through (blue).
 *  test.x 2: the depth in hundreds of metres in place of the light */
function codeOf(a: vec4): vec4 {
  const v = clamp((log2(max(dot(a.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.00001)) + 14.) / 16., 0., 0.9999) * 64.;
  return vec4(floor(v) / 63., fract(v), a.a, 0.);
}
function shown(p: vec2, d: f32, walk: bool): vec4 {
  let a = vec4(0.);
  if (walk) {
    a = airWalked(p, d);
  } else {
    a = airBefore(p, d);
  }
  if (air.test.x > 1.5) {
    return codeOf(vec4(vec3(awayOf(d) * 0.01), 1.));
  }
  if (air.test.x > 0.5) {
    return codeOf(a);
  }
  return vec4(dithered(a.rgb, p, frame.jit.z), a.a);
}

@vertex
export function vs(vi: builtin<"vertex_index">): vec4 {
  return vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.);
}
// The blend is: this light and the light that is there times a. One sample a pixel:
@fragment
export function one(p: builtin<"position">): vec4 {
  return shown(p.xy, textureLoad(depthOne, vec2i(p.xy), 0).x, false);
}
@fragment
export function oneWalked(p: builtin<"position">): vec4 {
  return shown(p.xy, textureLoad(depthOne, vec2i(p.xy), 0).x, true);
}
// Four samples: the samples of one surface get one value (first). Where a pixel holds two surfaces the samples of the other one get theirs (rest).
interface Some {
  color: vec4;
  mask: builtin<"sample_mask">;
}
/** the samples of the pixel that lie as deep as the sample k, as bits */
function likeOf(q: vec2i, d: f32): u32 {
  const z = awayOf(d);
  let m: u32 = 0;
  for (let i: u32 = 0; i < 4; i++) {
    if (abs(awayOf(textureLoad(depthMs, q, i)) - z) < 0.03 * z) {
      m = m | (u32(1) << i);
    }
  }
  return m;
}
function firstOf(p: vec4, walk: bool): Some {
  const d = textureLoad(depthMs, vec2i(p.xy), 0);
  return { color: shown(p.xy, d, walk), mask: likeOf(vec2i(p.xy), d) };
}
function restOf(p: vec4, walk: bool): Some {
  const q = vec2i(p.xy);
  const m = likeOf(q, textureLoad(depthMs, q, 0));
  if (m == 15) {
    discard;
  }
  let d = 0.;
  for (let i: u32 = 1; i < 4; i++) {
    if (!hasBit(m, i)) {
      d = textureLoad(depthMs, q, i);
    }
  }
  return { color: shown(p.xy, d, walk), mask: 15 ^ m };
}
@fragment
export function first(p: builtin<"position">): Some {
  return firstOf(p, false);
}
@fragment
export function rest(p: builtin<"position">): Some {
  return restOf(p, false);
}
@fragment
export function firstWalked(p: builtin<"position">): Some {
  return firstOf(p, true);
}
@fragment
export function restWalked(p: builtin<"position">): Some {
  return restOf(p, true);
}

// ---- motes of dust near the eye
interface Mote {
  pos: builtin<"position">;
  at: vec2;                                     // in the mote's disc, -1..1
  light: vec3;
}
interface Mid {
  clip: vec4;                                   // w 0: it is not seen
  light: vec3;
  wide: f32;                                    // its radius as it is drawn (m)
}
/** the mote ii: they drift with the air and each a little of its own way, and one that leaves the box round the eye on one side comes in on the other.
 *  Only one in the sun is seen */
function moteOf(ii: u32): Mid {
  const none: Mid = { clip: vec4(0.), light: vec3(0.), wide: 0. };
  const n = f32(ii);
  const r = vec3(randomAt(vec2(n, 1.7)), randomAt(vec2(n, 5.3)), randomAt(vec2(n, 9.1)));
  const s = randomAt(vec2(n, 13.7));
  const side = air.mote.x;
  const t = air.mote.w;
  const own = 0.12 * vec3(sin(t * (0.2 + 0.3 * r.y) + 6.28 * r.x), sin(t * (0.15 + 0.2 * r.z) + 6.28 * r.y), sin(t * (0.2 + 0.3 * r.x) + 6.28 * r.z));
  const rel = (fract((r * side - air.drift.xyz + own - frame.eye.xyz) / side) - 0.5) * side;
  const z = dot(rel, frame.camFwd.xyz);
  const far = length(rel) / (0.5 * side);
  if (z < 0.4 || far > 1.) {
    return none;
  }
  const p = vec4(frame.eye.xyz + rel, 1.);
  if (!sunSees(frame.shadow0 * p, frame.shadow1 * p, length(rel) > frame.shadowInfo.x)) {
    return none;
  }
  // one that is smaller than a pixel is a pixel wide, and as much fainter
  const pixel = length(frame.camUp.xyz) * 2. * z * air.size.w;
  const size = air.mote.y * (0.5 + s);
  const wide = max(size, 0.75 * pixel);
  // (it turns over, so it glints now and then)
  const glint = 0.35 + 0.65 * (0.5 + 0.5 * sin(t * (0.6 + 1.4 * s) + 40. * r.z)) ** 4.;
  const c = dot(rel, frame.sun.xyz) / max(length(rel), 0.001);
  const k = air.mote.z * phaseOf(c, air.glow.w) * (size / wide) * (size / wide) * glint * smoothstep(0.4, 1.2, z) * (1. - far * far);
  return { clip: frame.viewProj * p, light: air.glow.rgb * frame.sunCol.rgb * k, wide: wide };
}
/** the pixel of its middle */
function pixelOf(m: Mid): vec2i {
  return vec2i(clamp(m.clip.xy / max(m.clip.w, 0.01) * vec2(0.5, -0.5) + 0.5, vec2(0.), vec2(0.9999)) * air.size.xy);
}
/** the corner vi of it, unless the picture has something before it (d: the depth value there) */
function cornerOf(vi: u32, m: Mid, d: f32): Mote {
  if (m.clip.w <= 0. || d < m.clip.z / m.clip.w) {
    return { pos: vec4(0., 0., 2., 1.), at: vec2(0.), light: vec3(0.) };
  }
  const at = vec2(select(-1., 1., vi == 1 || vi == 2 || vi == 4), select(-1., 1., vi == 2 || vi == 4 || vi == 5));
  return { pos: vec4(m.clip.xy + at * m.wide / vec2(length(frame.camRight.xyz), length(frame.camUp.xyz)), m.clip.z, m.clip.w), at: at, light: m.light };
}
@vertex
export function moteMs(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Mote {
  const m = moteOf(ii);
  return cornerOf(vi, m, textureLoad(depthMs, pixelOf(m), 0));
}
@vertex
export function moteOne(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Mote {
  const m = moteOf(ii);
  return cornerOf(vi, m, textureLoad(depthOne, pixelOf(m), 0).x);
}
@fragment
export function mote(m: Mote): vec4 {
  return vec4(m.light * max(1. - dot(m.at, m.at), 0.), 1.);
}
