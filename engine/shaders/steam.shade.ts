"use typeshade";

// The picture of the steam (docs/steam.md; units/steam.ts), after the scene and the light in the air are drawn. Its air moves in steamair.shade.ts.
//   march      a ray for each 3 x 3 pixels, through the box of the steam alone and as far as the scene is: what the steam adds (rgb), what it lets through (a);
//   resolve    the rays of a square of 2 x 2 begin at four places of a step: the mean by 1, 2, 1 has each of the four alike;
//   vs, one..  each sample of the picture takes it from the rays that went as far as it lies.
// No part of it reads an earlier picture. The sun comes by the shadow maps of the scene, and the light from around as the air takes it (lib-air.shade.ts).
import { Frame, dithered, hazeFar } from "./lib-common.shade.ts";
import { GiPlace } from "./lib-gi.shade.ts";
import { giAir, skyAir } from "./lib-air.shade.ts";
import { Steam, dropPhase, dropsSeen, extinction, manyTurns, placeOf, rounds, throughBox, throughMany } from "./lib-steam.shade.ts";
import { hasBit } from "./math/bits.shade.ts";

/** the air of the scene between the eye and the steam */
class Haze {
  dust: vec4;    // x: how much light a metre of it takes at the base (1/m), y: how fast it thins with the height (1/m), z: the base (m), w: 1 the fog that the draws put on, 0 the light in the air
  glow: vec4;    // rgb: the share of that light that it scatters and shows
}

declare const frame: uniform<Frame>;
declare const st: uniform<Steam>;                               // (its camera is not filled in but for the size of the picture: `frame` has it)
declare const haze: uniform<Haze>;
declare const lin: sampler;                                     // trilinear, clamped
declare const around: sampler;                                  // trilinear, repeating
declare const airR: texture_3d<f32>;
declare const wetR: texture_3d<f32>;
declare const shadeR: texture_3d<f32>;
declare const noiseR: texture_3d<f32>;
declare const depthMs: texture_depth_multisampled_2d;
declare const depthOne: texture_2d<f32>;
declare const shadowMap: texture_2d_array<f32>;                 // (depths as numbers: one texel says yes or no)
declare const giAt: uniform<GiPlace>;
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giSmp: sampler;
declare const steamW: texture_storage_2d<"rgba16float", "write">;
declare const steamR: texture_2d<f32>;
declare const farW: texture_storage_2d<"r32float", "write">;    // how far the scene is on each ray (m)
declare const farR: texture_2d<f32>;

const MOST = 220;
const RAY: i32 = 3;                                             // a ray for so many pixels each way (units/steam.ts has it too)

/** the way of the picture's place `at` (pixels, without the shift of the filter), a metre long along the view */
function wayOf(at: vec2): vec3 {
  const ndc = vec2(at.x / st.right.w * 2. - 1., 1. - at.y / st.up.w * 2.);
  return frame.camFwd.xyz + frame.camRight.xyz * ndc.x + frame.camUp.xyz * ndc.y;
}
/** the depth along the view of a depth buffer's value (near 0.15 m, far 3000 m) */
function awayOf(d: f32): f32 {
  return 0.15 * 3000. / max(3000. - d * (3000. - 0.15), 0.0001);
}
/** how much of the sun is seen from p, by the texel of the shadow map (as air.shade.ts asks it) */
function sunAt(p: vec3): f32 {
  const far = length(p - frame.eye.xyz) > frame.shadowInfo.x;
  let c = frame.shadow0 * vec4(p, 1.);
  if (far) {
    c = frame.shadow1 * vec4(p, 1.);
  }
  const uv = c.xy * vec2(0.5, -0.5) + 0.5;
  if (uv.x <= 0. || uv.x >= 1. || uv.y <= 0. || uv.y >= 1. || c.z >= 1.) {
    return 1.;
  }
  const seen = textureLoad(shadowMap, vec2i(uv * frame.shadowInfo.w), select(i32(frame.was.w), 1, far), 0).x >= c.z;
  return select(1. - frame.sun.w, 1., seen);
}
/** the light that comes to p from every side but the sun's: the mean over all directions */
function aroundAt(p: vec3, sky: vec3): vec3 {
  if (giAt.gi.x < 0.5) {
    return sky;
  }
  const g = giAir(p, giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giSmp);
  return mix(sky, g.rgb, g.w);
}

/** along a ray of the way `way` (1 m long) from t0 to t1. rgb: what the steam adds, a: what it lets through */
function walk(way: vec3, t0: f32, t1: f32, phase: f32): vec4 {
  const from = frame.eye.xyz;
  const step = st.eye.w * st.box.w;
  const c = dot(way, frame.sun.xyz);
  // (the lights of the engine are over pi)
  const p3 = vec3(dropPhase(c, 1.), dropPhase(c, 0.5), dropPhase(c, 0.2)) * Math.PI;
  const sky = skyAir(frame, 0., giAt.gi.x);
  // the air before the steam: its optical depth in closed form
  const k = haze.dust.y * way.y;
  const kk = select(k, 0.00001, abs(k) < 0.00001);
  const thick = haze.dust.x * exp(-haze.dust.y * (from.y - haze.dust.z)) / kk;
  const fog = hazeFar(way, frame.sun.xyz) * mix(vec3(1.), vec3(0.26, 0.28, 0.18), 0.5 * frame.expo.z);
  let light = vec3(0.);
  let left = 1.;
  let t = t0 + step * phase;
  for (let i = 0; i < MOST; i++) {
    if (t - 0.5 * step >= t1 || left < 0.01) {
      break;
    }
    const p = from + way * t;
    const at = placeOf(p, st);
    const shade = textureSampleLevel(shadeR, lin, at, 0.);
    if (shade.z < 0.004) {
      t = t + 2. * step;
      continue;
    }
    const l = dropsSeen(p, textureSampleLevel(airR, lin, at, 0.).xyz, st, true, wetR, lin, noiseR, around);
    if (l > 0.) {
      const pass = exp(-extinction(l, st.drop.x) * clamp(t1 - t + 0.5 * step, 0., step));
      const all = aroundAt(p, sky);
      const own = frame.sunCol.rgb * (sunAt(p) * (rounds(shade.x, p3) + Math.PI * st.vent.z * manyTurns(shade.x))) + all * mix(exp(-0.45 * shade.y), throughMany(shade.y), st.vent.z);
      const clear = exp(-max(thick * (1. - exp(-kk * t)), 0.));
      light = light + mix(select(all * haze.glow.rgb, fog, haze.dust.w > 0.5), own, clear) * (left * (1. - pass));
      left = left * pass;
    }
    t = t + step;
  }
  return vec4(light, left);
}

function ray(gid: vec3u, d: f32): void {
  const w = wayOf((vec2(gid.xy) + 0.5) * f32(RAY));
  const long = length(w);
  const way = w / long;
  const far = awayOf(d) * long;
  const phase = (f32((gid.x & 1) * 2 + ((gid.x ^ gid.y) & 1)) + 0.5) / 4.;
  const box = throughBox(frame.eye.xyz, way, st);
  let s = vec4(0., 0., 0., 1.);
  if (box.x < min(box.y, far)) {
    s = walk(way, box.x, min(box.y, far), phase);
  }
  textureStore(steamW, gid.xy, s);
  textureStore(farW, gid.xy, vec4(far, 0., 0., 1.));
}
/** the pixel in the middle of a ray's */
function pixelOf(gid: vec3u): vec2i {
  return min(vec2i(gid.xy) * RAY + RAY / 2, vec2i(i32(st.right.w), i32(st.up.w)) - 1);
}
@compute([8, 8, 1])
export function march(gid: builtin<"global_invocation_id">): void {
  ray(gid, textureLoad(depthMs, pixelOf(gid), 0));
}
@compute([8, 8, 1])
export function marchOne(gid: builtin<"global_invocation_id">): void {
  ray(gid, textureLoad(depthOne, pixelOf(gid), 0).x);
}

/** near 1 when two distances are of one thing */
function sameThing(a: f32, b: f32): f32 {
  const d = (a - b) / (0.02 * a + 0.05);
  return 1. / (1. + d * d) + 0.0001;
}
@compute([8, 8, 1])
export function resolve(gid: builtin<"global_invocation_id">): void {
  const c = vec2i(gid.xy);
  const hi = vec2i(textureDimensions(steamR)) - 1;
  const here = textureLoad(farR, min(c, hi), 0).x;
  let sum = vec4(0.);
  let all = 0.;
  for (let i = 0; i < 9; i++) {
    const o = vec2i(i % 3 - 1, i / 3 - 1);
    const q = clamp(c + o, vec2i(0, 0), hi);
    const w = f32((2 - abs(o.x)) * (2 - abs(o.y))) * sameThing(here, textureLoad(farR, q, 0).x);
    sum = sum + textureLoad(steamR, q, 0) * w;
    all = all + w;
  }
  textureStore(steamW, gid.xy, sum / all);
}

@vertex
export function vs(vi: builtin<"vertex_index">): vec4 {
  return vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.);
}
/** the steam before a point of the pixel p with the depth value d. The blend is: this light, and the light that is there times a */
function shown(p: vec2, d: f32): vec4 {
  // (the rays stand still while the filter shifts the picture)
  const at = p - frame.jit.xy * vec2(0.5, -0.5) * vec2(st.right.w, st.up.w);
  const far = awayOf(d) * length(wayOf(at));
  const half = at / f32(RAY) - 0.5;
  const lo = vec2i(floor(half));
  const f = half - floor(half);
  const hi = vec2i(textureDimensions(steamR)) - 1;
  let s = vec4(0.);
  let all = 0.;
  for (let i = 0; i < 4; i++) {
    const o = vec2i(i & 1, i >> 1);
    const q = clamp(lo + o, vec2i(0, 0), hi);
    const b = mix(1. - f, f, vec2(o));
    const w = (b.x * b.y + 0.001) * sameThing(far, textureLoad(farR, q, 0).x);
    s = s + textureLoad(steamR, q, 0) * w;
    all = all + w;
  }
  s = s / all;
  if (s.a > 0.9999) {
    discard;
  }
  return vec4(dithered(s.rgb, p, frame.jit.z), s.a);
}
@fragment
export function one(p: builtin<"position">): vec4 {
  return shown(p.xy, textureLoad(depthOne, vec2i(p.xy), 0).x);
}
// Four samples: the samples of one surface get one value (first). Where a pixel holds two surfaces the samples of the other one get theirs (rest), as in air.shade.ts.
interface Some {
  color: vec4;
  mask: builtin<"sample_mask">;
}
/** the samples of the pixel that lie as deep as d, as bits */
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
@fragment
export function first(p: builtin<"position">): Some {
  const d = textureLoad(depthMs, vec2i(p.xy), 0);
  return { color: shown(p.xy, d), mask: likeOf(vec2i(p.xy), d) };
}
@fragment
export function rest(p: builtin<"position">): Some {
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
  return { color: shown(p.xy, d), mask: 15 ^ m };
}
