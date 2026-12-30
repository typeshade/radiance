"use typeshade";

// Stage B3: the cut of every clustered plant's cluster hierarchy, on the GPU. The culling kernel (cull.shade.ts) has
// put each visible plant of a clustered model into the list of the model's one batch (frustum, distance, thinning,
// and for a shadow view the shadow test). Here:
// - prep (one thread): the visible plants of the clustered batches, counted and summed, as the indirect dispatch of
//   `choose` (one workgroup a plant; x up to 65535, then y).
// - choose (64 threads a plant): each resident cluster of the plant's model goes through the cut rule. A cluster is drawn
//   when the error of the group it is a member of (its parent) projects over a pixel, and its own error does not, or the
//   page of its source group (its children) is not usable. A page is usable when it and every page it depends on are
//   resident, so a missing page falls back to its resident ancestor: never a hole. The rule is the same for every member
//   of a group (they share the parent's sphere and error, and their source groups' pages decide alike), so a group
//   switches as a whole and its locked border gives no crack. A drawn cluster goes into `found` with its draw
//   (model part); a cluster whose error projects over a pixel raises its children's page word in `want`
//   (the camera's view: the page the CPU should fetch or keep, with how far over a pixel the error is).
// - sort (one thread): the start of each draw's run in `list` and the indirect draw records (384 vertices: 128
//   triangles at most; a missing triangle is a point), and the dispatch of `scatter`.
// - scatter (one thread an entry): each found cluster into its draw's run.
// - chooseInst (64 threads a (plant, run of part instances) pair; engine-geo/2 assemblies, docs/scene.md "Assemblies"): a run
//   is at most RUN instances of one cell, or RUN_LOOSE without a cell. While the cell's error projects to a pixel or less
//   none is drawn (its aggregate voxels are, in `choose`). Else the library parts' resident clusters go through the same rule with each instance's
//   transform after the plant's, dealt out to the threads in one sequence.
// Occlusion (stage vis, the camera's view, sel.occ.x = 1), in two phases with no hole and no lag:
// - phase 1: a cluster that lay behind last frame's depth pyramid, seen from last frame's camera, waits in the upper half of
//   `found`. The rest is drawn, and the pyramid is made from this frame's depth.
// - phase 2 (sel.mode.w = 1: chooseLate, sort, scatter): the waiting clusters against this frame's pyramid. What is not
//   behind it is drawn on top. So a cluster is left out only when this frame's own depth hides it, whatever the camera did.
// The bound that fits: `found` and `list` have fixed sizes. When the cut asks for more than they hold, nothing is dropped: the
// same frame's cut runs again at a larger error bound (tau times nfound[10], one factor for each view, kept from frame to frame).
// - judge (after the cut): it fits, or the counters go back to zero and the redo dispatches run. While it fits and under 75 %
//   is used, the factor falls by 2 to 10 % a frame, so between 75 % and all of the room a still picture keeps its factor. Under
//   25 %, or when the last view had no factor that fits, the redo runs too: the factor of a denser view is gone in the same
//   frame. While the view stands still the factor
//   does not go back to one that is known not to fit (nfound[14]), so it comes to rest.
// - the redo's first pass (work[4] = 1: measure) draws nothing: each cluster adds itself to the steps of the factor at which
//   it would be drawn. The steps start at a factor of 1, whatever the factor in use, so the answer is the view's alone.
//   pick takes the smallest step that fits in 90 % of the room.
// - the redo's second pass is the cut at that factor.
// - no step fits (the coarsest cut asks for more than the room): pick takes the smallest step whose cut is as small as the
//   last one's. What the lists do not hold is not drawn, and nfound[12] counts it. A still view then keeps that factor.
// - the runs of part instances past the room of `runs` (openRuns): nothing of them is drawn, but their clusters are counted
//   (tally) in nfound[9], and in the steps of the measure, so that the judge and the count of the loss know them.
// A plant that has grown with the distance has its own factor beside this one (Inst.grown).
// The factor is the voxels'. The bound of the triangles and cards is a quarter of it (LAG), and at least one: leaf cards have
// no coarser level but the voxels, so the voxels' bound is what brings the count down, and near bark keeps its shape.
// A page is 64 KiB (16384 words) in the page pool's one buffer; its cluster records start at word 4, 16 words each.
import { windOffset } from "./lib-common.shade.ts";
import { Part } from "./lib-plant.shade.ts";
import { bits, byteOf, hasBit } from "./math/bits.shade.ts";
import { shorts3 } from "./math/packed.shade.ts";
import { Quat } from "./math/quat.shade.ts";

class Inst {
  p: vec4;   // xyz position, w scale
  q: Quat;   // rotation
  m: vec4;   // x model index, y random 0..1, z tint, w the scale it was placed with

  /** How many times its size it has grown (place.shade.ts grow). Its error bound grows by as much: a plant that stands for several takes the detail that each of them would have */
  grown(): f32 {
    return max(this.p.w / this.m.w, 1.);
  }
}
class Sel {
  planes: array<vec4, 6>;   // the view's frustum planes, pointing inward
  eye: vec4;                // xyz: the eye; w: pixels a metre at 1 m over the error bound (K / tau)
  opts: vec4;               // x: clustered batches, y: capacity of found, z: number of draws, w: 1 to write `want`
  mode: vec4;               // x: 0 auto (mesh clusters near, voxels far), 1 mesh (no voxel drawn), 2 voxel (the finest voxel level at any distance); y: capacity of list, z: the error bound tau (pixels), w: 1 in phase 2 of the occlusion culling
  prev: mat4;               // world -> clip of the depth pyramid's picture
  occ: vec4;                // x: 1 to test against the pyramid, y, z: clip units a metre spans in x and y (over w), w: 1 when the picture is this frame's (what is past its edge is not seen)
  pyr: vec4;                // x, y: texels of the pyramid's level 0, z, w: the depth at w metres is z + w / metres
  few: vec4;                // x: the widest voxel (pixels) whose shape does not show, y: 1 / the voxels' error bound (in units of the bound tau), z: 1 when the view or the resident pages changed since the last frame, w: the least distance of an error test (m): in a shadow cascade an error of its floor (texels) or less passes at any distance
  wind: vec4;               // x: the time (s), y: the wind's strength, z: 1 when the entries of the draws of small voxels are runs of 64 bricks (the compute raster), else of 64 voxels, w: 1 when `trim` looks at the triangles of the clusters
  cam: array<vec4, 6>;      // a shadow cascade: the planes of the camera's picture, a little wider
  sweep: vec4;              // a shadow cascade: xyz the way the sunlight goes, w the height of the lowest ground; y 0: every caster is drawn
  now: mat4;                // world -> clip of this frame's picture (trim)
  size: vec4;               // x, y: its pixels, z: samples a pixel (trim)
  reach: array<vec4, 16>;   // per clustered batch (four a vec4; the last holds the largest of the rest): how far the wind moves a point (m)
}

declare const sel: uniform<Sel>;
declare const insts: storage<array<Inst>>;
declare const counts: storage<array<u32>>;      // the culling kernel's plants a batch
declare const visible: storage<array<u32>>;     // the culling kernel's plant lists
declare const batchBase: storage<array<u32>>;   // first slot of each batch in `visible`
declare const cmodel: storage<array<vec4u>>;    // per clustered batch: x batch, y first block in ctable, z blocks, w first draw | the global index of its asset's page 0 << 12; after them per draw the wind of its part (floats): x 1 / the model's height (below zero: a stem), y 1 / its radius, z sway, w flutter (both 0: rigid)
declare const cbox: storage<array<vec4>>;       // per page slot and cluster (128 a slot), 2 vec4: the centre and the half sides of the box of its triangles, cards or voxels, in the cluster's frame (m)
declare const ctable: storage<array<u32>>;      // the clusters of usable pages in blocks (src/units/blocks.ts): per block BLOCK words, and at the places these name the clusters (page slot << 8 | cluster index) and the global pages of their children
declare const usable: storage<array<u32>>;      // per global page: its slot + 1 when it and its dependencies are resident, or 0
declare const pages: storage<array<u32>>;       // the page pool
declare const pinst: storage<array<vec4>>;      // per part instance, 4 vec4: (p.xyz, scale), q, cell sphere (model space), (cell error or -1, part, 0, 0); after the instances the runs, 2 vec4 each: cell sphere, (cell error or -1, first instance, instances, 0)
declare const cinst: storage<array<vec4u>>;     // per clustered batch: x first vec4 of its runs in pinst, y runs, z first entry of its asset's parts in lpart
declare const lpart: storage<array<vec2u>>;     // per (asset, part): x first block in ctable, y blocks
declare const runs: storage<array<u32>>;       // the runs openRuns kept, for chooseInst: from word 2, two words a run: the plant, batch << 20 | run
declare const runsOut: storage<array<atomic<u32>>, "read_write">;   // the same buffer; [0] the runs asked for (0 after runArgs)
declare const work: storage<array<u32>, "read_write">;            // [0] list entries asked for (more than list holds: some are not drawn), [1] the phase's first entry in found, [2] entries that wait for phase 2, [3] the bits of the bound's factor and [4] 1 while the redo measures (copies: each thread of the cut reads them, and a read beside the atomic counters of nfound is slow), [5] list entries asked for in phase 1, [6] entries found (capped), [7] the runs in `runs`, [8 + j] first plant of
                                                                   // batch j
declare const disp: storage<array<u32>, "read_write">;            // [0..2] dispatch of choose, [3..5] of scatter, [6..8] of chooseInst, [9..11] of chooseLate, [12..14] of the redo's choose (indirect: bound by prep, judge, runArgs and sort only)
declare const found: storage<array<vec4u>, "read_write">;         // x plant, y slot << 8 | cluster, z draw, w list entries (1, or a voxel cluster's runs of 64 voxels, or its bricks) | (instance + 1) << 8; past the capacity: the clusters that wait for phase 2
declare const nfound: storage<array<atomic<u32>>, "read_write">;  // [0] entries in found, [1] instances tested, [2] instances past the cell test, [3] aggregate clusters drawn, [4] triangles (or cards) and [5] voxels of the clusters drawn, [6] clusters that waited for phase 2, [7] those of them that were drawn,
                                                                   // [8] list entries asked for, [9] clusters of the runs that `runs` does not hold; kept from frame to frame: [10] the bits of the bound's factor, [11] cuts done again, [12] clusters (or list entries, when more) dropped (sort), [13] the clusters asked for at the first try of the last redo, [14] the bits of the largest factor that is known not to fit in this view (0: none; the factor in use: no factor fits), [15] 1: no factor fitted at the last redo;
                                                                   // [16 + i] and [16 + STEPS + i]: clusters and list entries that start (or end, below zero) at the factor 2^(i / 8)
declare const dcount: storage<array<atomic<u32>>, "read_write">;  // per draw: clusters found, then (scatter) the cursor
declare const dstart: storage<array<u32>, "read_write">;          // per draw: first entry of its run in list
declare const dargs: storage<array<u32>, "read_write">;           // per draw: vertexCount, instanceCount, firstVertex, firstInstance
declare const list: storage<array<u32>, "read_write">;            // the entry of `found` << 8 | run of 64 voxels or brick, by draw
declare const hzb: texture_2d<f32>;             // the depth pyramid (hzb.shade.ts): the farthest depth under a texel
declare const want: storage<array<atomic<u32>>, "read_write">;    // per global page: the bits of the largest projected error that wants it

declare const tris: storage<array<u32>, "read_write">;    // the clusters `trim` looks at, of room for a ninth of its words: their entries in found, then 8 words each: the mask of the triangles to draw, and of those that wait (after phase 2: that it draws)
declare const parts: storage<array<Part>>;                // per draw (info.y: 1 for a two-sided part)

const STEPS: u32 = 128;   // steps of the bound's factor, eight an octave
const TRIS: u32 = 272;    // the word of nfound that counts the clusters for trim (after the steps); the next one: those of them that trim's first phase draws nothing of, because the pyramid hides what is left
const CHUNK: u32 = 32;    // triangles of a list entry (mesh.shade.ts vsCluster): 96 vertices
const LAG: f32 = 4.;
const BLOCK: u32 = 14;   // words of a block in ctable (block)

@compute([1, 1, 1])
export function prep(): void {
  const n = u32(sel.opts.x);
  let total: u32 = 0;
  for (let j: u32 = 0; j < n; j++) {
    work[8 + j] = total;
    total = total + counts[cmodel[j].x];
  }
  work[8 + n] = total;
  work[1] = 0;
  work[3] = atomicLoad(nfound[10]);
  work[4] = 0;
  disp[0] = min(total, 65535);
  disp[1] = (total + 65534) / 65535;
  disp[2] = 1;
}

// Whether a box (centre c, half sides ax, ay, az, grown by the wind's reach r) lies behind the pyramid's picture: its outline
// on the screen against the farthest depth of the at most 4 x 4 texels under it. A box at the lens is not judged, nor (last
// frame's picture) one that reaches past the picture's edge.
function behind(c: vec3, ax: vec3, ay: vec3, az: vec3, r: f32): bool {
  const g = sel.prev * vec4(c, 1.);
  const gx = sel.prev * vec4(ax, 0.);
  const gy = sel.prev * vec4(ay, 0.);
  const gz = sel.prev * vec4(az, 0.);
  const wn = g.w - abs(gx.w) - abs(gy.w) - abs(gz.w) - r;
  if (wn < 0.2) {
    return false;
  }
  let a = vec2(4.);
  let b = vec2(-4.);
  for (let k: u32 = 0; k < 8; k++) {
    const p = g + gx * select(-1., 1., (k & 1) != 0) + gy * select(-1., 1., (k & 2) != 0) + gz * select(-1., 1., (k & 4) != 0);
    a = min(a, p.xy / p.w);
    b = max(b, p.xy / p.w);
  }
  a = a - r * sel.occ.yz / wn;
  b = b + r * sel.occ.yz / wn;
  if (sel.occ.w < 0.5 && (a.x < -1. || a.y < -1. || b.x > 1. || b.y > 1.)) {
    return false;
  }
  // a texel (two pixels at most) wider: a splat's square passes its voxel by less
  return covered(a, b, wn, 1.);
}
// whether the picture of the pyramid lies in front of w metres everywhere between a and b (its clip space), `wide` texels wider
function covered(a: vec2, b: vec2, wn: f32, wide: f32): bool {
  const size = sel.pyr.xy;
  const t0 = clamp(vec2(a.x * 0.5 + 0.5, 0.5 - b.y * 0.5) * size - wide, vec2(0.), size - 1.);
  const t1 = clamp(vec2(b.x * 0.5 + 0.5, 0.5 - a.y * 0.5) * size + wide, vec2(0.), size - 1.);
  const span = max(t1.x - t0.x, t1.y - t0.y);
  const lv = u32(ceil(log2(max(span / 3., 1.))));
  const top = textureDimensions(hzb, lv) - vec2u(1, 1);
  const x0 = min(u32(t0.x) >> lv, top.x);
  const x1 = min(u32(t1.x) >> lv, top.x);
  const y0 = min(u32(t0.y) >> lv, top.y);
  const y1 = min(u32(t1.y) >> lv, top.y);
  let far: f32 = 0.;
  for (let y: u32 = y0; y <= y1; y++) {
    for (let x: u32 = x0; x <= x1; x++) {
      far = max(far, textureLoad(hzb, vec2u(x, y), lv).x);
    }
  }
  return sel.pyr.z + sel.pyr.w / wn > far;
}
// Whether a caster's shadow may lie in the camera's picture: the caster of radius r at c, and all that lies between it and
// the lowest ground down the sunlight. A cascade leaves the other casters out
function throws(c: vec3, r: f32): bool {
  if (sel.sweep.y >= 0.) {
    return true;
  }
  const way = max(c.y + r - sel.sweep.w, 0.) / max(-sel.sweep.y, 0.05);
  for (let k = 0; k < 6; k++) {
    const pl = sel.cam[k];
    if (dot(pl.xyz, c) + pl.w + max(dot(pl.xyz, sel.sweep.xyz) * way, 0.) < -r) {
      return false;
    }
  }
  return true;
}
// How far the wind moves the point p of a plant in draw d this frame, as mesh.shade.ts placeWith does (xyz), and how much more
// or less a point of the same part within rad metres may move (w): the slope of windOffset, at most twice its reach.
function windOf(d: u32, it: Inst, p: vec3, rad: f32): vec4 {
  const k = cmodel[u32(sel.opts.x) + d];
  const sway = bitcast<f32>(k.z);
  const flutter = bitcast<f32>(k.w);
  if (sel.wind.y * (sway + flutter) <= 0.) {
    return vec4(0.);
  }
  const high = bitcast<f32>(k.x);
  const back = Quat.of(it.q.xyzw).inverse();
  const local = back.rotate(p - it.p.xyz) / it.p.w;
  const h = clamp(local.y * abs(high), 0., 1.);
  const r = clamp(length(local.xz) * bitcast<f32>(k.y), 0., 1.);
  const free = select(h ** 1.3 * (0.55 + 0.45 * r), h ** 1.6 * (0.5 + 0.5 * r), high < 0.);
  const slope = sway * (2.42 * (1.6 * abs(high) + 0.5 * bitcast<f32>(k.y)) / it.p.w + 0.15);
  const more = min(rad * slope, 2.42 * sway) + min(rad * 6., 2.92) * flutter;
  return vec4(windOffset(p, free, it.m.y, flutter, sel.wind.x, sway) * sel.wind.y, more * sel.wind.y);
}
// how far the wind may move a point of batch j's plants (m)
function reachOf(j: u32): f32 {
  const k = min(j, 63);
  return sel.reach[k / 4][k % 4];
}

function project(c: vec3, r: f32, e: f32): f32 {
  return e * sel.eye.w / max(length(sel.eye.xyz - c) - r, sel.few.w);
}

@compute([64, 1, 1])
export function choose(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const n = u32(sel.opts.x);
  const w = wid.x + wid.y * 65535;
  if (w >= work[8 + n]) {
    return;
  }
  let j: u32 = 0;
  for (let k: u32 = 1; k < n; k++) {
    if (work[8 + k] <= w) {
      j = k;
    }
  }
  const cm = cmodel[j];
  const ii = visible[batchBase[cm.x] + (w - work[8 + j])];
  const it = insts[ii];
  const mode = u32(sel.mode.x);
  const rise = factor() * it.grown();
  const measure = work[4] == 1;
  // (a value, as tq in chooseInst: the compiler makes `block` and what it calls once more for a rotation that stays in its buffer)
  const q = Quat.of(it.q.xyzw);
  for (let c: u32 = lid; c < cm.z; c = c + 64) {
    block(cm.y + c * BLOCK, cm.w >> 12, cm.w & 4095, ii, it.p.xyz, q, it.p.w, mode, 0, reachOf(j), rise, 1e30, measure);
  }
}

// One block of clusters: at most 16 of one part and level that lie together, all voxels or none, all under a voxel group or
// none. Its words: 0 its clusters' place in ctable, 1 their number, 2 the largest parent error, 3 how far the parents' spheres reach from the
// block's middle, 4 the smallest own error (0: one of them has no usable children), 5 how far the own spheres' centres lie from
// the middle, 6 flags (1 voxels, 2 under a voxel group), 7 the radius that holds its triangles, cards and voxels, 8 the
// place and 9 the number of its children's pages, 10 to 12 the middle, 13 the largest own error.
// The block is left out when its bounds say so for every cluster: out of the view, all under a parent that is fine enough, or
// all with an error that is too large and children to draw in their place (whose pages are then marked as wanted).
function block(b: u32, base: u32, d0: u32, ii: u32, tp: vec3, tq: Quat, s: f32, mode: u32, tag: u32, reach: f32, rise: f32, lim: f32, measure: bool): void {
  const v = shut(b, tp, tq, s, mode, reach, rise, measure);
  if (v > 0.) {
    if (sel.opts.w > 0.5) {
      for (let k: u32 = 0; k < ctable[b + 9]; k++) {
        atomicMax(want[ctable[ctable[b + 8] + k]], bitcast<u32>(min(v, 1e6)));
      }
    }
    return;
  }
  if (v < 0.) {
    return;
  }
  const at = ctable[b];
  const many = ctable[b + 1];
  for (let k: u32 = 0; k < many; k++) {
    consider(ctable[at + k], base, d0, ii, tp, tq, s, mode, tag, reach, rise, lim, measure);
  }
}
// what the bounds of a block say. 0: its clusters are to be looked at, -1: none is drawn, over 0: their children are drawn, and
// this is the largest error (over the bound) that wants them
function shut(b: u32, tp: vec3, tq: Quat, s: f32, mode: u32, reach: f32, rise: f32, measure: bool): f32 {
  const c = tp + tq.rotate(vec3(bitcast<f32>(ctable[b + 10]), bitcast<f32>(ctable[b + 11]), bitcast<f32>(ctable[b + 12])) * s);
  const most = bitcast<f32>(ctable[b + 13]) * s;
  const rad = bitcast<f32>(ctable[b + 7]) * s + reach + most;
  for (let k = 0; k < 6; k++) {
    const pl = sel.planes[k];
    if (dot(pl.xyz, c) + pl.w < -rad) {
      return -1.;
    }
  }
  if (!throws(c, rad)) {
    return -1.;
  }
  if (mode == 0 && !measure) {
    const d = length(sel.eye.xyz - c);
    const flags = ctable[b + 6];
    const tri = max(rise / LAG, 1.);
    const kp = sel.eye.w * s * select(1. / tri, sel.few.y / rise, flags != 0);
    if (bitcast<f32>(ctable[b + 2]) * kp <= max(d - bitcast<f32>(ctable[b + 3]) * s, sel.few.w)) {
      return -1.;   // each parent's error is at most its bound: an ancestor is drawn
    }
    const ko = sel.eye.w * s * select(1. / tri, sel.few.y / rise, (flags & 1) != 0);
    if (bitcast<f32>(ctable[b + 4]) * ko > max(d + bitcast<f32>(ctable[b + 5]) * s, sel.few.w)) {
      // each own error is over its bound, and the children are there: they are drawn
      return max(most * ko / s / max(d - rad, 0.0001), 0.000001);
    }
  }
  return 0.;
}

// whether the box of cluster e, grown by r, touches the view (a cascade: and throws a shadow into the picture)
function inView(tp: vec3, tq: Quat, s: f32, e: u32, r: f32): bool {
  const bx = ((e >> 8) * 128 + (e & 255)) * 2;
  const bc = tp + tq.rotate(cbox[bx].xyz * s);
  const bh = cbox[bx + 1].xyz * s;
  const ax = tq.rotate(vec3(bh.x, 0., 0.));
  const ay = tq.rotate(vec3(0., bh.y, 0.));
  const az = tq.rotate(vec3(0., 0., bh.z));
  for (let k = 0; k < 6; k++) {
    const pl = sel.planes[k];
    if (dot(pl.xyz, bc) + pl.w < -(abs(dot(pl.xyz, ax)) + abs(dot(pl.xyz, ay)) + abs(dot(pl.xyz, az)) + r)) {
      return false;
    }
  }
  return throws(bc, length(bh) + r);
}

// The projected errors of the cluster at word r, over their bounds: x its parent's, y its own, z its own before the bound (pixels
// over the bound tau). The transform is that of `consider`.
function errorsOf(r: u32, w13: u32, tp: vec3, tq: Quat, s: f32, mode: u32, rise: f32): vec3 {
  const vox = hasBit(w13, 24);
  const voxParent = hasBit(w13, 25);    // a triangle or card cluster whose parent group is voxels
  const voxFirst = hasBit(w13, 26);     // a voxel cluster made from triangle or card members
  const pr = vec4(bitcast<f32>(pages[r + 5]), bitcast<f32>(pages[r + 6]), bitcast<f32>(pages[r + 7]), bitcast<f32>(pages[r + 8]));
  const pe = bitcast<f32>(pages[r + 9]);
  const ow = vec4(bitcast<f32>(pages[r]), bitcast<f32>(pages[r + 1]), bitcast<f32>(pages[r + 2]), bitcast<f32>(pages[r + 3]));
  const oe = bitcast<f32>(pages[r + 4]);
  const oc = tp + tq.rotate(ow.xyz * s);
  // the projected errors of the parent and of the cluster itself; the modes change them (B3b part 2):
  // mesh: a voxel cluster is never drawn and always wants its children; a cluster under a voxel group never yields to it.
  // voxel: the voxel clusters made from triangles (or cards) are the leaves; every other voxel cluster wants its children;
  // a triangle or card cluster is drawn only as a root (a part with no voxel level).
  let pp = project(tp + tq.rotate(pr.xyz * s), pr.w * s, pe * s);
  let po = project(oc, ow.w * s, oe * s);
  const poRaw = po;
  // a group of voxels has a bound of its own; its members (the parents' side) and the clusters made from it (their own side)
  // read the same bound, so it switches as a whole
  const tri = max(rise / LAG, 1.);
  pp = select(pp / tri, pp * sel.few.y / rise, vox || voxParent);
  po = select(po / tri, po * sel.few.y / rise, vox);
  if (mode == 1) {
    if (vox) {
      pp = 1e30;
      po = max(po, 2.);
    } else if (voxParent) {
      pp = 1e30;
    }
  } else if (mode == 2) {
    if (vox) {
      pp = 1e30;
      po = select(max(po, 2.), 0., voxFirst);
    } else {
      pp = select(0., 1e30, pe > 1e37);
      po = 0.;
    }
  }
  return vec3(pp, po, poRaw);
}
// the list entries of cluster e: 1, or a voxel cluster's runs of 64 voxels, or (small) its bricks
function voxelsOf(e: u32, r: u32, w13: u32): u32 {
  const lb = (e >> 8) * 16384 + pages[r + 11] / 4 + ((w13 & 255) - 1) * 4;
  return (pages[lb + 1] >> 16) + countOneBits(pages[lb + 2]) + countOneBits(pages[lb + 3]);
}
// The kind of draw that takes a voxel cluster whose error projects to po times the bound tau: 1 the part's voxel draw (draws +
// part), 2 its brick draw (2 draws + part: a brick projects to at most two pixels), 3 the draw of one triangle a voxel, or the
// compute raster (3 draws + part: voxels of at most sel.few.x pixels)
function kindOf(w13: u32, po: f32): u32 {
  const edgeErr = hasBit(w13, 29);     // its error is one voxel edge, not a brick's four (the hero builder)
  return select(select(u32(1), u32(3), po * select(0.25, 1., edgeErr) * sel.mode.z <= sel.few.x), u32(2), po * select(1., 4., edgeErr) * sel.mode.z <= 2.);
}
// its list entries, of nv voxels: its runs of 64 voxels, its bricks (kind 2), or (kind 3 of the compute raster) its runs of 64 bricks
function entriesOf(w13: u32, nv: u32, po: f32): u32 {
  const kind = kindOf(w13, po);
  return select(select((nv + 63) / 64, ((w13 & 255) + 63) / 64, kind == 3 && sel.wind.z > 0.5), w13 & 255, kind == 2);
}
// the list entries of a triangle or card cluster: 96 vertices each
function chunksOf(w13: u32): u32 {
  return (select(bits(w13, 8, 8) * 3, (w13 & 255) * 6, hasBit(w13, 27)) + 3 * CHUNK - 1) / (3 * CHUNK);
}
// a cluster in the steps of the measure: drawn from the step at which its own error fits to the step at which its parent's does
function step(po: f32, pp: f32, vox: bool, voxParent: bool, kids: bool, lim: f32, rise: f32, nb: u32): void {
  const a = stepOf(select(0., select(lagged(po, rise), po, vox), kids));
  const b = stepOf(min(select(lagged(pp, rise), pp, vox || voxParent), lim));
  if (a < b) {
    atomicAdd(nfound[16 + a], 1);
    atomicAdd(nfound[16 + STEPS + a], nb);
    if (b < STEPS) {
      atomicSub(nfound[16 + b], 1);
      atomicSub(nfound[16 + STEPS + b], nb);
    }
  }
}
// The clusters of one part instance whose run `runs` does not hold, counted as `block` and `consider` would draw them
function tally(b: u32, base: u32, tp: vec3, tq: Quat, s: f32, mode: u32, reach: f32, rise: f32, lim: f32, measure: bool): void {
  if (shut(b, tp, tq, s, mode, reach, rise, measure) != 0.) {
    return;
  }
  for (let k: u32 = 0; k < ctable[b + 1]; k++) {
    const e = ctable[ctable[b] + k];
    const r = (e >> 8) * 16384 + 4 + (e & 255) * 16;
    const w13 = pages[r + 13];
    const vox = hasBit(w13, 24);
    const er = errorsOf(r, w13, tp, tq, s, mode, rise);
    const kids = bitcast<f32>(pages[r + 4]) > 0. && usable[base + pages[r + 10]] != 0;
    if (er.x > 1. && !(mode == 1 && vox) && !(kids && er.y > 1. && !measure) && inView(tp, tq, s, e, reach)) {
      let nb = chunksOf(w13);
      if (vox) {
        nb = entriesOf(w13, voxelsOf(e, r, w13), er.z);
      }
      if (measure) {
        step(er.y, er.x, vox, hasBit(w13, 25), kids, lim, rise, nb);
      } else {
        atomicAdd(nfound[9], 1);
        atomicAdd(nfound[8], nb);
      }
    }
  }
}

// One cluster through the cut rule, for a plant (tag 0) or for a part instance of it (tag: the instance + 1). The
// transform takes a point x of the cluster's frame to tp + tq.rotate(x * s). base: the global index of the asset's
// page 0; d0: the batch's first draw. rise: the factor of the error bound. lim: the error over the bound under which the whole
// instance is not drawn. measure: only count (the redo's first pass).
function consider(e: u32, base: u32, d0: u32, ii: u32, tp: vec3, tq: Quat, s: f32, mode: u32, tag: u32, reach: f32, rise: f32, lim: f32, measure: bool): void {
  const r = (e >> 8) * 16384 + 4 + (e & 255) * 16;
  const w13 = pages[r + 13];
  const vox = hasBit(w13, 24);
  const voxParent = hasBit(w13, 25);    // a triangle or card cluster whose parent group is voxels
  const instKids = hasBit(w13, 28);    // an aggregate's first level: its children are part instances, always usable
  const oe = bitcast<f32>(pages[r + 4]);
  const child = base + select(pages[r + 10], u32(0), instKids);
  const er = errorsOf(r, w13, tp, tq, s, mode, rise);
  const pp = er.x;
  const po = er.y;
  const poRaw = er.z;
  // the parent's error is under a pixel: an ancestor of this cluster is drawn in its place
  if (pp <= 1.) {
    return;
  }
  if (oe > 0. && po > 1. && sel.opts.w > 0.5 && !instKids && !measure) {
    // the camera's cut wants the children's page: to fetch it, or (resident) to keep it. Only for what is in the view
    if (inView(tp, tq, s, e, reach + oe * s)) {
      atomicMax(want[child], bitcast<u32>(min(po, 1e6)));
    }
  }
  if (mode == 1 && vox) {
    return;   // mesh: never a voxel (its children are wanted above; an aggregate's instances are drawn by chooseInst)
  }
  const kids = oe > 0. && (instKids || usable[child] != 0);
  if (kids && po > 1. && !measure) {
    return;   // its children are drawn in its place
  }
  // the view: the box of what the cluster holds (its error's sphere does not hold all of it)
  const bx = ((e >> 8) * 128 + (e & 255)) * 2;
  const bc = tp + tq.rotate(cbox[bx].xyz * s);
  const bh = cbox[bx + 1].xyz * s;
  const ax = tq.rotate(vec3(bh.x, 0., 0.));
  const ay = tq.rotate(vec3(0., bh.y, 0.));
  const az = tq.rotate(vec3(0., 0., bh.z));
  if (!inView(tp, tq, s, e, reach)) {
    return;
  }
  if (instKids && !measure) {
    atomicAdd(nfound[3], 1);
  }
  // a voxel cluster: its last brick holds the count of its voxels (the first voxel's place and the mask)
  let nv: u32 = 0;
  if (vox) {
    nv = voxelsOf(e, r, w13);
  }
  {
    const nb = select(chunksOf(w13), entriesOf(w13, nv, poRaw), vox);
    const part = d0 + bits(w13, 16, 8);
    const d = part + select(u32(0), u32(sel.opts.z) * kindOf(w13, poRaw), vox);
    if (measure) {
      step(po, pp, vox, voxParent, kids, lim, rise, nb);
      return;
    }
    const f = vec4u(ii, e, d, nb | (tag << 8));
    atomicAdd(nfound[8], nb);
    // where the wind has it now. What this phase holds back wrongly, phase 2 draws: no margin. (trim tests triangles one by one)
    if (sel.occ.x > 0.5 && (vox || sel.wind.w < 0.5) && behind(bc + windOf(part, insts[ii], bc, 0.).xyz, ax, ay, az, 0.)) {
      const l = atomicAdd(nfound[6], 1);
      if (l < u32(sel.opts.y)) {
        found[u32(sel.opts.y) + l] = f;
      }
      return;
    }
    emit(f, select(bits(w13, 8, 8), u32(0), vox), nv);
  }
}
// the first step whose factor is at least x (measure: the factor in use is 1)
function stepOf(x: f32): u32 {
  return u32(ceil(clamp(log2(clamp(x, 1., 1e30)) * 8., 0., f32(STEPS))));
}
// the factor (over the one in use) at which the error x of a triangle or card cluster, over its bound, comes to 1
function lagged(x: f32, rise: f32): f32 {
  const y = x * max(rise / LAG, 1.);
  return select(y * LAG, 0., y <= 1.) / rise;
}
function factor(): f32 {
  return max(bitcast<f32>(work[3]), 1.);
}
// whether the cut fits its lists; if not, the redo's dispatches
@compute([1, 1, 1])
export function judge(): void {
  const cap = sel.opts.y;
  const lcap = sel.mode.y;
  const past = atomicLoad(nfound[9]);   // clusters of runs that found no room: the cut does not fit, however few they are
  const asked = atomicLoad(nfound[0]) + atomicLoad(nfound[6]) + past;
  const listed = atomicLoad(nfound[8]);
  const use = max(max(f32(asked) / cap, f32(listed) / lcap), select(0., 1.001, past > 0));
  const rise = factor();
  if (sel.few.z > 0.5) {
    atomicStore(nfound[14], 0);   // another view or other pages: nothing is known
  }
  const known = bitcast<f32>(atomicLoad(nfound[14]));
  const redo = (use > 1. && rise > known) || ((use < 0.25 || atomicLoad(nfound[15]) == 1) && rise > 1.1 * max(known, 1.));
  for (let k: u32 = 0; k < 3; k++) {
    disp[12 + k] = select(u32(0), disp[k], redo);
  }
  work[4] = select(u32(0), u32(1), redo);
  if (!redo) {
    const lower = max(rise * clamp(sqrt(use / 0.75), 0.9, 0.98), 1.);
    atomicStore(nfound[10], bitcast<u32>(select(rise, lower, use < 0.75 && lower > known)));
    return;
  }
  work[3] = bitcast<u32>(f32(1.));
  atomicStore(nfound[13], asked);
  if (use > 1.) {
    atomicStore(nfound[14], bitcast<u32>(rise));
  }
  atomicAdd(nfound[11], 1);
  atomicStore(nfound[TRIS], 0);
  for (let k: u32 = 0; k < 10; k++) {
    atomicStore(nfound[k], 0);
  }
  for (let k: u32 = 0; k < 2 * STEPS; k++) {
    atomicStore(nfound[16 + k], 0);
  }
  for (let d: u32 = 0; d < u32(sel.opts.z) * 4; d++) {
    atomicStore(dcount[d], 0);
  }
  if (sel.opts.w > 0.5) {
    for (let k: u32 = 0; k < want.length; k++) {
      atomicStore(want[k], 0);
    }
  }
}
// the smallest factor whose cut fits, from the measure
@compute([1, 1, 1])
export function pick(): void {
  if (work[4] == 0) {
    return;
  }
  let n: u32 = 0;
  let m: u32 = 0;
  let at: u32 = STEPS;
  // over a factor that this view overflowed at: the measure does not know the room of `runs` (openRuns), only that of the clusters
  const known = bitcast<f32>(atomicLoad(nfound[14]));
  for (let i: u32 = 0; i < STEPS; i++) {
    n = n + atomicLoad(nfound[16 + i]);
    m = m + atomicLoad(nfound[16 + STEPS + i]);
    if (at == STEPS && f32(n) <= sel.opts.y * 0.9 && f32(m) <= sel.mode.y * 0.9 && exp2(f32(i) / 8.) > known) {
      at = i;
    }
  }
  const fits = at < STEPS;
  if (!fits) {
    // the smallest step whose cut is as small as the coarsest one's (n, m)
    let a: u32 = 0;
    let b: u32 = 0;
    for (let i: u32 = 0; i < STEPS; i++) {
      a = a + atomicLoad(nfound[16 + i]);
      b = b + atomicLoad(nfound[16 + STEPS + i]);
      if (at == STEPS && a <= n && b <= m) {
        at = i;
      }
    }
  }
  atomicStore(nfound[15], select(u32(1), 0, fits));
  const rise = exp2(f32(at) / 8.);
  work[3] = bitcast<u32>(rise);
  work[4] = 0;
  atomicStore(nfound[10], work[3]);
  // the step before this one does not fit (step 0 has none); when none fits, neither does this one
  atomicStore(nfound[14], bitcast<u32>(select(rise, max(known, select(0., rise / 1.0905, at > 0)), fits)));
}
// a cluster to draw, of nt triangles (or cards) or nv voxels
function emit(f: vec4u, nt: u32, nv: u32): void {
  const o = atomicAdd(nfound[0], 1);
  atomicAdd(nfound[5], nv);
  if (o < u32(sel.opts.y)) {
    if (nt > 0 && sel.wind.w > 0.5) {
      const t = atomicAdd(nfound[TRIS], 1);
      if (t < tris.length / 9) {
        tris[t] = o;
        found[o] = vec4u(f.xyz, f.w - (f.w & 255));   // no entry of its own in the list: trim counts them
        return;
      }
    }
    found[o] = f;
    atomicAdd(dcount[f.z], f.w & 255);
  }
  atomicAdd(nfound[4], nt);
}

// phase 2: a cluster that lay behind last frame's picture, against this frame's
@compute([64, 1, 1])
export function chooseLate(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= work[2]) {
    return;
  }
  const f = found[u32(sel.opts.y) + gid.x];
  const it = insts[f.x];
  const r = (f.y >> 8) * 16384 + 4 + (f.y & 255) * 16;
  const w13 = pages[r + 13];
  const vox = hasBit(w13, 24);
  const tag = f.w >> 8;
  const b = (max(tag, 1) - 1) * 4;
  const ip = select(vec4(0., 0., 0., 1.), pinst[b], tag > 0);
  const iq = Quat.of(select(vec4(0., 0., 0., 1.), pinst[b + 1], tag > 0));
  const bx = ((f.y >> 8) * 128 + (f.y & 255)) * 2;
  const pq = Quat.of(it.q.xyzw);
  const c = it.p.xyz + pq.rotate((ip.xyz + iq.rotate(cbox[bx].xyz * ip.w)) * it.p.w);
  const tq = pq.times(iq);
  const bh = cbox[bx + 1].xyz * (ip.w * it.p.w);
  const wind = windOf(f.z % u32(sel.opts.z), it, c, length(bh));
  if (behind(c + wind.xyz, tq.rotate(vec3(bh.x, 0., 0.)), tq.rotate(vec3(0., bh.y, 0.)), tq.rotate(vec3(0., 0., bh.z)), wind.w)) {
    return;
  }
  let nv: u32 = 0;
  if (vox) {
    const lb = (f.y >> 8) * 16384 + pages[r + 11] / 4 + ((w13 & 255) - 1) * 4;
    nv = (pages[lb + 1] >> 16) + countOneBits(pages[lb + 2]) + countOneBits(pages[lb + 3]);
  }
  atomicAdd(nfound[7], 1);
  emit(f, select(bits(w13, 8, 8), u32(0), vox), nv);
}

// engine-geo/2: the runs of part instances to look into, over the visible plants of the batches with an assembly: those in the
// view whose cell's aggregate is too coarse (choose draws the aggregate otherwise). A thread tests a run, so a far plant
// costs its number of runs over 64, and no run of it reaches chooseInst.
@compute([64, 1, 1])
export function openRuns(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const n = u32(sel.opts.x);
  const w = wid.x + wid.y * 65535;
  if (w >= work[8 + n]) {
    return;
  }
  let j: u32 = 0;
  for (let k: u32 = 1; k < n; k++) {
    if (work[8 + k] <= w) {
      j = k;
    }
  }
  const ci = cinst[j];
  if (ci.y == 0) {
    return;
  }
  const ii = visible[batchBase[cmodel[j].x] + (w - work[8 + j])];
  const it = insts[ii];
  const pq = Quat.of(it.q.xyzw);
  const s = it.p.w;
  const mode = u32(sel.mode.x);
  const rise = factor() * it.grown();
  const room = (runsOut.length - 2) / 2;
  for (let c: u32 = lid; c < ci.y; c = c + 64) {
    const cs = pinst[ci.x + c * 2];
    const run = pinst[ci.x + c * 2 + 1];
    let open = true;
    if (run.x >= 0.) {
      // the cell's sphere holds its instances: out of the view, none of them is in it
      const cc = it.p.xyz + pq.rotate(cs.xyz * s);
      for (let p = 0; p < 6; p++) {
        const pl = sel.planes[p];
        if (dot(pl.xyz, cc) + pl.w < -cs.w * s) {
          open = false;
        }
      }
      if (mode == 2 || (mode == 0 && project(cc, cs.w * s, run.x * s) * sel.few.y / rise <= 1.)) {
        open = false;
      }
    }
    if (open) {
      const at = atomicAdd(runsOut[0], 1);
      if (at < room) {
        atomicStore(runsOut[2 + 2 * at], ii);
        atomicStore(runsOut[3 + 2 * at], (j << 20) | c);
      } else {
        // no room: what the run would draw is counted (as in chooseInst)
        let lim: f32 = 1e30;
        if (run.x >= 0. && mode == 0) {
          lim = project(it.p.xyz + pq.rotate(cs.xyz * s), cs.w * s, run.x * s) * sel.few.y / rise;
        }
        for (let i: u32 = u32(run.y); i < u32(run.y) + u32(run.z); i++) {
          const ip = pinst[i * 4];
          const lp = lpart[ci.z + u32(pinst[i * 4 + 3].y)];
          const iq = Quat.of(pinst[i * 4 + 1]);
          const tq = pq.times(iq);
          for (let q: u32 = 0; q < lp.y; q++) {
            tally(lp.x + q * BLOCK, cmodel[j].w >> 12, it.p.xyz + pq.rotate(ip.xyz * s), tq, s * ip.w, mode, reachOf(j), rise, lim, work[4] == 1);
          }
        }
      }
    }
  }
}
// the dispatch of chooseInst, and the count back to zero (a redo that does not run then has no run)
@compute([1, 1, 1])
export function runArgs(): void {
  const asked = atomicLoad(runsOut[0]);
  const many = min(asked, (runsOut.length - 2) / 2);
  atomicStore(runsOut[0], 0);
  work[7] = many;
  disp[6] = min(many, 65535);
  disp[7] = (many + 65534) / 65535;
  disp[8] = 1;
}

// engine-geo/2: one (visible plant, part instance) pair of a batch with an assembly. The instance's model-space transform
// (ip, iq, scale) goes after the plant's: x -> it.p.xyz + it.q.rotate((ip + iq.rotate(x * scale)) * it.p.w).
@compute([64, 1, 1])
export function chooseInst(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const w = wid.x + wid.y * 65535;
  if (w >= work[7]) {
    return;
  }
  const j = runs[3 + 2 * w] >> 20;
  const k = runs[3 + 2 * w] & 0xFFFFF;
  const ci = cinst[j];
  const cm = cmodel[j];
  const ii = runs[2 + 2 * w];
  const it = insts[ii];
  const pq = Quat.of(it.q.xyzw);
  const s = it.p.w;
  const cs = pinst[ci.x + k * 2];
  const run = pinst[ci.x + k * 2 + 1];
  const first = u32(run.y);
  const many = u32(run.z);
  const mode = u32(sel.mode.x);
  const rise = factor() * it.grown();
  const measure = work[4] == 1;
  let lim: f32 = 1e30;
  if (lid == 0 && !measure) {
    atomicAdd(nfound[1], many);
  }
  if (run.x >= 0. && mode == 0) {
    // the run has a cell: its aggregate stands for it (choose) while the cell's error projects to the bound or less (openRuns)
    lim = project(it.p.xyz + pq.rotate(cs.xyz * s), cs.w * s, run.x * s) * sel.few.y / rise;
  }
  if (lid == 0 && !measure) {
    atomicAdd(nfound[2], many);
  }
  let seq: u32 = lid;   // this thread's next block, counted from the start of the instance at hand
  for (let i: u32 = first; i < first + many; i++) {
    const ip = pinst[i * 4];
    const lp = lpart[ci.z + u32(pinst[i * 4 + 3].y)];
    const tp = it.p.xyz + pq.rotate(ip.xyz * s);
    const iq = Quat.of(pinst[i * 4 + 1]);
    const tq = pq.times(iq);
    for (; seq < lp.y; seq = seq + 64) {
      block(lp.x + seq * BLOCK, cm.w >> 12, cm.w & 4095, ii, tp, tq, s * ip.w, mode, i + 1, reachOf(j), rise, lim, measure);
    }
    seq = seq - lp.y;
  }
}

// the draws in 64 shares: what each asks for (sums, a thread a share), then (sort) each share from the sums before it
function shareOf(nd: u32): u32 {
  return (nd + 63) / 64;
}
@compute([64, 1, 1])
export function sums(lid: builtin<"local_invocation_index">): void {
  const nd = u32(sel.opts.z) * 4;
  const per = shareOf(nd);
  let k: u32 = 0;
  for (let d = lid * per; d < min((lid + 1) * per, nd); d++) {
    k = k + atomicLoad(dcount[d]);
  }
  work[9 + u32(sel.opts.x) + lid] = k;
}
@compute([64, 1, 1])
export function sort(lid: builtin<"local_invocation_index">): void {
  const nd = u32(sel.opts.z) * 4;   // the triangle and card draws, the voxel draws, the brick draws, the draws of voxels of a pixel
  const per = shareOf(nd);
  const cap = u32(sel.mode.y);
  const late = sel.mode.w > 0.5;   // phase 2 goes on where phase 1 ended
  let at: u32 = select(u32(0), work[5], late);
  for (let k: u32 = 0; k < lid; k++) {
    at = at + work[9 + u32(sel.opts.x) + k];
  }
  for (let d = lid * per; d < min((lid + 1) * per, nd); d++) {
    const k = atomicLoad(dcount[d]);
    dstart[d] = at;
    // (vertices an instance: 32 triangles, 64 voxels, a brick, 64 small voxels)
    dargs[d * 4] = select(select(select(3 * CHUNK, u32(384), d >= u32(sel.opts.z)), u32(6), d >= u32(sel.opts.z) * 2), u32(192), d >= u32(sel.opts.z) * 3);
    dargs[d * 4 + 1] = min(k, cap - min(at, cap));
    dargs[d * 4 + 2] = 0;
    dargs[d * 4 + 3] = 0;
    at = at + k;
    atomicStore(dcount[d], 0);
  }
  // the last share ends where the list ends
  if (lid != 63) {
    return;
  }
  const first = select(u32(0), work[6], late);
  work[0] = at;
  if (!late) {
    // what the picture lacks: the clusters past the room of `found` and of `runs`, or the list entries past that of `list`
    const past = atomicLoad(nfound[9]);
    const asked = atomicLoad(nfound[0]) + atomicLoad(nfound[6]);
    const listed = atomicLoad(nfound[8]);
    atomicStore(nfound[12], max(past + asked - min(asked, u32(sel.opts.y)), listed - min(listed, cap)));
  }
  if (!late) {
    work[5] = at;
    work[work.length - 1] = atomicLoad(nfound[8]) + atomicLoad(nfound[TRIS]);   // (phase 2 of trim may start an entry of its own)
  }
  const total = min(atomicLoad(nfound[0]), u32(sel.opts.y));
  disp[3] = (total - first + 63) / 64;
  disp[4] = 1;
  disp[5] = 1;
  work[1] = first;
  work[6] = total;
  const wait = min(atomicLoad(nfound[6]), u32(sel.opts.y));
  work[2] = wait;
  disp[9] = (wait + 63) / 64;
  disp[10] = 1;
  disp[11] = 1;
}

@compute([64, 1, 1])
export function scatter(gid: builtin<"global_invocation_id">): void {
  const i = gid.x + work[1];
  if (i >= work[6]) {
    return;
  }
  const f = found[i];
  const nb = f.w & 255;
  const at = dstart[f.z] + atomicAdd(dcount[f.z], nb);
  const cap = u32(sel.mode.y);
  for (let k: u32 = 0; k < nb; k++) {
    if (at + k < cap) {
      list[at + k] = (i << 8) | k;
    }
  }
}

// The triangles of the camera's clusters, one by one: a cluster of leaves holds many that no sample sees. trimArgs, then trim
// (a workgroup a cluster) puts a mask of the triangles to draw into `tris`, then trimList writes the list entries: a chunk of
// 32 of the mask's triangles each, marked by bit 7. In phase 1 a triangle behind last frame's picture waits (the second mask);
// phase 2 tests it against this frame's, with the clusters that phase 1 held back.
@compute([1, 1, 1])
export function trimArgs(): void {
  const L = work.length;
  const first = select(u32(0), work[L - 2], sel.mode.w > 0.5);
  const n = min(atomicLoad(nfound[TRIS]), tris.length / 9);
  work[L - 3] = first;
  work[L - 2] = n;
  disp[15] = min(n, 1024);
  disp[16] = (n + 1023) / 1024;
  disp[17] = 1;
  disp[18] = (n + 63) / 64;
  disp[19] = 1;
  disp[20] = 1;
}
let draw: workgroup<array<atomic<u32>, 4>>;
let wait: workgroup<array<atomic<u32>, 4>>;

// vertex i of a triangle cluster in the world, as mesh.shade.ts vsCluster places it. d: its draw, vb: the first word of its
// vertices. (A table of the vertices for the workgroup costs more than a vertex that three triangles compute three times.)
function cornerOf(i: u32, vb: u32, d: u32, it: Inst, ip: vec4, iq: Quat): vec3 {
  const w0 = pages[vb + i * 3];
  const local = parts[d].qmin.xyz + shorts3(w0, pages[vb + i * 3 + 1]) * parts[d].qstep.xyz;
  const q = Quat.of(it.q.xyzw);
  const p = it.p.xyz + q.rotate((ip.xyz + iq.rotate(local * ip.w)) * it.p.w);
  return p + windOf(d, it, p, 0.).xyz;
}
// a triangle in the world: 0 no sample of the picture can see it, 1 it is drawn, 2 it lies behind the pyramid's picture
function seen(pa: vec3, pb: vec3, pc: vec3, two: bool): u32 {
  const a: vec4 = sel.now * vec4(pa, 1.);
  const b: vec4 = sel.now * vec4(pb, 1.);
  const c: vec4 = sel.now * vec4(pc, 1.);
  if (min(min(a.w, b.w), c.w) < 0.16) {
    return select(u32(1), u32(0), max(max(a.w, b.w), c.w) < 0.1);
  }
  const na = a.xy / a.w;
  const nb = b.xy / b.w;
  const nc = c.xy / c.w;
  const area = (nb.x - na.x) * (nc.y - na.y) - (nb.y - na.y) * (nc.x - na.x);
  if (area == 0. || (!two && area < 0.)) {
    return 0;
  }
  const lo = min(min(na, nb), nc);
  const hi = max(max(na, nb), nc);
  if (lo.x > 1. || lo.y > 1. || hi.x < -1. || hi.y < -1.) {
    return 0;
  }
  // a sample place inside its box (a hundredth of a pixel wider: the raster's own grid is 1/256)
  const p0 = vec2(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * sel.size.xy - 0.01;
  const p1 = vec2(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * sel.size.xy + 0.01;
  const four = sel.size.z > 1.5;
  const sx = select(vec4(0.5), vec4(0.375, 0.875, 0.125, 0.625), four);
  const sy = select(vec4(0.5), vec4(0.125, 0.375, 0.625, 0.875), four);
  const hx = ceil(vec4(p1.x) - sx) - ceil(vec4(p0.x) - sx);
  const hy = ceil(vec4(p1.y) - sy) - ceil(vec4(p0.y) - sy);
  const hit = min(hx, vec4(1.)) * min(hy, vec4(1.));
  if (max(max(hit.x, hit.y), max(hit.z, hit.w)) < 0.5) {
    return 0;
  }
  if (sel.occ.x < 0.5) {
    return 1;
  }
  // the pyramid: its own camera in phase 1, this frame's in phase 2
  let qa = vec3(na, a.w);
  let qb = vec3(nb, b.w);
  let qc = vec3(nc, c.w);
  if (sel.occ.w < 0.5) {
    const oa: vec4 = sel.prev * vec4(pa, 1.);
    const ob: vec4 = sel.prev * vec4(pb, 1.);
    const oc: vec4 = sel.prev * vec4(pc, 1.);
    if (min(min(oa.w, ob.w), oc.w) < 0.2) {
      return 1;
    }
    qa = vec3(oa.xy / oa.w, oa.w);
    qb = vec3(ob.xy / ob.w, ob.w);
    qc = vec3(oc.xy / oc.w, oc.w);
  }
  const u = min(min(qa, qb), qc);
  const v = max(max(qa.xy, qb.xy), qc.xy);
  if (sel.occ.w < 0.5 && (u.x < -1. || u.y < -1. || v.x > 1. || v.y > 1.)) {
    return 1;
  }
  return select(u32(1), u32(2), covered(u.xy, v, u.z, 0.02));
}

@compute([64, 1, 1])
export function trim(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const t = wid.x + wid.y * 1024;
  const L = work.length;
  const late = sel.mode.w > 0.5;
  const again = late && t < work[L - 3];   // a cluster of phase 1: the triangles that waited
  const m = tris.length / 9 + 8 * t;
  const f = found[tris[t]];
  const base = (f.y >> 8) * 16384;
  const r = base + 4 + (f.y & 255) * 16;
  const w13 = pages[r + 13];
  let nt = bits(w13, 8, 8);
  if (t >= work[L - 2] || (again && (tris[m + 4] | tris[m + 5] | tris[m + 6] | tris[m + 7]) == 0)) {
    nt = 0;
  }
  const it = insts[f.x];
  const d = f.z;
  const tag = f.w >> 8;
  const ip = select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4], tag > 0);
  const iq = Quat.of(select(vec4(0., 0., 0., 1.), pinst[(max(tag, 1) - 1) * 4 + 1], tag > 0));
  const vb = base + pages[r + 11] / 4;
  for (let k: u32 = lid; k < nt; k = k + 64) {
    if (!again || hasBit(tris[m + 4 + k / 32], k & 31)) {
      const ib = pages[r + 12] + k * 3;
      const i0 = byteOf(pages[base + ib / 4], ib);
      const i1 = byteOf(pages[base + (ib + 1) / 4], ib + 1);
      const i2 = byteOf(pages[base + (ib + 2) / 4], ib + 2);
      const how = seen(cornerOf(i0, vb, d, it, ip, iq), cornerOf(i1, vb, d, it, ip, iq), cornerOf(i2, vb, d, it, ip, iq), parts[d].info.y != 0);
      if (how == 1) {
        atomicOr(draw[k / 32], u32(1) << (k & 31));
      } else if (how == 2) {
        atomicOr(wait[k / 32], u32(1) << (k & 31));
      }
    }
  }
  workgroupBarrier();
  if (lid < 4 && t < work[L - 2]) {
    const own = atomicLoad(draw[lid]);
    if (again) {
      tris[m + 4 + lid] = own;
    } else {
      tris[m + lid] = own;
      tris[m + 4 + lid] = select(atomicLoad(wait[lid]), 0, late);
    }
    if (lid == 0) {
      const n = countOneBits(own) + countOneBits(atomicLoad(draw[1])) + countOneBits(atomicLoad(draw[2])) + countOneBits(atomicLoad(draw[3]));
      atomicAdd(nfound[4], n);
      atomicAdd(dcount[d], (n + CHUNK - 1) / CHUNK);
      if (n == 0 && !late && (atomicLoad(wait[0]) | atomicLoad(wait[1]) | atomicLoad(wait[2]) | atomicLoad(wait[3])) != 0) {
        atomicAdd(nfound[TRIS + 1], 1);
      }
    }
  }
}
@compute([64, 1, 1])
export function trimList(gid: builtin<"global_invocation_id">): void {
  const t = gid.x;
  const L = work.length;
  if (t >= work[L - 2]) {
    return;
  }
  const second = select(u32(0), u32(4), sel.mode.w > 0.5 && t < work[L - 3]);
  const m = tris.length / 9 + 8 * t + second;
  const nb = (countOneBits(tris[m]) + countOneBits(tris[m + 1]) + countOneBits(tris[m + 2]) + countOneBits(tris[m + 3]) + CHUNK - 1) / CHUNK;
  if (nb == 0) {
    return;
  }
  const d = found[tris[t]].z;
  const at = dstart[d] + atomicAdd(dcount[d], nb);
  for (let k: u32 = 0; k < nb; k++) {
    if (at + k < u32(sel.mode.y)) {
      list[at + k] = (t << 8) | 128 | second | k;
    }
  }
}

// The mean roughness and occlusion of a material's images over what its opacity keeps: a voxel stands for a piece of that
// surface, so it is lit with them (mesh.shade.ts voxelLit). Once a material, when its first images are there: 64 x 64 texels.
// w: 1, or 0 where the images were read as empty. Then the usual means stay (the host writes the same), and the host takes this one again (units/means.ts).
const USUAL: vec2 = vec2(0.7, 0.8);
declare const colorTex: texture_2d<f32>;
declare const nraTex: texture_2d<f32>;    // all four planes, or roTex holds roughness and occlusion (mesh.shade.ts planes)
declare const roTex: texture_2d<f32>;
declare const meanOut: storage<array<vec4>, "read_write">;
@compute([1, 1, 1])
export function mean(): void {
  const size = textureDimensions(colorTex, 0);
  const all = textureDimensions(roTex, 0).x < 2;
  let sum = vec3(0.);
  for (let y: u32 = 0; y < 64; y++) {
    for (let x: u32 = 0; x < 64; x++) {
      const at = vec2u((x * size.x + size.x / 2) / 64, (y * size.y + size.y / 2) / 64);
      const a = textureLoad(colorTex, at, 0).a;
      const n = textureLoad(nraTex, at, 0);
      const ro = select(textureLoad(roTex, select(at, vec2u(0), all), 0).xy, n.zw, all);
      sum = sum + vec3(ro, 1.) * a;
    }
  }
  const there = sum.y > 0.;   // (a surface that no light reaches anywhere is no surface)
  meanOut[0] = vec4(select(USUAL, sum.xy / max(sum.z, 0.001), there), 0., select(0., 1., there));
}
