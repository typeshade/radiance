"use typeshade";

import { bits } from "./bits.shade.ts";
import { bytes2 } from "./packed.shade.ts";

/** A direction as two numbers from -1 to 1: its place on the octahedron |x| + |y| + |z| = 1, whose lower half is folded out over the
 *  corners of the upper one. */
export class Octahedral {
  static encode(n: vec3): vec2 {
    const s = max(abs(n.x) + abs(n.y) + abs(n.z), 0.00001);
    const e = n.xy / s;
    if (n.z >= 0.) {
      return e;
    }
    return vec2((1. - abs(e.y)) * select(-1., 1., e.x >= 0.), (1. - abs(e.x)) * select(-1., 1., e.y >= 0.));
  }
  static decode(e: vec2): vec3 {
    const z = 1. - abs(e.x) - abs(e.y);
    const t = max(-z, 0.);
    const x = e.x + select(t, -t, e.x >= 0.);
    const y = e.y + select(t, -t, e.y >= 0.);
    return normalize(vec3(x, y, z));
  }
  /** Two fields of `count` bits, the first from bit `from` on. All bits 0 is -1 and all bits set is 1, so no field says 0. */
  static unpack(word: u32, from: u32, count: u32): vec3 {
    return Octahedral.decode(vec2(f32(bits(word, from, count)), f32(bits(word, from + count, count))) / (f32((u32(1) << count) - 1) * 0.5) - 1.);
  }
  /** n as those two fields, from bit 0 on */
  static pack(n: vec3, count: u32): u32 {
    const e = Octahedral.encode(n) * 0.5 + 0.5;
    const last = f32((u32(1) << count) - 1);
    return u32(round(e.x * last)) | (u32(round(e.y * last)) << count);
  }
  /** two bytes, the first from bit `from` on: 128 is 0 and 255 is 1 */
  static fromBytes(word: u32, from: u32): vec3 {
    return Octahedral.decode((bytes2(word, from) - 128.) / 127.);
  }
}
