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
// - chooseInst (64 threads a (plant, part instance) pair; engine-geo/2 assemblies, docs/scene.md "Assemblies"): an
//   instance whose cell's error projects to a pixel or less is not drawn (its aggregate voxels are, in `choose`); else its
//   library part's resident clusters (ltable) go through the same rule with the instance's transform after the plant's.
// A page is 64 KiB (16384 words) in the page pool's one buffer; its cluster records start at word 4, 16 words each.
import { quatRotate } from "./lib-common.shade.ts";

class Inst {
  p: vec4;   // xyz position, w scale
  q: vec4;   // rotation quaternion
  m: vec4;   // x model index, y random 0..1, z tint, w unused
}
class Sel {
  planes: array<vec4, 6>;   // the view's frustum planes, pointing inward
  eye: vec4;                // xyz: the eye; w: pixels a metre at 1 m over the error bound (K / tau)
  opts: vec4;               // x: clustered batches, y: capacity of found, z: number of draws, w: 1 to write `want`
  mode: vec4;               // x: 0 auto (mesh clusters near, voxels far), 1 mesh (no voxel drawn), 2 voxel (the finest voxel level at any distance); y: capacity of list, z: the error bound tau (pixels)
}

declare const sel: uniform<Sel>;
declare const insts: storage<array<Inst>>;
declare const counts: storage<array<u32>>;      // the culling kernel's plants a batch
declare const visible: storage<array<u32>>;     // the culling kernel's plant lists
declare const batchBase: storage<array<u32>>;   // first slot of each batch in `visible`
declare const cmodel: storage<array<vec4u>>;    // per clustered batch: x batch, y first entry in ctable, z entries, w first draw
declare const cpage: storage<array<u32>>;       // per clustered batch: the global index of its asset's page 0
declare const ctable: storage<array<u32>>;      // the clusters of usable pages: page slot << 8 | cluster index
declare const usable: storage<array<u32>>;      // per global page: 1 when it and its dependencies are resident
declare const pages: storage<array<u32>>;       // the page pool
declare const pinst: storage<array<vec4>>;      // per part instance, 4 vec4: (p.xyz, scale), q, cell sphere (model space), (cell error or -1, part, 0, 0)
declare const cinst: storage<array<vec4u>>;     // per clustered batch: x first instance in pinst, y instances, z first entry of its asset's parts in lpart
declare const ltable: storage<array<u32>>;      // the library parts' clusters of usable pages: page slot << 8 | cluster index
declare const lpart: storage<array<vec2u>>;     // per (asset, part): x first entry in ltable, y entries
declare const work: storage<array<u32>, "read_write">;            // [0] list entries asked for (more than list holds: some are not drawn), [6] entries found (capped), [7] (plant, instance) pairs, [8 + j] first plant of
                                                                   // batch j, [9 + n + j] first pair of batch j
declare const disp: storage<array<u32>, "read_write">;            // [0..2] dispatch of choose, [3..5] of scatter, [6..8] of chooseInst (indirect: bound by prep and sort only)
declare const found: storage<array<vec4u>, "read_write">;         // x plant, y slot << 8 | cluster, z draw, w list entries (1, or a voxel cluster's runs of 64 voxels, or its bricks) | (instance + 1) << 8
declare const nfound: storage<array<atomic<u32>>, "read_write">;  // [0] entries in found, [1] instances tested, [2] instances past the cell test, [3] aggregate clusters drawn, [4] triangles (or cards) and [5] voxels of the clusters drawn
declare const dcount: storage<array<atomic<u32>>, "read_write">;  // per draw: clusters found, then (scatter) the cursor
declare const dstart: storage<array<u32>, "read_write">;          // per draw: first entry of its run in list
declare const dargs: storage<array<u32>, "read_write">;           // per draw: vertexCount, instanceCount, firstVertex, firstInstance
declare const list: storage<array<u32>, "read_write">;            // the entry of `found` << 8 | run of 64 voxels or brick, by draw
declare const want: storage<array<atomic<u32>>, "read_write">;    // per global page: the bits of the largest projected error that wants it

@compute([1, 1, 1])
export function prep(): void {
  const n = u32(sel.opts.x);
  let total: u32 = 0;
  for (let j: u32 = 0; j < n; j++) {
    work[8 + j] = total;
    total = total + counts[cmodel[j].x];
  }
  work[8 + n] = total;
  disp[0] = min(total, 65535);
  disp[1] = (total + 65534) / 65535;
  disp[2] = 1;
  // the (plant, part instance) pairs of the batches with an assembly
  let pairs: u32 = 0;
  for (let j: u32 = 0; j < n; j++) {
    work[9 + n + j] = pairs;
    pairs = pairs + counts[cmodel[j].x] * cinst[j].y;
  }
  work[9 + 2 * n] = pairs;
  work[7] = pairs;
  disp[6] = min(pairs, 65535);
  disp[7] = (pairs + 65534) / 65535;
  disp[8] = 1;
}

function project(c: vec3, r: f32, e: f32): f32 {
  return e * sel.eye.w / max(length(sel.eye.xyz - c) - r, 0.0001);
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
  for (let c: u32 = lid; c < cm.z; c = c + 64) {
    consider(ctable[cm.y + c], cpage[j], cm.w, ii, it.p.xyz, it.q, it.p.w, mode, 0);
  }
}

// One cluster through the cut rule, for a plant (tag 0) or for a part instance of it (tag: the instance + 1). The
// transform takes a point x of the cluster's frame to tp + quatRotate(tq, x * s). base: the global index of the asset's
// page 0; d0: the batch's first draw.
function consider(e: u32, base: u32, d0: u32, ii: u32, tp: vec3, tq: vec4, s: f32, mode: u32, tag: u32): void {
  const r = (e >> 8) * 16384 + 4 + (e & 255) * 16;
  const w13 = pages[r + 13];
  const vox = ((w13 >> 24) & 1) != 0;
  const voxParent = ((w13 >> 24) & 2) != 0;    // a triangle or card cluster whose parent group is voxels
  const voxFirst = ((w13 >> 24) & 4) != 0;     // a voxel cluster made from triangle or card members
  const instKids = ((w13 >> 24) & 16) != 0;    // an aggregate's first level: its children are part instances, always usable
  const edgeErr = ((w13 >> 24) & 32) != 0;     // its error is one voxel edge, not a brick's four (the hero builder)
  const pr = vec4(bitcast<f32>(pages[r + 5]), bitcast<f32>(pages[r + 6]), bitcast<f32>(pages[r + 7]), bitcast<f32>(pages[r + 8]));
  const pe = bitcast<f32>(pages[r + 9]);
  const ow = vec4(bitcast<f32>(pages[r]), bitcast<f32>(pages[r + 1]), bitcast<f32>(pages[r + 2]), bitcast<f32>(pages[r + 3]));
  const oe = bitcast<f32>(pages[r + 4]);
  const oc = tp + quatRotate(tq, ow.xyz * s);
  const child = base + select(pages[r + 10], u32(0), instKids);
  // the projected errors of the parent and of the cluster itself; the modes change them (B3b part 2):
  // mesh: a voxel cluster is never drawn and always wants its children; a cluster under a voxel group never yields to it.
  // voxel: the voxel clusters made from triangles (or cards) are the leaves; every other voxel cluster wants its children;
  // a triangle or card cluster is drawn only as a root (a part with no voxel level).
  let pp = project(tp + quatRotate(tq, pr.xyz * s), pr.w * s, pe * s);
  let po = project(oc, ow.w * s, oe * s);
  const poRaw = po;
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
  // the parent's error is under a pixel: an ancestor of this cluster is drawn in its place
  if (pp <= 1.) {
    return;
  }
  if (oe > 0. && po > 1. && sel.opts.w > 0.5 && !instKids) {
    // the camera's cut wants the children's page: to fetch it, or (resident) to keep it
    atomicMax(want[child], bitcast<u32>(min(po, 1e6)));
  }
  if (mode == 1 && vox) {
    return;   // mesh: never a voxel (its children are wanted above; an aggregate's instances are drawn by chooseInst)
  }
  if (oe > 0. && po > 1. && (instKids || usable[child] != 0)) {
    return;   // its children are drawn in its place
  }
  // the view: the cluster's own sphere (its source group's, which holds it)
  let inside: bool = true;
  for (let k = 0; k < 6; k++) {
    const pl = sel.planes[k];
    if (dot(pl.xyz, oc) + pl.w < -ow.w * s) {
      inside = false;
    }
  }
  if (!inside) {
    return;
  }
  if (instKids) {
    atomicAdd(nfound[3], 1);
  }
  const o = atomicAdd(nfound[0], 1);
  atomicAdd(nfound[4], select((w13 >> 8) & 255, u32(0), vox));
  // a voxel cluster: its last brick holds the count of its voxels (the first voxel's place and the mask)
  let nv: u32 = 0;
  if (vox) {
    const lb = (e >> 8) * 16384 + pages[r + 11] / 4 + ((w13 & 255) - 1) * 4;
    nv = (pages[lb + 1] >> 16) + countOneBits(pages[lb + 2]) + countOneBits(pages[lb + 3]);
    atomicAdd(nfound[5], nv);
  }
  if (o < u32(sel.opts.y)) {
    // a voxel cluster goes to the part's voxel draw (draws + part: 64 voxels a list entry), or, when its brick projects to
    // at most two pixels, to the part's brick draw (2 draws + part: one splat a brick, a brick a list entry); voxels of at
    // most a pixel and a half go to the draw of one triangle a voxel (3 draws + part)
    const small = poRaw * select(1., 4., edgeErr) <= 2.;
    const nb = select(u32(1), select((nv + 63) / 64, w13 & 255, small), vox);
    const d = d0 + ((w13 >> 16) & 255) + select(u32(0), u32(sel.opts.z) * select(select(u32(1), u32(3), poRaw * select(0.25, 1., edgeErr) * sel.mode.z <= 1.5), u32(2), small), vox);
    found[o] = vec4u(ii, e, d, nb | (tag << 8));
    atomicAdd(dcount[d], nb);
  }
}

function quatMul(a: vec4, b: vec4): vec4 {
  return vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}

// engine-geo/2: one (visible plant, part instance) pair of a batch with an assembly. The instance's model-space transform
// (ip, iq, scale) goes after the plant's: x -> it.p.xyz + quatRotate(it.q, (ip + quatRotate(iq, x * scale)) * it.p.w).
@compute([64, 1, 1])
export function chooseInst(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const n = u32(sel.opts.x);
  const w = wid.x + wid.y * 65535;
  if (w >= work[9 + 2 * n]) {
    return;
  }
  let j: u32 = 0;
  for (let k: u32 = 1; k < n; k++) {
    if (work[9 + n + k] <= w) {
      j = k;
    }
  }
  const ci = cinst[j];
  const at = w - work[9 + n + j];
  const k = at % ci.y;
  const cm = cmodel[j];
  const ii = visible[batchBase[cm.x] + at / ci.y];
  const it = insts[ii];
  const s = it.p.w;
  const b = (ci.x + k) * 4;
  const ip = pinst[b];
  const iq = pinst[b + 1];
  const cs = pinst[b + 2];
  const ix = pinst[b + 3];
  const mode = u32(sel.mode.x);
  if (lid == 0) {
    atomicAdd(nfound[1], 1);
  }
  if (ix.x >= 0.) {
    // the cell's sphere holds its instances: out of the view, none of them is in it
    const cc = it.p.xyz + quatRotate(it.q, cs.xyz * s);
    for (let p = 0; p < 6; p++) {
      const pl = sel.planes[p];
      if (dot(pl.xyz, cc) + pl.w < -cs.w * s) {
        return;
      }
    }
    // the instance has a cell: its aggregate stands for it (choose) while the cell's error projects to a pixel or less
    if (mode == 2) {
      return;
    }
    if (mode == 0 && project(cc, cs.w * s, ix.x * s) <= 1.) {
      return;
    }
  }
  if (lid == 0) {
    atomicAdd(nfound[2], 1);
  }
  const lp = lpart[ci.z + u32(ix.y)];
  const tp = it.p.xyz + quatRotate(it.q, ip.xyz * s);
  const tq = quatMul(it.q, iq);
  for (let c: u32 = lid; c < lp.y; c = c + 64) {
    consider(ltable[lp.x + c], cpage[j], cm.w, ii, tp, tq, s * ip.w, mode, ci.x + k + 1);
  }
}

@compute([1, 1, 1])
export function sort(): void {
  const nd = u32(sel.opts.z) * 4;   // the triangle and card draws, the voxel draws, the brick draws, the draws of voxels of a pixel
  const cap = u32(sel.mode.y);
  let at: u32 = 0;
  for (let d: u32 = 0; d < nd; d++) {
    const k = atomicLoad(dcount[d]);
    dstart[d] = at;
    dargs[d * 4] = select(select(u32(384), u32(6), d >= u32(sel.opts.z) * 2), u32(192), d >= u32(sel.opts.z) * 3);
    dargs[d * 4 + 1] = min(k, cap - min(at, cap));
    dargs[d * 4 + 2] = 0;
    dargs[d * 4 + 3] = 0;
    at = at + k;
    atomicStore(dcount[d], 0);
  }
  work[0] = at;
  const total = min(atomicLoad(nfound[0]), u32(sel.opts.y));
  disp[3] = (total + 63) / 64;
  disp[4] = 1;
  disp[5] = 1;
  work[6] = total;
}

@compute([64, 1, 1])
export function scatter(gid: builtin<"global_invocation_id">): void {
  const i = gid.x;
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
