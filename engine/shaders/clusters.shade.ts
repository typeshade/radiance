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
declare const work: storage<array<u32>, "read_write">;            // [6] entries found (capped), [8 + j] first plant of batch j
declare const disp: storage<array<u32>, "read_write">;            // [0..2] dispatch of choose, [3..5] of scatter (indirect: bound by prep and sort only)
declare const found: storage<array<vec4u>, "read_write">;         // x plant, y slot << 8 | cluster, z draw
declare const nfound: storage<array<atomic<u32>>, "read_write">;  // [0] entries in found
declare const dcount: storage<array<atomic<u32>>, "read_write">;  // per draw: clusters found, then (scatter) the cursor
declare const dstart: storage<array<u32>, "read_write">;          // per draw: first entry of its run in list
declare const dargs: storage<array<u32>, "read_write">;           // per draw: vertexCount, instanceCount, firstVertex, firstInstance
declare const list: storage<array<vec2u>, "read_write">;          // x plant, y slot << 8 | cluster, by draw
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
  const s = it.p.w;
  for (let c: u32 = lid; c < cm.z; c = c + 64) {
    const e = ctable[cm.y + c];
    const r = (e >> 8) * 16384 + 4 + (e & 255) * 16;
    const pr = vec4(bitcast<f32>(pages[r + 5]), bitcast<f32>(pages[r + 6]), bitcast<f32>(pages[r + 7]), bitcast<f32>(pages[r + 8]));
    const pe = bitcast<f32>(pages[r + 9]);
    // the parent's error is under a pixel: an ancestor of this cluster is drawn in its place
    if (project(it.p.xyz + quatRotate(it.q, pr.xyz * s), pr.w * s, pe * s) <= 1.) {
      continue;
    }
    const ow = vec4(bitcast<f32>(pages[r]), bitcast<f32>(pages[r + 1]), bitcast<f32>(pages[r + 2]), bitcast<f32>(pages[r + 3]));
    const oe = bitcast<f32>(pages[r + 4]);
    const oc = it.p.xyz + quatRotate(it.q, ow.xyz * s);
    const po = project(oc, ow.w * s, oe * s);
    if (oe > 0. && po > 1.) {
      const child = cpage[j] + pages[r + 10];
      // the camera's cut wants the children's page: to fetch it, or (resident) to keep it
      if (sel.opts.w > 0.5) {
        atomicMax(want[child], bitcast<u32>(po));
      }
      if (usable[child] != 0) {
        continue;   // its children are drawn in its place
      }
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
      continue;
    }
    const o = atomicAdd(nfound[0], 1);
    if (o < u32(sel.opts.y)) {
      const d = cm.w + ((pages[r + 13] >> 16) & 255);
      found[o] = vec4u(ii, e, d, 0);
      atomicAdd(dcount[d], 1);
    }
  }
}

@compute([1, 1, 1])
export function sort(): void {
  const nd = u32(sel.opts.z);
  let at: u32 = 0;
  for (let d: u32 = 0; d < nd; d++) {
    const k = atomicLoad(dcount[d]);
    dstart[d] = at;
    dargs[d * 4] = 384;
    dargs[d * 4 + 1] = k;
    dargs[d * 4 + 2] = 0;
    dargs[d * 4 + 3] = 0;
    at = at + k;
    atomicStore(dcount[d], 0);
  }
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
  const at = dstart[f.z] + atomicAdd(dcount[f.z], 1);
  list[at] = vec2u(f.x, f.y);
}
