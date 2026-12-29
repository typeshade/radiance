"use typeshade";

// Steam in the picture. No part of it reads an earlier picture.
//   march    a ray for each 2 x 2 pixels, through the box alone and as far as the scene is. Of the light of the scene it says how much is left (a), and what the steam adds (rgb).
//            On water the mirrored way is walked too, without the noise;
//   resolve  the rays of a square of 2 x 2 begin at four places of a step: the mean by 1, 2, 1 has each of the four alike;
//   vs, fs   the scene behind it at full size, the sun's part of it less what the steam keeps from it.
import { Steam, dropPhase, droplets, extinction, outOfBeam, placeOf, rounds, skyThrough, sunSeen, toBody, withinBox } from "./lib-steam.shade.ts";

declare const st: uniform<Steam>;
declare const lin: sampler;
declare const around: sampler;
declare const airR: texture_3d<f32>;
declare const wetR: texture_3d<f32>;
declare const shadeR: texture_3d<f32>;
declare const noiseR: texture_3d<f32>;
declare const sceneR: texture_2d<f32>;                          // rgb: the light of the scene but for the sun's, a: how far it is (m)
declare const sunlitR: texture_2d<f32>;                         // rgb: the sun's part, a: 1 water
declare const steamW: texture_storage_2d<"rgba16float", "write">;
declare const steamR: texture_2d<f32>;

const SKY = vec3(0.75, 0.9, 1.15);
const SUN = vec3(1., 0.93, 0.82);
const MOST = 200;

/** the way of the ray through the place `at` of the picture (pixels), 1 m long */
function wayOf(at: vec2): vec3 {
  const ndc = vec2(at.x / st.right.w * 2. - 1., 1. - at.y / st.up.w * 2.);
  return normalize(st.fwd.xyz + st.right.xyz * ndc.x + st.up.xyz * ndc.y);
}
/** where a ray comes into the box and where it leaves it (m along it) */
function throughBox(from: vec3, way: vec3): vec2 {
  const lo = (st.box.xyz - from) / way;
  const hi = (st.box.xyz + st.box.w * st.cells.xyz - from) / way;
  const a = min(lo, hi);
  const b = max(lo, hi);
  return vec2(max(max(a.x, a.y), max(a.z, 0.)), min(b.x, min(b.y, b.z)));
}
/** how far the body is along a ray, 1000 where it is not met */
function bodyAlong(from: vec3, way: vec3): f32 {
  if (st.bodyA.w <= 0.) {
    return 1000.;
  }
  let t = 0.;
  for (let i = 0; i < 40; i++) {
    const d = toBody(from + way * t, st);
    if (d < 0.01) {
      return t;
    }
    t = t + d;
  }
  return 1000.;
}

/** the place in the noise: what rises is drawn out upward, and no axis of the noise lies along one of the world, where its grid would show */
function leaning(p: vec3): vec3 {
  const q = vec3(p.x, p.y * 0.5, p.z) / st.drop.z;
  return vec3(0.8 * q.x - 0.36 * q.y + 0.48 * q.z, 0.6 * q.x + 0.48 * q.y - 0.64 * q.z, 0.8 * q.y + 0.6 * q.z);
}
/** The noise inside a cell, -1 to 1, carried by the air. Two copies of it go with the velocity of their place, each for a while and half a turn apart, so neither is pulled far. Each starts elsewhere.
 *  The look goes back along the way only: so the noise is drawn out where the air is, and never pressed flat across its way */
function unevenness(p: vec3, v: vec3): f32 {
  const turn = st.wind.w / st.drop.w;
  const a = fract(turn);
  const b = fract(turn + 0.5);
  const wa = 1. - abs(2. * a - 1.);
  const wb = 1. - wa;
  const na = textureSampleLevel(noiseR, around, leaning(p - v * (a * st.drop.w)) + floor(turn) * vec3(0.37, 0.61, 0.23), 0.);
  const nb = textureSampleLevel(noiseR, around, leaning(p - v * (b * st.drop.w)) + floor(turn + 0.5) * vec3(0.37, 0.61, 0.23) + 0.5, 0.);
  const n = wa * (na.w - 0.6 + 0.5 * (na.x - 0.5)) + wb * (nb.w - 0.6 + 0.5 * (nb.x - 0.5));
  return clamp(2.4 * n / sqrt(wa * wa + wb * wb), -1., 1.);
}

/** the light that a droplet at p sends along the ray. shade: the texel of the light there, p3: dropPhase of the three rounds */
function lightAt(p: vec3, shade: vec4, p3: vec3): vec3 {
  const out = outOfBeam(p, st);
  const direct = sunSeen(out) * rounds(shade.x, p3);
  // (light that left the beam in the steam beside it)
  const beside = 0.012 * exp(-abs(out) / 1.4) * exp(-0.3 * shade.x);
  const sky = SKY * (1.6 * skyThrough(p, st) * exp(-0.45 * shade.y) + 0.02);
  const foot = p - st.pool.xzy * vec3(1., 0., 1.);
  const floorLight = vec3(1., 0.9, 0.74) * (1.2 / (16. + dot(foot, foot)));
  return SUN * st.sun.w * (direct + beside) + sky + floorLight * exp(-0.2 * shade.y);
}

/** along a ray from t0 to t1. rgb: what the steam adds, a: what it lets through. fine: with the noise inside a cell */
function walk(from: vec3, way: vec3, t0: f32, t1: f32, step: f32, phase: f32, fine: bool): vec4 {
  const c = dot(way, st.sun.xyz);
  const p3 = vec3(dropPhase(c, 1.), dropPhase(c, 0.5), dropPhase(c, 0.2));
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
    const v = textureSampleLevel(airR, lin, at, 0.).xyz;
    // (the grid moves in steps: the picture shows the time since the last one too)
    const wet = textureSampleLevel(wetR, lin, at - v * (st.tune.w / (st.box.w * st.cells.xyz)), 0.);
    let l = wet.z;
    if (fine) {
      const more = max(1. + st.drop.y * unevenness(p, v), 0.05);
      l = droplets(st.air.x + wet.x * more, st.air.y + wet.y * more);
    }
    l = l * withinBox(p, st);
    if (l > 0.) {
      const pass = exp(-extinction(l, st.drop.x) * clamp(t1 - t + 0.5 * step, 0., step));
      light = light + lightAt(p, shade, p3) * (left * (1. - pass));
      left = left * pass;
    }
    t = t + step;
  }
  return vec4(light, left);
}

/** how much of the light water throws back (Schlick), by the cosine to its normal */
function mirrored(c: f32): f32 {
  return 0.02 + 0.98 * (1. - c) ** 5.;
}

@compute([8, 8, 1])
export function march(gid: builtin<"global_invocation_id">): void {
  const at = vec2i(gid.xy) * 2;
  const way = wayOf(vec2(at) + 0.5);
  const far = min(textureLoad(sceneR, at, 0).w, bodyAlong(st.eye.xyz, way));
  const phase = (f32((gid.x & 1) * 2 + ((gid.x ^ gid.y) & 1)) + 0.5) / 4.;
  const step = st.eye.w * st.box.w;
  const box = throughBox(st.eye.xyz, way);
  let s = vec4(0., 0., 0., 1.);
  if (box.x < min(box.y, far)) {
    s = walk(st.eye.xyz, way, box.x, min(box.y, far), step, phase, true);
  }
  if (textureLoad(sunlitR, at, 0).w > 0.5 && s.w > 0.02) {
    const from = st.eye.xyz + way * far;
    const back = way * vec3(1., -1., 1.);
    const m = walk(from, back, 0., throughBox(from, back).y, step, phase, false);
    s = vec4(s.rgb + s.w * mirrored(back.y) * m.rgb, s.w * m.w);
  }
  textureStore(steamW, gid.xy, s);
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
  const here = textureLoad(sceneR, c * 2, 0).w;
  let sum = vec4(0.);
  let all = 0.;
  for (let i = 0; i < 9; i++) {
    const o = vec2i(i % 3 - 1, i / 3 - 1);
    const q = clamp(c + o, vec2i(0, 0), hi);
    const w = f32((2 - abs(o.x)) * (2 - abs(o.y))) * sameThing(here, textureLoad(sceneR, q * 2, 0).w);
    sum = sum + textureLoad(steamR, q, 0) * w;
    all = all + w;
  }
  textureStore(steamW, gid.xy, sum / all);
}

@vertex
export function vs(i: builtin<"vertex_index">): builtin<"position"> {
  return vec4(f32((i << 1) & 2) * 2. - 1., f32(i & 2) * 2. - 1., 0., 1.);
}
function film(x: vec3): vec3 {
  const c = clamp(x * (2.51 * x + 0.03) / (x * (2.43 * x + 0.59) + 0.14), vec3(0.), vec3(1.));   // (Narkowicz 2015)
  return select(1.055 * c ** vec3(1. / 2.4) - 0.055, c * 12.92, c < vec3(0.0031308));
}
@fragment
export function fs(pos: builtin<"position">): vec4 {
  const at = vec2i(pos.xy);
  const way = wayOf(pos.xy);
  const scene = textureLoad(sceneR, at, 0);
  const p = st.eye.xyz + way * scene.w;
  const inBox = withinBox(p + vec3(0., 0.3, 0.), st);
  const kept = textureSampleLevel(shadeR, lin, placeOf(p, st), 0.).x * inBox;
  let behind = scene.rgb + textureLoad(sunlitR, at, 0).rgb * (0.75 * exp(-kept) + 0.25 * exp(-0.3 * kept));
  const body = bodyAlong(st.eye.xyz, way);
  if (body < scene.w) {
    const q = st.eye.xyz + way * body;
    const e = 0.02;
    const n = normalize(vec3(toBody(q + vec3(e, 0., 0.), st), toBody(q + vec3(0., e, 0.), st), toBody(q + vec3(0., 0., e), st)) - toBody(q, st));
    behind = vec3(0.09, 0.075, 0.065) * (SUN * st.sun.w * sunSeen(outOfBeam(q, st)) * max(dot(n, st.sun.xyz), 0.) * exp(-textureSampleLevel(shadeR, lin, placeOf(q, st), 0.).x) + 0.3 * (0.6 + 0.4 * n.y)) / 3.1416;
  }
  const half = pos.xy * 0.5 - 0.25;
  const lo = vec2i(floor(half));
  const f = half - floor(half);
  const hi = vec2i(textureDimensions(steamR)) - 1;
  const far = min(scene.w, body);
  let steam = vec4(0.);
  let all = 0.;
  for (let i = 0; i < 4; i++) {
    const o = vec2i(i & 1, i >> 1);
    const q = clamp(lo + o, vec2i(0, 0), hi);
    const b = mix(1. - f, f, vec2(o));
    const w = (b.x * b.y + 0.001) * sameThing(far, textureLoad(sceneR, q * 2, 0).w);
    steam = steam + textureLoad(steamR, q, 0) * w;
    all = all + w;
  }
  steam = steam / all;
  const grain = fract(52.9829189 * fract(dot(pos.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
  return vec4(film((behind * steam.w + steam.rgb) * st.fwd.w) + grain / 255., 1.);
}
