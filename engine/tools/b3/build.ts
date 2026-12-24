// Stage B3, offline: the store's meshes as cluster pages (a Nanite-class cluster DAG).
// usage: bun engine/tools/b3/build.ts [asset ...]   (every asset with mesh parts when none)
// Reads the store (ENGINE_STORE, default D:/poc/forest/site), writes engine/out/store_b3/<asset>/p<k>.bin and
// engine/out/store_b3/geo.json, and the build figures to engine/out/report/b3/builder/build.json.
// Source of each part: its finest LOD (LOD 0) in the store. Phase A: opaque mesh parts (materials without alpha).
// Phase B (voxel clusters for alpha-tested parts and leaf cards) is in voxel.ts.
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { gzipSync, deflateRawSync } from 'node:zlib';
import { filterPage, unfilterPage } from '../../src/store/page-codec.ts';
import { indexText } from '../../src/store/checksum.ts';
import type { GeoIndexDoc } from '../../src/store/contract.ts';
import {
  STORE, OUT, REPORT, MAGIC, PAGE_BYTES, HEADER, RECORD, VERTEX, NONE, ROOT_ERR, FLAG_VOXEL, loadCatalog, decodeLod, morton3,
  sphereOfPoints, sphereOfSpheres, TriGrid, type AssetRec, type Sphere, type Catalog,
} from './lib.ts';
import { voxelContext, voxelGroup, partitionSamples, enclose, setStoreAssets, ERR_PER_VOXEL, type VoxCluster, type VoxCtx, type CardCluster } from './voxel.ts';

const MAXV = 128, MAXT = 128, GROUP_MIN = 4, GROUP_MAX = 8, STALL = 0.85;

// ---------------------------------------------------------------- per-part working mesh
/** a part's vertices on the asset grid: q (3 x 16 bit), octahedral normal, uv; pid = the position (one per distinct q) */
export class Mesh {
  vq: number[] = []; voct: number[] = []; vuv: number[] = []; vpid: number[] = [];
  pidQ: number[] = []; pidP: number[] = [];
  #pidAt = new Map<number, number>(); #vAt = new Map<string, number>();
  constructor(readonly lo: number[], readonly step: number) {}
  pidOf(qx: number, qy: number, qz: number): number {
    const k = (qx * 65536 + qy) * 65536 + qz; let p = this.#pidAt.get(k);
    if (p === undefined) { p = this.pidQ.length / 3; this.#pidAt.set(k, p); this.pidQ.push(qx, qy, qz); this.pidP.push(this.lo[0]! + qx * this.step, this.lo[1]! + qy * this.step, this.lo[2]! + qz * this.step); }
    return p;
  }
  vertex(pid: number, oct: number, u: number, v: number): number {
    const k = pid + ':' + oct + ':' + u + ':' + v; let i = this.#vAt.get(k);
    if (i === undefined) { i = this.vpid.length; this.#vAt.set(k, i); this.vpid.push(pid); this.vq.push(this.pidQ[pid * 3]!, this.pidQ[pid * 3 + 1]!, this.pidQ[pid * 3 + 2]!); this.voct.push(oct); this.vuv.push(u, v); }
    return i;
  }
}

export interface Cluster {
  tris: Int32Array; level: number; own: Sphere; ownErr: number; par: Sphere | null; parErr: number;
  memberOf: number; src: number; part: number; voxel?: VoxCluster;
  /** B3b: a card cluster (leaf cards, level 0) */
  cards?: CardCluster;
  /** phase B: the source samples this cluster stands for */
  smp?: Int32Array;
}
export interface Group { members: number[]; products: number[]; sphere: Sphere; err: number; level: number; how: 'collapse' | 'cluster' | 'voxel' | 'root'; part: number }

const ek = (a: number, b: number) => (a < b ? a * 16777216 + b : b * 16777216 + a);

// ---------------------------------------------------------------- clusters: adjacency-grown, at most 128 triangles and 128 vertices. maxV: up to 255 for loose leaves of one or two triangles, of which 128 vertices hold only 40
export function buildClusters(M: Mesh, T: ArrayLike<number>, maxV = MAXV): Int32Array[] {
  const nt = T.length / 3, P = M.pidP, pid = (c: number) => M.vpid[T[c]!]!;
  if (!nt) return [];
  const cen = new Float64Array(nt * 3); const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let edgeSum = 0;
  for (let t = 0; t < nt; t++) for (let a = 0; a < 3; a++) {
    const v = (P[pid(t * 3) * 3 + a]! + P[pid(t * 3 + 1) * 3 + a]! + P[pid(t * 3 + 2) * 3 + a]!) / 3; cen[t * 3 + a] = v; lo[a] = Math.min(lo[a]!, v); hi[a] = Math.max(hi[a]!, v);
  }
  for (let t = 0; t < nt; t++) { const a = pid(t * 3) * 3, b = pid(t * 3 + 1) * 3; edgeSum += Math.hypot(P[a]! - P[b]!, P[a + 1]! - P[b + 1]!, P[a + 2]! - P[b + 2]!); }
  const edge = Math.max(edgeSum / nt, 1e-6);
  // triangle neighbours through edges by position
  const byEdge = new Map<number, number[]>();
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) { const e = ek(pid(t * 3 + k), pid(t * 3 + (k + 1) % 3)); let l = byEdge.get(e); if (!l) byEdge.set(e, l = []); l.push(t); }
  const nb: number[][] = Array.from({ length: nt }, () => []);
  for (const l of byEdge.values()) if (l.length > 1) for (const a of l) for (const b of l) if (a !== b) nb[a]!.push(b);
  // seeds in Morton order; a grid of triangle centres for the jump to a near, unconnected piece
  const ext = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!, 1e-9);
  const mo = new Float64Array(nt); for (let t = 0; t < nt; t++) mo[t] = morton3(...([0, 1, 2].map((a) => Math.floor((cen[t * 3 + a]! - lo[a]!) / ext * 1023)) as [number, number, number]));
  const order = Array.from({ length: nt }, (_, i) => i).sort((a, b) => mo[a]! - mo[b]!);
  const cell = Math.max(edge * 4, ext / 256), grid = new Map<string, number[]>();
  const gk = (x: number, y: number, z: number) => x + ',' + y + ',' + z, gc = (t: number, a: number) => Math.floor((cen[t * 3 + a]! - lo[a]!) / cell);
  for (let t = 0; t < nt; t++) { const k = gk(gc(t, 0), gc(t, 1), gc(t, 2)); let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(t); }
  const done = new Uint8Array(nt), out: Int32Array[] = [];
  let ptr = 0;
  while (true) {
    while (ptr < nt && done[order[ptr]!]) ptr++;
    if (ptr >= nt) break;
    const verts = new Set<number>(), tris: number[] = [], front = new Set<number>(), c = [0, 0, 0];
    const newV = (t: number) => { let n = 0; for (let k = 0; k < 3; k++) if (!verts.has(T[t * 3 + k]!)) n++; return n; };
    const add = (t: number) => {
      done[t] = 1; tris.push(t); front.delete(t);
      for (let k = 0; k < 3; k++) verts.add(T[t * 3 + k]!);
      for (let a = 0; a < 3; a++) c[a] = c[a]! + cen[t * 3 + a]!;
      for (const n of nb[t]!) if (!done[n]) front.add(n);
    };
    add(order[ptr]!);
    while (tris.length < MAXT) {
      const cx = c[0]! / tris.length, cy = c[1]! / tris.length, cz = c[2]! / tris.length;
      let best = -1, bs = Infinity, r = 0;
      for (const t of tris) r = Math.max(r, Math.hypot(cen[t * 3]! - cx, cen[t * 3 + 1]! - cy, cen[t * 3 + 2]! - cz));
      for (const t of front) {
        if (done[t]) { front.delete(t); continue; }
        const n = newV(t); if (verts.size + n > maxV) continue;
        const s = n + 2 * Math.hypot(cen[t * 3]! - cx, cen[t * 3 + 1]! - cy, cen[t * 3 + 2]! - cz) / (r + edge);
        if (s < bs) { bs = s; best = t; }
      }
      if (best < 0) {
        // no connected triangle fits: the nearest free triangle within reach (a loose piece next to this one)
        const reach = r * 1.5 + edge * 4, rc = Math.ceil(reach / cell), x0 = Math.floor((cx - lo[0]!) / cell), y0 = Math.floor((cy - lo[1]!) / cell), z0 = Math.floor((cz - lo[2]!) / cell);
        let bd = reach;
        for (let x = x0 - rc; x <= x0 + rc; x++) for (let y = y0 - rc; y <= y0 + rc; y++) for (let z = z0 - rc; z <= z0 + rc; z++) {
          const l = grid.get(gk(x, y, z)); if (!l) continue;
          for (const t of l) {
            if (done[t]) continue; const d = Math.hypot(cen[t * 3]! - cx, cen[t * 3 + 1]! - cy, cen[t * 3 + 2]! - cz);
            if (d < bd && verts.size + newV(t) <= maxV) { bd = d; best = t; }
          }
        }
        if (best < 0) break;
      }
      add(best);
    }
    const o = new Int32Array(tris.length * 3); tris.forEach((t, i) => { o[i * 3] = T[t * 3]!; o[i * 3 + 1] = T[t * 3 + 1]!; o[i * 3 + 2] = T[t * 3 + 2]!; });
    out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------- groups of adjacent clusters (most shared border edges)
function groupClusters(M: Mesh, C: Cluster[], ids: number[], gsize: number): { groups: number[][]; isolated: boolean[] } {
  const n = ids.length, owner = new Map<number, number[]>();
  const cen: number[][] = ids.map((id) => (C[id]!.voxel || C[id]!.cards ? [...C[id]!.own] : sphereOfPoints(M.pidP, Array.from(C[id]!.tris, (v) => M.vpid[v]!))));
  ids.forEach((id, i) => {
    const cnt = new Map<number, number>(), T = C[id]!.tris;
    for (let t = 0; t < T.length; t += 3) for (let k = 0; k < 3; k++) { const e = ek(M.vpid[T[t + k]!]!, M.vpid[T[t + (k + 1) % 3]!]!); cnt.set(e, (cnt.get(e) ?? 0) + 1); }
    for (const [e, c] of cnt) if (c === 1) { let l = owner.get(e); if (!l) owner.set(e, l = []); l.push(i); }
  });
  const adj: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  for (const l of owner.values()) if (l.length > 1) for (const a of l) for (const b of l) if (a !== b) adj[a]!.set(b, (adj[a]!.get(b) ?? 0) + 1);
  const lo = [0, 1, 2].map((a) => Math.min(...cen.map((s) => s[a]!))), hi = [0, 1, 2].map((a) => Math.max(...cen.map((s) => s[a]!)));
  const ext = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!, 1e-9);
  const order = Array.from({ length: n }, (_, i) => i).map((i) => [i, morton3(...([0, 1, 2].map((a) => Math.floor((cen[i]![a]! - lo[a]!) / ext * 1023)) as [number, number, number]))] as const).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
  const meanR = cen.reduce((s, c) => s + c[3]!, 0) / Math.max(n, 1);
  const free = new Uint8Array(n).fill(1), groups: number[][] = [];
  for (const s of order) {
    if (!free[s]) continue;
    const g = [s]; free[s] = 0; let bytes = clusterBytes(C[ids[s]!]!);
    while (g.length < gsize) {
      const cand = new Map<number, number>();
      for (const a of g) for (const [b, w] of adj[a]!) if (free[b]) cand.set(b, (cand.get(b) ?? 0) + w);
      let best = -1;
      if (cand.size) { let bw = -1; for (const [b, w] of cand) if (w > bw) { bw = w; best = b; } }
      else {
        // no free neighbour: the nearest free cluster, when it is near (loose pieces)
        const gc = sphereOfSpheres(g.map((i) => cen[i] as Sphere)); let bd = gc[3] + 3 * meanR;
        for (let b = 0; b < n; b++) if (free[b]) { const d = Math.hypot(cen[b]![0]! - gc[0], cen[b]![1]! - gc[1], cen[b]![2]! - gc[2]) - cen[b]![3]!; if (d < bd) { bd = d; best = b; } }
      }
      if (best < 0) break;
      const nb = clusterBytes(C[ids[best]!]!); if (bytes + nb + HEADER > PAGE_BYTES) break;
      g.push(best); free[best] = 0; bytes += nb;
    }
    groups.push(g);
  }
  // a group is isolated when it shares no border edge with a cluster outside it
  const isolated = groups.map((g) => { const set = new Set(g); return g.every((a) => [...adj[a]!.keys()].every((b) => set.has(b))); });
  return { groups: groups.map((g) => g.map((i) => ids[i]!)), isolated };
}

// ---------------------------------------------------------------- measured error: two-sided distance between two triangle sets (sampled)
function measuredError(M: Mesh, A: ArrayLike<number>, B: ArrayLike<number>): number {
  if (!A.length || !B.length) return 0;
  const P = new Float64Array(M.pidP), ta = Int32Array.from(A, (v) => M.vpid[v]!), tb = Int32Array.from(B, (v) => M.vpid[v]!);
  let e = 0;
  const side = (from: Int32Array, to: Int32Array) => {
    const g = new TriGrid(P, to);
    const seen = new Set<number>();
    for (let t = 0; t < from.length; t += 3) {
      const a = from[t]!, b = from[t + 1]!, c = from[t + 2]!;
      for (const v of [a, b, c]) if (!seen.has(v)) { seen.add(v); e = Math.max(e, g.dist(P[v * 3]!, P[v * 3 + 1]!, P[v * 3 + 2]!)); }
      // centroid and edge midpoints
      for (const [w0, w1, w2] of [[1 / 3, 1 / 3, 1 / 3], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5]] as const)
        e = Math.max(e, g.dist(w0 * P[a * 3]! + w1 * P[b * 3]! + w2 * P[c * 3]!, w0 * P[a * 3 + 1]! + w1 * P[b * 3 + 1]! + w2 * P[c * 3 + 1]!, w0 * P[a * 3 + 2]! + w1 * P[b * 3 + 2]! + w2 * P[c * 3 + 2]!));
    }
  };
  side(new Int32Array(ta), tb); side(tb, ta);
  return e;
}

// ---------------------------------------------------------------- simplifier: quadric error metric edge collapse, border positions locked
class Heap {
  c: number[] = []; a: number[] = []; b: number[] = []; s: number[] = [];
  get size() { return this.c.length; }
  push(c: number, a: number, b: number, s: number) {
    const H = this; let i = H.c.length; H.c.push(c); H.a.push(a); H.b.push(b); H.s.push(s);
    while (i > 0) { const p = (i - 1) >> 1; if (H.c[p]! <= c) break; this.#sw(i, p); i = p; }
  }
  pop(): [number, number, number, number] {
    const H = this, r: [number, number, number, number] = [H.c[0]!, H.a[0]!, H.b[0]!, H.s[0]!], l = H.c.length - 1;
    this.#sw(0, l); H.c.pop(); H.a.pop(); H.b.pop(); H.s.pop();
    let i = 0; const n = l;
    while (true) { const L = 2 * i + 1, R = L + 1; let m = i; if (L < n && H.c[L]! < H.c[m]!) m = L; if (R < n && H.c[R]! < H.c[m]!) m = R; if (m === i) break; this.#sw(i, m); i = m; }
    return r;
  }
  #sw(i: number, j: number) { const H = this; for (const k of [H.c, H.a, H.b, H.s]) { const t = k[i]!; k[i] = k[j]!; k[j] = t; } }
}

export function simplify(M: Mesh, T: ArrayLike<number>, target: number): { tris: Int32Array; err: number } {
  const nt = T.length / 3, loc = new Map<number, number>(), gp: number[] = [];
  const tp = new Int32Array(nt * 3), tv = Int32Array.from(T), alive = new Uint8Array(nt).fill(1);
  for (let c = 0; c < nt * 3; c++) { const g = M.vpid[T[c]!]!; let l = loc.get(g); if (l === undefined) { l = gp.length; loc.set(g, l); gp.push(g); } tp[c] = l; }
  const np = gp.length, X = new Float64Array(np * 3);
  for (let i = 0; i < np; i++) for (let a = 0; a < 3; a++) X[i * 3 + a] = M.pidP[gp[i]! * 3 + a]!;
  const ptris: number[][] = Array.from({ length: np }, () => []);
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) ptris[tp[t * 3 + k]!]!.push(t);
  // lock: every position on an edge used by one triangle (the group's outer border, open borders) or by more than two
  const ecount = new Map<number, number>();
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) { const e = ek(tp[t * 3 + k]!, tp[t * 3 + (k + 1) % 3]!); ecount.set(e, (ecount.get(e) ?? 0) + 1); }
  const locked = new Uint8Array(np);
  for (const [e, c] of ecount) if (c !== 2) { locked[Math.floor(e / 16777216)] = 1; locked[e % 16777216] = 1; }
  // quadrics (area weighted planes), w: area
  const Q = new Float64Array(np * 10), W = new Float64Array(np);
  for (let t = 0; t < nt; t++) {
    const a = tp[t * 3]! * 3, b = tp[t * 3 + 1]! * 3, c = tp[t * 3 + 2]! * 3;
    const ux = X[b]! - X[a]!, uy = X[b + 1]! - X[a + 1]!, uz = X[b + 2]! - X[a + 2]!, vx = X[c]! - X[a]!, vy = X[c + 1]! - X[a + 1]!, vz = X[c + 2]! - X[a + 2]!;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz); if (l <= 0) continue;
    const area = l / 2; nx /= l; ny /= l; nz /= l; const d = -(nx * X[a]! + ny * X[a + 1]! + nz * X[a + 2]!);
    const q = [nx * nx, nx * ny, nx * nz, nx * d, ny * ny, ny * nz, ny * d, nz * nz, nz * d, d * d];
    for (let k = 0; k < 3; k++) { const p = tp[t * 3 + k]!; for (let j = 0; j < 10; j++) Q[p * 10 + j] = Q[p * 10 + j]! + q[j]! * area; W[p] = W[p]! + area; }
  }
  const evalQ = (a: number, b: number) => {
    const x = X[b * 3]!, y = X[b * 3 + 1]!, z = X[b * 3 + 2]!, q = (j: number) => Q[a * 10 + j]! + Q[b * 10 + j]!;
    const v = q(0) * x * x + 2 * q(1) * x * y + 2 * q(2) * x * z + 2 * q(3) * x + q(4) * y * y + 2 * q(5) * y * z + 2 * q(6) * y + q(7) * z * z + 2 * q(8) * z + q(9);
    return Math.sqrt(Math.max(0, v) / Math.max(W[a]! + W[b]!, 1e-30));
  };
  const ver = new Int32Array(np), heap = new Heap();
  const neigh = (p: number) => { const s = new Set<number>(); for (const t of ptris[p]!) if (alive[t]) for (let k = 0; k < 3; k++) if (tp[t * 3 + k] !== p) s.add(tp[t * 3 + k]!); return s; };
  const pushEdge = (a: number, b: number) => { if (!locked[a]) heap.push(evalQ(a, b), a, b, ver[a]! + ver[b]! * 65536); };
  for (const e of ecount.keys()) { const a = Math.floor(e / 16777216), b = e % 16777216; pushEdge(a, b); pushEdge(b, a); }
  let live = nt, maxErr = 0;
  while (live > target && heap.size) {
    const [cost, a, b, s] = heap.pop();
    if (s !== ver[a]! + ver[b]! * 65536 || locked[a]) continue;
    // a must still be next to b
    const ta = ptris[a]!.filter((t) => alive[t]), shared = ta.filter((t) => tp[t * 3] === b || tp[t * 3 + 1] === b || tp[t * 3 + 2] === b);
    if (!shared.length) continue;
    // link condition: the positions next to both a and b are those of the shared triangles
    const na = neigh(a), nbs = neigh(b); let common = 0; for (const x of na) if (nbs.has(x)) common++;
    if (common !== shared.length) continue;
    // uv seams: each copy of a goes to the copy of b of a triangle it shares with b, and to one only
    const map = new Map<number, number>(); let ok = true;
    for (const t of shared) {
      let va = -1, vb = -1; for (let k = 0; k < 3; k++) { if (tp[t * 3 + k] === a) va = tv[t * 3 + k]!; if (tp[t * 3 + k] === b) vb = tv[t * 3 + k]!; }
      const m = map.get(va); if (m !== undefined && m !== vb) { ok = false; break; } map.set(va, vb);
    }
    if (!ok) continue;
    for (const t of ta) for (let k = 0; k < 3; k++) if (tp[t * 3 + k] === a && !map.has(tv[t * 3 + k]!)) ok = false;
    if (!ok) continue;
    // no triangle may flip or fold to nothing
    for (const t of ta) {
      if (shared.includes(t)) continue;
      const P0 = [0, 1, 2].map((k) => tp[t * 3 + k]!), P1 = P0.map((p) => (p === a ? b : p));
      const nrm = (ps: number[]) => { const A = ps[0]! * 3, B = ps[1]! * 3, C = ps[2]! * 3; const ux = X[B]! - X[A]!, uy = X[B + 1]! - X[A + 1]!, uz = X[B + 2]! - X[A + 2]!, vx = X[C]! - X[A]!, vy = X[C + 1]! - X[A + 1]!, vz = X[C + 2]! - X[A + 2]!; return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]; };
      const n0 = nrm(P0), n1 = nrm(P1), l0 = Math.hypot(...n0), l1 = Math.hypot(...n1);
      if (l1 <= 1e-14 * Math.max(l0, 1e-30) || (n0[0]! * n1[0]! + n0[1]! * n1[1]! + n0[2]! * n1[2]!) < 0.2 * l0 * l1) { ok = false; break; }
    }
    if (!ok) continue;
    for (const t of shared) { alive[t] = 0; live--; }
    for (const t of ta) if (alive[t]) for (let k = 0; k < 3; k++) if (tp[t * 3 + k] === a) { tp[t * 3 + k] = b; tv[t * 3 + k] = map.get(tv[t * 3 + k]!)!; }
    for (const t of ta) if (alive[t]) ptris[b]!.push(t);
    ptris[a] = [];
    for (let j = 0; j < 10; j++) Q[b * 10 + j] = Q[b * 10 + j]! + Q[a * 10 + j]!; W[b] = W[b]! + W[a]!;
    ver[a] = ver[a]! + 1; ver[b] = ver[b]! + 1; maxErr = Math.max(maxErr, cost);
    ptris[b] = ptris[b]!.filter((t) => alive[t]);
    for (const x of neigh(b)) { ver[x] = ver[x]! + 1; pushEdge(b, x); pushEdge(x, b); for (const y of neigh(x)) if (y !== b) { pushEdge(x, y); } }
  }
  const out: number[] = []; for (let t = 0; t < nt; t++) if (alive[t]) out.push(tv[t * 3]!, tv[t * 3 + 1]!, tv[t * 3 + 2]!);
  return { tris: Int32Array.from(out), err: maxErr };
}

/** vertex clustering on the asset grid (an isolated group only: it shares no border with any other cluster) */
function clusterSimplify(M: Mesh, T: ArrayLike<number>, target: number): { tris: Int32Array; err: number } {
  const pids = [...new Set(Array.from(T, (v) => M.vpid[v]!))], P = M.pidP;
  const lo = [0, 1, 2].map((a) => Math.min(...pids.map((p) => P[p * 3 + a]!))), hi = [0, 1, 2].map((a) => Math.max(...pids.map((p) => P[p * 3 + a]!)));
  const ext = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!, 1e-9);
  const run = (s: number) => {
    const rep = new Map<number, number>(), cellOf = new Map<string, number>();
    for (const p of pids) {
      const k = [0, 1, 2].map((a) => Math.floor((P[p * 3 + a]! - lo[a]!) / s)).join(','), c = cellOf.get(k);
      if (c === undefined) { cellOf.set(k, p); rep.set(p, p); } else rep.set(p, c);
    }
    const seen = new Set<string>(), out: number[] = [];
    for (let t = 0; t < T.length; t += 3) {
      const r = [0, 1, 2].map((k) => rep.get(M.vpid[T[t + k]!]!)!);
      if (r[0] === r[1] || r[1] === r[2] || r[0] === r[2]) continue;
      const key = [...r].sort((x, y) => x - y).join(','); if (seen.has(key)) continue; seen.add(key);
      for (let k = 0; k < 3; k++) { const v = T[t + k]!; out.push(M.vertex(r[k]!, M.voct[v]!, M.vuv[v * 2]!, M.vuv[v * 2 + 1]!)); }
    }
    return out;
  };
  let a = ext / 4096, b = ext, best: number[] | null = null;
  for (let i = 0; i < 24; i++) { const m = Math.sqrt(a * b), o = run(m); if (o.length / 3 <= target && o.length) { best = o; b = m; } else if (!o.length) b = m; else a = m; }
  if (!best) best = run(b);
  return { tris: Int32Array.from(best), err: 0 };
}

// ---------------------------------------------------------------- the hierarchy of one part
/** (sphere, error) as f32 names a group in its page (check.ts finds a cluster's source group by it): two groups made from
 *  siblings of one group can have the same sphere and the same voxel error, so the error is raised by 2^-20 until unique */
const groupKeys = new WeakMap<Group[], Set<string>>();
export function uniqueKey(G: Group[], s: Sphere, e: number): number {
  let set = groupKeys.get(G); if (!set) groupKeys.set(G, set = new Set());
  const key = (x: number) => [...s, x].map((v) => Math.fround(v)).join(',');
  while (set.has(key(e))) e *= 1 + 2 ** -20;
  set.add(key(e)); return e;
}

export interface PartOut { clusters: Cluster[]; groups: Group[]; roots: number[]; levels: number; srcTris: number; l0Tris: number; sloppy: number; stuckEnd: boolean }

/** how a part's hierarchy is made. The defaults are those of store_b3 and of the hero's fir */
export interface PartOpts {
  /** the clusters of a group at the start (it doubles to 8 where borders hold too much), and the triangles a group keeps */
  readonly group?: number; readonly keep?: number;
  /** a level that keeps more than this share of its group's triangles is not made */
  readonly stall?: number;
  /** the error of a voxel level, in voxel edges (1: the record's flag 32) */
  readonly voxelErr?: number;
  /** a group goes on as voxels where they take at most half its bytes at a smaller error than its triangles at `keep` */
  readonly better?: boolean;
  /** a solid part's voxel is covered by the share that its surface covers (voxel.ts voxelize 'share'), not whole */
  readonly share?: boolean;
}
/** flag of a voxel cluster whose error is one voxel edge (docs/scene.md) */
const FLAG_EDGE_ERR = 32;

export function buildPart(M: Mesh, T: Int32Array, part: number, C: Cluster[], G: Group[], vox?: VoxCtx, aggregate = !!vox, o: PartOpts = {}): PartOut {
  const KEEP = o.keep ?? 0.5, STOP = o.stall ?? STALL, VERR = o.voxelErr ?? ERR_PER_VOXEL, SOLID = o.share ? 'share' as const : true;
  const voxCluster = (c: Cluster) => { if (VERR === 1) extraFlags.set(c, FLAG_EDGE_ERR); C.push(c); };
  const first = C.length, gfirst = G.length;
  for (const t of buildClusters(M, T)) {
    const c: Cluster = { tris: t, level: 0, own: sphereOfPoints(M.pidP, Array.from(t, (v) => M.vpid[v]!)), ownErr: 0, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part };
    if (vox) { const l: number[] = []; for (let i = 0; i < t.length; i += 3) l.push(...(vox.triSamples.get(`${t[i]},${t[i + 1]},${t[i + 2]}`) ?? [])); c.smp = Int32Array.from(l); }
    C.push(c);
  }
  // the leaf cards: level-0 card clusters (error 0: the source cards); voxels take over above them (B3b)
  if (vox) for (const v of vox.cardClusters) C.push({ tris: new Int32Array(0), level: 0, own: v.sphere, ownErr: 0, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part, cards: v.cards, smp: v.smp });
  let cur = Array.from({ length: C.length - first }, (_, i) => first + i), level = 0, gsize = o.group ?? GROUP_MIN, sloppy = 0, stuckEnd = false;
  while (cur.length > 1) {
    const { groups, isolated } = groupClusters(M, C, cur, gsize), nxt: number[] = []; let stuck = 0;
    groups.forEach((mem, gi) => {
      if (mem.length === 1 && groups.length > 1) { nxt.push(mem[0]!); return; }
      const T0: number[] = []; for (const c of mem) T0.push(...C[c]!.tris);
      const n0 = T0.length / 3, target = Math.floor(n0 * KEEP), anyVox = mem.some((c) => !!C[c]!.voxel || !!C[c]!.cards);
      let r: { tris: Int32Array<ArrayBufferLike>; err: number } = { tris: new Int32Array(0), err: 0 }, how: Group['how'] = 'collapse';
      if (!anyVox) r = simplify(M, T0, target);
      const stalled = anyVox || r.tris.length / 3 > STOP * n0 || !r.tris.length;
      // where the triangles stop going down: aggregate geometry (alpha-tested, cards) goes on as voxels; an opaque group
      // that shares no border goes on as voxels or by vertex clustering, whichever has the smaller error
      let vg: ReturnType<typeof voxelGroup> = null;
      if (!stalled && o.better && vox) {
        const g = voxelGroup(vox, M, mem.map((c) => C[c]!), mem.reduce((s, c) => s + clusterBytes(C[c]!), 0), (!aggregate || !!o.share) && SOLID, VERR);
        if (g && g.err < Math.max(r.err, measuredError(M, T0, r.tris))) vg = g;
      }
      if (stalled && vox && (aggregate || (isolated[gi] && n0 > 16))) {
        vg = voxelGroup(vox, M, mem.map((c) => C[c]!), mem.reduce((s, c) => s + clusterBytes(C[c]!), 0), (!aggregate || !!o.share) && SOLID, VERR);
        if (vg && !aggregate) {
          const rc = clusterSimplify(M, T0, target);
          if (rc.tris.length && rc.tris.length / 3 <= STOP * n0) { const ec = measuredError(M, T0, rc.tris); if (ec <= vg.err) { vg = null; r = { tris: rc.tris, err: ec }; how = 'cluster'; sloppy++; } }
        }
        if (!vg && aggregate) { stuck++; nxt.push(...mem); return; }
      }
      if (vg) {
        const gs = enclose(mem.map((c) => C[c]!.own), VERR * M.step * 2 ** vg.s * Math.sqrt(3)), e = uniqueKey(G, gs, Math.max(vg.err, ...mem.map((c) => C[c]!.ownErr * 1.0001))), gid = G.length, prods: number[] = [];
        for (const pv of vg.prods) { prods.push(C.length); voxCluster({ tris: new Int32Array(0), level: level + 1, own: gs, ownErr: e, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, voxel: pv.vox, smp: pv.smp }); }
        for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = e; C[c]!.memberOf = gid; }
        G.push({ members: mem, products: prods, sphere: gs, err: e, level, how: 'voxel', part }); nxt.push(...prods); return;
      }
      if (stalled && how === 'collapse' && isolated[gi] && n0 > 16) { r = clusterSimplify(M, T0, target); how = 'cluster'; sloppy++; }
      if (r.tris.length / 3 > STOP * n0 || !r.tris.length) { stuck++; nxt.push(...mem); return; }
      // strictly above every member's error (x 1.0001): a group never shares (sphere, error) with its source group, which
      // keeps (childPage, sphere, error) a unique name of a group in the page
      const gs = sphereOfSpheres(mem.map((c) => C[c]!.own)), gid = G.length, prods: number[] = [];
      const e = uniqueKey(G, gs, Math.max(r.err, measuredError(M, T0, r.tris), ...mem.map((c) => C[c]!.ownErr * 1.0001)));
      const pt = buildClusters(M, r.tris);
      const ps = vox ? partitionSamples(M, Int32Array.from(new Set(mem.flatMap((c) => Array.from(C[c]!.smp ?? [])))), vox.S, pt) : [];
      pt.forEach((t, k) => { prods.push(C.length); C.push({ tris: t, level: level + 1, own: gs, ownErr: e, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, ...(vox ? { smp: ps[k]! } : {}) }); });
      for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = e; C[c]!.memberOf = gid; }
      G.push({ members: mem, products: prods, sphere: gs, err: e, level, how, part }); nxt.push(...prods);
    });
    if (stuck > groups.length / 2 || nxt.length > 0.8 * cur.length) {
      // the top: small groups keep too much border locked. The whole rest of the part as one group when it fits a page
      // (it has no outer border then, only the part's own open edges).
      const whole = nxt.reduce((s, c) => s + clusterBytes(C[c]!), 0) + HEADER <= PAGE_BYTES;
      if (gsize < GROUP_MAX) gsize *= 2;
      else if (whole && gsize < nxt.length) gsize = nxt.length;
      else if (!whole && gsize < 64) gsize *= 2;   // larger groups (bounded by a page's bytes) until the borders let go
      else if (nxt.length >= cur.length) { stuckEnd = true; break; }
    }
    if (!nxt.length) break;
    cur = nxt; level++;
  }
  // B3b part 2: one geometry path, mesh clusters near and voxels far, for every kind. A solid part whose triangles end
  // at their roots goes on as voxels above them: the roots in groups of at most 8 (by place), each made voxels at the
  // smallest edge whose error is over the members' and whose bytes are at most half theirs (voxelGroup), until one
  // cluster is left or the voxels stop paying.
  if (vox && !aggregate) {
    for (let round = 0; round < 6; round++) {
      const top: number[] = []; for (let i = first; i < C.length; i++) if (C[i]!.memberOf < 0) top.push(i);
      if (top.length <= 1 && round > 0) break;
      top.sort((a, b) => C[a]!.own[0]! - C[b]!.own[0]! || C[a]!.own[2]! - C[b]!.own[2]!);
      let made = 0;
      for (let k = 0; k < top.length; k += 8) {
        const mem = top.slice(k, k + 8), bytes = mem.reduce((x, c) => x + clusterBytes(C[c]!), 0);
        if (bytes + HEADER > PAGE_BYTES) continue;
        const vg = voxelGroup(vox, M, mem.map((c) => C[c]!), bytes, SOLID, VERR); if (!vg) continue;
        const gs = enclose(mem.map((c) => C[c]!.own), VERR * M.step * 2 ** vg.s * Math.sqrt(3)), e = uniqueKey(G, gs, Math.max(vg.err, ...mem.map((c) => C[c]!.ownErr * 1.0001))), gid = G.length, prods: number[] = [];
        const lv = Math.max(...mem.map((c) => C[c]!.level));
        for (const pv of vg.prods) { prods.push(C.length); voxCluster({ tris: new Int32Array(0), level: lv + 1, own: gs, ownErr: e, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, voxel: pv.vox, smp: pv.smp }); }
        for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = e; C[c]!.memberOf = gid; }
        G.push({ members: mem, products: prods, sphere: gs, err: e, level: lv, how: 'voxel', part }); made++;
      }
      if (!made) break;
    }
  }
  const roots: number[] = []; for (let i = first; i < C.length; i++) if (C[i]!.memberOf < 0) roots.push(i);
  return { clusters: C.slice(first), groups: G.slice(gfirst), roots, levels: Math.max(...C.slice(first).map((c) => c.level)) + 1, srcTris: T.length / 3, l0Tris: 0, sloppy, stuckEnd };
}

// ---------------------------------------------------------------- pages
export const clusterBytes = (c: Cluster): number => {
  if (c.voxel) return RECORD + c.voxel.bytes.length;
  if (c.cards) return RECORD + c.cards.bytes.length;
  const nv = new Set(c.tris).size; return RECORD + nv * VERTEX + ((c.tris.length + 3) & ~3);
};

interface Unit { members: number[]; bytes: number; level: number; key: number; deps: Set<number>; root: boolean; gid: number }
export interface PageOut {
  units: Unit[]; bytes: number; deps: Set<number>; voxel: boolean;
  /** the page's vertex pool: key part:vertex -> index (the newest copy), its entries in order, and each cluster's window */
  pool: Map<string, number>; poolVerts: [number, number][]; len: { n: number }; win: Map<number, { off: number; idx: number[]; nv: number }>;
}
/** Vertices are shared inside a page: a cluster's vertices are a window of up to 255 entries of the page's pool, from its
 *  record's vertex offset, so neighbours in a page store their common border vertices once (B3_SHARE=0: one block each). */
const SHARE = process.env['B3_SHARE'] !== '0';
function planCluster(C: Cluster[], P: PageOut, ci: number, pool: Map<string, number>, len: { n: number }, out?: [number, number][]): { off: number; idx: number[]; nv: number; add: number } {
  const c = C[ci]!;
  if (c.voxel) return { off: 0, idx: [], nv: 0, add: RECORD + c.voxel.bytes.length };
  if (c.cards) return { off: 0, idx: [], nv: 0, add: RECORD + c.cards.bytes.length };
  // the window start that reuses the most pool entries: every start at an entry the cluster can reuse, kept when its
  // new entries still fall inside the window (index <= 254)
  const uniq = [...new Set(c.tris)], have = uniq.map((v) => { const key = c.part + ':' + v; return pool.get(key) ?? P.pool.get(key) ?? -1; });
  let off = SHARE ? Math.max(0, len.n - Math.min(127, 255 - uniq.length)) : len.n;
  if (SHARE) {
    let bestFresh = have.filter((g) => g < off).length;
    for (const cand of new Set(have.filter((g) => g >= 0 && g < off))) {
      const fr = have.filter((g) => g < cand).length;
      if (len.n + fr - 1 - cand <= 254 && have.every((g) => g < cand || g - cand <= 254) && fr < bestFresh) { bestFresh = fr; off = cand; }
    }
  }
  const local = new Map<number, number>(); let fresh = 0;
  for (const v of c.tris) {
    if (local.has(v)) continue;
    const key = c.part + ':' + v; let g = pool.get(key) ?? P.pool.get(key);
    if (g === undefined || g < off) { g = len.n++; pool.set(key, g); fresh++; out?.push([c.part, v]); }
    local.set(v, g - off);
  }
  const idx = Array.from(c.tris, (v) => local.get(v)!), nv = Math.max(...idx) + 1;
  if (nv > 255) throw new Error(`a vertex window of ${nv}`);
  return { off, idx, nv, add: RECORD + fresh * VERTEX + ((c.tris.length + 3) & ~3) };
}
const unitCost = (C: Cluster[], P: PageOut, u: Unit) => { const ov = new Map<string, number>(), len = { n: P.len.n }; return u.members.reduce((s, ci) => s + planCluster(C, P, ci, ov, len).add, 0); };
function commitUnit(C: Cluster[], P: PageOut, u: Unit) {
  P.units.push(u);
  for (const ci of u.members) { const w = planCluster(C, P, ci, P.pool, P.len, P.poolVerts); P.win.set(ci, w); P.bytes += w.add; }
}

// ---------------------------------------------------------------- one asset
export interface AssetOut { id: string; json: Record<string, unknown>; figures: Record<string, unknown> }

export async function buildAsset(cat: Catalog, id: string, opts: { voxel: boolean }): Promise<AssetOut | null> {
  const A: AssetRec = cat.assets[id]!; const models = A.models ?? [];
  const t0 = performance.now();
  // the asset's grid: one step for every model, the smallest that holds the union box in 65,536 steps
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const m of models) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a]!, m.lo[a]!); hi[a] = Math.max(hi[a]!, m.lo[a]! + m.size[a]!); }
  const step = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!) / 65535;
  const C: Cluster[] = [], G: Group[] = [], parts: Record<string, unknown>[] = [], meshes: Mesh[] = [];
  const modelsOut: Record<string, unknown>[] = [], flat: Record<string, unknown>[] = []; const partFig: Record<string, unknown>[] = [];
  let partIndex = 0;
  for (const [mi, m] of models.entries()) {
    const mparts: Record<string, unknown>[] = [];
    for (const [pi, p] of m.parts.entries()) {
      const mat = A.materials[p.mat]!, l0 = p.lods[0];
      const isMesh = !!(l0 && l0.ni), voxel = mat.alpha || !!p.cards;
      if (!isMesh && !p.cards) continue;
      if (voxel && !opts.voxel) continue;
      const M = new Mesh(lo, step), index = partIndex++;
      meshes[index] = M;
      let T = new Int32Array(0), srcTris = 0;
      if (isMesh) {
        const S = await decodeLod(A, m, l0!); srcTris = S.idx.length / 3;
        const vmap = new Int32Array(S.nv);
        for (let i = 0; i < S.nv; i++) {
          const q = [0, 1, 2].map((a) => Math.min(65535, Math.max(0, Math.round((S.pos[i * 3 + a]! - lo[a]!) / step))));
          vmap[i] = M.vertex(M.pidOf(q[0]!, q[1]!, q[2]!), S.oct[i]!, S.uv[i * 2]!, S.uv[i * 2 + 1]!);
        }
        const out: number[] = [], seen = new Set<string>();
        for (let t = 0; t < S.idx.length; t += 3) {
          const v = [vmap[S.idx[t]!]!, vmap[S.idx[t + 1]!]!, vmap[S.idx[t + 2]!]!], q = v.map((x) => M.vpid[x]!);
          if (q[0] === q[1] || q[1] === q[2] || q[0] === q[2]) continue;
          const r = q.indexOf(Math.min(...q)), key = [q[r], q[(r + 1) % 3], q[(r + 2) % 3]].join(','); if (seen.has(key)) continue; seen.add(key);
          out.push(...v);
        }
        T = Int32Array.from(out);
      }
      let res: PartOut;
      // every part is sampled (phase B): an opaque part may go on as voxels where its triangles stall
      setStoreAssets(STORE + '/assets');
      const ctx = opts.voxel ? await voxelContext(cat, id, m, p, mat, M, T, index) : undefined;
      res = buildPart(M, T, index, C, G, ctx, voxel);
      const ps = res.clusters.filter((c) => c.level === 0).reduce((s, c) => s + c.tris.length / 3, 0);
      mparts.push({ part: index, index: pi, mat: p.mat, material: mat.name, alpha: !!mat.alpha, voxel, cards: !!p.cards, levels: res.levels, roots: res.roots.length });
      flat.push({ model: m.name, part: pi, mat: p.mat, alpha: !!mat.alpha, voxel, uvo: [p.uvo[0]!, p.uvo[1]!, p.uvo[2]! * 65535 / p.umax, p.uvo[3]! * 65535 / p.umax], levels: res.levels });
      partFig.push({ model: m.name, part: pi, index, voxel, srcTris, l0Tris: ps, clusters: res.clusters.length, groups: res.groups.length, levels: res.levels, roots: res.roots.length, rootTris: res.roots.reduce((s, r) => s + C[r]!.tris.length / 3, 0), clusterGroups: res.sloppy, stuckEnd: res.stuckEnd });
      void parts;
    }
    if (mparts.length) modelsOut.push({ name: m.name, index: mi, sphere: m.sphere, lo: m.lo, size: m.size, parts: mparts });
  }
  if (!C.length) return null;
  const pk = packAsset(id, C, G, meshes, lo, step);
  const ms = performance.now() - t0;
  return {
    id,
    json: { id, step, lo, parts: flat, models: modelsOut, pages: pk.pagesJson, root: pk.rootPage, roots: pk.rootPages },
    figures: { id, step_mm: step * 1000, parts: partFig, clusters: C.length, voxelClusters: C.filter((c) => c.voxel).length, groups: G.length, pages: pk.slots, bytes: pk.raw, gzip9: pk.gz, fill: pk.raw / (pk.slots * PAGE_BYTES), deps: pk.depHist, ms: Math.round(ms) },
  };
}


// ---------------------------------------------------------------- packing (shared with tools/hero/build.ts)
/** extra record flags of a cluster (hero builder): ORed into the flags byte of word 13 */
export const extraFlags = new WeakMap<Cluster, number>();
/** the factors of a voxel cluster's opacity along the axes (hero builder, tools/hero/cover.ts fitDirections): the upper 24 bits of word 14 */
export const gainCodes = new WeakMap<Cluster, readonly number[]>();
/** Units (a group's members; the roots of each part in units of at most 8), pages packed level by level, and the page
 *  files written to OUT/<id>/p<k>.bin. deflate: stored in the order of src/store/page-codec.ts and deflated. Returns the index's page records and the figures. */
export function packAsset(id: string, C: Cluster[], G: Group[], meshes: Mesh[], lo: number[], step: number, outDir = OUT, deflate = false, shelf?: (part: number) => number) {
  // units: each group's members (a group is never split), and the roots of each part in units of at most 8
  const units: Unit[] = [], unitOfCluster = new Int32Array(C.length).fill(-1);
  const gridKey = (s: Sphere) => morton3(...([0, 1, 2].map((a) => Math.min(1023, Math.max(0, Math.floor((s[a]! - lo[a]!) / (step * 65535) * 1023)))) as [number, number, number]));
  G.forEach((g, gi) => { const ui = units.length; units.push({ members: g.members, bytes: g.members.reduce((s, c) => s + clusterBytes(C[c]!), 0), level: g.level, key: gridKey(g.sphere), deps: new Set(), root: false, gid: gi }); for (const c of g.members) unitOfCluster[c] = ui; });
  const rootsByPart = new Map<number, number[]>(); C.forEach((c, i) => { if (c.memberOf < 0) { let l = rootsByPart.get(c.part); if (!l) rootsByPart.set(c.part, l = []); l.push(i); } });
  let rid = G.length;
  for (const [, rs] of rootsByPart) for (let k = 0; k < rs.length; k += 8) {
    const mem = rs.slice(k, k + 8), ui = units.length;
    units.push({ members: mem, bytes: mem.reduce((s, c) => s + clusterBytes(C[c]!), 0), level: 1e9, key: gridKey(C[mem[0]!]!.own), deps: new Set(), root: true, gid: rid++ });
    for (const c of mem) unitOfCluster[c] = ui;
  }
  for (const u of units) if (u.bytes + HEADER > PAGE_BYTES) throw new Error(`${id}: a group of ${u.bytes} B does not fit a page`);
  // pack; a unit's deps (pages of its products' units) are known when it is placed
  const pageOfUnit = new Int32Array(units.length).fill(-1);
  const prodUnits = units.map((u) => { const s = new Set<number>(); if (!u.root) for (const c of G[u.gid]!.products) s.add(unitOfCluster[c]!); return s; });
  // order: coarse to fine along each branch of the DAG (depth first, children in Morton order). A unit comes right after
  // the last of the units that hold its products, so a run of units in a page mostly hangs off one earlier page.
  const kids: number[][] = units.map(() => []), missing = new Int32Array(units.length);
  prodUnits.forEach((s, ui) => { for (const x of s) if (x !== ui) { kids[x]!.push(ui); missing[ui] = missing[ui]! + 1; } });
  for (const k of kids) k.sort((a, b) => (units[b]!.level - units[a]!.level) || (units[a]!.key - units[b]!.key));
  const sorted: number[] = [];
  const emit = (ui: number, push: boolean) => { if (push) sorted.push(ui); for (const c of kids[ui]!) if (--missing[c]! === 0) emit(c, true); };
  // every root first (the root page, page 0, holds the roots of every part), then the branches
  const rootUnits = units.map((_, i) => i).filter((i) => missing[i] === 0).sort((a, b) => (units[b]!.level - units[a]!.level) || (units[a]!.key - units[b]!.key));
  for (const r of rootUnits) sorted.push(r);
  if (process.env['B3_ORDER'] === 'dfs') for (const r of rootUnits) emit(r, false);
  else {
    // B3b part 1: level by level from the top (coarse to fine), Morton order inside a level. A page then holds groups of
    // one or two levels, and its dependencies are pages of the levels above: the depth of the page graph is about the
    // number of levels (the depth-first order made chains: pine_tree_01 63 pages deep in 73)
    // shelf (optional): inside a level, the units of one shelf come together, so a page does not mix trees that stand on one spot
    const shelfOf = (ui: number) => shelf ? shelf(C[units[ui]!.members[0]!]!.part) : 0;
    const rest = units.map((_, i) => i).filter((i) => missing[i]! > 0).sort((a, b) => (units[b]!.level - units[a]!.level) || (shelfOf(a) - shelfOf(b)) || (units[a]!.key - units[b]!.key));
    for (const r of rest) sorted.push(r);
  }
  if (sorted.length !== units.length) throw new Error(`${id}: ${units.length - sorted.length} units never became ready (a cycle in the DAG)`);
  // incremental packing with the deps resolved as each unit comes
  const pages: PageOut[] = []; let open: number[] = []; const OPEN = Number(process.env['B3_OPEN'] ?? 3);
  for (const ui of sorted) {
    const u = units[ui]!; u.deps = new Set([...prodUnits[ui]!].map((x) => { const p = pageOfUnit[x]!; if (p < 0) throw new Error(`${id}: unit ${ui} placed before its products' unit ${x}`); return p; }));
    const maxDep = u.deps.size ? Math.max(...u.deps) : -1, vox = u.members.some((c) => !!C[c]!.voxel);
    let best = -1, bs = Infinity;
    for (const p of open) {
      const P = pages[p]!; if (p < maxDep) continue; const cost = unitCost(C, P, u); if (P.bytes + cost > PAGE_BYTES) continue;
      let add = 0; for (const d of u.deps) if (d !== p && !P.deps.has(d)) add++;
      const s = add * 2 + (P.deps.size + add > 1 ? 1 : 0) - P.bytes / PAGE_BYTES;
      if (s < bs) { bs = s; best = p; }
    }
    if (best < 0 || (bs >= 1 && open.length < OPEN)) {
      best = pages.length; pages.push({ units: [], bytes: HEADER, deps: new Set(), voxel: vox, pool: new Map(), poolVerts: [], len: { n: 0 }, win: new Map() }); open.push(best);
      if (open.length > OPEN) { let w = -1, wb = -1; for (const p of open) if (p !== best && pages[p]!.bytes > wb) { wb = pages[p]!.bytes; w = p; } open = open.filter((p) => p !== w); }
    }
    const P = pages[best]!; commitUnit(C, P, u); P.voxel ||= vox; for (const d of u.deps) if (d !== best) P.deps.add(d); pageOfUnit[ui] = best;
    if (PAGE_BYTES - P.bytes < 600) open = open.filter((p) => p !== best);
  }
  // write the pages
  const dir = `${outDir}/${id}`; if (existsSync(dir)) rmSync(dir, { recursive: true }); mkdirSync(dir, { recursive: true });
  const pageOfCluster = (c: number) => pageOfUnit[unitOfCluster[c]!]!;
  const pagesJson: Record<string, unknown>[] = []; let raw = 0, gz = 0, stored = 0;
  pages.forEach((P, pi) => {
    const list: number[] = []; for (const u of P.units) list.push(...u.members);
    const buf = new Uint8Array(P.bytes), dv = new DataView(buf.buffer);
    dv.setUint32(0, MAGIC, true); dv.setUint32(4, list.length, true); dv.setUint32(8, P.voxel ? FLAG_VOXEL : 0, true); dv.setUint32(12, P.bytes, true);
    let at = HEADER + list.length * RECORD; const lv: number[] = [];
    const poolAt = at;
    for (const [part, v] of P.poolVerts) { const M = meshes[part]!; dv.setUint32(at, M.vq[v * 3]! | (M.vq[v * 3 + 1]! << 16), true); dv.setUint32(at + 4, M.vq[v * 3 + 2]! | (M.voct[v]! << 16), true); dv.setUint32(at + 8, M.vuv[v * 2]! | (M.vuv[v * 2 + 1]! << 16), true); at += 12; }
    list.forEach((ci, k) => {
      const c = C[ci]!, o = HEADER + k * RECORD; lv.push(c.level);
      const f = (w: number, v: number) => dv.setFloat32(o + w * 4, v, true), u = (w: number, v: number) => dv.setUint32(o + w * 4, v >>> 0, true);
      c.own.forEach((v, i) => f(i, v)); f(4, c.ownErr); (c.par ?? c.own).forEach((v, i) => f(5 + i, v)); f(9, c.par ? c.parErr : ROOT_ERR);
      u(10, c.src >= 0 ? pageOfUnitOfGroup(c.src) : NONE);
      let nv = 0, nt = 0;
      if (c.voxel) {
        u(11, at); u(12, at + c.voxel.brickBytes); buf.set(c.voxel.bytes, at); at += c.voxel.bytes.length; nv = c.voxel.nBricks; nt = c.voxel.s;
      } else if (c.cards) {
        u(11, at); f(12, c.cards.maxhalf); buf.set(c.cards.bytes, at); at += c.cards.bytes.length; nv = c.cards.n; nt = 0;
      } else {
        const w = P.win.get(ci)!;
        u(11, poolAt + w.off * VERTEX); u(12, at); for (const x of w.idx) buf[at++] = x; at = (at + 3) & ~3; nv = w.nv; nt = c.tris.length / 3;
      }
      if (nv > 255 || nt > 255) throw new Error(`${id}: a cluster of ${nv} vertices or bricks, ${nt} triangles`);
      u(13, nv | (nt << 8) | (c.part << 16) | (((c.voxel ? 1 : 0) | (!c.voxel && c.memberOf >= 0 && G[c.memberOf]!.how === 'voxel' ? 2 : 0) | (c.voxel && c.src >= 0 && G[c.src]!.members.some((m) => !C[m]!.voxel) ? 4 : 0) | (c.cards ? 8 : 0) | (extraFlags.get(c) ?? 0)) << 24)); { const g = gainCodes.get(c); u(14, (c.level | (g ? (g[0]! << 8) | (g[1]! << 16) | (g[2]! << 24) : 0)) >>> 0); } u(15, units[unitOfCluster[ci]!]!.gid);
    });
    if (at !== P.bytes) throw new Error(`${id} page ${pi}: wrote ${at} B, planned ${P.bytes}`);
    let file: Uint8Array = buf;
    if (deflate) {
      const f = filterPage(buf); if (!Buffer.from(unfilterPage(f)).equals(buf)) throw new Error(`${id} page ${pi}: the stored order does not give the page back`);
      file = new Uint8Array(deflateRawSync(f, { level: 9 }));
    }
    writeFileSync(`${dir}/p${pi}.bin`, file); raw += buf.length; stored += file.length; gz += gzipSync(buf, { level: 9 }).length;
    pagesJson.push({ p: `${id}/p${pi}.bin`, n: file.length, ...(deflate ? { z: 1, raw: buf.length } : {}), clusters: list.length, levels: [Math.min(...lv), Math.max(...lv)], deps: [...P.deps].sort((a, b) => a - b), ...(P.voxel ? { voxel: 1 } : {}) });
  });
  function pageOfUnitOfGroup(g: number): number { return pageOfCluster(G[g]!.members[0]!); }
  const slots = pages.length, depHist: Record<string, number> = {}; for (const P of pages) depHist[P.deps.size] = (depHist[P.deps.size] ?? 0) + 1;
  const rootPage = 0, rootPages = [...new Set(C.map((c, i) => (c.memberOf < 0 ? pageOfCluster(i) : -1)).filter((p) => p >= 0))].sort((a, b) => a - b);
  if (rootPages[0] !== 0 || pages[0]!.deps.size) throw new Error(`${id}: page 0 is not a root page without dependencies`);
  return { pagesJson, rootPage, rootPages, slots, raw, gz, stored, depHist };
}

// ---------------------------------------------------------------- entry
if (process.argv[1]?.replace(/\\/g, '/').endsWith('tools/b3/build.ts')) {
  const cat = loadCatalog(), args = process.argv.slice(2), voxel = !args.includes('--no-voxel');
  const ids = args.filter((a) => !a.startsWith('--'));
  const all = Object.keys(cat.assets).filter((k) => (cat.assets[k]!.models ?? []).length);
  const list = ids.length ? ids : all;
  mkdirSync(OUT, { recursive: true }); mkdirSync(REPORT, { recursive: true });
  const geoPath = `${OUT}/geo.json`, figPath = `${REPORT}/build.json`;
  const geo = existsSync(geoPath) ? JSON.parse(readFileSync(geoPath, 'utf8')) : { format: 'engine-geo/1', assets: {} };
  const figs = existsSync(figPath) ? JSON.parse(readFileSync(figPath, 'utf8')) : { assets: {} };
  geo.format = 'engine-geo/1';
  geo.page = {
    magic: 'B3P1 (u32 0x31503342, bytes 42 33 50 31)', bytes: PAGE_BYTES, endian: 'little',
    header: '16 B: u32 magic, u32 clusterCount, u32 flags (bit 0: the page holds voxel clusters), u32 bytesUsed',
    record: '64 B each from byte 16: [0..3] f32 own LOD sphere (x, y, z, r; model space, m), [4] f32 own error (m), [5..8] f32 parent sphere, [9] f32 parent error (3.4e38: root), [10] u32 childPage (page of the group this cluster was made by; 0xFFFFFFFF at level 0), [11] u32 byte offset of the vertices (voxel: bricks), [12] u32 byte offset of the triangles (voxel: voxels), [13] u32 vertexCount | triangleCount << 8 | part << 16 | flags << 24 (voxel: brickCount | s << 8, flags bit 0; flags bit 1: a triangle or card cluster whose parent group is voxels; bit 2: a voxel cluster made from triangle or card members; bit 3: a card cluster, cardCount in the low byte, [11] its card records, [12] f32 the half size 255 stands for), [14] u32 level in the low byte; of a voxel cluster also the factors of its opacity along x, y and z in the bytes above (2^((code - 128) / 32), 0: none), [15] u32 group id (the group it is a member of; asset-unique)',
    vertex: '12 B: qx | qy << 16, qz | octX << 16 | octY << 24 (byte = round(128 + 127 v)), u | v << 16 (uv = parts[k].uvo.xy + q / 65535 * parts[k].uvo.zw); position = lo + q * step',
    triangle: '3 x u8 cluster-local vertex indices; the block padded to 4 B',
    brick: '16 B: ox | oy << 16, oz | first << 16, mask lo, mask hi (bit x + 4y + 16z); o: brick corner on the asset grid (q); first: index of its first voxel',
    card: '24 B: qx | qy << 16, qz | hx << 16 | hy << 24 (half = (h / 255)^2 * maxhalf), quaternion (largest-component index << 30, three 10-bit components), octX | octY << 8 | flip << 31, u0 | v0 << 16, u1 | v1 << 16 (rectangle in the stored uv units of the part)',
    voxel: '4 B: rgb565 | octX6 << 16 | octY6 << 22 | coverage4 << 28; edge = step * 2^s; coverage c/15 = 1 - exp(-A / (2 v^2)) of the source area A in the voxel (alpha-weighted); error of a voxel cluster = 4 * edge (a brick)',
    select: 'draw when proj(parent) > tau and (proj(own) <= tau or page childPage not usable); proj(s, e) = e * K / max(|eye - s.c| - s.r, 1e-4); a page is usable when resident with all its deps usable; pages in roots are always resident',
  };
  const T0 = performance.now();
  for (const id of list) {
    const r = await buildAsset(cat, id, { voxel });
    if (!r) { delete geo.assets[id]; delete figs.assets[id]; console.log(`${id}: no parts`); continue; }
    geo.assets[id] = r.json; figs.assets[id] = r.figures;
    const f = r.figures as { clusters: number; groups: number; pages: number; bytes: number; gzip9: number; fill: number; deps: Record<string, number>; ms: number; parts: { levels: number; roots: number }[] };
    console.log(`${id}: ${f.clusters} clusters, ${f.groups} groups, levels ${f.parts.map((p) => p.levels).join('/')}, roots ${f.parts.map((p) => p.roots).join('/')}, ${f.pages} pages, ${f.bytes} B (gzip ${f.gzip9}), fill ${(f.fill * 100).toFixed(1)} %, deps ${JSON.stringify(f.deps)}, ${f.ms} ms`);
  }
  writeFileSync(geoPath, indexText(geo as unknown as GeoIndexDoc, (p) => new Uint8Array(readFileSync(`${OUT}/${p}`)))); writeFileSync(figPath, JSON.stringify(figs, null, 1));
  const gj = readFileSync(geoPath); console.log(`geo.json ${gj.length} B, gzip ${gzipSync(gj, { level: 9 }).length} B; ${((performance.now() - T0) / 1000).toFixed(1)} s`);
}
