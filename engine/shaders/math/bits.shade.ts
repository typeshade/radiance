"use typeshade";

// The bits of a word: fields, single bits, bytes, and a place in a small cube as one number.

/** the field of `count` bits (1 to 31) that starts at bit `from` */
export function bits(word: u32, from: u32, count: u32): u32 {
  return (word >> from) & ((u32(1) << count) - 1);
}
/** whether bit `at` is set */
export function hasBit(word: u32, at: u32): bool {
  return ((word >> at) & 1) != 0;
}
/** byte `at` of a row of bytes, the lowest of a word first. word: the one that holds it, number at / 4 */
export function byteOf(word: u32, at: u32): u32 {
  return (word >> ((at % 4) * 8)) & 255;
}
/** four numbers under 256 as the bytes of a word, x the lowest */
export function packBytes(v: vec4u): u32 {
  return v.x | (v.y << 8) | (v.z << 16) | (v.w << 24);
}
/** the bytes of a word, the lowest first */
export function unpackBytes(word: u32): vec4u {
  return vec4u(word & 255, (word >> 8) & 255, (word >> 16) & 255, word >> 24);
}
/** the word with its bytes in the other order */
export function swapBytes(word: u32): u32 {
  return (word << 24) | ((word & 0xff00) << 8) | ((word >> 8) & 0xff00) | (word >> 24);
}

/** the place of the n-th set bit (n from 0) of a word that has more than n */
export function nthBit(word: u32, n: u32): u32 {
  let at: u32 = 0;
  let left = n;
  for (let h: u32 = 16; h > 0; h = h / 2) {
    const c = countOneBits((word >> at) & ((u32(1) << h) - 1));
    if (left >= c) {
      left = left - c;
      at = at + h;
    }
  }
  return at;
}

/** the block of 128 bits with the low `count` bits of `value` set at bit `from` (from + count <= 128). Those bits were 0 */
export function putBits(block: vec4u, from: u32, count: u32, value: u32): vec4u {
  const i = from >> 5;
  const s = from & 31;
  let r = block;
  r[i] = r[i] | (value << s);
  if (s + count > 32) {
    r[i + 1] = r[i + 1] | (value >> (32 - s));
  }
  return r;
}

/** Numbers of `count` bits each (4 to 8) at 8 bits: the highest bits again below them, so 0 stays 0 and the largest becomes 255. */
export function widened(v: vec3u, count: vec3u): vec3u {
  return (v << (8 - count)) | (v >> (count * 2 - 8));
}

/** place `i` of a cube that is 2^n places a side, counted along x, then y, then z */
export function cubePlace(i: u32, n: u32): vec3u {
  const last = (u32(1) << n) - 1;
  return vec3u(i & last, (i >> n) & last, i >> (2 * n));
}
/** the number of the place p in such a cube */
export function cubeIndex(p: vec3u, n: u32): u32 {
  return p.x + (p.y << n) + (p.z << (2 * n));
}
