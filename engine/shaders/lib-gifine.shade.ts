"use typeshade";

// What more ways than the kept 32 say of a cell of the indirect light (docs/gi.md, Other ways at rest). The 32 ways of a cell are always the same, so
// their error stays at its place in the world. Most of it is in how much of the sky the cell sees, and that is a matter of the place alone: it holds
// under every sun. So a cell looks along some sets of other ways one time, and what they say of the sky beyond the 32 is kept.
// A sky is the sum of the ways that came to it (xyz) and their number (w), as a mean over all ways.
// It declares no binding, so a test runs each function on the CPU.
import { cubeIndex } from "./math/bits.shade.ts";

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

// ---- which cells look along other ways (gisee.shade.ts): those that the picture reads
/** the cell c of volume lv (any whole numbers: it wraps). Block by block, 8 x 8 x 8 cells each */
export function cellAt(lv: u32, c: vec3<i32>): u32 {
  const w = vec3u(u32(c.x & 63), u32(c.y & 31), u32(c.z & 63));
  return (lv * 256 + (w.x >> 3) + (w.y >> 3) * 8 + (w.z >> 3) * 32) * 512 + cubeIndex(w & vec3u(7), 3);
}
/** the word of a cell: the sets that it has << 0, its rank in this look << 8 */
export function setsOfCell(w: u32): u32 {
  return w & 255;
}
export function rankOfCell(w: u32): u32 {
  return w >> 8;
}
export const RANKS: u32 = 32;
/** the share of a sample of the picture that a first set is worth at least */
const LEAST: f32 = 0.125;
/** How much a next set of a cell helps the picture: 0 nothing, then the higher the more, two ranks for twice as much. reads: the samples of the
 *  picture that the light of the cell goes to. sets: those it has. The square of its error falls by 1 / ((k + 1) (k + 2)) with the set after k of them,
 *  and a coarse cell has twice the square of a fine one */
export function rankOf(reads: f32, sets: u32, lv: u32): u32 {
  const k = f32(sets);
  const worth = reads * f32(1 + lv) * 2. / ((k + 1.) * (k + 2.));
  if (sets >= setsOf(lv) || worth < LEAST) {
    return 0;
  }
  return u32(clamp(1. + floor(2. * log2(worth / LEAST)), 1., f32(RANKS - 1)));
}
/** the share of a cell's light that goes to a cell which lies o off (gi.shade.ts spread): about 1 in all over the 27 */
export function shareOf(o: vec3): f32 {
  return exp(-0.8 * dot(o, o)) / 6.85;
}

// ---- where the counts of a look lie in `asked` (giplan.shade.ts), after the lists of the plan
export const LISTED: u32 = 4;     // the cells on the list
export const WANTED: u32 = 5;     // the cells that a next set helps
export const ROOM_AT: u32 = 6;    // as many as the next frames can take
export const RANK_AT: u32 = 7;    // the lowest rank that gets on it
export const SHARE_AT: u32 = 8;   // the share of the cells of that rank, of 65536
export const COUNT_AT: u32 = 9;   // how many cells have each rank
export const NEAR_AT: u32 = 41;   // a bit for each block with a cell that the picture reads in it or next to it
export const ASKED: u32 = 57;
