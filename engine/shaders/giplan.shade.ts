"use typeshade";

// The plan of the indirect light on the GPU (docs/gi.md; design record 0113, section 8): which blocks of the two volumes are filled and
// traced in this frame, and with which clusters. It writes the lists that splat, ground, resolve and trace read (gi.shade.ts), and how many
// groups each of them has. src/units/gi-work.ts runs the kernels in this order. The CPU writes `ask` alone.
// - follow: one thread. The volumes follow the eye, and it says which of the next kernels have work.
// - cutCount, cutStart, cutFill: for each shape (a model's own parts, or one library part) and volume the clusters that stand for it, from the
//   usable pages. enclose: the ball round each library part. Only when the pages changed.
// - stand: a block that came in is unknown. reach, reachParts: which plants and part instances reach which blocks, as items of at most CHUNK
//   clusters. mark: what is in each block, as sums. Only when the pages, the plants, a colour or a volume changed.
// - choose: one group. It compares the sums with what each block holds, and takes the first blocks within the work of the frame.
// - list: the clusters of the chosen blocks, as jobs. next: how many groups the lists that were just written need.
import { terrainHeight } from "./lib-common.shade.ts";
import { GiPlace, NIGH } from "./lib-gi.shade.ts";
import { ASKED, COUNT_AT, LISTED, ROOM_AT } from "./lib-gifine.shade.ts";
import { BLOCKS, Box, CLUSTER_COST, FILL_COST, SIDE, Stand, Sum, TRACE_COST, ballMeets, ballOf, blockAt, boxMeets, boxOf, clusterKey, follow as followed, highBlock, inCut, isAnew, isInside, keptAny, keyOf, lackOf, limitOf, lowBlock, partOf, placeOf } from "./lib-giplan.shade.ts";
import { bits, hasBit } from "./math/bits.shade.ts";
import { Quat } from "./math/quat.shade.ts";

class Ask {
  eye: vec4;     // xyz the eye, w metres across the terrain
  room: vec4;    // x, y: the work of this frame when it fills and when it traces; z, w: metres a voxel of the volumes
  ver: vec4u;    // the versions, from 1 on: x the pages, y the plants, z the light (the sun, the sky, the shadows), w the colours of the draws
  num: vec4u;    // x: entries of the tour, y: shapes, z: slots of plants, w: 1 when no voxel is drawn
  at: vec4u;     // where in `table` the tour, the models, the draws and the loose part instances start
  look: vec4u;   // x: the version of the grounds' colours, y: how far off a surface the light is read (cells, the bits of an f32), z: the work of this frame for other ways (the bits of an f32), w: the version of the picture
}
class Inst {
  p: vec4;
  q: Quat;
  m: vec4;       // x model index
}
class Light {
  org: array<vec4<i32>, 2>;   // per volume its lowest block, w 1: it lies somewhere
  mid: array<vec4, 2>;        // the middles of what the textures show
  known: array<vec4u, 4>;     // a bit for each block that was filled
  ver: vec4u;                 // the versions that were seen last
  moved: u32;                 // this frame: what is in the blocks is summed again
  jump: u32;                  // the coarse volume kept no block
  shown: u32;
  blind: u32;
  stale: vec2u;
  guessed: u32;
  last: u32;                  // 1 when the last heavy frame traced
  wait: u32;
  todo: u32;
  haste: u32;
  step: u32;
  // what this frame does, and what is left (the CPU reads these)
  fills: u32;
  traces: u32;
  first: u32;
  steps: u32;
  work: u32;
  rounds: u32;
  unseen: u32;
  clears: u32;
  left: vec2u;
  items: u32;                 // the entries of `items`
  sets: u32;                  // this frame: the cells that took a set of other ways
  all: vec4u;                 // since the start: x blocks filled, y blocks traced, w clusters that found no room among the jobs. z: the jobs of the last frame that had some
  fine: vec4u;                // the other ways (lib-gifine.shade.ts): x the looks of this view, y where the frames stand (finer), z steps until the light has them all, w: bit 0 something is left, bit 1 this frame took such a step, bit 2 this view may look again, bit 3 this frame looked
  seek: vec4u;                // x: the frames that this view gave to other ways, y: how many share the list, z: cells of it that they take, w: the version of the picture
  gone: vec4u;                // the sets that cells took, x: in this view, y: since its last look
}
class Block {
  at: vec4<i32>;   // which block it is, w 1: there is one
  had: Sum;        // what it was filled with
  look: u32;       // the versions of the colours then: the grounds', the draws'
  paint: u32;
  marks: u32;      // the bits below
  spare: u32;
}
class Shape {
  ball: vec4;                      // round its clusters in its frame; w below zero: nothing is known of it
  lo: vec4;                        // a library part: the corners of its clusters, those of now and of before. w: how much too coarse the best of them were
  hi: vec4;
  count: array<atomic<u32>, 2>;    // per volume: the clusters while they are counted
  put: array<atomic<u32>, 2>;      // where the next one goes
  start: vec2u;
  n: vec2u;
  here: atomic<u32>;               // 1 while they are counted: a page of its model is here
  any: u32;
  model: u32;
  lib: u32;
}
// the same record where nothing counts in it
class Form {
  ball: vec4;
  lo: vec4;
  hi: vec4;
  count: vec2u;
  put: vec2u;
  start: vec2u;
  n: vec2u;
  here: u32;
  any: u32;
  model: u32;
  lib: u32;
}

declare const ask: uniform<Ask>;
declare const light: storage<Light>;
declare const lightW: storage<Light, "read_write">;
declare const table: storage<array<u32>>;      // fixed while the scene is open. The tour: (model, page in the scene, first draw, first page of its asset) for each page of each model. Per scene model: its clustered model + 1. Per clustered model: its first loose part instance, their number. Per draw: its shape + 1. The loose part instances (no aggregate stands for them): (part instance, shape)
declare const slots: storage<array<u32>>;      // per page in the scene: its slot + 1 when it is usable, or 0
declare const pages: storage<array<u32>>;
declare const cbox: storage<array<vec4>>;
declare const insts: storage<array<Inst>>;
declare const pinst: storage<array<vec4>>;
declare const mats: storage<array<vec4>>;      // per draw: the mean colour, w 0: not known
declare const shapes: storage<array<Shape>, "read_write">;
declare const forms: storage<array<Form>>;
declare const formsW: storage<array<Form>, "read_write">;
declare const cuts: storage<array<vec4u>>;     // the ball round each shape, SHAPES of them. Then the clusters of the cuts: page slot << 8 | cluster, draw, page in the scene << 8 | cluster, how much too coarse it is
declare const cutsW: storage<array<vec4u>, "read_write">;
declare const items: storage<array<u32>>;      // what stands in a volume, three words each: plant << 12 | shape; (part instance + 1) << 1 | volume; first of `cuts` << 6 | how many
declare const itemsW: storage<array<u32>, "read_write">;   // after ITEMS of them the plants with loose part instances, two words each: plant; first loose one << 7 | how many
declare const sums: storage<array<u32>>;       // eight words a block (lib-giplan.shade.ts Sum)
declare const sumsW: storage<array<atomic<u32>>, "read_write">;
declare const blocksW: storage<array<Block>, "read_write">;
declare const asked: storage<array<atomic<u32>>, "read_write">;   // how many entries were asked for, more than fit or not: [0] cuts, [1] items, [2] plants with loose part instances, [3] jobs
declare const go: storage<array<u32>, "read_write">;              // the groups of each kernel, three words each (GO_*)
declare const jobsW: storage<array<vec4u>, "read_write">;         // gi.shade.ts jobs
declare const atWork: storage<array<vec4<i32>>, "read_write">;    // gi.shade.ts blocks. A place for a filled block that is not used has w -1
declare const workR: storage<array<vec4<i32>>>;
declare const wipes: storage<array<u32>, "read_write">;           // the blocks to clear: volume << 8 | place
declare const giW: storage<GiPlace, "read_write">;                // what the kernels of gi.shade.ts and the draws read of the volumes, in this frame
declare const heightTex: texture_2d<f32>;

const SHAPES: u32 = 4096;
const CUTS: u32 = 262144;
const ITEMS: u32 = 262144;
const CROWDS: u32 = 16384;
const JOBS: u32 = 32768;
const FILLS: u32 = 12;
const TRACES: u32 = 24;
const CHUNK: u32 = 32;
const PARTS: u32 = 64;    // loose part instances of a group of reachParts
const STEPS: u32 = 4;
const ROUNDS: u32 = 8;
const SPELL: u32 = 6;     // so many frames at rest take the cells of a look, then one gathers the light of the cells and one spreads it
const CASTS: u32 = 90;    // and so many a view gets in all, in as many looks. What they do not reach keeps the ways that it has
const LOOKS: u32 = 15;
const FEW: u32 = 64;      // a look that finds fewer cells ends it: each look reads other pixels, so some cells at the limit are always new
const EASE: f32 = 0.15;   // while sets come, a step of the light goes so far to what they say. After the last one it arrives in GLIDE steps
const GLIDE: u32 = 8;
const ALL: u32 = 512;     // blocks of both volumes

const GO_CUT: u32 = 0;
const GO_ONCE: u32 = 3;
const GO_ENCLOSE: u32 = 6;
const GO_STAND: u32 = 9;
const GO_REACH: u32 = 12;
const GO_PARTS: u32 = 15;
const GO_MARK: u32 = 18;
const GO_LIST: u32 = 21;
const GO_SPLAT: u32 = 24;
const GO_GROUND: u32 = 27;
const GO_RESOLVE: u32 = 30;
const GO_TRACE: u32 = 33;
const GO_RELIGHT: u32 = 36;   // two: a volume each
const GO_GATHER: u32 = 42;
const GO_SPREAD: u32 = 45;
const GO_WIPE: u32 = 48;
const GO_FINER: u32 = 51;
const GO_SEE: u32 = 54;
const GO_RANK: u32 = 57;
const GO_LEVEL: u32 = 60;

// the marks of a block
const WANT: u32 = 3;         // this frame alone: 2 what stands in it is filled, 1 its colours
const RAYS_SHIFT: u32 = 2;   // two bits: its ways are traced, 2 soon, 1 when all else is done
const RAYS: u32 = 12;
const SEEN: u32 = 16;        // this frame alone: what stands in it is known
const HAS: u32 = 32;
const OPEN: u32 = 64;        // its cells hold light
const LAND: u32 = 128;       // the ground runs through it
const CLEAR: u32 = 256;
const LEFT: u32 = 512;       // the block that was at its place held something
const FILLED: u32 = 1024;
const SETTLED: u32 = 2048;   // this frame alone: it was filled, or found empty
const FRESH: u32 = 512;      // on the list of the traced ones (gi.shade.ts): no way was traced at this place before
const ANEW: u32 = 1024;      // on it too: something came or went next to it
const LASTING: u32 = 1260;   // RAYS, HAS, OPEN, LAND, FILLED

function isSet(marks: u32, bit: u32): bool {
  return (marks & bit) != 0;
}
function flag(on: bool): u32 {
  return select(u32(0), u32(1), on);
}
function send(at: u32, x: u32, y: u32, z: u32): void {
  go[at] = x;
  go[at + 1] = y;
  go[at + 2] = z;
}

@compute([1, 1, 1])
export function follow(): void {
  let moved = false;
  let jump = false;
  for (let v: u32 = 0; v < 2; v++) {
    const was: vec4<i32> = lightW.org[v];
    const size = ask.room[v + 2] * SIDE;
    const e = ask.eye.xyz / size + vec3(0., 0.8, 0.);
    const had = was.w != 0;
    const org = vec3i(followed(was.x, had, e.x, 8.), followed(was.y, had, e.y, 4.), followed(was.z, had, e.z, 8.));
    if (!had || org.x != was.x || org.y != was.y || org.z != was.z) {
      moved = true;
      jump = jump || (v == 1 && !(had && keptAny(was.xyz, org)));
      lightW.org[v] = vec4i(org, 1);
    }
  }
  const cut = lightW.ver.x != ask.ver.x;
  const again = moved || cut || lightW.ver.y != ask.ver.y || lightW.ver.w != ask.ver.w;
  lightW.ver.x = ask.ver.x;
  lightW.ver.y = ask.ver.y;
  lightW.ver.w = ask.ver.w;
  lightW.moved = flag(again);
  lightW.jump = flag(jump);
  if (cut) {
    atomicStore(asked[0], 0);
  }
  if (again) {
    atomicStore(asked[1], 0);
    atomicStore(asked[2], 0);
  }
  atomicStore(asked[3], 0);
  const one = flag(cut);
  send(GO_CUT, one * ask.num.x, 1, 1);
  send(GO_ONCE, one, 1, 1);
  send(GO_ENCLOSE, one * ((ask.num.y + 63) / 64), 1, 1);
  const two = flag(again);
  send(GO_STAND, two * 8, 1, 1);
  send(GO_REACH, two * ((ask.num.z + 63) / 64), 1, 1);
  send(GO_PARTS, 0, 1, 1);
  send(GO_MARK, 0, 1, 1);
}

// ---- the cut of each shape
// a cluster of a page of the tour: its shape, its draw, and whether it stands for the shape in each volume
class Found {
  shape: u32;      // + 1, or 0: it belongs to none
  draw: u32;
  lack: vec2u;     // + 1, or 0: not in the cut
}
function look(entry: u32, slot: u32, c: u32): Found {
  const r = slot * 16384 + 4 + c * 16;
  const w13 = pages[r + 13];
  const draw = table[entry + 2] + bits(w13, 16, 8);
  const own = bitcast<f32>(pages[r + 4]);
  const up = bitcast<f32>(pages[r + 9]);
  const finer = slots[table[entry + 3] + pages[r + 10]] != 0;
  const half: vec4 = cbox[(slot * 128 + c) * 2 + 1];
  let lack = vec2u(0, 0);
  for (let v: u32 = 0; v < 2; v++) {
    const t = ask.room[v + 2] * 0.5;
    if (inCut(own, up, w13, finer, t, ask.num.w != 0)) {
      lack[v] = lackOf(own, w13, half.xyz, t, ask.num.w != 0) + 1;
    }
  }
  return { shape: table[ask.at.z + draw], draw: draw, lack: lack };
}
@compute([64, 1, 1])
export function cutCount(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const entry = ask.at.x + wid.x * 4;
  const slot = slots[table[entry + 1]];
  if (slot == 0) {
    return;
  }
  if (lid == 0) {
    atomicStore(shapes[table[entry]].here, 1);
  }
  const n = min(pages[(slot - 1) * 16384 + 1], 128);
  for (let c = lid; c < n; c = c + 64) {
    const f = look(entry, slot - 1, c);
    for (let v: u32 = 0; v < 2; v++) {
      const lack = u32(f.lack[v]);
      if (f.shape != 0 && lack != 0) {
        atomicAdd(shapes[f.shape - 1].count[v], 1);
      }
    }
  }
}
@compute([1, 1, 1])
export function cutStart(): void {
  let at = SHAPES;
  for (let i: u32 = 0; i < ask.num.y; i++) {
    cutsW[i] = bitcast<vec4u>(formsW[i].ball);
    formsW[i].any = formsW[formsW[i].model].here;
    for (let v: u32 = 0; v < 2; v++) {
      const n = formsW[i].count[v];
      const from = min(at, SHAPES + CUTS);
      formsW[i].start[v] = from;
      formsW[i].put[v] = from;
      formsW[i].n[v] = min(n, SHAPES + CUTS - from);
      formsW[i].count[v] = 0;
      at = at + n;
    }
  }
  for (let i: u32 = 0; i < ask.num.y; i++) {
    formsW[i].here = 0;
  }
  atomicStore(asked[0], at - SHAPES);
}
@compute([64, 1, 1])
export function cutFill(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const entry = ask.at.x + wid.x * 4;
  const page = table[entry + 1];
  const slot = slots[page];
  if (slot == 0) {
    return;
  }
  const n = min(pages[(slot - 1) * 16384 + 1], 128);
  for (let c = lid; c < n; c = c + 64) {
    const f = look(entry, slot - 1, c);
    for (let v: u32 = 0; v < 2; v++) {
      const lack = u32(f.lack[v]);
      if (f.shape != 0 && lack != 0) {
        const at = atomicAdd(shapes[f.shape - 1].put[v], 1);
        if (at < SHAPES + CUTS) {
          cutsW[at] = vec4u(((slot - 1) << 8) | c, f.draw, (page << 8) | c, lack - 1);
        }
      }
    }
  }
}
// the ball round a library part, from its clusters in the coarse volume. It only grows: what stood out before may still be in a block. Coarser
// clusters than those it had do not change it, for then a page that left would have blocks filled again
@compute([64, 1, 1])
export function enclose(gid: builtin<"global_invocation_id">): void {
  const i = gid.x;
  if (i >= ask.num.y || formsW[i].lib == 0 || formsW[i].n.y == 0) {
    return;
  }
  const was: vec4 = formsW[i].ball;
  let lo = vec3(1e9);
  let hi = vec3(-1e9);
  if (was.w >= 0.) {
    lo = formsW[i].lo.xyz;
    hi = formsW[i].hi.xyz;
  }
  const from = formsW[i].start.y;
  const to = from + formsW[i].n.y;
  let lack = 0.;
  for (let k = from; k < to; k++) {
    lack = lack + f32(cutsW[k].w);
    const e = cutsW[k].x;
    const b = ((e >> 8) * 128 + (e & 255)) * 2;
    const mid: vec4 = cbox[b];
    const half: vec4 = cbox[b + 1];
    lo = min(lo, mid.xyz - half.xyz);
    hi = max(hi, mid.xyz + half.xyz);
  }
  if (was.w >= 0. && lack > formsW[i].lo.w) {
    return;
  }
  formsW[i].lo = vec4(lo, lack);
  formsW[i].hi = vec4(hi, 0.);
  const h = (hi - lo) * 0.5;
  const r = length(h);
  if (was.w < 0. || length(lo + h - was.xyz) + r > was.w) {
    const ball = vec4(lo + h, r * 1.05 + 0.1);
    formsW[i].ball = ball;
    cutsW[i] = bitcast<vec4u>(ball);
  }
}

// ---- what is in the blocks
/** whether the ground runs through a block */
function landIn(c: vec3<i32>, size: f32): bool {
  const step = size / 8.;
  let lo = 1e9;
  let hi = -1e9;
  for (let k: u32 = 0; k < 81; k++) {
    const xz = vec2(f32(c.x), f32(c.z)) * size + vec2(f32(k / 9), f32(k % 9)) * step;
    if (max(abs(xz.x), abs(xz.y)) <= ask.eye.w * 0.5) {
      const h = terrainHeight(heightTex, xz, ask.eye.w);
      lo = min(lo, h);
      hi = max(hi, h);
    }
  }
  return hi + step >= f32(c.y) * size && lo - step <= f32(c.y + 1) * size;
}
@compute([64, 1, 1])
export function stand(gid: builtin<"global_invocation_id">): void {
  const i = gid.x;
  const v = i / BLOCKS;
  const c = blockAt(light.org[v].xyz, i % BLOCKS);
  const was: vec4<i32> = blocksW[i].at;
  if (was.w == 0 || was.x != c.x || was.y != c.y || was.z != c.z) {
    const marks = u32(blocksW[i].marks);
    blocksW[i].at = vec4i(c, 1);
    blocksW[i].marks = CLEAR | select(u32(0), LEFT, isSet(marks, HAS)) | select(u32(0), LAND, landIn(c, ask.room[v + 2] * SIDE));
  }
  for (let k: u32 = 0; k < 8; k++) {
    atomicStore(sumsW[i * 8 + k], 0);
  }
}
// a plant or a part instance (tag) of the shape i: its word onto the blocks that its ball reaches, and its clusters onto the list
function put(slot: u32, tag: u32, i: u32, s: Stand): void {
  const form: vec4 = forms[i].ball;
  if (form.w < 0.) {
    return;
  }
  const ball = ballOf(s, form);
  const p: vec4 = s.p;
  const q: vec4 = s.q.xyzw;
  const word = keyOf(slot, tag, p, q);
  const blank = select(u32(1), u32(0), forms[i].any != 0);
  for (let v: u32 = 0; v < 2; v++) {
    const size = ask.room[v + 2] * SIDE;
    const org: vec4<i32> = light.org[v];
    const lo = lowBlock(org.xyz, ball.xyz - ball.w, size);
    const hi = highBlock(org.xyz, ball.xyz + ball.w, size);
    const start = forms[i].start[v];
    const n = forms[i].n[v];
    let here = false;
    for (let z = lo.z; z <= hi.z; z++) {
      for (let y = lo.y; y <= hi.y; y++) {
        for (let x = lo.x; x <= hi.x; x++) {
          const c = vec3i(x, y, z);
          if (!ballMeets(ball, vec3(c) * size, size)) {
            continue;
          }
          const b = v * BLOCKS + placeOf(c);
          atomicAdd(sumsW[b * 8], word);
          atomicAdd(sumsW[b * 8 + 1], blank);
          here = true;
        }
      }
    }
    if (!here || n == 0) {
      continue;
    }
    const many = (n + CHUNK - 1) / CHUNK;
    const at = atomicAdd(asked[1], many);
    for (let k: u32 = 0; k < many; k++) {
      if (at + k < ITEMS) {
        const w = (at + k) * 3;
        itemsW[w] = (slot << 12) | i;
        itemsW[w + 1] = (tag << 1) | v;
        itemsW[w + 2] = ((start + k * CHUNK) << 6) | min(n - k * CHUNK, CHUNK);
      }
    }
  }
}
@compute([64, 1, 1])
export function reach(gid: builtin<"global_invocation_id">): void {
  const slot = gid.x;
  if (slot >= ask.num.z) {
    return;
  }
  const p: vec4 = insts[slot].p;
  if (p.w == 0.) {
    return;
  }
  const j = table[ask.at.y + u32(insts[slot].m.x)];
  if (j == 0) {
    return;
  }
  put(slot, 0, j - 1, { p: p, q: Quat.of(insts[slot].q.xyzw) });
  const first = table[ask.at.y + 1024 + (j - 1) * 2];
  const n = table[ask.at.y + 1025 + (j - 1) * 2];
  if (n == 0) {
    return;
  }
  const many = (n + PARTS - 1) / PARTS;
  const at = atomicAdd(asked[2], many);
  for (let k: u32 = 0; k < many; k++) {
    if (at + k < CROWDS) {
      const w = ITEMS * 3 + (at + k) * 2;
      itemsW[w] = slot;
      itemsW[w + 1] = ((first + k * PARTS) << 7) | min(n - k * PARTS, PARTS);
    }
  }
}
@compute([64, 1, 1])
export function reachParts(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const w = ITEMS * 3 + wid.x * 2;
  const slot = itemsW[w];
  const crowd = itemsW[w + 1];
  if (lid >= (crowd & 127)) {
    return;
  }
  const l = ask.at.w + ((crowd >> 7) + lid) * 2;
  const i = table[l];
  put(slot, i + 1, table[l + 1], partOf({ p: insts[slot].p, q: Quat.of(insts[slot].q.xyzw) }, pinst[i * 4], pinst[i * 4 + 1]));
}
function standOf(slot: u32, tag: u32): Stand {
  const plant: Stand = { p: insts[slot].p, q: Quat.of(insts[slot].q.xyzw) };
  if (tag == 0) {
    return plant;
  }
  return partOf(plant, pinst[(tag - 1) * 4], pinst[(tag - 1) * 4 + 1]);
}
function boxIn(s: Stand, e: u32): Box {
  const b = ((e >> 8) * 128 + (e & 255)) * 2;
  const mid: vec4 = cbox[b];
  const half: vec4 = cbox[b + 1];
  return boxOf(s, mid.xyz, half.xyz);
}
@compute([64, 1, 1])
export function mark(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= light.items) {
    return;
  }
  const w0 = items[gid.x * 3];
  const w1 = items[gid.x * 3 + 1];
  const w2 = items[gid.x * 3 + 2];
  const v = w1 & 1;
  const s = standOf(w0 >> 12, w1 >> 1);
  const ball = ballOf(s, bitcast<vec4>(cuts[w0 & 4095]));
  const word = keyOf(w0 >> 12, w1 >> 1, s.p, s.q.xyzw);
  const size = ask.room[v + 2] * SIDE;
  const org: vec4<i32> = light.org[v];
  const n = w2 & 63;
  for (let k: u32 = 0; k < n; k++) {
    const e: vec4u = cuts[(w2 >> 6) + k];
    const box = boxIn(s, e.x);
    const lo = lowBlock(org.xyz, box.c - box.h, size);
    const hi = highBlock(org.xyz, box.c + box.h, size);
    const what = clusterKey(word, e.z, e.y);
    const pale = flag(mats[e.y].w == 0.);
    for (let z = lo.z; z <= hi.z; z++) {
      for (let y = lo.y; y <= hi.y; y++) {
        for (let x = lo.x; x <= hi.x; x++) {
          const c = vec3i(x, y, z);
          const at = vec3(c) * size;
          if (!boxMeets(box, at, size) || !ballMeets(ball, at, size)) {
            continue;
          }
          const b = (v * BLOCKS + placeOf(c)) * 8;
          atomicAdd(sumsW[b + 2], what);
          atomicAdd(sumsW[b + 4], 1);
          if (e.w != 0) {
            atomicAdd(sumsW[b + 3], e.w);
          }
          if (pale != 0) {
            atomicAdd(sumsW[b + 5], 1);
          }
        }
      }
    }
  }
}

// ---- which blocks this frame works on
let flags: workgroup<array<u32, 512>>;
let far: workgroup<array<f32, 512>>;       // how far off a block lies, in blocks
let many: workgroup<array<u32, 512>>;      // the clusters in it
let blank: workgroup<array<u32, 512>>;     // what stands in it and has no page here
let order: workgroup<array<u32, 512>>;
let weight: workgroup<array<u32, 512>>;
let near: workgroup<array<u32, 512>>;      // 1: something is in a block next to it, or in itself
let tally: workgroup<array<atomic<u32>, 10>>;
let seenBits: workgroup<array<atomic<u32>, 16>>;
let turn: workgroup<Turn>;
// what the threads of `choose` tell each other of the frame. One thread writes it
class Turn {
  stale: vec2u;
  later: vec2u;     // per volume: the ways of its open blocks are traced once more
  fill: u32;        // blocks filled, and their clusters
  jobs: u32;
  trace: u32;       // blocks traced
  work: u32;
  done: u32;        // blocks that were to fill and are settled, and that were to trace
  through: u32;
  guessed: u32;
  settled: u32;     // nothing is left to fill
  early: u32;       // the picture waits for the light
  rest: u32;        // the frame belongs to the light alone
  room: u32;
  sorts: u32;       // `order` is of use
}

const T_FILL: u32 = 0;
const T_BLIND: u32 = 1;
const T_FIRST: u32 = 2;
const T_TRACE: u32 = 3;
const T_LEFT: u32 = 4;      // two: a volume each
const T_UNSEEN: u32 = 6;
const T_TRACES: u32 = 7;
const T_FIRST_LATE: u32 = 8;
const T_CLEAR: u32 = 9;
const THREADS: u32 = 128;

// a way of the coarse volume that was never traced: the picture waits for it
function isFirst(i: u32, f: u32): bool {
  return i >= BLOCKS && (f & (RAYS | OPEN)) == (u32(2) << RAYS_SHIFT);
}
function fillWeight(i: u32, f: u32): u32 {
  if (!isSet(f, WANT)) {
    return 0;
  }
  return select(select(u32(2), u32(3), i >= BLOCKS), u32(1), isSet(f, SEEN));
}
function traceWeight(i: u32, f: u32): u32 {
  return select((f & RAYS) >> RAYS_SHIFT, u32(3), isFirst(i, f));
}
function weightOf(i: u32, traces: bool): u32 {
  const f = u32(flags[i]);
  return select(fillWeight(i, f), traceWeight(i, f), traces);
}
// whether block a comes before block b: the heavier, then the nearer
function isBefore(a: u32, b: u32): bool {
  const w = u32(weight[a]);
  const o = u32(weight[b]);
  const d = f32(far[a]);
  const e = f32(far[b]);
  return w > o || (w == o && (d < e || (d == e && a < b)));
}
function lay(lid: u32, traces: bool): void {
  for (let i = lid; i < ALL; i = i + THREADS) {
    weight[i] = weightOf(i, traces);
    order[i] = i;
  }
}
// a pair of `order` whose places differ by the bit `by`: pair n of 256, in runs of `run` that go up and down in turn
function swap(n: u32, by: u32, run: u32): void {
  const at = (n / by) * by * 2 + n % by;
  const a = u32(order[at]);
  const b = u32(order[at + by]);
  if (isBefore(b, a) == ((at & run) == 0)) {
    order[at] = b;
    order[at + by] = a;
  }
}
// all blocks into `order` (a bitonic sort). Those with nothing to do come last
function sort(lid: u32): void {
  for (let run: u32 = 2; run <= ALL; run = run * 2) {
    for (let by = run / 2; by > 0; by = by / 2) {
      workgroupBarrier();
      if (u32(turn.sorts) != 0) {
        swap(lid, by, run);
        swap(lid + THREADS, by, run);
      }
    }
  }
  workgroupBarrier();
}
function cornerOf(i: u32): vec3<i32> {
  return lightW.org[i / BLOCKS].xyz;
}
// the block n (0 to 26) of those round block i, itself too: its number, or ALL when it lies outside
function besideOf(i: u32, n: u32): u32 {
  const org = cornerOf(i);
  const c = blockAt(org, i % BLOCKS) + vec3i(i32(n % 3), i32((n / 3) % 3), i32(n / 9)) - 1;
  return select(ALL, (i / BLOCKS) * BLOCKS + placeOf(c), isInside(org, c));
}
function sumOf(i: u32): Sum {
  return { who: sums[i * 8], blank: sums[i * 8 + 1], what: sums[i * 8 + 2], lack: sums[i * 8 + 3], count: sums[i * 8 + 4], pale: sums[i * 8 + 5] };
}

// what block i wants
function weigh(i: u32): void {
  const v = i / BLOCKS;
  const now = sumOf(i);
  const had: Sum = blocksW[i].had;
  let f = u32(blocksW[i].marks);
  const filled = isSet(f, FILLED);
  if (filled && now.who == had.who && had.blank == 0) {
    f = f | SEEN;
  }
  // (a draw without a colour left no wall in the block)
  if (!filled || isAnew(had, now) || (had.pale != 0 && blocksW[i].paint != ask.ver.w)) {
    f = f | 2;
  } else if (isSet(f, HAS) && blocksW[i].look != ask.look.x) {
    f = f | 1;
  }
  flags[i] = f;
  many[i] = now.count;
  blank[i] = now.blank;
  far[i] = length(vec3(blockAt(cornerOf(i), i % BLOCKS)) + 0.5 - ask.eye.xyz / (ask.room[v + 2] * SIDE)) + f32(v) * 2.;
  if (isSet(f, LEFT)) {
    atomicStore(tally[T_LEFT + v], 1);
  }
  if (isSet(f, WANT)) {
    atomicAdd(tally[T_FILL], 1);
    if (v == 1 && !isSet(f, SEEN)) {
      atomicStore(tally[T_BLIND], 1);
    }
  }
  if (isFirst(i, f)) {
    atomicStore(tally[T_FIRST], 1);
  }
  if (isSet(f, RAYS)) {
    atomicStore(tally[T_TRACE], 1);
  }
}
// One thread takes the blocks to fill in their order, as many as the frame has room for. Block i is settled with its n clusters
function settle(i: u32, n: u32): void {
  const v = i / BLOCKS;
  const f = u32(flags[i]);
  const had = isSet(f, HAS);
  const some = n > 0 || isSet(f, LAND);
  const seen = blank[i] == 0;
  flags[i] = (f & ~(HAS | SEEN | WANT)) | FILLED | SETTLED | select(u32(0), HAS, some) | select(u32(0), SEEN, seen) | select(u32(0), CLEAR, had && !some);
  turn.done = turn.done + 1;
  if (some) {
    atWork[turn.fill] = vec4i(blockAt(cornerOf(i), i % BLOCKS) * 16, i32(i));
    turn.fill = turn.fill + 1;
    turn.jobs = turn.jobs + n;
    turn.work = turn.work + FILL_COST + n * CLUSTER_COST;
  }
  if ((f & WANT) == 2 && (some || had)) {
    for (let k: u32 = 0; k < 27; k++) {
      const e = besideOf(i, k);
      if (e != ALL) {
        flags[e] = u32(flags[e] & ~RAYS) | (u32(2) << RAYS_SHIFT);
      }
    }
    turn.stale[v] = 1;
  } else if (!isSet(f, SEEN) && seen && turn.guessed != 0) {
    // (an empty one: the ways that came to it before it was known found nothing out)
    turn.stale[v] = 1;
  }
}
// what kind of frame it is
function begin(): void {
  const blind = atomicLoad(tally[T_BLIND]) != 0;
  const early = (lightW.shown == 0 || lightW.jump != 0) && (blind || atomicLoad(tally[T_FIRST]) != 0);
  // one kind of heavy work a frame, in turn while both wait. Every third frame at the latest belongs to the light alone
  const tracing = !blind && (early || lightW.last == 0) && atomicLoad(tally[T_TRACE]) != 0;
  const rest = !early && lightW.todo > 0 && lightW.wait >= 2;
  turn.early = flag(early);
  turn.rest = flag(rest);
  turn.room = limitOf(select(ask.room.x, ask.room.y, tracing));
  turn.guessed = lightW.guessed;
  turn.stale = vec2u(lightW.stale.x | atomicLoad(tally[T_LEFT]), lightW.stale.y | atomicLoad(tally[T_LEFT + 1]));
  turn.sorts = flag(!rest && !tracing && atomicLoad(tally[T_FILL]) != 0);
}
function takeFills(): void {
  const fills = atomicLoad(tally[T_FILL]);
  const blind = atomicLoad(tally[T_BLIND]) != 0;
  const room = u32(turn.room);
  if (u32(turn.sorts) != 0) {
    for (let k: u32 = 0; k < fills; k++) {
      const i = u32(order[k]);
      const n = u32(many[i]);
      if (turn.fill == FILLS || (turn.fill > 0 && (turn.work + FILL_COST > room || turn.jobs + n >= JOBS || turn.work + FILL_COST + n * CLUSTER_COST > room))) {
        break;
      }
      settle(i, n);
    }
  }
  for (let k = u32(turn.fill); k < FILLS; k++) {
    atWork[k] = vec4i(0, 0, 0, -1);
  }
  // what a way meets may lie far off: once all are filled, every block's ways are traced again. Those of the coarse volume never enter the fine one
  if ((turn.done > 0 && turn.done == fills) || (lightW.blind != 0 && !blind)) {
    turn.settled = 1;
    turn.later = vec2u(turn.stale.x | turn.stale.y, turn.stale.y);
    turn.stale = vec2u(0, 0);
  }
  turn.sorts = 0;
}
function traceLater(i: u32): void {
  const f = u32(flags[i]);
  if (!isSet(f, SEEN)) {
    atomicAdd(tally[T_UNSEEN], 1);
  }
  const again = turn.later[i / BLOCKS] != 0 && isSet(f, OPEN) && !isSet(f, RAYS);
  if (again) {
    flags[i] = f | (u32(1) << RAYS_SHIFT);
  }
  if (again || isSet(f, RAYS)) {
    atomicAdd(tally[T_TRACES], 1);
  }
}
// whether something is in the blocks round block i
function lookRound(i: u32): void {
  if (u32(turn.sorts) == 0 || !isSet(flags[i], RAYS)) {
    return;
  }
  for (let k: u32 = 0; k < 27; k++) {
    const e = besideOf(i, k);
    if (e != ALL && isSet(flags[e], HAS)) {
      near[i] = 1;
    }
  }
}
function mayTrace(): void {
  const traces = atomicLoad(tally[T_TRACES]) != 0;
  turn.sorts = flag(traces && turn.rest == 0 && turn.fill == 0 && atomicLoad(tally[T_BLIND]) == 0);
}
function takeTraces(): void {
  const unseen = atomicLoad(tally[T_UNSEEN]);
  const traces = atomicLoad(tally[T_TRACES]);
  if (turn.settled != 0 && unseen == 0) {
    turn.guessed = 0;
  }
  if (u32(turn.sorts) == 0 || traces == 0) {
    return;
  }
  const pace = limitOf(ask.room.y);
  for (let k: u32 = 0; k < traces; k++) {
    if (turn.trace == TRACES || (turn.trace > 0 && turn.work + TRACE_COST > pace)) {
      break;
    }
    const i = u32(order[k]);
    const f = u32(flags[i]);
    turn.through = turn.through + 1;
    if (near[i] == 0) {
      flags[i] = (f & ~(RAYS | OPEN)) | select(u32(0), CLEAR, isSet(f, OPEN));
      continue;
    }
    // (after a change farther off its other ways count on: its own say what changed)
    const anew = select(u32(0), ANEW, (f & RAYS) == (u32(2) << RAYS_SHIFT));
    flags[i] = (f & ~RAYS) | OPEN;
    atWork[FILLS + turn.trace] = vec4i(blockAt(cornerOf(i), i % BLOCKS) * 16, i32(i | anew | select(FRESH, u32(0), isSet(f, OPEN))));
    turn.trace = turn.trace + 1;
    turn.work = turn.work + TRACE_COST;
  }
  if (turn.trace > 0 && unseen > 0) {
    turn.guessed = 1;
  }
}
function keep(i: u32): void {
  const f = u32(flags[i]);
  if (isSet(f, CLEAR)) {
    wipes[atomicAdd(tally[T_CLEAR], 1)] = i;
  }
  if (isFirst(i, f)) {
    atomicStore(tally[T_FIRST_LATE], 1);
  }
  if (isSet(f, SEEN)) {
    atomicOr(seenBits[i / 32], u32(1) << (i % 32));
  }
  if (isSet(f, SETTLED)) {
    blocksW[i].had = sumOf(i);
    blocksW[i].look = ask.look.x;
    blocksW[i].paint = ask.ver.w;
  }
  blocksW[i].marks = f & LASTING;
}
// What a frame does for the other ways of the cells that the picture reads
class Other {
  look: bool;      // a look for such cells (gisee.shade.ts): the next frames take them
  cells: u32;      // so many take a set
  gather: bool;
  spread: bool;
}
/** `lightW.fine.y` says where the frames stand: 0 a look, 1 to SPELL sets for the cells that it found, then the light of the cells and its spread. A look
 *  that finds none ends it, and so do LOOKS looks and CASTS frames with sets: then the light goes the last steps, and the view is done */
function finer(quiet: bool, calm: bool, busy: bool): Other {
  const o: Other = { look: false, cells: 0, gather: false, spread: false };
  let at = u32(lightW.fine.y);
  let open = isSet(lightW.fine.w, 4);
  const view = u32(ask.look.w);
  let looks = u32(lightW.fine.x);
  if (busy || u32(lightW.seek.w) != view) {
    lightW.seek.x = 0;
    lightW.gone = vec4u(0, 0, 0, 0);
    looks = 0;
    open = true;
  }
  // (cells that begin again are on no list, and under a sun that moves the rounds of the light bring the steps)
  if (busy || (!calm && at > SPELL)) {
    at = 0;
  }
  const room = limitOf(bitcast<f32>(ask.look.z));
  const most: u32 = max(room * 512 / TRACE_COST, 1);
  if (at == 0 && quiet && open) {
    o.look = true;
    looks = looks + 1;
    lightW.gone.y = 0;
    for (let k = LISTED; k < ASKED; k++) {
      atomicStore(asked[k], 0);
    }
    atomicStore(asked[ROOM_AT], most * SPELL);
    at = 1;
  } else if (at > 0 && at <= SPELL && quiet) {
    if (at == 1) {
      const found = u32(min(atomicLoad(asked[LISTED]), most * SPELL));
      lightW.seek.y = max((found + (most - 1)) / most, 1);
      lightW.seek.z = found;
    }
    const parts: u32 = max(lightW.seek.y, 1);
    const found = u32(lightW.seek.z);
    if (found < FEW) {
      open = false;
      at = 0;
    } else {
      o.cells = min((found + (parts - at)) / parts, most);
      giW.dark.y = f32((parts << 8) | (at - 1));
      lightW.seek.x = lightW.seek.x + 1;
      lightW.gone.x = lightW.gone.x + o.cells;
      lightW.gone.y = lightW.gone.y + o.cells;
      lightW.fine.z = GLIDE;
      const last = at == parts;
      open = lightW.seek.x < CASTS && !(last && looks == LOOKS);
      at = select(at + 1, SPELL + 1, last || !open);
    }
  } else if (calm && at > SPELL) {
    o.gather = at == SPELL + 1;
    o.spread = !o.gather;
    at = select(u32(0), at + 1, o.gather);
  }
  if (calm && at == 0 && !open && lightW.fine.z > 0 && !o.spread) {
    o.gather = true;
    at = SPELL + 2;
  }
  lightW.seek.w = view;
  lightW.fine.x = looks;
  lightW.fine.y = at;
  lightW.fine.w = select(u32(0), u32(4), open);
  return o;
}
// the round of the light, and what the CPU and the next kernels read
function finish(): void {
  const clears = atomicLoad(tally[T_CLEAR]);
  const blind = atomicLoad(tally[T_BLIND]) != 0;
  const work = u32(turn.work);
  const traced = turn.trace > 0;
  const busy = turn.fill > 0 || traced || clears > 0;
  let todo = select(u32(lightW.todo), ROUNDS, busy || lightW.ver.z != ask.ver.z);
  let haste = select(u32(lightW.haste), ROUNDS, busy);
  let shown = lightW.shown != 0 && lightW.jump == 0;
  if (work > 0) {
    lightW.last = flag(traced);
  }
  // a frame that fills and traces nothing takes the whole rest of the round. Under a sun that moves alone, one step a frame
  const lit = turn.early == 0 && todo > 0 && (turn.rest != 0 || work * 2 <= select(u32(turn.room), limitOf(ask.room.y), traced));
  const step = u32(lightW.step);
  const steps = select(u32(0), select(u32(1), STEPS - step, haste > 0 && work == 0), lit);
  const end = step + steps;
  lightW.wait = select(lightW.wait + 1, u32(0), lit || todo == 0);
  lightW.step = end % STEPS;
  const before = todo;
  if (lit && end == STEPS) {
    todo = todo - 1;
    haste = max(haste, 1) - 1;
    lightW.rounds = lightW.rounds + 1;
    shown = shown || (!blind && atomicLoad(tally[T_FIRST_LATE]) == 0);
    for (let v: u32 = 0; v < 2; v++) {
      lightW.mid[v] = vec4((vec3(lightW.org[v].xyz) + vec3(4., 2., 4.)) * (ask.room[v + 2] * SIDE), 0.);
    }
  }
  // The other ways wait for no light: they come in each frame that fills and traces nothing, once the light shows
  const waits = atomicLoad(tally[T_FILL]) > turn.done || atomicLoad(tally[T_TRACES]) > turn.through;
  const quiet = !busy && !waits && shown && turn.early == 0 && steps < 2;
  giW.dark = vec4(0.);
  const other = finer(quiet, quiet && steps == 0 && todo == 0, busy);
  const open = isSet(lightW.fine.w, 4);
  const gathers = (step <= 2 && end > 2) || other.gather;
  const spreads = end > 3 || other.spread;
  const glide = u32(lightW.fine.z);
  const goes = gathers && glide > 0;
  if (goes) {
    giW.dark.z = select(1. / f32(glide), EASE, open);
    lightW.fine.z = select(glide - 1, glide, open);
  }
  lightW.fine.w = flag(open || lightW.fine.z > 0 || lightW.fine.y > 0) + flag(goes) * 2 + flag(open) * 4 + flag(other.look) * 8;
  lightW.ver.z = ask.ver.z;
  lightW.shown = flag(shown);
  lightW.blind = flag(blind);
  lightW.stale = turn.stale;
  lightW.guessed = turn.guessed;
  lightW.todo = todo;
  lightW.haste = haste;
  lightW.fills = turn.fill;
  lightW.traces = turn.trace;
  lightW.first = step;
  lightW.steps = steps;
  lightW.work = work + other.cells * TRACE_COST / 512;
  lightW.sets = other.cells;
  lightW.unseen = atomicLoad(tally[T_UNSEEN]);
  lightW.clears = clears;
  lightW.left = vec2u(atomicLoad(tally[T_FILL]) - turn.done, atomicLoad(tally[T_TRACES]) - turn.through);
  lightW.all.x = lightW.all.x + turn.fill;
  lightW.all.y = lightW.all.y + turn.trace;
  for (let k: u32 = 0; k < 4; k++) {
    const known = vec4u(atomicLoad(seenBits[k * 4]), atomicLoad(seenBits[k * 4 + 1]), atomicLoad(seenBits[k * 4 + 2]), atomicLoad(seenBits[k * 4 + 3]));
    lightW.known[k] = known;
    giW.known[k] = known;
  }
  giW.gi = vec4(select(NIGH, 1., shown), ask.room.z * 2., ask.room.w * 2., bitcast<f32>(ask.look.y));
  giW.mid0 = lightW.mid[0];
  giW.mid1 = lightW.mid[1];
  for (let v: u32 = 0; v < 2; v++) {
    giW.lo[v] = vec4(vec3(lightW.org[v].xyz) * SIDE, ask.room[v + 2]);
  }
  giW.dark.x = f32(flag(lightW.unseen > 0));
  giW.dark.w = f32(other.cells);
  send(GO_LIST, flag(turn.jobs > 0) * ((min(atomicLoad(asked[1]), ITEMS) + 63) / 64), 1, 1);
  send(GO_GROUND, flag(turn.fill > 0) * 2, 2, turn.fill);
  send(GO_RESOLVE, flag(turn.fill > 0) * 64, turn.fill, 1);
  send(GO_TRACE, flag(traced) * 8, turn.trace, 1);
  send(GO_RELIGHT, flag(step == 0 && end > 0) * 32, 16, 32);
  send(GO_RELIGHT + 3, flag(step <= 1 && end > 1) * 32, 16, 32);
  send(GO_GATHER, flag(gathers) * 2048, 1, 1);
  send(GO_SPREAD, flag(spreads) * 2048, 1, 1);
  send(GO_WIPE, clears, 1, 1);
  send(GO_FINER, (other.cells + 1) / 2, 1, 1);
  const looks = flag(other.look);
  send(GO_SEE, looks * 20, 12, 1);
  send(GO_RANK, looks * 4096, 1, 1);
  send(GO_LEVEL, looks, 1, 1);
}
@compute([128, 1, 1])
export function choose(lid: builtin<"local_invocation_index">): void {
  for (let i = lid; i < ALL; i = i + THREADS) {
    weigh(i);
  }
  workgroupBarrier();
  if (lid == 0) {
    begin();
  }
  lay(lid, false);
  sort(lid);
  if (lid == 0) {
    takeFills();
  }
  workgroupBarrier();
  for (let i = lid; i < ALL; i = i + THREADS) {
    traceLater(i);
  }
  workgroupBarrier();
  if (lid == 0) {
    mayTrace();
  }
  lay(lid, true);
  sort(lid);
  for (let i = lid; i < ALL; i = i + THREADS) {
    lookRound(i);
  }
  workgroupBarrier();
  if (lid == 0) {
    takeTraces();
  }
  workgroupBarrier();
  for (let i = lid; i < ALL; i = i + THREADS) {
    keep(i);
  }
  workgroupBarrier();
  if (lid == 0) {
    finish();
  }
}

// ---- the lists of the frame
@compute([64, 1, 1])
export function list(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= min(atomicLoad(asked[1]), ITEMS)) {
    return;
  }
  const w0 = items[gid.x * 3];
  const w1 = items[gid.x * 3 + 1];
  const w2 = items[gid.x * 3 + 2];
  const s = standOf(w0 >> 12, w1 >> 1);
  const ball = ballOf(s, bitcast<vec4>(cuts[w0 & 4095]));
  const voxel = ask.room[(w1 & 1) + 2];
  let on: u32 = 0;
  for (let i: u32 = 0; i < FILLS; i++) {
    const b: vec4<i32> = workR[i];
    if ((b.w >> 8) == i32(w1 & 1) && ballMeets(ball, vec3(b.xyz) * voxel, voxel * SIDE)) {
      on = on | (u32(1) << i);
    }
  }
  if (on == 0) {
    return;
  }
  const n = w2 & 63;
  for (let k: u32 = 0; k < n; k++) {
    const e: vec4u = cuts[(w2 >> 6) + k];
    const box = boxIn(s, e.x);
    for (let i: u32 = 0; i < FILLS; i++) {
      if ((on & (u32(1) << i)) == 0 || !boxMeets(box, vec3(workR[i].xyz) * voxel, voxel * SIDE)) {
        continue;
      }
      const at = atomicAdd(asked[3], 1);
      if (at < JOBS) {
        jobsW[at] = vec4u(e.x, w0 >> 12, e.y, ((w1 >> 1) << 8) | i);
      }
    }
  }
}
@compute([1, 1, 1])
export function next(): void {
  const n = min(atomicLoad(asked[1]), ITEMS);
  lightW.items = n;
  send(GO_PARTS, lightW.moved * min(atomicLoad(asked[2]), CROWDS), 1, 1);
  send(GO_MARK, lightW.moved * ((n + 63) / 64), 1, 1);
  const all = atomicLoad(asked[3]);
  const jobs = min(all, JOBS);
  if (all > 0) {
    lightW.all.z = jobs;
    lightW.all.w = lightW.all.w + (all - jobs);
  }
  send(GO_SPLAT, jobs, 1, 1);
}
