"use typeshade";

// A cave to see the steam in: dark rock with a hole in its roof, a pool that mirrors it, a few boulders and dust in the beam. A stand-in: it is found once for a camera, by walking
// a distance, and its time is no part of the steam's.
import { SKY, Steam, dropPhase, outOfBeam, skyThrough, sunSeen, toShore } from "../../shaders/lib-steam.shade.ts";

class Tile {
  from: vec4u;   // x, y: the first pixel of this run
}
declare const st: uniform<Steam>;
declare const tile: uniform<Tile>;
declare const around: sampler;
declare const noiseR: texture_3d<f32>;
declare const sceneW: texture_storage_2d<"rgba16float", "write">;
declare const sunlitW: texture_storage_2d<"rgba16float", "write">;

function rough(p: vec3): vec4 {
  return textureSampleLevel(noiseR, around, p, 0.) - 0.5;
}
function rock(p: vec3, at: vec3, size: vec3): f32 {
  const q = (p - at) / size;
  return (length(q) - 1.) * min(size.x, min(size.y, size.z)) * 0.9;
}
/** how far p is from the rock at least (m) */
function toRock(p: vec3): f32 {
  const big = rough(p / 15.3 + 0.2);
  const mid = rough(p.zxy / 5.7);
  const fine = rough(p.yzx / 1.7);
  const bumps = 3.4 * big.x + 1.3 * mid.y + 0.32 * fine.z;
  const room = 18. * (1. - length((p - vec3(0.5, 0., -9.)) / vec3(18.5, 22., 23.))) + bumps;
  const shaft = select(-9., 0.35 * mid.x - outOfBeam(p, st), p.y > 10.);
  const s = toShore(p.xz, st);
  const ground = p.y - mix(-1.4, 0.12, smoothstep(-1.6, 0.35, s)) - 0.16 * max(s, 0.) - 0.9 * big.z - 0.5 * mid.y * smoothstep(-0.8, 1.5, s) - 0.16 * fine.x - 0.5 * max(fine.y, 0.) * (1. - smoothstep(-1.5, 0., s));
  let stones = min(rock(p, vec3(7.2, 0.1, -6.), vec3(1.5, 1.2, 1.2)), rock(p, vec3(-10.6, 0., -6.1), vec3(1.7, 1.5, 1.4)));
  stones = min(stones, min(rock(p, vec3(-9.2, 0.1, -15.), vec3(1.3, 1., 1.3)), rock(p, vec3(2.9, -0.1, -13.9), vec3(1.3, 1., 1.1))));
  stones = min(stones, min(rock(p, vec3(-4.6, -0.2, -7.4), vec3(0.8, 0.55, 0.7)), rock(p, vec3(3.2, -0.3, -8.4), vec3(0.9, 0.6, 0.8))));
  return min(max(room, shaft), min(ground, stones - 0.45 * mid.x - 0.3 * fine.y));
}
/** how far along a ray the rock is */
function along(from: vec3, way: vec3, most: f32, steps: i32): f32 {
  let t = 0.03;
  for (let i = 0; i < steps; i++) {
    const d = toRock(from + way * t);
    if (d < 0.002 * t + 0.002) {
      break;
    }
    t = t + 0.62 * d;
    if (t > most) {
      return most;
    }
  }
  return t;
}
function normalAt(p: vec3, e: f32): vec3 {
  const d = toRock(p);
  return normalize(vec3(toRock(p + vec3(e, 0., 0.)) - d, toRock(p + vec3(0., e, 0.)) - d, toRock(p + vec3(0., 0., e)) - d));
}

const SUN = vec3(1., 0.93, 0.82);
class Lit {
  other: vec3;
  sun: vec3;
}
/** the light of the rock at p, seen along `way` from t metres away */
function shaded(p: vec3, way: vec3, t: f32): Lit {
  const n0 = normalAt(p, 0.03 + 0.004 * t);
  const tiny = rough(p * 2.3).xyz + 0.6 * rough(p * 6.1).xyz;
  const n = normalize(n0 + 0.3 * tiny);
  const s = toShore(p.xz, st);
  const wetness = (1. - smoothstep(0.05, 0.75, p.y)) * (1. - smoothstep(1., 4., s));
  const tone = 0.8 + 0.5 * rough(p / 3.1).x + 0.3 * rough(p * 1.3).w;
  const colour = mix(vec3(0.15, 0.125, 0.1), vec3(0.1, 0.105, 0.11), clamp(0.5 + 2. * rough(p / 7.).y, 0., 1.)) * tone * mix(1., 0.42, wetness);
  const shade = clamp(0.25 + 0.75 * min(toRock(p + n0 * 0.25) / 0.25, toRock(p + n0 * 0.9) / 0.9), 0.08, 1.);
  const hole = normalize(st.hole.xyz - p);
  const fromSky = SKY * (12.566 * 1.7 * skyThrough(p, st) * max(0.25 + 0.75 * dot(n, hole), 0.));
  const foot = vec3(st.pool.x, 0.3, st.pool.y) - p;
  const far = dot(foot, foot);
  const fromFloor = vec3(1., 0.86, 0.66) * (17. / (22. + far) * max(0.35 + 0.65 * dot(n, foot / sqrt(far)), 0.));
  const halfway = normalize(hole - way);
  const gleam = SKY * (0.12 + wetness) * max(dot(n, halfway), 0.) ** mix(10., 50., wetness) * 0.028;
  let sun = vec3(0.);
  const seen = sunSeen(outOfBeam(p, st)) * max(dot(n, st.sun.xyz), 0.);
  if (seen > 0. && p.y < st.hole.y + 2.) {
    sun = SUN * (st.sun.w * seen * smoothstep(0., 1., along(p + n0 * 0.06, st.sun.xyz, 5., 26) / 5.));
  }
  return { other: (colour * (2. * fromSky + 1.6 * fromFloor + 0.09) / 3.1416 + gleam) * shade, sun: colour * sun / 3.1416 };
}
/** what a ray meets, but for water. a: how far */
function seenAlong(from: vec3, way: vec3, steps: i32): vec4 {
  const t = along(from, way, 60., steps);
  const p = from + way * t;
  if (t >= 59. || p.y > st.hole.y + 1.) {
    return vec4(SKY * 1.7 * 2.2, 60.);
  }
  const l = shaded(p, way, t);
  return vec4(l.other + l.sun, t);
}

@compute([8, 8, 1])
export function cave(gid: builtin<"global_invocation_id">): void {
  const px = gid.xy + tile.from.xy;
  const at = vec2(px) + 0.5;
  const way = normalize(st.fwd.xyz + st.right.xyz * (at.x / st.right.w * 2. - 1.) + st.up.xyz * (1. - at.y / st.up.w * 2.));
  const eye = st.eye.xyz;
  let t = along(eye, way, 60., 120);
  let other = vec3(0.);
  let sun = vec3(0.);
  let water = 0.;
  const toWater = select(1000., -eye.y / way.y, way.y < -0.0001);
  if (toWater < t) {
    t = toWater;
    water = 1.;
    const p = eye + way * t;
    const ripple = (rough(vec3(p.x * 0.45, 0.3, p.z * 0.45)).xz + 0.5 * rough(vec3(p.x * 1.4, 0.7, p.z * 1.4)).xz) * 0.022 / (1. + 0.05 * t);
    const n = normalize(vec3(ripple.x, 1., ripple.y));
    let back = reflect(way, n);
    back.y = max(back.y, 0.01);
    const c = max(-dot(way, n), 0.);
    const mirror = 0.02 + 0.98 * (1. - c) ** 5.;
    other = seenAlong(p + vec3(0., 0.02, 0.), normalize(back), 70).rgb * mirror;
    // the bed through the water, which takes red first
    const down = refract(way, n, 0.752);
    const deep = along(p + down * 0.02, down, 12., 60);
    const bed = shaded(p + down * deep, down, t + deep);
    const clear = exp(-vec3(0.42, 0.085, 0.06) * (deep + 1.2)) * (1. - mirror);
    other = other + (bed.other + vec3(0.001, 0.004, 0.0045)) * clear;
    sun = bed.sun * clear;
  } else if (t >= 59. || eye.y + way.y * t > st.hole.y + 1.) {
    other = SKY * 1.7 * 2.2;
    t = 60.;
  } else {
    const l = shaded(eye + way * t, way, t);
    other = l.other;
    sun = l.sun;
  }
  // the dust in the beam
  const c = dot(way, st.sun.xyz);
  const each = min(t, 46.) / 48.;
  const turn = fract(52.9829189 * fract(dot(at, vec2(0.06711056, 0.00583715))));
  let dust = 0.;
  for (let i = 0; i < 48; i++) {
    const p = eye + way * ((f32(i) + turn) * each);
    dust = dust + sunSeen(outOfBeam(p, st)) * (0.7 + 1.2 * rough(p / 6.).x);
  }
  other = other + SUN * (st.sun.w * dust * each * 0.006 * dropPhase(c, 0.75));
  textureStore(sceneW, px, vec4(other, t));
  textureStore(sunlitW, px, vec4(sun, water));
}
