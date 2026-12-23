// The trunk and the branches of a broad-leaved tree as cluster levels: a few hundred tubes, each a connected surface.
// tools/b3/build.ts keeps the borders of its groups, so a tube of eight sides stays one far below a pixel. Here:
// - each tube is simplified as a whole against its source (pieces.ts simplifyPiece), then drawn as a prism of three sides
//   with the tube's own area (coarse.ts coarseTube)
// - a group is a box of space. The boxes are a tree of halves, and a level joins two halves when a group may hold both
// - a small tube belongs to the box of its middle. A long one is cut by the boxes: a triangle that lies in two boxes is
//   drawn by both, so two boxes at different levels overlap and no gap opens between them
import { buildClusters, clusterBytes, type Cluster, type Group, type Mesh } from '../b3/build.ts';
import { ROOT_ERR, sphereOfPoints, sphereOfSpheres } from '../b3/lib.ts';
import { coarseTube, sameAreas, tubeLine } from './coarse.ts';
import { distance, piecesOf, simplifyPiece } from './pieces.ts';

export interface Level { tris: Int32Array; err: number }
/** the most triangles of a tube whose middle line is measured, and of a group's members */
const LINE_TRIS = 3000, GROUP_TRIS = 2048, LEAF_TRIS = 1024, AREA_TUBE = 0.05;

// ---------------------------------------------------------------- each tube's levels, in workers
export interface Job { id: number; errs: readonly number[]; lo: number[]; step: number; pos: Float64Array; tris: Int32Array; vert: Int32Array; uv?: Float64Array; stretch?: number }
/** what a worker does: the levels of one tube, as indices of its own vertices */
export function work(j: Job): Level[] {
  const M = { lo: j.lo, step: j.step, vpid: j.vert, pidP: j.pos } as unknown as Mesh;
  return simplifyPiece(M, j.tris, j.errs, AREA_TUBE, false, j.uv && j.stretch ? { uv: j.uv, most: j.stretch } : undefined);
}
/** The levels of every tube of a skeleton at the errors `errs`, in the order of piecesOf, by `jobs` workers (0: here).
 *  `look`: the size of the uv's square, and how far a level may stretch the picture (pieces.ts Stretch) */
export async function tubeLevels(M: Mesh, T: Int32Array, errs: readonly number[], jobs: number, look?: { size: readonly [number, number]; most: number }): Promise<{ pieces: Int32Array[]; levels: Level[][] }> {
  const pieces = piecesOf(M, T), levels: Level[][] = new Array<Level[]>(pieces.length), left = pieces.map((_, i) => i).sort((a, b) => pieces[b]!.length - pieces[a]!.length);
  // one tube alone: its vertices and its positions from 0
  const pack = (id: number): { job: Job; vs: Int32Array } => {
    const t = pieces[id]!, vs = Int32Array.from(new Set(t)), at = new Map<number, number>(), pids = new Map<number, number>(), pos: number[] = []; vs.forEach((v, i) => at.set(v, i));
    const vert = vs.map((v) => { const p = M.vpid[v]!; let i = pids.get(p); if (i === undefined) { i = pids.size; pids.set(p, i); pos.push(M.pidP[p * 3]!, M.pidP[p * 3 + 1]!, M.pidP[p * 3 + 2]!); } return i; });
    return { vs, job: { id, errs, lo: M.lo, step: M.step, pos: Float64Array.from(pos), tris: t.map((v) => at.get(v)!), vert, ...(look && { stretch: look.most, uv: Float64Array.from({ length: vs.length * 2 }, (_, i) => M.vuv[vs[i >> 1]! * 2 + (i & 1)]! / 65535 * look.size[i & 1]!) }) } };
  };
  const done = (id: number, vs: Int32Array, l: Level[]) => { levels[id] = l.map((x) => ({ tris: Int32Array.from(x.tris, (i) => vs[i]!), err: x.err })); };
  if (!jobs) for (const id of left) { const { job, vs } = pack(id); done(id, vs, work(job)); }
  else await Promise.all(Array.from({ length: Math.min(jobs, left.length) }, () => new Promise<void>((ok, bad) => {
    const w = new Worker(new URL('./skeleton-worker.ts', import.meta.url).href); let vs = new Int32Array(0), id = -1;
    const next = () => { const n = left.shift(); if (n === undefined) { w.terminate(); ok(); return; } id = n; const p = pack(n); vs = p.vs as Int32Array<ArrayBuffer>; w.postMessage(p.job); };
    w.onmessage = (e: { data: Level[] }) => { done(id, vs, e.data); next(); };
    w.onerror = (e: { message?: string }) => { w.terminate(); bad(new Error(`a tube of ${id < 0 ? 0 : pieces[id]!.length / 3} triangles: ${e.message ?? 'the worker failed'}`)); };
    next();
  })));
  return { pieces, levels };
}

/** each level at the area of its tube, and where a prism of three sides is within a level's error and has fewer triangles, it
 *  takes the level's place */
export function prisms(M: Mesh, l: Level[], errs: readonly number[]): void {
  const b = l.findIndex((x) => x.tris.length / 3 <= LINE_TRIS); if (b < 0) return;
  const from = l[b]!, f = tubeLine(M, from.tris); if (!f) return;
  sameAreas(M, f, l, b + 1, (t) => distance(M, from.tris, t, true) + from.err);
  for (let k = b + 1; k < l.length; k++) {
    const s = coarseTube(M, f, errs[k]! - from.err, (t) => distance(M, from.tris, t, true)); if (!s) continue;
    const made = { tris: s.tris, err: Math.max(s.err + from.err, l[k - 1]!.err) };
    for (let j = k; j < l.length; j++) if (made.err <= errs[j]! && made.tris.length < l[j]!.tris.length) l[j] = made;
  }
}

// ---------------------------------------------------------------- the boxes, the clusters and the groups
interface Box { lo: number[]; hi: number[]; small: number[]; kids: [Box, Box] | null; block: Block | null }
interface Block { clusters: number[]; tris: number }
/** whether a triangle has a part inside a box */
function meets(p: number[][], lo: number[], hi: number[]): boolean {
  let poly = p;
  for (let a = 0; a < 3 && poly.length; a++) for (const s of [1, -1]) {
    const d = (q: number[]) => (s > 0 ? q[a]! - lo[a]! : hi[a]! - q[a]!), out: number[][] = [];
    poly.forEach((q, i) => { const r = poly[(i + 1) % poly.length]!, x = d(q), y = d(r); if (x >= 0) out.push(q); if ((x >= 0) !== (y >= 0)) out.push(q.map((c, k) => c + (r[k]! - c) * x / (x - y))); });
    poly = out;
  }
  return poly.length > 2;
}
export interface SkeletonOut { clusters: number; levels: { mm: number; triangles: number; clusters: number }[]; roots: number[] }
/** The clusters and groups of a skeleton from its tubes' levels. Level 0 is drawn as error 0, errs[k] is the bound of level k */
export function skeletonLevels(M: Mesh, tubes: { pieces: Int32Array[]; levels: Level[][] }, errs: readonly number[], part: number, C: Cluster[], G: Group[], groupBytes: number): SkeletonOut {
  const lv = tubes.levels, first = C.length, P = (v: number) => { const p = M.vpid[v]! * 3; return [M.pidP[p]!, M.pidP[p + 1]!, M.pidP[p + 2]!]; };
  const big = lv.flatMap((l, i) => (l[0]!.tris.length / 3 > LEAF_TRIS ? [i] : [])), isBig = new Set(big);
  // what the halves are made of: the middles of the small tubes and of the long tubes' triangles, with their triangles
  const items: { c: number[]; n: number; small: number }[] = [];
  lv.forEach((l, i) => {
    const t = l[0]!.tris; if (!isBig.has(i)) { const s = sphereOfPoints(M.pidP, Array.from(t, (v) => M.vpid[v]!)); items.push({ c: [s[0], s[1], s[2]], n: t.length / 3, small: i }); return; }
    for (let k = 0; k < t.length; k += 3) { const [a, b, c] = [P(t[k]!), P(t[k + 1]!), P(t[k + 2]!)]; items.push({ c: [0, 1, 2].map((x) => (a[x]! + b[x]! + c[x]!) / 3), n: 1, small: -1 }); }
  });
  const halves = (it: typeof items, lo: number[], hi: number[]): Box => {
    const n = it.reduce((s, x) => s + x.n, 0), leaf = (): Box => ({ lo, hi, small: it.flatMap((x) => (x.small >= 0 ? [x.small] : [])), kids: null, block: null }); if (n <= LEAF_TRIS || it.length < 2) return leaf();
    const span = [0, 1, 2].map((a) => { let l = Infinity, h = -Infinity; for (const x of it) { l = Math.min(l, x.c[a]!); h = Math.max(h, x.c[a]!); } return h - l; }), a = span.indexOf(Math.max(...span));
    const by = it.slice().sort((x, y) => x.c[a]! - y.c[a]!); let k = 0, s = 0; while (k < by.length - 1 && s + by[k]!.n / 2 < n / 2) s += by[k++]!.n; k = Math.max(1, k);
    const at = (by[k - 1]!.c[a]! + by[k]!.c[a]!) / 2; return { lo, hi, small: [], block: null, kids: [halves(by.slice(0, k), lo, hi.map((x, i) => (i === a ? at : x))), halves(by.slice(k), lo.map((x, i) => (i === a ? at : x)), hi)] };
  };
  const FAR = [1e9, 1e9, 1e9], root = halves(items, FAR.map((x) => -x), FAR);
  const smallOf = (b: Box): number[] => (b.kids ? [...smallOf(b.kids[0]), ...smallOf(b.kids[1])] : b.small);
  const trisOf = (b: Box, k: number): number[] => {
    const o: number[] = []; for (const i of smallOf(b)) for (const v of lv[i]![k]!.tris) o.push(v);
    for (const i of big) { const t = lv[i]![k]!.tris; for (let j = 0; j < t.length; j += 3) if (meets([P(t[j]!), P(t[j + 1]!), P(t[j + 2]!)], b.lo, b.hi)) o.push(t[j]!, t[j + 1]!, t[j + 2]!); }
    return o;
  };
  const errOf = (b: Box, k: number) => Math.max(0, ...smallOf(b).map((i) => lv[i]![k]!.err), ...big.map((i) => lv[i]![k]!.err));
  const bytesOf = (b: Block) => b.clusters.reduce((s, c) => s + clusterBytes(C[c]!), 0);
  const make = (t: ArrayLike<number>, level: number, rest: (x: Int32Array) => Pick<Cluster, 'own' | 'ownErr' | 'src'>): number[] => buildClusters(M, t, 255).map((x) => { C.push({ tris: x, level, par: null, parErr: ROOT_ERR, memberOf: -1, part, ...rest(x) }); return C.length - 1; });
  const leaves = (b: Box): void => { if (b.kids) b.kids.forEach(leaves); else { const t = trisOf(b, 0); b.block = { tris: t.length / 3, clusters: make(t, 0, (x) => ({ own: sphereOfPoints(M.pidP, Array.from(x, (v) => M.vpid[v]!)), ownErr: 0, src: -1 })) }; } };
  leaves(root);
  /** two halves that a group may hold are one block */
  const join = (b: Box): void => {
    if (b.block || !b.kids) return; b.kids.forEach(join); const [x, y] = b.kids.map((k) => k.block); if (!x || !y || x.tris + y.tris > GROUP_TRIS || bytesOf(x) + bytesOf(y) > groupBytes) return;
    b.block = { tris: x.tris + y.tris, clusters: [...x.clusters, ...y.clusters] }; b.kids[0].block = b.kids[1].block = null;
  };
  const open = (b: Box): Box[] => (b.block ? [b] : b.kids ? b.kids.flatMap(open) : []), levels: SkeletonOut['levels'] = [];
  const note = (k: number) => { const c = open(root).flatMap((b) => b.block!.clusters); levels.push({ mm: errs[k]! * 1000, clusters: c.length, triangles: c.reduce((s, x) => s + C[x]!.tris.length / 3, 0) }); };
  note(0);
  for (let k = 1; k < errs.length; k++) {
    join(root);
    for (const b of open(root)) {
      const was = b.block!, t = trisOf(b, k), n = t.length / 3; if (n > 0.85 * was.tris) continue;   // too few less: the block waits for the next level
      if (bytesOf(was) > groupBytes) throw new Error(`part ${part}: a group of ${was.tris} triangles is over a page`);
      const gs = sphereOfSpheres(was.clusters.map((c) => C[c]!.own)), err = Math.max(errOf(b, k), ...was.clusters.map((c) => C[c]!.ownErr * 1.0001), 1e-6), gid = G.length;
      const products = make(t, k, () => ({ own: gs, ownErr: err, src: gid })); let out = 0;
      for (const v of new Set(t)) { const p = P(v); out = Math.max(out, Math.hypot(p[0]! - gs[0], p[1]! - gs[1], p[2]! - gs[2]) - gs[3]); } gs[3] += out;   // a triangle that reaches into the next box
      for (const c of was.clusters) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
      G.push({ members: was.clusters, products, sphere: gs, err, level: k - 1, how: 'collapse', part }); b.block = { clusters: products, tris: n };
    }
    note(k);
  }
  return { clusters: C.length - first, levels, roots: open(root).flatMap((b) => b.block!.clusters) };
}
