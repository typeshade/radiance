"use typeshade";

// What more ways than the kept 32 say of a cell of the indirect light (docs/gi.md, More ways at rest). The 32 ways of a cell are always the same, so
// their error stays at its place in the world. Most of it is in how much of the sky the cell sees, and that is a matter of the place alone: it holds
// under every sun. So a cell looks along some sets of other ways one time, and what they say of the sky beyond the 32 is kept.
// A sky is the sum of the ways that came to it (xyz) and their number (w), as a mean over all ways.
// It declares no binding, so a test runs each function on the CPU.

/** sets of 32 other ways that a cell looks along, by its volume. The ways of a coarse cell differ more */
export function setsOf(lv: u32): u32 {
  return select(u32(4), u32(8), lv == 1);
}
/** which of n sets comes as number s: those that follow each other lie apart */
export function setAt(s: u32, n: u32): u32 {
  return s * 3 % n;
}
export function packSky(s: vec4): vec2u {
  return vec2u(pack2x16snorm(s.xy), pack2x16snorm(s.zw));
}
export function unpackSky(w: vec2u): vec4 {
  return vec4(unpack2x16snorm(w.x), unpack2x16snorm(w.y));
}
/** What is to be added to the sky of the 32 ways, once the set number s (from 0 on) found `found` and they found `own`. was: what the sets before it said */
export function learned(was: vec4, s: u32, found: vec4, own: vec4): vec4 {
  return mix(was, found - own, 1. / f32(s + 2));
}
/** the sky that a cell sees whose own ways found `own` */
export function skyOf(own: vec4, more: vec4): vec4 {
  const share = clamp(own.w + more.w, 0., 1.);
  const way = own.xyz + more.xyz;
  return vec4(way * min(1., share / max(length(way), 0.0000001)), share);
}

// ---- what the plan knows of a block (giplan.shade.ts), in one word: a bit for each layer of cells with a cell of use << 0, how many such cells << 8,
// the sets that they have << 20, and whether they were counted << 31. The kernel `finer` counts them
export const COUNTED: u32 = 2147483648;
export const ONE_SET: u32 = 1048576;
export const ONE_CELL: u32 = 256;
/** in place of the number of a set: the cells are counted */
export const TO_COUNT: u32 = 15;
export function cellsIn(w: u32): u32 {
  return (w >> 8) & 1023;
}
export function setsIn(w: u32): u32 {
  return (w >> 20) & 15;
}
/** what a block of that volume waits for: 2 its count, 1 a set, 0 nothing */
export function waitsFor(w: u32, lv: u32): u32 {
  return select(select(u32(0), u32(1), cellsIn(w) > 0 && setsIn(w) < setsOf(lv)), u32(2), (w & COUNTED) == 0);
}
/** the block i on the list of a frame: its set, and the layers */
export function setEntry(i: u32, w: u32): i32 {
  return i32(i | (select(setsIn(w), TO_COUNT, (w & COUNTED) == 0) << 10) | ((w & 255) << 16));
}
