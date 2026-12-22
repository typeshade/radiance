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

/** the two-sided distance between two triangle lists: corners, edge middles and centres of each to the surface of the other */
export function distance(M: Mesh, A: ArrayLike<number>, B: ArrayLike<number>, stop = Infinity): number {
  const at = new Map<number, number>(), own: number[] = [], local = (v: number) => { const g = M.vpid[v]!; let l = at.get(g); if (l === undefined) { l = own.length / 3; at.set(g, l); own.push(M.pidP[g * 3]!, M.pidP[g * 3 + 1]!, M.pidP[g * 3 + 2]!); } return l; };
  const a = Int32Array.from(A, local), b = Int32Array.from(B, local), P = Float64Array.from(own); let e = 0;
  const side = (from: Int32Array, to: Int32Array) => {
    const g = new TriGrid(P, to), seen = new Set<number>(), at = (x: number, y: number, z: number) => { e = Math.max(e, g.dist(x, y, z)); };
    for (let t = 0; t < from.length && e <= stop; t += 3) {
      const p = [from[t]! * 3, from[t + 1]! * 3, from[t + 2]! * 3];
      for (const v of p) if (!seen.has(v)) { seen.add(v); at(P[v]!, P[v + 1]!, P[v + 2]!); }
      for (const w of [[1 / 3, 1 / 3, 1 / 3], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5]]) at(...([0, 1, 2].map((k) => w[0]! * P[p[0]! + k]! + w[1]! * P[p[1]! + k]! + w[2]! * P[p[2]! + k]!) as [number, number, number]));
    }
  };
  side(b, a); if (e <= stop) side(a, b);
  return e;
}

/** The levels of one piece: for each error of `errs` (rising), the triangles left when no collapse keeps every sample of the
 *  source (corners, edge middles, centres) within the error of the surface that takes its place, and every new triangle
 *  within it of the source. `err`: the two-sided distance to the source, measured on the finished level. */
export function simplifyPiece(M: Mesh, T: Int32Array, errs: readonly number[], share = AREA, double = true): { tris: Int32Array; err: number }[] {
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
  const src = new TriGrid(X.slice(), Int32Array.from(tp));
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
  const heap: [number, number, number, number][] = [], ver = new Int32Array(np);
  const less = (i: number, j: number) => heap[i]![0] < heap[j]![0], sw = (i: number, j: number) => { const t = heap[i]!; heap[i] = heap[j]!; heap[j] = t; };
  const push = (a: number, b: number) => { if (locked[a]) return; heap.push([evalQ(a, b), a, b, ver[a]! + ver[b]! * 1048576]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (!less(i, p)) break; sw(i, p); i = p; } };
  const pop = () => { const r = heap[0]!, l = heap.pop()!; if (heap.length) { heap[0] = l; let i = 0; for (;;) { const L = 2 * i + 1; let m = i; if (L < heap.length && less(L, m)) m = L; if (L + 1 < heap.length && less(L + 1, m)) m = L + 1; if (m === i) break; sw(i, m); i = m; } } return r; };
  const out: { tris: Int32Array; err: number }[] = [];
  // the piece's area over the source's: collapses fill the notches of an outline and cut its tips, and one kind alone would
  // swell or thin the leaf. A collapse that takes the area further out than the bound waits until others have brought it back
  const size = (r: number[]) => Math.hypot(...normal(r[0]!, r[1]!, r[2]!)) / 2;
  let area0 = 0, grown = 0; for (let t = 0; t < nt; t++) area0 += size([tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]);
  const growth = (a: number, b: number) => ptris[a]!.reduce((s, t) => { const r = [tp[t * 3]!, tp[t * 3 + 1]!, tp[t * 3 + 2]!]; return s - size(r) + (has(t, b) ? 0 : size(r.map((x) => (x === a ? b : x)))); }, 0);
  const ext = Math.max(1e-9, ...[0, 1, 2].map((a) => { let l = Infinity, h = -Infinity; for (let i = a; i < X.length; i += 3) { l = Math.min(l, X[i]!); h = Math.max(h, X[i]!); } return h - l; }));
  let live = nt, small = false;
  for (const E of errs) {
    const most = area0 * Math.max(share, Math.min(AREA_MAX, AREA_RISE * E / ext));
    // every edge again: a collapse over the last error may be under this one
    heap.length = 0; { const seen = new Set<number>(); for (let t = 0; t < nt; t++) if (alive[t]) for (let k = 0; k < 3; k++) { const a = tp[t * 3 + k]!, b = tp[t * 3 + (k + 1) % 3]!, e = ek(a, b); if (!seen.has(e)) { seen.add(e); push(a, b); push(b, a); } } }
    let changed = false, wait: [number, number][] = [];
    while (heap.length) {
      const [, a, b, s] = pop(); if (s !== ver[a]! + ver[b]! * 1048576) continue;
      const map = allowed(a, b); if (!map) continue;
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
    out.push({ tris: Int32Array.from(o), err: distance(M, T, o) });
  }
  return out;
}

export const areaOf = (M: Mesh, T: ArrayLike<number>): number => { let s = 0; const P = M.pidP; for (let t = 0; t < T.length; t += 3) { const [a, b, c] = [0, 1, 2].map((k) => M.vpid[T[t + k]!]! * 3) as [number, number, number], u = [0, 1, 2].map((k) => P[b + k]! - P[a + k]!), v = [0, 1, 2].map((k) => P[c + k]! - P[a + k]!); s += Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!) / 2; } return s; };

export interface PieceOpts {
  /** the errors of the levels, metres, rising. With `floor` over 0, level 0 is the piece at that error, drawn as error 0 */
  readonly errs: readonly number[]; readonly floor: number;
  /** a leaf: seen from both sides, coincident triangles once */
  readonly double: boolean;
  /** triangles of a group (a run of whole pieces) */
  readonly groupTris?: number; readonly groupBytes: number;
}
export interface PieceBlock { clusters: number[]; pieces: number[]; tris: number }
export interface PieceOut { blocks: PieceBlock[]; pieces: Int32Array[]; levels: { mm: number; triangles: number; clusters: number; bytes: number }[]; rootErr: number }

/** The triangle levels of a library part made of loose pieces, as clusters and groups of its asset (C, G). The blocks it
 *  returns are the last level's: whole pieces, so voxel levels may go on over them. */
export function pieceLevels(M: Mesh, T: Int32Array, part: number, C: Cluster[], G: Group[], o: PieceOpts): PieceOut {
  const pieces = piecesOf(M, o.double ? withoutTwins(M, T) : T), errs = o.floor > 0 ? [o.floor, ...o.errs] : o.errs;
  const lv = pieces.map((p) => { const l = simplifyPiece(M, p, errs, o.double ? AREA : AREA_TUBE, o.double); return o.floor > 0 ? [{ tris: l[0]!.tris, err: 0 }, ...l.slice(1)] : [{ tris: p, err: 0 }, ...l]; });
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
    return buildClusters(M, t).map((x) => { C.push({ tris: x, level: k, par: null, parErr: ROOT_ERR, memberOf: -1, part, ...make(x) }); return C.length - 1; });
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
      for (const c of b.clusters) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
      G.push({ members: b.clusters, products, sphere: gs, err, level: k - 1, how: 'collapse', part }); rootErr = Math.max(rootErr, err);
      return { clusters: products, pieces: b.pieces, tris: n };
    });
    note(o.errs[k - 1]! * 1000, blocks.flatMap((b) => b.clusters));
  }
  return { blocks: join(blocks), pieces, levels, rootErr };
}
