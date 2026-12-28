"use typeshade";

// Random numbers without a state: each is a function of what it is asked for, so it is the same in every frame and on every device
// that keeps to the order of the operations. Two functions give two different sets of numbers: a picture that was made with one does
// not stay the same with another.
import { uniform } from "typeshade/random";

/** a word that every bit of x moves (one step of PCG, O'Neill 2014) */
export function pcg32(x: u32): u32 {
  let h: u32 = x * 747796405 + 2891336453;
  h = ((h >> ((h >> 28) + 4)) ^ h) * 277803737;
  return (h >> 22) ^ h;
}
/** another one (the last step of MurmurHash3). 0 gives 0 */
export function murmur32(x: u32): u32 {
  let h = x;
  h = h ^ (h >> 16);
  h = h * 0x85EBCA6B;
  h = h ^ (h >> 13);
  h = h * 0xC2B2AE35;
  return h ^ (h >> 16);
}
/** two random words for a key, another pair for each seed */
export function murmurPair(key: u32, seed: u32): vec2u {
  const a = murmur32(key ^ (seed * 0x9E3779B1));
  return vec2u(a, murmur32(a ^ 0x68E31DA4));
}

/** the random number of a whole number: from 0 up to 1, without 1 */
export function randomOf(x: u32): f32 {
  return uniform(pcg32(x));
}
/** the random number of a place in a plane, 0 to 1 (Hoskins, "Hash without Sine") */
export function randomAt(p: vec2): f32 {
  let q = fract(vec3(p.x, p.y, p.x) * 0.1031);
  q = q + dot(q, vec3(q.y, q.z, q.x) + 33.33);
  return fract((q.x + q.y) * q.z);
}
/** the random number of a place in space, 0 to 1 */
export function randomAt3(p: vec3): f32 {
  return randomAt(vec2(p.x + p.z * 37., p.y + p.z * 17.));
}
/** three random numbers of a corner of a grid in space, each -1 to 1 */
export function randomVec3(p: vec3u): vec3 {
  let h = (p.x * 0x8DA6B343) ^ (p.y * 0xD8163841) ^ (p.z * 0xCB1AB31F);
  h = (h ^ (h >> 13)) * 0x85EBCA6B;
  const a = h ^ (h >> 16);
  const b = (a * 0xC2B2AE35) ^ (a >> 15);
  const c = (b * 0x27D4EB2F) ^ (b >> 14);
  return vec3(f32(a & 65535), f32(b & 65535), f32(c & 65535)) / 32767.5 - 1.;
}
