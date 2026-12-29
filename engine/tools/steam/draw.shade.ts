"use typeshade";

// Steam in the picture. No part of it reads an earlier picture.
//   march    a ray for each 3 x 3 pixels, through the box alone and as far as the scene is. Of the light of the scene it says how much is left (a), and what the steam adds (rgb).
//            On water the mirrored way is walked too, without the noise;
//   resolve  the rays of a square of 2 x 2 rays begin at four places of a step: the mean by 1, 2, 1 has each of the four alike;
//   vs, fs   the scene behind it at full size, the sun's part of it less what the steam keeps from it.
import { Steam, dropPhase, dropsSeen, extinction, manyTurns, outOfBeam, placeOf, rounds, fromAround, sunSeen, throughBox, throughMany, toBody, withinBox } from "../../shaders/lib-steam.shade.ts";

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
declare const deep: storage<array<f32>, "read_write">;          // what `depths` finds: by ray of a grid of 64 x 36

const SUN = vec3(1., 0.93, 0.82);
const MOST = 220;
const RAY: i32 = 3;                                                   // a ray for so many pixels each way (steam.ts has it too)

/** the way of the ray through the place `at` of the picture (pixels), 1 m long */
function wayOf(at: vec2): vec3 {
  const ndc = vec2(at.x / st.right.w * 2. - 1., 1. - at.y / st.up.w * 2.);
  return normalize(st.fwd.xyz + st.right.xyz * ndc.x + st.up.xyz * ndc.y);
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

/** the light that a droplet at p sends along the ray. shade: the texel of the light there, p3: dropPhase of the three rounds */
function lightAt(p: vec3, shade: vec4, p3: vec3): vec3 {
  const out = outOfBeam(p, st);
  const direct = sunSeen(out) * (rounds(shade.x, p3) + st.vent.z * manyTurns(shade.x));
  // (light that left the beam in the steam beside it)
  const beside = 0.012 * exp(-abs(out) / 1.4) * (exp(-0.3 * shade.x) - exp(-1.3 * shade.x));
  // Thick steam hands light on to its neighbours too, about as far as the light goes between two turns that count. So the beam has no edge like a knife's in it
  const near = 0.03 * st.vent.z * exp(-max(out, 0.) / 1.1) * (1. - sunSeen(out)) * (1. - exp(-0.8 * shade.x - 0.8 * shade.y));
  return SUN * st.sun.w * (direct + beside + near) + fromAround(p, st) * mix(exp(-0.45 * shade.y), throughMany(shade.y), st.vent.z);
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
    const l = dropsSeen(p, v, st, fine, wetR, lin, noiseR, around);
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
  const at = min(vec2i(gid.xy) * RAY + RAY / 2, vec2i(textureDimensions(sceneR)) - 1);
  const way = wayOf(vec2(at) + 0.5);
  const far = min(textureLoad(sceneR, at, 0).w, bodyAlong(st.eye.xyz, way));
  const phase = (f32((gid.x & 1) * 2 + ((gid.x ^ gid.y) & 1)) + 0.5) / 4.;
  const step = st.eye.w * st.box.w;
  const box = throughBox(st.eye.xyz, way, st);
  let s = vec4(0., 0., 0., 1.);
  if (box.x < min(box.y, far)) {
    s = walk(st.eye.xyz, way, box.x, min(box.y, far), step, phase, true);
  }
  if (textureLoad(sunlitR, at, 0).w > 0.5 && s.w > 0.02) {
    const from = st.eye.xyz + way * far;
    const back = way * vec3(1., -1., 1.);
    const m = walk(from, back, 0., throughBox(from, back, st).y, step, phase, false);
    s = vec4(s.rgb + s.w * mirrored(back.y) * m.rgb, s.w * m.w);
  }
  textureStore(steamW, gid.xy, s);
}

/** For a check of the settings: the optical depth of the steam before the scene, along 64 x 36 rays spread over the picture. -1: the ray does not cross the box */
@compute([8, 8, 1])
export function depths(gid: builtin<"global_invocation_id">): void {
  if (gid.y >= 36) {
    return;
  }
  const at = (vec2(gid.xy) + 0.5) * vec2(st.right.w, st.up.w) / vec2(64., 36.);
  const way = wayOf(at);
  const far = textureLoad(sceneR, vec2i(at), 0).w;
  const box = throughBox(st.eye.xyz, way, st);
  let d = -1.;
  if (box.x < min(box.y, far)) {
    d = -log(walk(st.eye.xyz, way, box.x, min(box.y, far), 0.5 * st.box.w, 0.5, true).w);
  }
  deep[gid.x + 64 * gid.y] = d;
}

/** near 1 when two distances are of one thing */
function sameThing(a: f32, b: f32): f32 {
  const d = (a - b) / (0.02 * a + 0.05);
  return 1. / (1. + d * d) + 0.0001;
}
/** how far the scene is where the ray q went */
function farOf(q: vec2i): f32 {
  return textureLoad(sceneR, min(q * RAY + RAY / 2, vec2i(textureDimensions(sceneR)) - 1), 0).w;
}
@compute([8, 8, 1])
export function resolve(gid: builtin<"global_invocation_id">): void {
  const c = vec2i(gid.xy);
  const hi = vec2i(textureDimensions(steamR)) - 1;
  const here = farOf(c);
  let sum = vec4(0.);
  let all = 0.;
  for (let i = 0; i < 9; i++) {
    const o = vec2i(i % 3 - 1, i / 3 - 1);
    const q = clamp(c + o, vec2i(0, 0), hi);
    const w = f32((2 - abs(o.x)) * (2 - abs(o.y))) * sameThing(here, farOf(q));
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
  const half = pos.xy / f32(RAY) - 0.5;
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
    const w = (b.x * b.y + 0.001) * sameThing(far, farOf(q));
    steam = steam + textureLoad(steamR, q, 0) * w;
    all = all + w;
  }
  steam = steam / all;
  const grain = fract(52.9829189 * fract(dot(pos.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
  return vec4(film((behind * steam.w + steam.rgb) * st.fwd.w) + grain / 255., 1.);
}
