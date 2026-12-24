// Triangle levels of loose pieces: the leaves (open sheets) and the thin branch tubes of a broad-leaved library part.
// tools/b3/build.ts simplifies a group of clusters and locks its open borders, because a border may touch another group.
// A leaf is all border, so that builder stops at once. Here a group is a run of whole pieces (connected surfaces). No group
// shares an edge with another one, so a leaf's outline may move with the rest, inside a measured distance.
// - simplifyPiece: edge collapse of one piece onto its own vertices (uv and normals stay those of the source). A border
//   point only moves along the border (its edges hold a quadric against a move of the outline), a uv seam only along the seam
// - the error of a level is the measured two-sided distance to the SOURCE surface, not to the level below it
// - pieceLevels: blocks of pieces along the Morton order. A level's groups join whole blocks of the level below
import { buildClusters, clusterBytes, type Cluster, type Group, type Mesh } from '../b3/build.ts';
import { morton3, sphereOfPoints, sphereOfSpheres, pointTri2, TriGrid, ROOT_ERR } from '../b3/lib.ts';
import { coarseLeaf, coarseTube, leafFrame, sameAreas, sameCover, tubeLine } from './coarse.ts';

/** the share of its area a leaf may gain or lose at least, and a branch tube (its rings go down to three corners). A curled
 *  leaf loses area where it turns flat, so the bound rises with the error over the piece's size, to AREA_MAX */
const AREA = 0.01, AREA_TUBE = 0.05, AREA_RISE = 0.3, AREA_MAX = 0.08;

const ek = (a: number, b: number) => (a < b ? a * 16777216 + b : b * 16777216 + a);

/** a triangle list without the triangles that lie on another one (the same three positions, either way round): the maple
 *  library holds one leaf twice in one place, and an edge of four triangles would lock all of it */
export function withoutTwins(M: Mesh, T: Int32Array): Int32Array {
  const seen = new Set<string>(), out: number[] = [];
  for (let t = 0; t < T.length; t += 3) { const k = [0, 1, 2].map((i) => M.vpid[T[t + i]!]!).sort((a, b) => a - b).join(); if (!seen.has(k)) { seen.add(k); out.push(T[t]!, T[t + 1]!, T[t + 2]!); } }
  return Int32Array.from(out);
}

/** the surfaces of a triangle list, each as its own list, in the order of their first triangle: triangles joined through
 *  edges of exactly two triangles. A bud welded to a leaf along an edge of three is a piece of its own, or the edge would
 *  lock both. Their common border may then part by the error of a level, like any two pieces */
export function piecesOf(M: Mesh, T: ArrayLike<number>): Int32Array[] {
  const nt = T.length / 3, up = Int32Array.from({ length: nt }, (_, i) => i), at = new Map<number, number[]>(), find = (x: number): number => { while (up[x] !== x) { up[x] = up[up[x]!]!; x = up[x]!; } return x; };
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) { const e = ek(M.vpid[T[t * 3 + k]!]!, M.vpid[T[t * 3 + (k + 1) % 3]!]!); let l = at.get(e); if (!l) at.set(e, l = []); l.push(t); }
  for (const l of at.values()) if (l.length === 2) { const a = find(l[0]!), b = find(l[1]!); if (a !== b) up[Math.max(a, b)] = Math.min(a, b); }
  const out = new Map<number, number[]>();
  for (let t = 0; t < nt; t++) { const r = find(t); let l = out.get(r); if (!l) out.set(r, l = []); l.push(T[t * 3]!, T[t * 3 + 1]!, T[t * 3 + 2]!); }
  return [...out.values()].map((l) => Int32Array.from(l));
}

/** a small piece as two triangles on four of its own points: its longest line and the points farthest to either side of it */
function sliver(M: Mesh, T: Int32Array): Int32Array {
  const P = M.pidP, vs = [...new Set(T)], at = (v: number) => [0, 1, 2].map((a) => P[M.vpid[v]! * 3 + a]!), sub = (a: number[], b: number[]) => a.map((x, i) => x - b[i]!), dot = (a: number[], b: number[]) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
  const farthest = (f: (p: number[]) => number) => vs.reduce((m, v) => { const d = f(at(v)); return d > m.d ? { v, d } : m; }, { v: vs[0]!, d: -Infinity }).v;
  const p0 = at(vs[0]!), a = farthest((p) => dot(sub(p, p0), sub(p, p0))), pa = at(a), b = farthest((p) => dot(sub(p, pa), sub(p, pa))), d = sub(at(b), pa), dd = Math.max(dot(d, d), 1e-30);
  const across = (p: number[]) => { const q = sub(p, pa), t = dot(q, d) / dd; return q.map((x, i) => x - t * d[i]!); };
  const c = farthest((p) => { const q = across(p); return dot(q, q); }), qc = across(at(c)), e = farthest((p) => -dot(across(p), qc));
  const same = (x: number, y: number) => M.vpid[x] === M.vpid[y];
  return Int32Array.from([...(same(c, a) || same(c, b) ? [] : [a, b, c]), ...(same(e, a) || same(e, b) || same(e, c) ? [] : [b, a, e])]);
}

/** the triangles of a tube as a grid whose cells are near a triangle's size, and not far below the distances asked for
 *  (`reach`): a branch 10 m long and 1 cm thick is one line of cells in a grid by its length alone */
const tubeGrid = (P: Float64Array, T: Int32Array, reach: number): TriGrid => {
  let sum = 0, most = 0; for (let i = 0; i < T.length; i++) { const a = T[i]! * 3, b = T[i % 3 === 2 ? i - 2 : i + 1]! * 3, l = Math.hypot(P[a]! - P[b]!, P[a + 1]! - P[b + 1]!, P[a + 2]! - P[b + 2]!); sum += l; most = Math.max(most, l); }
  return new TriGrid(P, T, Math.max(1.5 * sum / Math.max(T.length, 1), most / 4, reach / 4, 1e-6));
};

/** the two-sided distance between two triangle lists: corners, edge middles and centres of each to the surface of the other */
export function distance(M: Mesh, A: ArrayLike<number>, B: ArrayLike<number>, tube = false): number {
  const at = new Map<number, number>(), own: number[] = [], local = (v: number) => { const g = M.vpid[v]!; let l = at.get(g); if (l === undefined) { l = own.length / 3; at.set(g, l); own.push(M.pidP[g * 3]!, M.pidP[g * 3 + 1]!, M.pidP[g * 3 + 2]!); } return l; };
  const a = Int32Array.from(A, local), b = Int32Array.from(B, local), P = Float64Array.from(own); let e = 0;
  const side = (from: Int32Array, to: Int32Array) => {
    const g = tube ? tubeGrid(P, to, 0) : new TriGrid(P, to), seen = new Set<number>(), at = (x: number, y: number, z: number) => { e = Math.max(e, g.dist(x, y, z)); };
    for (let t = 0; t < from.length; t += 3) {
      const p = [from[t]! * 3, from[t + 1]! * 3, from[t + 2]! * 3];
      for (const v of p) if (!seen.has(v)) { seen.add(v); at(P[v]!, P[v + 1]!, P[v + 2]!); }
      for (const w of [[1 / 3, 1 / 3, 1 / 3], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5]]) at(...([0, 1, 2].map((k) => w[0]! * P[p[0]! + k]! + w[1]! * P[p[1]! + k]! + w[2]! * P[p[2]! + k]!) as [number, number, number]));
    }
  };
  side(b, a); side(a, b);
  return e;
}

/** the collapses that wait, the cheapest first: (cost, a, b, version) in plain arrays. A trunk of a million triangles has tens
 *  of millions of them, and an object for each takes 6 GB */
class Heap {
  length = 0; private c = new Float64Array(1024); private a = new Int32Array(1024); private b = new Int32Array(1024); private v = new Float64Array(1024);
  private put(i: number, c: number, a: number, b: number, v: number): void { this.c[i] = c; this.a[i] = a; this.b[i] = b; this.v[i] = v; }
  private move(i: number, j: number): void { this.put(j, this.c[i]!, this.a[i]!, this.b[i]!, this.v[i]!); }
  push(c: number, a: number, b: number, v: number): void {
    if (this.length === this.c.length) { const n = Math.ceil(this.length * 1.5), more = <A extends Float64Array | Int32Array>(o: A, x: A): A => { x.set(o); return x; }; this.c = more(this.c, new Float64Array(n)); this.a = more(this.a, new Int32Array(n)); this.b = more(this.b, new Int32Array(n)); this.v = more(this.v, new Float64Array(n)); }
    let i = this.length++; while (i > 0) { const p = (i - 1) >> 1; if (!(c < this.c[p]!)) break; this.move(p, i); i = p; } this.put(i, c, a, b, v);
  }
  pop(): [number, number, number] {
    const r: [number, number, number] = [this.a[0]!, this.b[0]!, this.v[0]!], n = --this.length, C = this.c, x = C[n]!, a = this.a[n]!, b = this.b[n]!, v = this.v[n]!; let i = 0;
    if (n) { for (;;) { const L = 2 * i + 1; let m = -1, least = x; if (L < n && C[L]! < least) { m = L; least = C[L]!; } if (L + 1 < n && C[L + 1]! < least) m = L + 1; if (m < 0) break; this.move(m, i); i = m; } this.put(i, x, a, b, v); }
    return r;
  }
}

/** how far a collapse may stretch the picture on a tube: the uv of a vertex, and the most that the longer scale of a triangle
 *  may be over the shorter one at the first error. The bound grows with the error, as the texels that a pixel holds do */
export interface Stretch { uv: ArrayLike<number>; most: number }
/** the longer scale of the uv on a triangle over the shorter one, from its two edges' lengths and product, in space and in uv */
export function stretchOf(p: readonly number[][], u: readonly (readonly [number, number])[]): number {
  const e = [1, 2].map((k) => p[k]!.map((x, a) => x - p[0]![a]!)), d = [1, 2].map((k) => [u[k]![0] - u[0]![0], u[k]![1] - u[0]![1]]), D = d[0]![0]! * d[1]![1]! - d[0]![1]! * d[1]![0]!; if (Math.abs(D) < 1e-14) return Infinity;
  const s = [0, 1, 2].map((a) => (e[0]![a]! * d[1]![1]! - e[1]![a]! * d[0]![1]!) / D), t = [0, 1, 2].map((a) => (e[1]![a]! * d[0]![0]! - e[0]![a]! * d[1]![0]!) / D), dot = (x: number[], y: number[]) => x[0]! * y[0]! + x[1]! * y[1]! + x[2]! * y[2]!;
  const m = (dot(s, s) + dot(t, t)) / 2, h = Math.hypot((dot(s, s) - dot(t, t)) / 2, dot(s, t)); return m > h ? Math.sqrt((m + h) / (m - h)) : Infinity;
}

/** The levels of one piece: for each error of `errs` (rising), the triangles left when no collapse keeps every sample of the
 *  source (corners, edge middles, centres) within the error of the surface that takes its place, and every new triangle
 *  within it of the source. `err`: the two-sided distance to the source, measured on the finished level. */
export function simplifyPiece(M: Mesh, T: Int32Array, errs: readonly number[], share = AREA, double = true, look?: Stretch): { tris: Int32Array; err: number }[] {
  const nt = T.length / 3, loc = new Map<number, number>(), gp: number[] = [], tp = new Int32Array(nt * 3), tv = Int32Array.from(T), alive = new Uint8Array(nt).fill(1);
  for (let c = 0; c < nt * 3; c++) { const g = M.vpid[T[c]!]!; let l = loc.get(g); if (l === undefined) { l = gp.length; loc.set(g, l); gp.push(g); } tp[c] = l; }
  const np = gp.length, X = new Float64Array(np * 3); gp.forEach((g, i) => { for (let a = 0; a < 3; a++) X[i * 3 + a] = M.pidP[g * 3 + a]!; });
  const ptris: number[][] = Array.from({ length: np }, () => []);
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) ptris[tp[t * 3 + k]!]!.push(t);
  const Q = new Float64Array(np * 10), W = new Float64Array(np);
  const plane = (ps: number[], n: number[], at: number, w: number) => {
    const d = -(n[0]! * X[at * 3]! + n[1]! * X[at * 3 + 1]! + n[2]! * X[at * 3 + 2]!), q = [n[0]! * n[0]!, n[0]! * n[1]!, n[0]! * n[2]!, n[0]! * d, n[1]! * n[1]!, n[1]! * n[2]!, n[1]! * d, n[2]! * n[2]!, n[2]! * d, d * d];
    for (const p of ps) { for (let j = 0; j < 10; j++) Q[p * 10 + j] = Q[p * 10 + j]! + q[j]! * w; W[p] = W[p]! + w; }
  };
  const normal = (a: number, b: number, c: number): number[] => {
    const u = [0, 1, 2].map((k) => X[b * 3 + k]! - X[a * 3 + k]!), v = [0, 1, 2].map((k) => X[c * 3 + k]! - X[a * 3 + k]!);
    return [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
  };
  const ecount = new Map<number, number>();
  for (let t = 0; t < nt; t++) for (let k = 0; k < 3; k++) { const e = ek(tp[t * 3 + k]!, tp[t * 3 + (k + 1) % 3]!); ecount.set(e, (ecount.get(e) ?? 0) + 1); }
  // border points, and locked ones: on an edge of more than two triangles
  const border = new Uint8Array(np), locked = new Uint8Array(np);
  for (const [e, c] of ecount) if (c !== 2) { const p = [Math.floor(e / 16777216), e % 16777216]; for (const x of p) if (c === 1) border[x] = 1; else locked[x] = 1; }
  for (let t = 0; t < nt; t++) {
    const p = [tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!], n = normal(p[0]!, p[1]!, p[2]!), l = Math.hypot(...n); if (l <= 0) continue;
    const u = n.map((x) => x / l); plane(p, u, p[0]!, l / 2);
    for (let k = 0; k < 3; k++) {
      const a = p[k]!, b = p[(k + 1) % 3]!; if (ecount.get(ek(a, b)) !== 1) continue;
      const d = [0, 1, 2].map((j) => X[b * 3 + j]! - X[a * 3 + j]!), L = Math.hypot(...d); if (L <= 0) continue;
      plane([a, b], [(u[1]! * d[2]! - u[2]! * d[1]!) / L, (u[2]! * d[0]! - u[0]! * d[2]!) / L, (u[0]! * d[1]! - u[1]! * d[0]!) / L], a, L * L);
    }
  }
  // the source's samples, each held by the live triangle nearest to it, and the source as a grid of triangles
  const SP: number[] = [], held: number[][] = Array.from({ length: nt }, () => []);
  const X0 = X.slice(), T0 = Int32Array.from(tp); let src = double ? new TriGrid(X0, T0) : tubeGrid(X0, T0, errs[0] ?? 0), reach = errs[0] ?? 0;
  { const seen = new Set<number>();
    const add = (t: number, w: number[]) => { held[t]!.push(SP.length / 3); for (let a = 0; a < 3; a++) SP.push(w[0]! * X[tp[t * 3]! * 3 + a]! + w[1]! * X[tp[t * 3 + 1]! * 3 + a]! + w[2]! * X[tp[t * 3 + 2]! * 3 + a]!); };
    for (let t = 0; t < nt; t++) { add(t, [1 / 3, 1 / 3, 1 / 3]); for (let k = 0; k < 3; k++) { const p = tp[t * 3 + k]!, e = np + ek(p, tp[t * 3 + (k + 1) % 3]!), w = [0, 0, 0]; if (!seen.has(p)) { seen.add(p); w[k] = 1; add(t, w); } if (!seen.has(e)) { seen.add(e); w[k] = 0.5; w[(k + 1) % 3] = 0.5; add(t, w); } } } }
  const evalQ = (a: number, b: number) => {
    const x = X[b * 3]!, y = X[b * 3 + 1]!, z = X[b * 3 + 2]!, q = (j: number) => Q[a * 10 + j]! + Q[b * 10 + j]!;
    const v = q(0) * x * x + 2 * q(1) * x * y + 2 * q(2) * x * z + 2 * q(3) * x + q(4) * y * y + 2 * q(5) * y * z + 2 * q(6) * y + q(7) * z * z + 2 * q(8) * z + q(9);
    return Math.max(0, v) / Math.max(W[a]! + W[b]!, 1e-30);
  };
  const has = (t: number, p: number) => tp[t * 3] === p || tp[t * 3 + 1] === p || tp[t * 3 + 2] === p;
  const neigh = (p: number) => { const s = new Set<number>(); for (const t of ptris[p]!) for (let k = 0; k < 3; k++) if (tp[t * 3 + k] !== p) s.add(tp[t * 3 + k]!); return s; };
  const triDist2 = (s: number, r: number[]) => pointTri2(SP[s * 3]!, SP[s * 3 + 1]!, SP[s * 3 + 2]!, X[r[0]! * 3]!, X[r[0]! * 3 + 1]!, X[r[0]! * 3 + 2]!, X[r[1]! * 3]!, X[r[1]! * 3 + 1]!, X[r[1]! * 3 + 2]!, X[r[2]! * 3]!, X[r[2]! * 3 + 1]!, X[r[2]! * 3 + 2]!);
  /** the samples' new places when a goes onto b (triangle by sample), or null where one is over E, or a new triangle is */
  const within = (a: number, b: number, E: number): Map<number, number[]> | null => {
    const E2 = E * E, ring: [number, number[]][] = [], moved: number[] = [], got = new Map<number, number[]>();
    for (const t of ptris[a]!) { for (const s of held[t]!) moved.push(s); if (!has(t, b)) ring.push([t, [0, 1, 2].map((k) => (tp[t * 3 + k] === a ? b : tp[t * 3 + k]!))]); }
    const own = ring.length;
    for (const t of ptris[b]!) if (!has(t, a)) ring.push([t, [tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]]);
    for (let i = 0; i < own; i++) {
      const r = ring[i]![1], at = (w: number[]) => src.dist(...([0, 1, 2].map((k) => w[0]! * X[r[0]! * 3 + k]! + w[1]! * X[r[1]! * 3 + k]! + w[2]! * X[r[2]! * 3 + k]!) as [number, number, number]));
      if (at([1 / 3, 1 / 3, 1 / 3]) > E || at([0.5, 0.5, 0]) > E || at([0, 0.5, 0.5]) > E || at([0.5, 0, 0.5]) > E) return null;
    }
    for (const s of moved) {
      let best = Infinity, bt = -1; for (const [t, r] of ring) { const d = triDist2(s, r); if (d < best) { best = d; bt = t; } }
      if (best > E2) return null;
      let l = got.get(bt); if (!l) got.set(bt, l = []); l.push(s);
    }
    return got;
  };
  /** what the collapse of a onto b does to the uv copies of a, or null where it is not allowed */
  const allowed = (a: number, b: number): Map<number, number> | null => {
    const ta = ptris[a]!, shared = ta.filter((t) => has(t, b)); if (!shared.length || shared.length > 2) return null;
    if (border[a] && !(border[b] && shared.length === 1)) return null;
    if (!border[a] && shared.length !== 2) return null;
    const na = neigh(a); let common = 0; for (const x of neigh(b)) if (na.has(x)) common++;
    if (common !== shared.length) return null;
    const map = new Map<number, number>();
    for (const t of shared) { let va = -1, vb = -1; for (let k = 0; k < 3; k++) { if (tp[t * 3 + k] === a) va = tv[t * 3 + k]!; if (tp[t * 3 + k] === b) vb = tv[t * 3 + k]!; } const m = map.get(va); if (m !== undefined && m !== vb) return null; map.set(va, vb); }
    for (const t of ta) {
      for (let k = 0; k < 3; k++) if (tp[t * 3 + k] === a && !map.has(tv[t * 3 + k]!)) return null;
      if (has(t, b)) continue;
      const p = [0, 1, 2].map((k) => tp[t * 3 + k]!), n0 = normal(p[0]!, p[1]!, p[2]!), r = p.map((x) => (x === a ? b : x)), n1 = normal(r[0]!, r[1]!, r[2]!), l0 = Math.hypot(...n0), l1 = Math.hypot(...n1);
      if (l1 <= 1e-6 * l0 || n0[0]! * n1[0]! + n0[1]! * n1[1]! + n0[2]! * n1[2]! < 0.3 * l0 * l1) return null;
    }
    return map;
  };
  const scales = (r: readonly number[], v: readonly number[]) => stretchOf(r.map((x) => [X[x * 3]!, X[x * 3 + 1]!, X[x * 3 + 2]!]), v.map((x) => [look!.uv[x * 2]!, look!.uv[x * 2 + 1]!]));
  /** whether the picture stays within the bound on every triangle that a leaves behind, or no worse than it is there now */
  const even = (a: number, b: number, map: Map<number, number>, most: number): boolean => {
    let was = most, now = 0;
    for (const t of ptris[a]!) { const c = [0, 1, 2].map((k) => t * 3 + k), r = c.map((i) => tp[i]!), v = c.map((i) => tv[i]!); was = Math.max(was, scales(r, v)); if (!has(t, b)) now = Math.max(now, scales(r.map((x) => (x === a ? b : x)), v.map((x, k) => (r[k] === a ? map.get(x)! : x)))); }
    return now <= was;
  };
  const heap = new Heap(), ver = new Int32Array(np);
  const push = (a: number, b: number) => { if (!locked[a]) heap.push(evalQ(a, b), a, b, ver[a]! + ver[b]! * 1048576); };
  const out: { tris: Int32Array; err: number }[] = [];
  // the piece's area over the source's: collapses fill the notches of an outline and cut its tips, and one kind alone would
  // swell or thin the leaf. A collapse that takes the area further out than the bound waits until others have brought it back
  const size = (r: number[]) => Math.hypot(...normal(r[0]!, r[1]!, r[2]!)) / 2;
  let area0 = 0, grown = 0; for (let t = 0; t < nt; t++) area0 += size([tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]);
  const growth = (a: number, b: number) => ptris[a]!.reduce((s, t) => { const r = [tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]; return s - size(r) + (has(t, b) ? 0 : size(r.map((x) => (x === a ? b : x)))); }, 0);
  const ext = Math.max(1e-9, ...[0, 1, 2].map((a) => { let l = Infinity, h = -Infinity; for (let i = a; i < X.length; i += 3) { l = Math.min(l, X[i]!); h = Math.max(h, X[i]!); } return h - l; }));
  let live = nt, small = false;
  for (const E of errs) {
    if (!double && E >= 4 * reach) { src = tubeGrid(X0, T0, E); reach = E; }   // cells near the distances that this level asks for
    const most = area0 * Math.max(share, Math.min(AREA_MAX, AREA_RISE * E / ext));
    // every edge again: a collapse over the last error may be under this one
    heap.length = 0; { const seen = new Set<number>(); for (let t = 0; t < nt; t++) if (alive[t]) for (let k = 0; k < 3; k++) { const a = tp[t * 3 + k]!, b = tp[t * 3 + (k + 1) % 3]!, e = ek(a, b); if (!seen.has(e)) { seen.add(e); push(a, b); push(b, a); } } }
    let changed = false, wait: [number, number][] = [];
    while (heap.length) {
      const [a, b, s] = heap.pop(); if (s !== ver[a]! + ver[b]! * 1048576) continue;
      const map = allowed(a, b); if (!map) continue;
      if (look && !even(a, b, map, look.most * E / errs[0]!)) continue;
      const g = growth(a, b), to = Math.abs(grown + g); if (to > most && to > Math.abs(grown)) { wait.push([a, b]); continue; }
      const got = within(a, b, E); if (!got) continue;
      changed = true;
      if (g * grown < 0) { for (const [x, y] of wait) if (ptris[x]!.length) push(x, y); wait = []; }
      grown += g;
      const ta = ptris[a]!, ringPts = new Set<number>(ta.flatMap((t) => [tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]));
      for (const t of ta) { held[t] = []; if (has(t, b)) { alive[t] = 0; live--; } else { for (let k = 0; k < 3; k++) if (tp[t * 3 + k] === a) { tp[t * 3 + k] = b; tv[t * 3 + k] = map.get(tv[t * 3 + k]!)!; } ptris[b]!.push(t); } }
      for (const [t, l] of got) held[t] = [...held[t]!, ...l];
      ptris[a] = []; for (const p of ringPts) ptris[p] = ptris[p]!.filter((t) => alive[t]);
      for (let j = 0; j < 10; j++) Q[b * 10 + j] = Q[b * 10 + j]! + Q[a * 10 + j]!; W[b] = W[b]! + W[a]!;
      const nb = neigh(b); for (const x of [a, b, ...nb]) ver[x] = (ver[x]! + 1) % 1048576;
      for (const x of nb) { push(b, x); push(x, b); for (const y of neigh(x)) if (y !== b) { push(x, y); if (!nb.has(y)) push(y, x); } }
    }
    if (small || (!changed && out.length && !(double && live > 2 && ext <= E))) { out.push(out[out.length - 1]!); continue; }
    // a bud that is smaller than the error: every point of it is within the error of any other
    if (double && live > 2 && ext <= E) { const o = sliver(M, T); if (o.length) { out.push({ tris: o, err: Math.max(distance(M, T, o), out[out.length - 1]?.err ?? 0) }); small = true; continue; } }
    const o: number[] = []; for (let t = 0; t < nt; t++) if (alive[t]) o.push(tv[t * 3]!, tv[t * 3 + 1]!, tv[t * 3 + 2]!);
    out.push({ tris: Int32Array.from(o), err: distance(M, T, o, !double) });
  }
  return out;
}

export const areaOf = (M: Mesh, T: ArrayLike<number>): number => { let s = 0; const P = M.pidP; for (let t = 0; t < T.length; t += 3) { const [a, b, c] = [0, 1, 2].map((k) => M.vpid[T[t + k]!]! * 3) as [number, number, number], u = [0, 1, 2].map((k) => P[b + k]! - P[a + k]!), v = [0, 1, 2].map((k) => P[c + k]! - P[a + k]!); s += Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!) / 2; } return s; };

/** a unit vector in the vertices' two bytes (tools/bake_geo.py oct), and back */
const octOf = (n: number[]): number => {
  const l = Math.abs(n[0]!) + Math.abs(n[1]!) + Math.abs(n[2]!) || 1; let x = n[0]! / l, y = n[1]! / l;
  if (n[2]! < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  return Math.round(128 + 127 * x) | (Math.round(128 + 127 * y) << 8);
};
const octUnit = (o: number): number[] => {
  let x = ((o & 255) - 128) / 127, y = ((o >>> 8) - 128) / 127; const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l];
};
/** the segments of a leaf strip (stripPiece), and how much more of the texture than the source's outline shows it may show */
const STRIP_MAX = 3, STRIP_MORE = 1.12;
/** the same for a polygon, which shrinks about its middle until it covers what the source covers: the move counts as error */
const POLY_MORE = 1.7;

/** A flat piece as the smallest polygon of 3 to 6 corners about its outline in the texture, or null */
function polygon(M: Mesh, smp: readonly number[][], shown: readonly number[][], own: number, inside: (p: readonly number[][], u: number, v: number) => boolean, turn: number, oct: number, E: number): { tris: Int32Array; err: number } | null {
  // the plane: P = X0 + u X1 + v X2, least squares about the middle
  const m = [0, 1, 2, 3, 4].map((a) => smp.reduce((s, q) => s + q[a]!, 0) / smp.length); let uu = 0, uv = 0, vv = 0; const pu = [0, 0, 0], pv = [0, 0, 0];
  for (const q of smp) { const u = q[0]! - m[0]!, v = q[1]! - m[1]!; uu += u * u; uv += u * v; vv += v * v; for (let a = 0; a < 3; a++) { const x = q[2 + a]! - m[2 + a]!; pu[a] = pu[a]! + u * x; pv[a] = pv[a]! + v * x; } }
  const det = uu * vv - uv * uv; if (!(det > 1e-9 * uu * vv)) return null;
  const X1 = [0, 1, 2].map((a) => (pu[a]! * vv - pv[a]! * uv) / det), X2 = [0, 1, 2].map((a) => (pv[a]! * uu - pu[a]! * uv) / det), place = (u: number, v: number) => [0, 1, 2].map((a) => m[2 + a]! + (u - m[0]!) * X1[a]! + (v - m[1]!) * X2[a]!);
  // the farthest move of the source's points when the plane shrinks to `s` about the middle
  const off = (s: number): number => { let e = 0; for (const q of smp) { const p = place(m[0]! + (q[0]! - m[0]!) * s, m[1]! + (q[1]! - m[1]!) * s); e = Math.max(e, Math.hypot(p[0]! - q[2]!, p[1]! - q[3]!, p[2]! - q[4]!)); } return e; };
  if (off(1) > E) return null;
  // the outline's hull (counter-clockwise), then the edges go whose loss adds the least area, their neighbours meeting beyond them
  const pts = [...new Map(smp.map((q) => [`${q[0]},${q[1]}`, [q[0]!, q[1]!]])).values()].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!), area = (a: number[], b: number[], c: number[]) => (b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!);
  const half = (l: number[][]) => { const o: number[][] = []; for (const p of l) { while (o.length > 1 && area(o[o.length - 2]!, o[o.length - 1]!, p) <= 0) o.pop(); o.push(p); } o.pop(); return o; };
  let hull = [...half(pts), ...half([...pts].reverse())]; if (hull.length < 3) return null;
  const fits: number[][][] = hull.length <= 6 ? [hull] : [];
  while (hull.length > 3) {
    let best = Infinity, to: number[][] | null = null; const k = hull.length;
    for (let i = 0; i < k; i++) {
      const a = hull[(i + k - 1) % k]!, b = hull[i]!, c = hull[(i + 1) % k]!, d = hull[(i + 2) % k]!, r = [b[0]! - a[0]!, b[1]! - a[1]!], s = [c[0]! - d[0]!, c[1]! - d[1]!], x = r[0]! * s[1]! - r[1]! * s[0]!; if (!(x > 1e-9)) continue;
      const t = ((d[0]! - a[0]!) * s[1]! - (d[1]! - a[1]!) * s[0]!) / x, p = [a[0]! + t * r[0]!, a[1]! + t * r[1]!]; if (t < 1 || p.some((z) => z < 0 || z > 65535)) continue;
      const more = area(b, p, c); if (more >= -1e-6 && more < best) { best = more; to = hull.flatMap((h, j) => (j === i ? [p] : j === (i + 1) % k ? [] : [h])); }
    }
    if (!to) break; hull = to; if (hull.length <= 6) fits.push(hull);
  }
  const us = pts.map((q) => q[0]!), vs = pts.map((q) => q[1]!), u0 = Math.min(...us), u1 = Math.max(...us), v0 = Math.min(...vs), v1 = Math.max(...vs); fits.push([[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
  for (const h of fits.reverse().sort((a, b) => a.length - b.length)) {
    const more = shown.reduce((s, q) => s + (inside(h, q[0]!, q[1]!) ? 1 : 0), 0) / own; if (more > POLY_MORE) continue;
    const s = 1 / Math.sqrt(Math.max(more, 1)), err = off(s); if (err > E) continue;
    const g = h.map((c) => place(m[0]! + (c[0]! - m[0]!) * s, m[1]! + (c[1]! - m[1]!) * s).map((x, a) => Math.round((x - M.lo[a]!) / M.step))); if (g.some((x) => x.some((c) => c < 0 || c > 65535))) continue;
    const at = g.map((x, i) => M.vertex(M.pidOf(x[0]!, x[1]!, x[2]!), oct, Math.round(h[i]![0]!), Math.round(h[i]![1]!))); if (new Set(at.map((v) => M.vpid[v]!)).size < at.length) continue;
    const tris: number[] = []; for (let i = 1; i < at.length - 1; i++) tris.push(...(turn < 0 ? [at[0]!, at[i + 1]!, at[i]!] : [at[0]!, at[i]!, at[i + 1]!]));
    return { tris: Int32Array.from(tris), err: err + M.step };
  }
  return null;
}

/** A flat or bent leaf piece as a strip of 1 to 3 quads over the rectangle of the texture that the piece uses: the outline is
 *  then the texture's own, not the triangles'. Its points are the least-squares surface of the piece over (u, v), so a
 *  point of the texture stays where it was: `err` is the farthest that one of the source's corners or edge middles moves.
 *  Null where no strip is within E, or where the rectangle shows more than the piece did (another leaf of the atlas). */
export function stripPiece(M: Mesh, T: Int32Array, E: number, opaque: (u: number, v: number) => boolean): { tris: Int32Array; err: number } | null {
  const UV = M.vuv, P = M.pidP, smp: number[][] = [], lo = [Infinity, Infinity], hi = [-Infinity, -Infinity], n = [0, 0, 0]; let turn = 0;
  const at = (v: number): number[] => [UV[v * 2]!, UV[v * 2 + 1]!, P[M.vpid[v]! * 3]!, P[M.vpid[v]! * 3 + 1]!, P[M.vpid[v]! * 3 + 2]!];
  for (let t = 0; t < T.length; t += 3) {
    const c = [at(T[t]!), at(T[t + 1]!), at(T[t + 2]!)];
    for (let k = 0; k < 3; k++) { smp.push(c[k]!, c[k]!.map((x, a) => (x + c[(k + 1) % 3]![a]!) / 2)); for (let a = 0; a < 2; a++) { lo[a] = Math.min(lo[a]!, c[k]![a]!); hi[a] = Math.max(hi[a]!, c[k]![a]!); } }
    turn += (c[1]![0]! - c[0]![0]!) * (c[2]![1]! - c[0]![1]!) - (c[2]![0]! - c[0]![0]!) * (c[1]![1]! - c[0]![1]!);
    for (let k = 0; k < 3; k++) { const d = octUnit(M.voct[T[t + k]!]!); for (let a = 0; a < 3; a++) n[a] = n[a]! + d[a]!; }
  }
  const ext = [hi[0]! - lo[0]!, hi[1]! - lo[1]!]; if (ext[0]! < 2 || ext[1]! < 2) return null;
  const inside = (poly: readonly number[][], u: number, v: number): boolean => { let p = false, m = false; for (let k = 0; k < poly.length; k++) { const a = poly[k]!, b = poly[(k + 1) % poly.length]!, e = (b[0]! - a[0]!) * (v - a[1]!) - (b[1]! - a[1]!) * (u - a[0]!); if (e > 0) p = true; else if (e < 0) m = true; } return !(p && m); };
  // the places of the rectangle where the texture shows, and how many of them the piece itself shows
  const N = 32, shown: number[][] = []; let own = 0;
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const u = lo[0]! + (i + 0.5) / N * ext[0]!, v = lo[1]! + (j + 0.5) / N * ext[1]!; if (opaque(u, v)) shown.push([u, v]); }
  const src: number[][][] = []; for (let t = 0; t < T.length; t += 3) src.push([0, 1, 2].map((k) => [UV[T[t + k]! * 2]!, UV[T[t + k]! * 2 + 1]!]));
  for (const [u, v] of shown) if (src.some((t) => inside(t, u!, v!))) own++;
  if (!own) return null;
  const plain = polygon(M, smp, shown, own, inside, turn, octOf(n), E); if (plain) return plain;
  if (shown.length > STRIP_MORE * own) return null;
  for (let seg = 1; seg <= STRIP_MAX; seg++) for (const ax of seg === 1 ? [0] : [0, 1]) {
    // unknowns: a point at each end of each cross line; P(t, s) = sum over the lines of hat(t) ((1 - s) A + s B)
    const m = (seg + 1) * 2, A = Array.from({ length: m }, () => new Float64Array(m + 3)), basis = (q: readonly number[]): number[] => {
      const t = Math.min(Math.max((q[ax]! - lo[ax]!) / ext[ax]! * seg, 0), seg), s = (q[1 - ax]! - lo[1 - ax]!) / ext[1 - ax]!, k = Math.min(Math.floor(t), seg - 1), f = t - k, b = new Array<number>(m).fill(0);
      b[k * 2] = (1 - f) * (1 - s); b[k * 2 + 1] = (1 - f) * s; b[k * 2 + 2] = f * (1 - s); b[k * 2 + 3] = f * s; return b;
    };
    const mid = [2, 3, 4].map((a) => smp.reduce((x, q) => x + q[a]!, 0) / smp.length);
    for (const q of smp) { const b = basis(q); for (let i = 0; i < m; i++) if (b[i]) { for (let j = 0; j < m; j++) A[i]![j] = A[i]![j]! + b[i]! * b[j]!; for (let a = 0; a < 3; a++) A[i]![m + a] = A[i]![m + a]! + b[i]! * (q[2 + a]! - mid[a]!); } }
    for (let i = 0; i < m; i++) A[i]![i] = A[i]![i]! + 1e-4;
    let sound = true;
    for (let i = 0; i < m && sound; i++) {
      let p = i; for (let r = i + 1; r < m; r++) if (Math.abs(A[r]![i]!) > Math.abs(A[p]![i]!)) p = r;
      [A[i], A[p]] = [A[p]!, A[i]!]; if (Math.abs(A[i]![i]!) < 1e-12) { sound = false; break; }
      for (let r = 0; r < m; r++) if (r !== i) { const f = A[r]![i]! / A[i]![i]!; if (f) for (let c = i; c < m + 3; c++) A[r]![c] = A[r]![c]! - f * A[i]![c]!; }
    }
    if (!sound) continue;
    const X = A.map((r, i) => [0, 1, 2].map((a) => r[m + a]! / r[i]! + mid[a]!)), q = X.map((x) => x.map((c, a) => Math.round((c - M.lo[a]!) / M.step)));
    if (q.some((x) => x.some((c) => c < 0 || c > 65535))) continue;
    const Y = q.map((x) => x.map((c, a) => M.lo[a]! + c * M.step));
    let err = 0; for (const s of smp) { const b = basis(s); err = Math.max(err, Math.hypot(...[0, 1, 2].map((a) => b.reduce((x, w, i) => x + w * Y[i]![a]!, 0) - s[2 + a]!))); if (err > E) break; }
    if (err > E) continue;
    const oct = octOf(n), vs = q.map((x, i) => { const uv = [0, 0]; uv[ax] = Math.round(lo[ax]! + (i >> 1) / seg * ext[ax]!); uv[1 - ax] = i & 1 ? hi[1 - ax]! : lo[1 - ax]!; return M.vertex(M.pidOf(x[0]!, x[1]!, x[2]!), oct, uv[0]!, uv[1]!); });
    const tris: number[] = [], flip = (ax === 1) !== turn < 0;   // the same side up as the piece's triangles
    for (let k = 0; k < seg; k++) { const [a, b, c, d] = [vs[k * 2]!, vs[k * 2 + 2]!, vs[k * 2 + 3]!, vs[k * 2 + 1]!]; tris.push(...(flip ? [a, c, b, a, d, c] : [a, b, c, a, c, d])); }
    if (new Set(tris.map((v) => M.vpid[v]!)).size < vs.length) continue;   // two corners on one grid point
    return { tris: Int32Array.from(tris), err };
  }
  return null;
}

export interface PieceOpts {
  /** whether the texture shows at a stored (u, v) (Mesh.vuv): a level may then draw a leaf as a strip of quads (stripPiece) */
  readonly opaque?: (u: number, v: number) => boolean;
  /** the errors of the levels, metres, rising. With `floor` over 0, level 0 is the piece at that error, drawn as error 0 */
  readonly errs: readonly number[]; readonly floor: number;
  /** a leaf: seen from both sides, coincident triangles once */
  readonly double: boolean;
  /** the coarse levels: a leaf as four triangles, two or one, a tube as a prism, and every leaf level at the leaf's cover (coarse.ts) */
  readonly coarse?: boolean;
  /** triangles of a group (a run of whole pieces) */
  readonly groupTris?: number; readonly groupBytes: number;
}
export interface PieceBlock { clusters: number[]; pieces: number[]; tris: number }
export interface PieceOut { blocks: PieceBlock[]; pieces: Int32Array[]; levels: { mm: number; triangles: number; clusters: number; bytes: number }[]; rootErr: number }

/** where a piece's coarse shape is within a level's error and has fewer triangles, it takes the level's place */
function coarser(M: Mesh, T: Int32Array, l: { tris: Int32Array; err: number }[], errs: readonly number[], double: boolean): void {
  const measure = (t: Int32Array) => distance(M, T, t), put = (made: { tris: Int32Array; err: number } | null, from = 1) => { if (made) for (let k = from; k < l.length; k++) if (made.err <= errs[k]! && made.tris.length < l[k]!.tris.length) l[k] = made; };
  if (double) {
    const f = leafFrame(M, T); if (!f) return;
    for (let k = 1; k < l.length; k++) { const s = l[k]!.tris === l[k - 1]!.tris ? null : sameCover(M, f, l[k]!.tris); if (s && s !== l[k]!.tris) { const was = l[k]!, now = { tris: s, err: Math.max(measure(s), l[k - 1]!.err) }; for (let j = k; j < l.length && l[j] === was; j++) l[j] = now; } }
    for (const n of [4, 2, 1] as const) if (T.length > 6) put(coarseLeaf(M, f, n, measure));
  } else {
    const f = tubeLine(M, T); if (!f) return; const wide = 2 * Math.max(...f.at.map((x) => x.r));
    sameAreas(M, f, l, 1, measure);
    // under half a pixel wide it is a sheet: seen from its edge it is gone, which shows on nothing wider
    for (let k = 1; k < l.length; k++) { put(coarseTube(M, f, errs[k]!, measure), k); if (wide < errs[k]! / 2) put(coarseTube(M, f, errs[k]!, measure, true), k); }
  }
}

/** The triangle levels of a library part made of loose pieces, as clusters and groups of its asset (C, G). The blocks it
 *  returns are the last level's: whole pieces, so voxel levels may go on over them. */
export function pieceLevels(M: Mesh, T: Int32Array, part: number, C: Cluster[], G: Group[], o: PieceOpts): PieceOut {
  const pieces = piecesOf(M, o.double ? withoutTwins(M, T) : T), errs = o.floor > 0 ? [o.floor, ...o.errs] : o.errs;
  const lv = pieces.map((p) => { const l = simplifyPiece(M, p, errs, o.double ? AREA : AREA_TUBE, o.double); return o.floor > 0 ? [{ tris: l[0]!.tris, err: 0 }, ...l.slice(1)] : [{ tris: p, err: 0 }, ...l]; });
  // where a strip of quads is within the level's error and has fewer triangles, it takes the piece's place
  if (o.double && o.opaque) lv.forEach((l, i) => { for (let k = 1; k < l.length; k++) { const s = stripPiece(M, pieces[i]!, errs[o.floor > 0 ? k : k - 1]!, o.opaque!); if (s && s.tris.length < l[k]!.tris.length) l[k] = s; } });
  if (o.coarse) lv.forEach((l, i) => coarser(M, pieces[i]!, l, o.floor > 0 ? errs : [0, ...errs], o.double));
  // the pieces in Morton order of their centres
  const cen = pieces.map((p) => sphereOfPoints(M.pidP, Array.from(p, (v) => M.vpid[v]!))), lo = [0, 1, 2].map((a) => Math.min(...cen.map((s) => s[a]!))), ext = Math.max(1e-9, ...[0, 1, 2].map((a) => Math.max(...cen.map((s) => s[a]!)) - lo[a]!));
  const order = cen.map((s, i) => [i, morton3(...([0, 1, 2].map((a) => Math.floor((s[a]! - lo[a]!) / ext * 1023)) as [number, number, number]))] as const).sort((a, b) => a[1] - b[1] || a[0] - b[0]).map((x) => x[0]);
  const max = o.groupTris ?? 2048, tri = (ps: number[], k: number) => ps.reduce((s, p) => s + lv[p]![k]!.tris.length / 3, 0);
  /** whole blocks joined along the order until a group is full */
  const join = (bs: PieceBlock[]): PieceBlock[] => {
    const out: PieceBlock[] = []; let bytes = 0;
    for (const b of bs) { const n = b.clusters.reduce((s, c) => s + clusterBytes(C[c]!), 0), l = out[out.length - 1]; if (l && l.tris + b.tris <= max && bytes + n <= o.groupBytes) { l.clusters.push(...b.clusters); l.pieces.push(...b.pieces); l.tris += b.tris; bytes += n; } else { out.push({ clusters: [...b.clusters], pieces: [...b.pieces], tris: b.tris }); bytes = n; } }
    return out;
  };
  // level 0: runs of pieces, clusters inside a run
  const runs: number[][] = []; for (const p of order) { const l = runs[runs.length - 1]; if (l && tri(l, 0) + tri([p], 0) <= max) l.push(p); else runs.push([p]); }
  const add = (ps: number[], k: number, make: (t: Int32Array) => Omit<Cluster, 'tris' | 'part' | 'level' | 'par' | 'parErr' | 'memberOf'>): number[] => {
    const t: number[] = []; for (const p of ps) for (const v of lv[p]![k]!.tris) t.push(v);
    return buildClusters(M, t, o.coarse ? 255 : undefined).map((x) => { C.push({ tris: x, level: k, par: null, parErr: ROOT_ERR, memberOf: -1, part, ...make(x) }); return C.length - 1; });
  };
  let blocks: PieceBlock[] = runs.map((r) => ({ pieces: r, tris: tri(r, 0), clusters: add(r, 0, (x) => ({ own: sphereOfPoints(M.pidP, Array.from(x, (v) => M.vpid[v]!)), ownErr: 0, src: -1 })) }));
  const levels: PieceOut['levels'] = [], note = (mm: number, ids: number[]) => levels.push({ mm, triangles: ids.reduce((s, c) => s + C[c]!.tris.length / 3, 0), clusters: ids.length, bytes: ids.reduce((s, c) => s + clusterBytes(C[c]!), 0) });
  note(o.floor * 1000, blocks.flatMap((b) => b.clusters));
  let rootErr = 0;
  for (let k = 1; k <= o.errs.length; k++) {
    blocks = join(blocks).map((b) => {
      const n = tri(b.pieces, k); if (n > 0.85 * b.tris) return b;   // too few less: this block waits for the next level
      const bytes = b.clusters.reduce((s, c) => s + clusterBytes(C[c]!), 0); if (bytes > o.groupBytes) throw new Error(`part ${part}: a group of ${b.pieces.length} pieces, ${b.tris} triangles, ${bytes} B is over a page`);
      const gs = sphereOfSpheres(b.clusters.map((c) => C[c]!.own)), err = Math.max(...b.pieces.map((p) => lv[p]![k]!.err), ...b.clusters.map((c) => C[c]!.ownErr * 1.0001), 1e-6), gid = G.length;
      const products = add(b.pieces, k, () => ({ own: gs, ownErr: err, src: gid }));
      // a leaf's polygon may reach out of its triangles by more than the level's error: the sphere holds it
      const out = Math.max(...products.flatMap((c) => Array.from(C[c]!.tris, (v) => { const q = M.vpid[v]! * 3; return Math.hypot(M.pidP[q]! - gs[0], M.pidP[q + 1]! - gs[1], M.pidP[q + 2]! - gs[2]); }))) - gs[3] - err; if (out > 0) gs[3] += out;
      for (const c of b.clusters) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
      G.push({ members: b.clusters, products, sphere: gs, err, level: k - 1, how: 'collapse', part }); rootErr = Math.max(rootErr, err);
      return { clusters: products, pieces: b.pieces, tris: n };
    });
    note(o.errs[k - 1]! * 1000, blocks.flatMap((b) => b.clusters));
  }
  return { blocks: join(blocks), pieces, levels, rootErr };
}
