"use typeshade";

// Noise: random numbers that go smoothly from place to place, or that differ as much as they can from one pixel to the next.
import { randomAt, randomAt3 } from "./random.shade.ts";

/** from 0 to 1 as f does, level at both ends */
export function eased<T extends f32 | vec2 | vec3>(f: T): T {
  return f * f * (3. - 2. * f);
}
/** the same, and with no bend at both ends: the slope of a noise that is made with it has no step */
export function eased5<T extends f32 | vec2 | vec3>(f: T): T {
  return f * f * f * (f * (f * 6. - 15.) + 10.);
}

/** the random numbers of the whole places of a plane, and what lies between them: 0 to 1 */
export function valueNoise(p: vec2): f32 {
  const i = floor(p);
  const u = eased(fract(p));
  const a = randomAt(i);
  const b = randomAt(i + vec2(1., 0.));
  const c = randomAt(i + vec2(0., 1.));
  const d = randomAt(i + vec2(1., 1.));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
/** the same in space */
export function valueNoise3(p: vec3): f32 {
  const i = floor(p);
  const u = eased(p - i);
  const a = mix(mix(randomAt3(i), randomAt3(i + vec3(1., 0., 0.)), u.x), mix(randomAt3(i + vec3(0., 1., 0.)), randomAt3(i + vec3(1., 1., 0.)), u.x), u.y);
  const b = mix(mix(randomAt3(i + vec3(0., 0., 1.)), randomAt3(i + vec3(1., 0., 1.)), u.x), mix(randomAt3(i + vec3(0., 1., 1.)), randomAt3(i + vec3(1., 1., 1.)), u.x), u.y);
  return mix(a, b, u.z);
}

/** A noise in 0..1 whose neighbours differ (interleaved gradient noise, Jimenez 2014). p: the pixel, turn: another noise for each */
export function interleaved(p: vec2, turn: f32): f32 {
  return fract(52.9829189 * fract(dot(p + turn * 5.588238, vec2(0.06711056, 0.00583715))) + turn);
}
/** three of them, one a colour, from one evaluation */
export function interleaved3(p: vec2, turn: f32): vec3 {
  const n = interleaved(p, turn);
  return vec3(n, fract(n + 0.35), fract(n + 0.7));
}
