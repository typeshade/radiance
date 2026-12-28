"use typeshade";

// Fractions, places and colours that share a word.
import { bits } from "./bits.shade.ts";

/** a field of `count` bits as a fraction: 0 to 1, all bits set */
export function unorm(word: u32, from: u32, count: u32): f32 {
  return f32(bits(word, from, count)) / f32((u32(1) << count) - 1);
}
/** the two halves of a word, the low one first */
export function shorts2(word: u32): vec2 {
  return vec2(f32(word & 65535), f32(word >> 16));
}
/** the two halves of a word and the low half of the next */
export function shorts3(word: u32, next: u32): vec3 {
  return vec3(f32(word & 65535), f32(word >> 16), f32(next & 65535));
}
/** two bytes, the first from bit `from` on */
export function bytes2(word: u32, from: u32): vec2 {
  return vec2(f32(bits(word, from, 8)), f32(bits(word, from + 8, 8)));
}

/** A colour in the low half of a word: blue in its lowest 5 bits, green in 6, red in 5. */
export class Rgb565 {
  static unpack(word: u32): vec3 {
    return vec3(f32(bits(word, 11, 5)) / 31., f32(bits(word, 5, 6)) / 63., f32(word & 31) / 31.);
  }
  /** c: 0 to 1 */
  static pack(c: vec3): u32 {
    const q = vec3u(round(c * vec3(31., 63., 31.)));
    return (q.x << 11) | (q.y << 5) | q.z;
  }
}

/** A light of any strength in a word: 9 bits a colour, red the lowest, and one exponent of 5 bits (the format rgb9e5ufloat). */
export class Rgb9e5 {
  static pack(light: vec3): u32 {
    const c = clamp(light, vec3(0.), vec3(60000.));
    const m = max(max(c.r, c.g), c.b);
    if (m < 0.0000001) {
      return 0;
    }
    let e = floor(log2(m)) + 1.;
    if (m / exp2(e - 9.) >= 511.5) { e = e + 1.; }
    e = clamp(e, -15., 16.);
    const q = min(floor(c / exp2(e - 9.) + 0.5), vec3(511.));
    return u32(q.r) | (u32(q.g) << 9) | (u32(q.b) << 18) | (u32(e + 15.) << 27);
  }
  static unpack(word: u32): vec3 {
    return vec3(f32(word & 511), f32(bits(word, 9, 9)), f32(bits(word, 18, 9))) * exp2(f32(word >> 27) - 24.);
  }
}
