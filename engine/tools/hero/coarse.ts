// The coarsest triangle levels of a loose piece (pieces.ts): a leaf as four triangles, two or one, a branch tube as a prism of
// three sides. An edge collapse stops far above that: its triangles may not turn over and the leaf's area may not change.
// - a leaf: four triangles about its middle rib, two, or one. A search places the points as near to the leaf as it can. The
//   size is such that the mean cover over all directions is the leaf's own, and the folds keep the cover of a curled leaf
//   from its edge
// - a tube: its middle line with as few points as the error allows, and three sides about it. A tip that closes is a point.
//   The mean cover of a convex tube is a quarter of its area, so the prism has the area of the tube
// The error is measured both ways against the source, as for every other level.
import type { Mesh } from '../b3/build.ts';
import { pointTri2, TriGrid } from '../b3/lib.ts';
import { trueCover } from './cover.ts';

type V3 = [number, number, number];
export interface Shape { tris: Int32Array; err: number }
type Measure = (tris: Int32Array) => number;

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const along = (p: V3, d: V3, s: number): V3 => [p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s], unit = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** 16 directions, even over the sphere (azimuth and elevation in degrees): a cover from below is that from above */
export const SPHERE: readonly (readonly [number, number])[] = Array.from({ length: 16 }, (_, i) => [(i * 137.50776) % 360, Math.asin((i + 0.5) / 16) * 180 / Math.PI] as const);
const mean = (x: readonly number[]) => x.reduce((a, b) => a + b, 0) / x.length;

const octOf = (n: V3): number => {
  const l = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]) || 1; let x = n[0] / l, y = n[1] / l;
  if (n[2] < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  return Math.round(128 + 127 * x) | (Math.round(128 + 127 * y) << 8);
};
const octUnit = (o: number): V3 => {
  let x = ((o & 255) - 128) / 127, y = ((o >>> 8) - 128) / 127; const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  return unit([x, y, z]);
};

/** a piece's corners as plain arrays */
export function soup(M: Mesh, T: ArrayLike<number>): Float32Array { const o = new Float32Array(T.length * 3); for (let i = 0; i < T.length; i++) { const p = M.vpid[T[i]!]! * 3; for (let a = 0; a < 3; a++) o[i * 3 + a] = M.pidP[p + a]!; } return o; }
const extent = (s: Float32Array): number => Math.max(1e-9, ...[0, 1, 2].map((a) => { let l = Infinity, h = -Infinity; for (let i = a; i < s.length; i += 3) { l = Math.min(l, s[i]!); h = Math.max(h, s[i]!); } return h - l; }));

/** a new vertex near the point p on the mesh's grid, with the uv of the nearest of `from`, or null outside the grid */
function put(M: Mesh, p: V3, n: V3, from: readonly number[]): number | null {
  const q = p.map((x, a) => Math.round((x - M.lo[a]!) / M.step)); if (q.some((c) => c < 0 || c > 65535)) return null;
  let v = from[0]!, d = Infinity; for (const x of from) { const o = M.vpid[x]! * 3, e = Math.hypot(M.pidP[o]! - p[0], M.pidP[o + 1]! - p[1], M.pidP[o + 2]! - p[2]); if (e < d) { d = e; v = x; } }
  return M.vertex(M.pidOf(q[0]!, q[1]!, q[2]!), octOf(n), M.vuv[v * 2]!, M.vuv[v * 2 + 1]!);
}

/** the frame of a leaf: its middle, long axis, side axis and normal, and the sides of the rectangle that has the same spread */
interface Leaf { c: V3; u: V3; v: V3; n: V3; L: number; W: number; cover: number[]; px: number; from: number[]; /** points of the surface, and the surface */ src: Float64Array; grid: TriGrid }
export function leafFrame(M: Mesh, T: Int32Array): Leaf | null {
  const s = soup(M, T), nt = T.length / 3; let A = 0; const c: V3 = [0, 0, 0], m = [0, 0, 0, 0, 0, 0], n: V3 = [0, 0, 0], tri: { p: V3[]; a: number }[] = [];
  for (let t = 0; t < nt; t++) {
    const p = [0, 1, 2].map((k) => [s[t * 9 + k * 3]!, s[t * 9 + k * 3 + 1]!, s[t * 9 + k * 3 + 2]!] as V3), a = Math.hypot(...cross(sub(p[1]!, p[0]!), sub(p[2]!, p[0]!))) / 2; tri.push({ p, a }); A += a;
    for (let k = 0; k < 3; k++) { const o = octUnit(M.voct[T[t * 3 + k]!]!); for (let j = 0; j < 3; j++) { c[j] = c[j]! + p[k]![j]! * a / 3; n[j] = n[j]! + o[j]! * a; } }
  }
  if (!(A > 0)) return null; for (let j = 0; j < 3; j++) c[j] = c[j]! / A;
  // the area's second moments: the exact ones of each triangle
  for (const { p, a } of tri) { const d = p.map((x) => sub(x, c)), e: V3 = [d[0]![0] + d[1]![0] + d[2]![0], d[0]![1] + d[1]![1] + d[2]![1], d[0]![2] + d[1]![2] + d[2]![2]]; [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2]].forEach(([i, j], k) => { m[k] = m[k]! + a / 12 * (e[i!]! * e[j!]! + d[0]![i!]! * d[0]![j!]! + d[1]![i!]! * d[1]![j!]! + d[2]![i!]! * d[2]![j!]!); }); }
  const mul = (x: V3): V3 => [m[0]! * x[0] + m[1]! * x[1] + m[2]! * x[2], m[1]! * x[0] + m[3]! * x[1] + m[4]! * x[2], m[2]! * x[0] + m[4]! * x[1] + m[5]! * x[2]];
  // the longest axis by powers, the second one inside the plane across it
  let u: V3 = unit(mul([1, 0.7, 0.4])); for (let i = 0; i < 200; i++) u = unit(mul(u));
  const a0 = unit(cross(u, Math.abs(u[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0])), a1 = cross(u, a0), x = dot(a0, mul(a0)), y = dot(a0, mul(a1)), z = dot(a1, mul(a1)), th = 0.5 * Math.atan2(2 * y, x - z);
  const v = unit([0, 1, 2].map((j) => a0[j]! * Math.cos(th) + a1[j]! * Math.sin(th)) as V3); let w = cross(u, v); if (dot(w, n) < 0) w = [-w[0], -w[1], -w[2]];
  const px = extent(s) / 32, nv = s.length / 3, some = Math.max(1, Math.floor(nv / 80)), src: number[] = []; for (let i = 0; i < nv; i += some) src.push(s[i * 3]!, s[i * 3 + 1]!, s[i * 3 + 2]!);
  // the ends of the leaf are always among the points
  for (const d of [u, v, w]) for (const g of [1, -1]) { let m = 0, far = -Infinity; for (let i = 0; i < nv; i++) { const x = g * (s[i * 3]! * d[0] + s[i * 3 + 1]! * d[1] + s[i * 3 + 2]! * d[2]); if (x > far) { far = x; m = i; } } src.push(s[m * 3]!, s[m * 3 + 1]!, s[m * 3 + 2]!); }
  return { c, u, v, n: w, L: Math.sqrt(12 * Math.max(dot(u, mul(u)), 0) / A), W: Math.sqrt(12 * Math.max(dot(v, mul(v)), 0) / A), cover: trueCover(s, px, SPHERE), px, from: [...new Set(T)], src: Float64Array.from(src), grid: new TriGrid(Float64Array.from(s), Int32Array.from({ length: nv }, (_, i) => i)) };
}

/** the shapes a leaf may take: points (the long axis in halves of L, the side axis in halves of W) and triangles. Six points
 *  are the two ends of the middle rib and two points to either side of it */
const SHAPES: Record<1 | 2 | 4, { p: [number, number][]; t: number[] }[]> = {
  4: [{ p: [[-1.2, 0], [-0.6, -1], [0.5, -0.9], [1.2, 0], [0.5, 0.9], [-0.6, 1]], t: [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5] }],
  2: [{ p: [[-1, -1], [1, -1], [1, 1], [-1, 1]], t: [0, 1, 2, 0, 2, 3] }, { p: [[-1.4, 0], [0, -1.4], [1.4, 0], [0, 1.4]], t: [0, 1, 2, 0, 2, 3] }],
  1: [{ p: [[1.6, 0], [-0.8, 1.4], [-0.8, -1.4]], t: [0, 1, 2] }, { p: [[-1.6, 0], [0.8, -1.4], [0.8, 1.4]], t: [0, 1, 2] }],
};
/** Nelder and Mead's simplex search: no slopes needed, and the same result each time */
function search(f: (x: number[]) => number, x0: number[], size: number, rounds: number): number[] {
  const n = x0.length, S = Array.from({ length: n + 1 }, (_, i) => { const x = x0.slice(); if (i) x[i - 1] = x[i - 1]! + size; return { x, y: f(x) }; });
  for (let r = 0; r < rounds; r++) {
    S.sort((a, b) => a.y - b.y); const worst = S[n]!, c = new Array<number>(n).fill(0); for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) c[k] = c[k]! + S[i]!.x[k]! / n;
    const at = (t: number) => { const x = c.map((v, k) => v + t * (worst.x[k]! - v)); return { x, y: f(x) }; }, far = at(-1);
    if (far.y < S[0]!.y) { const on = at(-2); S[n] = on.y < far.y ? on : far; } else if (far.y < S[n - 1]!.y) S[n] = far;
    else { const near = at(far.y < worst.y ? -0.5 : 0.5); if (near.y < Math.min(far.y, worst.y)) S[n] = near; else for (let i = 1; i <= n; i++) { const x = S[i]!.x.map((v, k) => (v + S[0]!.x[k]!) / 2); S[i] = { x, y: f(x) }; } }
  }
  return S.reduce((a, b) => (b.y < a.y ? b : a)).x;
}
/** A leaf as four triangles, two or one: the shape whose cover is the leaf's own and that lies nearest to the leaf. The size
 *  follows from the mean cover. The search moves the points for the distance and for the cover of each direction */
export function coarseLeaf(M: Mesh, f: Leaf, count: 1 | 2 | 4, measure: Measure): Shape | null {
  // one flat triangle has no cover from its edge, where a curled leaf has some: a hundredth more spreads that miss over the directions
  const goal = mean(f.cover) * (count === 1 ? 1.01 : 1), S = Math.sqrt(f.L * f.W), src = f.src; let best: Shape | null = null, low = Infinity;
  for (const shape of SHAPES[count]) {
    const place = (x: readonly number[]): Float32Array => { const o = new Float32Array(shape.p.length * 3); for (let i = 0; i < shape.p.length; i++) for (let a = 0; a < 3; a++) o[i * 3 + a] = f.c[a]! + S * (x[i * 3]! * f.u[a]! + x[i * 3 + 1]! * f.v[a]! + x[i * 3 + 2]! * f.n[a]!); return o; };
    const tri = (P: Float32Array) => { const o = new Float32Array(shape.t.length * 3); shape.t.forEach((i, k) => { for (let a = 0; a < 3; a++) o[k * 3 + a] = P[i * 3 + a]!; }); return o; };
    // the points at the size of the right cover, and what they miss
    const sized = (x: readonly number[]) => { let y = x.slice(), by: number[] = []; for (let i = 0; i < 2; i++) { by = trueCover(tri(place(y)), f.px, SPHERE); const s = Math.sqrt(goal / Math.max(mean(by), 1e-12)); if (!i || Math.abs(s - 1) > 0.02) y = y.map((v) => v * s); } return { y, by }; };
    const miss = (x: number[]): number => {
      const { y, by } = sized(x), T = tri(place(y)); let d = 0, c = 0; by.forEach((v, i) => { c += (v - f.cover[i]!) ** 2; });
      for (let i = 0; i < src.length; i += 3) { let m = Infinity; for (let t = 0; t < T.length; t += 9) m = Math.min(m, pointTri2(src[i]!, src[i + 1]!, src[i + 2]!, T[t]!, T[t + 1]!, T[t + 2]!, T[t + 3]!, T[t + 4]!, T[t + 5]!, T[t + 6]!, T[t + 7]!, T[t + 8]!)); d = Math.max(d, m); }
      for (let t = 0; t < T.length; t += 9) for (const [p, q, r] of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]] as const) { const w = [0, 1, 2].map((a) => p * T[t + a]! + q * T[t + 3 + a]! + r * T[t + 6 + a]!), e = f.grid.dist(w[0]!, w[1]!, w[2]!); d = Math.max(d, e * e); }
      return Math.sqrt(d) / S + 0.5 * Math.sqrt(c / by.length) / goal;
    };
    const x0 = shape.p.flatMap(([a, b]) => [a * f.L / 2 / S, b * f.W / 2 / S, 0]), x = search(miss, x0, 0.15, 40 * shape.p.length), y = miss(x); if (y >= low) continue;
    const P = place(sized(x).y), vs = shape.p.map((_, i) => put(M, [P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!], f.n, f.from)); if (vs.some((v) => v === null) || new Set(vs.map((v) => M.vpid[v!]!)).size < vs.length) continue;
    // the same side up as the leaf
    const q = [0, 1, 2].map((i) => [P[shape.t[i]! * 3]!, P[shape.t[i]! * 3 + 1]!, P[shape.t[i]! * 3 + 2]!] as V3), over = dot(cross(sub(q[1]!, q[0]!), sub(q[2]!, q[0]!)), f.n) < 0, T = Int32Array.from(shape.t, (_, k) => vs[shape.t[over ? k - k % 3 + 2 - k % 3 : k]!]!);
    best = { tris: T, err: measure(T) }; low = y;
  }
  return best;
}

/** the triangles of a leaf's level moved from its middle until their mean cover is the leaf's. The outline moves by a few percent */
export function sameCover(M: Mesh, f: Leaf, T: Int32Array): Int32Array | null {
  const s0 = soup(M, T), at = (s: number) => s0.map((x, i) => f.c[i % 3]! + (x - f.c[i % 3]!) * s); let s = 1;
  for (let i = 0; i < 2; i++) s *= Math.sqrt(mean(f.cover) / Math.max(mean(trueCover(at(s), f.px, SPHERE)), 1e-12)); if (Math.abs(s - 1) < 0.002) return T;
  const map = new Map<number, number>();
  for (const v of T) if (!map.has(v)) { const p = M.vpid[v]! * 3, q = [0, 1, 2].map((a) => Math.round((f.c[a]! + (M.pidP[p + a]! - f.c[a]!) * s - M.lo[a]!) / M.step)); if (q.some((c) => c < 0 || c > 65535)) return null; map.set(v, M.vertex(M.pidOf(q[0]!, q[1]!, q[2]!), M.voct[v]!, M.vuv[v * 2]!, M.vuv[v * 2 + 1]!)); }
  const o = Int32Array.from(T, (v) => map.get(v)!); for (let t = 0; t < o.length; t += 3) { const a = M.vpid[o[t]!], b = M.vpid[o[t + 1]!], c = M.vpid[o[t + 2]!]; if (a === b || b === c || a === c) return null; } return o;
}

/** a tube's middle line: rings of its points by the way along the surface from the end farthest off. Null for a piece that forks */
export interface Tube { at: { c: V3; r: number }[]; from: number[]; area: number }
export function tubeLine(M: Mesh, T: Int32Array): Tube | null {
  const ids = new Map<number, number>(), P: V3[] = [], id = (v: number) => { const g = M.vpid[v]!; let i = ids.get(g); if (i === undefined) { i = P.length; ids.set(g, i); P.push([M.pidP[g * 3]!, M.pidP[g * 3 + 1]!, M.pidP[g * 3 + 2]!]); } return i; };
  const tp = Int32Array.from(T, id), nb: Map<number, number>[] = P.map(() => new Map()); let area = 0;
  for (let t = 0; t < tp.length; t += 3) { const [a, b, c] = [tp[t]!, tp[t + 1]!, tp[t + 2]!]; area += Math.hypot(...cross(sub(P[b]!, P[a]!), sub(P[c]!, P[a]!))) / 2; for (const [x, y] of [[a, b], [b, c], [c, a]] as const) { const l = Math.hypot(...sub(P[x]!, P[y]!)); nb[x]!.set(y, l); nb[y]!.set(x, l); } }
  const far = (s: number): Float64Array => { const d = new Float64Array(P.length).fill(Infinity), done = new Uint8Array(P.length); d[s] = 0; for (;;) { let m = -1; for (let i = 0; i < P.length; i++) if (!done[i] && d[i]! < Infinity && (m < 0 || d[i]! < d[m]!)) m = i; if (m < 0) return d; done[m] = 1; for (const [y, l] of nb[m]!) if (d[m]! + l < d[y]!) d[y] = d[m]! + l; } };
  const top = (d: Float64Array) => d.reduce((m, x, i) => (x < Infinity && x > d[m]! ? i : m), 0), d = far(top(far(0))), len = Math.max(...d.filter((x) => x < Infinity)); if (!(len > 0)) return null;
  // cut the surface into slices of equal way: a slice's middle, and the perimeter from its area
  const N = Math.max(2, Math.min(24, Math.round(Math.sqrt(P.length)))), bins = Array.from({ length: N }, () => ({ a: 0, c: [0, 0, 0] as V3 })), K = 6;
  for (let t = 0; t < tp.length; t += 3) { const q = [0, 1, 2].map((k) => tp[t + k]!), a = Math.hypot(...cross(sub(P[q[1]!]!, P[q[0]!]!), sub(P[q[2]!]!, P[q[0]!]!))) / 2 / (K * K); for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) { let x = (i + 0.5) / K, y = (j + 0.5) / K; if (x + y > 1) { x = 1 - x; y = 1 - y; } const w = [1 - x - y, x, y], g = Math.min(N - 1, Math.max(0, Math.floor(q.reduce((s, v, k) => s + w[k]! * d[v]!, 0) / len * N))), b = bins[g]!; if (!Number.isFinite(g)) continue; b.a += a; for (let e = 0; e < 3; e++) b.c[e] = b.c[e]! + a * q.reduce((s, v, k) => s + w[k]! * P[v]![e]!, 0); } }
  if (bins.some((b) => b.a <= 0)) return null;
  const mid = bins.map((b) => b.c.map((x) => x / b.a) as V3), seg = (i: number) => Math.hypot(...sub(mid[Math.min(i + 1, N - 1)]!, mid[Math.max(i - 1, 0)]!)) / (Math.min(i + 1, N - 1) - Math.max(i - 1, 0));
  const r = bins.map((b, i) => b.a / Math.max(seg(i), 1e-9) / (2 * Math.PI)), over = (a: number, b: number): { c: V3; r: number } => ({ c: along(mid[a]!, sub(mid[b]!, mid[a]!), -0.5), r: Math.max(0, r[a]! + (r[a]! - r[b]!) / 2) });
  // the ends lie half a slice beyond the first and the last middle
  return { at: [over(0, 1), ...mid.map((c, i) => ({ c, r: r[i]! })), over(N - 1, N - 2)], from: [...new Set(T)], area };
}
/** A tube's level moved out along its normals until its area is the tube's again: the corners of a level lie on the source, so
 *  its sides cut inside a round tube. Null where a point would leave the grid or a triangle would fold */
export function sameArea(M: Mesh, f: Tube, T: Int32Array): Int32Array | null {
  const P = (g: number): V3 => [M.pidP[g * 3]!, M.pidP[g * 3 + 1]!, M.pidP[g * 3 + 2]!], n = new Map<number, V3>(); let area = 0, len = 0;
  for (let t = 0; t < T.length; t += 3) {
    const g = [0, 1, 2].map((k) => M.vpid[T[t + k]!]!), c = cross(sub(P(g[1]!), P(g[0]!)), sub(P(g[2]!), P(g[0]!))); area += Math.hypot(...c) / 2;
    for (const p of g) { const o = n.get(p); if (o) { o[0] += c[0]; o[1] += c[1]; o[2] += c[2]; } else n.set(p, [...c]); }
  }
  for (let i = 1; i < f.at.length; i++) len += Math.hypot(...sub(f.at[i]!.c, f.at[i - 1]!.c));
  const grow = f.area / Math.max(area, 1e-12) - 1; if (Math.abs(grow) < 0.003) return T; if (Math.abs(grow) > 0.25) return null;
  for (const d of n.values()) { const u = unit(d); d[0] = u[0]; d[1] = u[1]; d[2] = u[2]; }
  // the way out for the missing area on a round tube, then two steps by what it gave (the triangles may face inward)
  const moved = (by: number) => { let s = 0; for (let t = 0; t < T.length; t += 3) { const q = [0, 1, 2].map((k) => { const g = M.vpid[T[t + k]!]!; return along(P(g), n.get(g)!, by); }) as [V3, V3, V3]; s += Math.hypot(...cross(sub(q[1], q[0]), sub(q[2], q[0]))) / 2; } return s - area; };
  let by = grow * f.area / (2 * Math.PI * Math.max(len, 1e-9)); for (let i = 0; i < 2; i++) { const got = moved(by); if (Math.abs(got) < 1e-12) return null; by *= Math.max(-2, Math.min(2, grow * area / got)); }
  const to = new Map<number, number>(), at = new Map<number, number>();
  for (const [g, d] of n) { const q = along(P(g), d, by).map((x, a) => Math.round((x - M.lo[a]!) / M.step)); if (q.some((c) => c < 0 || c > 65535)) return null; to.set(g, M.pidOf(q[0]!, q[1]!, q[2]!)); }
  for (const v of T) if (!at.has(v)) at.set(v, M.vertex(to.get(M.vpid[v]!)!, M.voct[v]!, M.vuv[v * 2]!, M.vuv[v * 2 + 1]!));
  const o = T.map((v) => at.get(v)!); for (let t = 0; t < o.length; t += 3) { const [a, b, c] = [M.vpid[o[t]!]!, M.vpid[o[t + 1]!]!, M.vpid[o[t + 2]!]!]; if (a === b || b === c || a === c) return null; } return o;
}
/** each level of a tube from `from` on at the area of the tube, with its error measured again */
export function sameAreas(M: Mesh, f: Tube, l: Shape[], from: number, measure: Measure): void {
  for (let k = from; k < l.length; k++) {
    if (l[k] === l[k - 1] || l[k]!.tris === l[k - 1]!.tris) { l[k] = l[k - 1]!; continue; }
    const was = l[k]!, s = sameArea(M, f, was.tris); if (!s || s === was.tris) continue;
    const now = { tris: s, err: Math.max(measure(s), l[k - 1]!.err) }; for (let j = k; j < l.length; j++) if (l[j] === was || l[j]!.tris === was.tris) l[j] = now;
  }
}
/** A tube as a prism of three sides along the fewest points of its middle line that keep it within `E`. A thin end is a point.
 *  flat: as one sheet, for a tube far narrower than a pixel. Its area is half the tube's, so its mean cover is the same, and
 *  each piece is turned about its line by an angle of its own. A sheet needs a draw of both sides (GeoPartRec.sheets) */
export function coarseTube(M: Mesh, f: Tube, E: number, measure: Measure, flat = false): Shape | null {
  const n = f.at.length, keep = [0, n - 1], off = (i: number, a: number, b: number) => { const p = f.at[a]!.c, d = sub(f.at[b]!.c, p), q = sub(f.at[i]!.c, p), t = Math.max(0, Math.min(1, dot(q, d) / Math.max(dot(d, d), 1e-18))); return Math.hypot(...sub(q, along([0, 0, 0], d, t))) + Math.abs(f.at[i]!.r - (f.at[a]!.r * (1 - t) + f.at[b]!.r * t)); };
  let best: Shape | null = null;
  for (;;) {
    let ok = true, tris: number[] = [], gain = 1;
    for (let pass = 0; pass < 3 && ok; pass++) { tris = []; let side: V3 | null = null, before: { v: number[]; p: V3[] } | null = null;
    const ps = keep.map((k) => ({ c: f.at[k]!.c, r: f.at[k]!.r * gain })), big = Math.max(...ps.map((x) => x.r)); let area = 0;
    for (let k = 0; k < ps.length && ok; k++) {
      const a = ps[Math.max(k - 1, 0)]!.c, b = ps[Math.min(k + 1, ps.length - 1)]!.c, d = unit(sub(b, a)); let s: V3 = side ?? (Math.abs(d[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0]); s = unit(along(s, d, -dot(s, d))); if (!side && flat) { const t = (f.from[0]! * 2.39996) % (2 * Math.PI), o = cross(d, s); s = unit([0, 1, 2].map((e) => s[e]! * Math.cos(t) + o[e]! * Math.sin(t)) as V3); } side = s; const o = cross(d, s), tip = (k === 0 || k === ps.length - 1) && ps[k]!.r < 0.4 * big;
      const R = ps[k]!.r * (flat ? Math.PI / 2 : 2 * Math.PI / (3 * Math.sqrt(3))), dirs: V3[] = tip ? [d] : flat ? [s, [-s[0], -s[1], -s[2]]] : [0, 1, 2].map((j) => { const t = j * 2 * Math.PI / 3; return [0, 1, 2].map((e) => s[e]! * Math.cos(t) + o[e]! * Math.sin(t)) as V3; });
      const p: V3[] = tip ? [ps[k]!.c] : dirs.map((x) => along(ps[k]!.c, x, R)), v = p.map((x, j) => put(M, x, flat ? o : dirs[j]!, f.from)); if (v.some((x) => x === null)) { ok = false; break; } const now = { v: v as number[], p };
      if (before) for (let j = 0; j < (flat ? 1 : 3); j++) { const i = (j + 1) % 3, A = before.v, B = now.v; if (A.length === 1 && B.length === 1) { ok = false; break; } if (A.length === 1) tris.push(A[0]!, B[i]!, B[j]!); else if (B.length === 1) tris.push(A[j]!, A[i]!, B[0]!); else tris.push(A[j]!, A[i]!, B[i]!, A[j]!, B[i]!, B[j]!); }
      if (before) for (let j = 0; j < (flat ? 1 : 3); j++) { const A = before.p, B = p, a0 = A[j % A.length]!, a1 = A[(j + 1) % A.length]!, b0 = B[j % B.length]!, b1 = B[(j + 1) % B.length]!; area += (Math.hypot(...cross(sub(a1, a0), sub(b1, a0))) + Math.hypot(...cross(sub(b1, a0), sub(b0, a0)))) / 2; }
      before = now;
    }
    gain *= Math.min(2, (flat ? 0.5 : 1) * f.area / Math.max(area, 1e-12)); }
    if (ok) { const T: number[] = []; for (let t = 0; t < tris.length; t += 3) { const q = [0, 1, 2].map((k) => M.vpid[tris[t + k]!]!); if (q[0] !== q[1] && q[1] !== q[2] && q[0] !== q[2]) T.push(tris[t]!, tris[t + 1]!, tris[t + 2]!); } if (T.length) { const t = Int32Array.from(T), err = measure(t); if (err <= E) return { tris: t, err }; if (!best || err < best.err) best = { tris: t, err }; } }
    // the point of the line farthest from its chord
    let at = -1, d = 0; for (let k = 0; k + 1 < keep.length; k++) for (let i = keep[k]! + 1; i < keep[k + 1]!; i++) { const e = off(i, keep[k]!, keep[k + 1]!); if (e > d) { d = e; at = i; } }
    if (at < 0 || keep.length > 8) return best && best.err <= E ? best : null; keep.push(at); keep.sort((a, b) => a - b);
  }
}
