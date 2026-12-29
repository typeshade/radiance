"use typeshade";

// The arithmetic of the plan of the indirect light (giplan.shade.ts): where the volumes and their blocks lie, what touches a block, which
// clusters stand for a model, and when a block is filled again. It declares no binding, so a test runs each function on the CPU.
import { hasBit } from "./math/bits.shade.ts";
import { murmur32 } from "./math/random.shade.ts";
import { Quat } from "./math/quat.shade.ts";

export const BLOCKS: u32 = 256;   // of a volume: 8 x 4 x 8
export const SIDE: f32 = 16.;     // voxels of a block a side
const WRAP: vec3<i32> = vec3i(7, 3, 7);
const SPAN: vec3<i32> = vec3i(8, 4, 8);

// ---- the volumes and their blocks
/** the lowest block of a volume whose middle follows the eye e (in blocks), along one axis of n blocks. had: the volume lies somewhere already */
export function follow(was: i32, had: bool, e: f32, n: f32): i32 {
  if (had && abs(e - (f32(was) + n * 0.5)) <= 0.75) {
    return was;
  }
  return i32(floor(e - n * 0.5 + 0.5));
}
/** the place of the block c in its volume's storage */
export function placeOf(c: vec3<i32>): u32 {
  return u32(c.x & 7) + u32(c.y & 3) * 8 + u32(c.z & 7) * 32;
}
/** the block at a place of the volume whose lowest block is org */
export function blockAt(org: vec3<i32>, place: u32): vec3<i32> {
  const p = vec3i(i32(place & 7), i32((place >> 3) & 3), i32(place >> 5));
  return org + ((p - org) & WRAP);
}
/** whether the block c lies in that volume */
export function isInside(org: vec3<i32>, c: vec3<i32>): bool {
  const d = c - org;
  return d.x >= 0 && d.y >= 0 && d.z >= 0 && d.x < SPAN.x && d.y < SPAN.y && d.z < SPAN.z;
}
/** whether a volume that went from one place to another kept a block */
export function keptAny(was: vec3<i32>, org: vec3<i32>): bool {
  const d = abs(org - was);
  return d.x < SPAN.x && d.y < SPAN.y && d.z < SPAN.z;
}
/** the lowest and the highest block of the volume that something reaches from its lowest corner `at` on, and to its highest. size: metres a block
 *  a side */
export function lowBlock(org: vec3<i32>, at: vec3, size: f32): vec3<i32> {
  return max(vec3i(ceil(at / size)) - 1, org);
}
export function highBlock(org: vec3<i32>, at: vec3, size: f32): vec3<i32> {
  return min(vec3i(floor(at / size)), org + SPAN - 1);
}

// ---- what stands where
/** a plant or a part instance: its place, size and turn */
export class Stand {
  p: vec4;   // xyz place, w size
  q: Quat;
}
/** the part instance (its place and size, its turn) of a plant */
export function partOf(plant: Stand, p: vec4, q: vec4): Stand {
  const at: vec4 = plant.p;
  const turn = Quat.of(plant.q.xyzw);
  return { p: vec4(at.xyz + turn.rotate(p.xyz) * at.w, at.w * p.w), q: turn.times(Quat.of(q)) };
}
/** a ball of the model's frame in the world, a little larger */
export function ballOf(s: Stand, ball: vec4): vec4 {
  const p: vec4 = s.p;
  const turn = Quat.of(s.q.xyzw);
  return vec4(p.xyz + turn.rotate(ball.xyz) * p.w, ball.w * p.w + 0.1);
}
/** whether a ball reaches into the block whose lowest corner is lo */
export function ballMeets(ball: vec4, lo: vec3, size: f32): bool {
  const d = max(max(lo - ball.xyz, ball.xyz - (lo + size)), vec3(0.));
  return dot(d, d) <= ball.w * ball.w;
}
/** a box along the axes of the world: its middle and half sides */
export class Box {
  c: vec3;
  h: vec3;
}
/** the box round a box of the model's frame */
export function boxOf(s: Stand, mid: vec3, half: vec3): Box {
  const p: vec4 = s.p;
  const turn = Quat.of(s.q.xyzw);
  const c = p.xyz + turn.rotate(mid) * p.w;
  const h = (abs(turn.rotate(vec3(half.x, 0., 0.))) + abs(turn.rotate(vec3(0., half.y, 0.))) + abs(turn.rotate(vec3(0., 0., half.z)))) * p.w;
  return { c: c, h: h };
}
/** whether a box touches that block */
export function boxMeets(box: Box, lo: vec3, size: f32): bool {
  const c: vec3 = box.c;
  const h: vec3 = box.h;
  const hi = lo + size;
  return c.x + h.x >= lo.x && c.y + h.y >= lo.y && c.z + h.z >= lo.z && c.x - h.x <= hi.x && c.y - h.y <= hi.y && c.z - h.z <= hi.z;
}
/** whether finer clusters are to take the place of one: it is too coarse, or a voxel where none is drawn, and not the last of its line */
function isStandIn(own: f32, w13: u32, t: f32, mesh: bool): bool {
  return (own > t || (mesh && hasBit(w13, 24))) && !hasBit(w13, 28);
}

// ---- the clusters that stand for a model
/** Whether a cluster is in the cut at the error t. own, up: its error and its parent's. w13: word 13 of its record. finer: the page of its
 *  children is usable. mesh: the renderer draws no voxels. */
export function inCut(own: f32, up: f32, w13: u32, finer: bool, t: f32, mesh: bool): bool {
  if (up <= t && !(mesh && hasBit(w13, 25))) {
    return false;
  }
  return !(isStandIn(own, w13, t, mesh) && finer);
}
/** how much coarser than wanted such a cluster is, by the largest side of its box: 0 not at all. Whole numbers, so that a sum has no order */
export function lackOf(own: f32, w13: u32, half: vec3, t: f32, mesh: bool): u32 {
  if (!isStandIn(own, w13, t, mesh)) {
    return 0;
  }
  const face = max(max(half.x * half.y, half.y * half.z), half.z * half.x);
  return u32(clamp(ceil((own / t - 1.) * face * 256.), 1., 262144.));
}

// ---- what a block holds, as sums of random words: the order of the parts does not count
/** a word for a plant or a part instance where it stands */
export function keyOf(slot: u32, tag: u32, p: vec4, q: vec4): u32 {
  let h = murmur32(slot + 0x9E3779B9);
  h = murmur32(h ^ tag);
  h = murmur32(h ^ bitcast<u32>(p.x));
  h = murmur32((h + 1) ^ bitcast<u32>(p.y));
  h = murmur32((h + 2) ^ bitcast<u32>(p.z));
  h = murmur32((h + 3) ^ bitcast<u32>(p.w));
  h = murmur32((h + 4) ^ bitcast<u32>(q.x));
  h = murmur32((h + 5) ^ bitcast<u32>(q.y));
  h = murmur32((h + 6) ^ bitcast<u32>(q.z));
  return murmur32((h + 7) ^ bitcast<u32>(q.w));
}
/** a word for one cluster of it. id: the page in the scene << 8 | the cluster */
export function clusterKey(key: u32, id: u32, draw: u32): u32 {
  return murmur32(murmur32(key ^ (id * 0x9E3779B1)) + draw);
}
/** what is in a block */
export class Sum {
  who: u32;     // the plants and part instances whose ball reaches it
  blank: u32;   // those of them of whose model no page is here
  what: u32;    // the clusters in it
  lack: u32;    // how much coarser than wanted they are
  count: u32;   // their number
  pale: u32;    // those without a colour yet
}
/** Whether a block that holds `had` is filled again now that `now` is in it. Pages that left do not bring coarser clusters back into it. */
export function isAnew(had: Sum, now: Sum): bool {
  if (now.who != had.who || now.blank < had.blank) {
    return true;
  }
  if (now.what == had.what) {
    return false;
  }
  return !(now.blank > had.blank || now.lack > had.lack || (now.lack == had.lack && now.count < had.count));
}

// ---- the work of a frame, in whole parts of a unit (src/units/gi.ts COST)
export const UNIT: f32 = 30000.;
export const FILL_COST: u32 = 5000;
export const CLUSTER_COST: u32 = 6;
export const TRACE_COST: u32 = 3750;
export function limitOf(room: f32): u32 {
  return u32((room + 0.001) * UNIT + 0.5);
}
