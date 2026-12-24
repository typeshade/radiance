// The coverage of a crown's voxel levels, fitted to the crown's true outline.
// A voxel's coverage comes from the area of the surface in it as if that area were scattered (tools/b3/voxel.ts): right for
// needles. A broad leaf is one sheet over several voxels. A ray through it meets one or two voxels of 0.4 each, and half of
// the rays pass, where the leaf stops them all. One factor on the optical depth of every voxel of a level puts it right on
// the mean: the crown's expected cover, as the runtime draws voxels, equals the projected area of its triangles, summed
// over a ring of directions. What one factor cannot give is each single direction (a sheet seen from its edge).
// fitDirections gives that: a factor for each axis of each cluster, and `facing` between the axes. It is close to the outline
// of an ellipsoid, as in the SGGX distribution of Heitz and others (2015).
import { rng } from '../b3/lib.ts';
import type { VoxCluster } from '../b3/voxel.ts';

/** the ring: six azimuths, level and from 25 degrees above */
export const RING: readonly (readonly [number, number])[] = [0, 25].flatMap((el) => [0, 30, 60, 90, 120, 150].map((az) => [az, el] as const));
/** the runtime's voxel (clusters.shade.ts voxelVertex): a square of 1.5 faces that holds 2/3 of the optical depth */
const SIDE = Math.sqrt(1.5), THIN = 2 / 3, FULL = -Math.log(0.5 / 15);   // coverage 15 of 15 stands for 14.5 and more

type Axes = [number[], number[]];
const axes = ([az, el]: readonly [number, number]): Axes => { const a = az * Math.PI / 180, e = el * Math.PI / 180; return [[Math.cos(a), 0, -Math.sin(a)], [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)]]; };

/** the area (m^2) that triangles (nine numbers each) cover in each direction of the ring, on pixels of `px` metres */
export function trueCover(tri: Float32Array, px: number, ring = RING): number[] {
  return ring.map((d) => {
    const [u, v] = axes(d), n = tri.length / 3, X = new Float32Array(n), Y = new Float32Array(n); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) { const a = tri[i * 3]!, b = tri[i * 3 + 1]!, c = tri[i * 3 + 2]!, x = (a * u[0]! + b * u[1]! + c * u[2]!) / px, y = (a * v[0]! + b * v[1]! + c * v[2]!) / px; X[i] = x; Y[i] = y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const ox = Math.floor(x0) - 1, oy = Math.floor(y0) - 1, W = Math.ceil(x1) - ox + 2, H = Math.ceil(y1) - oy + 2, on = new Uint8Array(W * H); let sum = 0;
    for (let i = 0; i < n; i += 3) {
      const ax = X[i]! - ox, ay = Y[i]! - oy, bx = X[i + 1]! - ox, by = Y[i + 1]! - oy, cx = X[i + 2]! - ox, cy = Y[i + 2]! - oy, s = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax); if (s === 0) continue;
      const g = s > 0 ? 1 : -1, ja = Math.ceil(Math.min(ay, by, cy) - 0.5), jb = Math.floor(Math.max(ay, by, cy) - 0.5), ia = Math.ceil(Math.min(ax, bx, cx) - 0.5), ib = Math.floor(Math.max(ax, bx, cx) - 0.5);
      for (let j = ja; j <= jb; j++) for (let k = ia; k <= ib; k++) {
        const x = k + 0.5, y = j + 0.5, o = j * W + k; if (on[o]) continue;
        if (g * ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) >= 0 && g * ((cx - bx) * (y - by) - (cy - by) * (x - bx)) >= 0 && g * ((ax - cx) * (y - cy) - (ay - cy) * (x - cx)) >= 0) { on[o] = 1; sum++; }
      }
    }
    return sum * px * px;
  });
}

/** the optical depth of a level's voxels (the grid's corner `lo` and step) on pixels of a quarter voxel, by direction.
 *  gain: a factor for each cluster, and each pixel takes the share of it that the voxel's square covers. (Whole pixels are
 *  wrong by up to a tenth in a level view: all rows of voxels then lie alike on the pixels, 4 or 5 of them for 4.9) */
function depths(vox: VoxCluster[], lo: number[], step: number, d: readonly [number, number], gain?: (cluster: number) => number): { t: Float32Array; area: number } {
  const [u, v] = axes(d), at: number[] = []; let px = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [ci, c] of vox.entries()) {
    const dv = new DataView(c.bytes.buffer, c.bytes.byteOffset, c.bytes.byteLength), e = step * 2 ** c.s, thin = THIN * (gain?.(ci) ?? 1); px = e / 4;
    for (let b = 0; b < c.nBricks; b++) {
      const w0 = dv.getUint32(b * 16, true), w1 = dv.getUint32(b * 16 + 4, true), m = [dv.getUint32(b * 16 + 8, true), dv.getUint32(b * 16 + 12, true)], o = [w0 & 65535, w0 >>> 16, w1 & 65535]; let k = w1 >>> 16;
      for (let i = 0; i < 64; i++) if ((m[i >> 5]! >>> (i & 31)) & 1) {
        const p = [i & 3, (i >> 2) & 3, i >> 4].map((q, a) => lo[a]! + o[a]! * step + (q + 0.5) * e), c4 = dv.getUint32(c.brickBytes + k++ * 4, true) >>> 28;
        const x = (p[0]! * u[0]! + p[1]! * u[1]! + p[2]! * u[2]!) / px, y = (p[0]! * v[0]! + p[1]! * v[1]! + p[2]! * v[2]!) / px;
        at.push(x, y, thin * (c4 >= 15 ? FULL : -Math.log(1 - c4 / 15))); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
  }
  const h = 2 * SIDE, ox = Math.floor(x0 - h) - 1, oy = Math.floor(y0 - h) - 1, W = Math.ceil(x1 + h) - ox + 2, H = Math.ceil(y1 + h) - oy + 2, t = new Float32Array(W * H);
  if (gain) {
    for (let i = 0; i < at.length; i += 3) {
      const x = at[i]! - ox, y = at[i + 1]! - oy;
      for (let j = Math.floor(y - h); j < y + h; j++) { const b = Math.min(j + 1, y + h) - Math.max(j, y - h); for (let k = Math.floor(x - h); k < x + h; k++) t[j * W + k] = t[j * W + k]! + at[i + 2]! * b * (Math.min(k + 1, x + h) - Math.max(k, x - h)); }
    }
  } else for (let i = 0; i < at.length; i += 3) { const x = at[i]! - ox, y = at[i + 1]! - oy, a = Math.ceil(x - h - 0.5), b = Math.floor(x + h - 0.5), jb = Math.floor(y + h - 0.5); for (let j = Math.ceil(y - h - 0.5); j <= jb; j++) for (let k = a; k <= b; k++) t[j * W + k] = t[j * W + k]! + at[i + 2]!; }
  return { t: t.filter((x) => x > 0), area: px * px };
}
export const voxelCover = (vox: VoxCluster[], lo: number[], step: number, gain = 1, ring = RING): number[] => ring.map((d) => { const { t, area } = depths(vox, lo, step, d); let s = 0; for (const x of t) s += 1 - Math.exp(-gain * x); return s * area; });

/** Fit a level: the factor on the optical depth of its voxels whose cover over the ring is that of the triangles. The voxels'
 *  coverages are rewritten in place. Returns the factor and the cover over the true one, before, after and by direction.
 *  rounds: the 15 steps of a coverage shift a small level's cover by some percent. Each round above one fits again, with what
 *  the round before missed taken off the target. The round that ends nearest is kept. */
export function fitLevel(vox: VoxCluster[], lo: number[], step: number, truth: number[], ring = RING, rounds = 1): { gain: number; before: number; after: number; by: number[] } {
  const D = ring.map((d) => depths(vox, lo, step, d)), want = truth.reduce((a, b) => a + b, 0), sum = (g: number) => D.reduce((s, { t, area }) => { let a = 0; for (const x of t) a += 1 - Math.exp(-g * x); return s + a * area; }, 0);
  const factor = (goal: number) => { let a = 0.1, b = 20; for (let i = 0; i < 24; i++) { const m = Math.sqrt(a * b); if (sum(m) < goal) a = m; else b = m; } return Math.sqrt(a * b); };
  const before = sum(1) / want, source = rounds > 1 ? vox.map((c) => c.bytes.slice()) : [];
  let goal = want, best: { gain: number; by: number[]; after: number; bytes: Uint8Array[] } | null = null;
  for (let r = 1; r < rounds; r++) {
    const gain = factor(goal); vox.forEach((c, i) => c.bytes.set(source[i]!)); const by = apply(vox, lo, step, truth, ring, gain), after = by.reduce((s, x, i) => s + x * truth[i]!, 0) / want;
    if (!best || Math.abs(after - 1) < Math.abs(best.after - 1)) best = { gain, by, after, bytes: vox.map((c) => c.bytes.slice()) };
    goal /= after; vox.forEach((c, i) => c.bytes.set(source[i]!));
  }
  const gain = factor(goal), by = apply(vox, lo, step, truth, ring, gain), after = by.reduce((s, x, i) => s + x * truth[i]!, 0) / want;
  if (best && Math.abs(best.after - 1) < Math.abs(after - 1)) { const b = best; vox.forEach((c, i) => c.bytes.set(b.bytes[i]!)); return { gain: b.gain, before, after: b.after, by: b.by }; }
  return { gain, before, after, by };
}

/** write a level's coverages with the factor `gain` on their optical depth. Returns the cover over the true one by direction */
function apply(vox: VoxCluster[], lo: number[], step: number, truth: number[], ring: typeof RING, gain: number): number[] {
  // 15 steps are coarse: each voxel is rounded up or down by chance (a fixed seed), so that a level keeps its mean
  const R = rng(9);
  for (const c of vox) { const dv = new DataView(c.bytes.buffer, c.bytes.byteOffset, c.bytes.byteLength); for (let o = c.brickBytes; o < c.bytes.length; o += 4) { const w = dv.getUint32(o, true), c4 = w >>> 28, n = c4 >= 15 ? 15 : Math.max(1, Math.min(15, Math.floor(15 * (1 - (1 - c4 / 15) ** gain) + R()))); dv.setUint32(o, ((w & 0x0fffffff) | (n << 28)) >>> 0, true); } }
  return voxelCover(vox, lo, step, 1, ring).map((x, i) => x / truth[i]!);
}

/** The factor of the optical depth along the unit vector v (y up) from those of the axes (lib-plant.shade.ts voxelGain). The
 *  ellipsoid of the SGGX distribution, a power p of 2, is up to 8 % above the mean of |n . v| of near level leaves seen from
 *  8 to 20 degrees. A power that grows to 2.5 with the leaves' order is within 3 % */
export const facing = (g: readonly number[], v: readonly number[]): number => {
  const flat = Math.sqrt((g[0]! ** 2 + g[2]! ** 2) / 2), y = g[1]!, p = 2.5 - 0.5 * Math.min(flat, y) / Math.max(flat, y);
  return (Math.hypot(g[0]! * v[0]!, g[2]! * v[2]!) ** p + (y * Math.abs(v[1]!)) ** p) ** (1 / p);
};

/** the ring of fitDirections: level, and from 20, 40 and 60 degrees above (from below is the same outline) */
export const DOME: readonly (readonly [number, number])[] = [0, 20, 40, 60].flatMap((el, i) => [10, 70, 130].map((az) => [az + (i % 2) * 30, el] as const));
/** directions between those of DOME, to check a fit */
export const CHECK: readonly (readonly [number, number])[] = [8, 30, 50, 75].flatMap((el, i) => [0, 60, 120].map((az) => [az + 15 + (i % 2) * 30, el] as const));
/** the projected cover of a level whose clusters have factors by axis, in each direction of a ring (m2) */
export const directedCover = (vox: VoxCluster[], codes: readonly number[][], lo: number[], step: number, ring: readonly (readonly [number, number])[]): number[] => ring.map((d) => {
  const a = d[0] * Math.PI / 180, e = d[1] * Math.PI / 180, v = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)], g = codes.map((c) => facing(c.map(gainOf), v)), { t, area } = depths(vox, lo, step, d, (c) => g[c]!);
  let s = 0; for (const x of t) s += 1 - Math.exp(-x); return s * area;
});
/** the factor of one axis as 8 bits: 32 steps a doubling, 128 = 1, and back (lib-plant.shade.ts voxelGain) */
export const gainCode = (g: number): number => Math.max(1, Math.min(255, Math.round(128 + 32 * Math.log2(Math.max(g, 1e-9)))));
export const gainOf = (code: number): number => 2 ** ((code - 128) / 32);

/** Fit a level by direction. axes: for each cluster, how much of its surface faces each axis, over the mean of all directions
 *  (two times the mean of |normal|). One correction for each axis is searched for the whole level, so that the cover of each
 *  direction of the ring is that of the triangles. Returns the codes of each cluster and the cover over the true one */
export function fitDirections(vox: VoxCluster[], axes: readonly number[][], lo: number[], step: number, truth: number[], ring = DOME): { codes: number[][]; gain: number[]; before: number[]; by: number[] } {
  const dir = ring.map(([az, el]) => { const a = az * Math.PI / 180, e = el * Math.PI / 180; return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)]; });
  // a level sheet seen from its edge shows nothing: such a direction does not lead the fit
  const least = 0.05 * truth.reduce((a, b) => a + b, 0) / truth.length;
  const cover = (g: readonly number[][] | null) => ring.map((d, i) => { const { t, area } = depths(vox, lo, step, d, (c) => (g ? facing(g[c]!, dir[i]!) : 1)); let s = 0; for (const x of t) s += 1 - Math.exp(-x); return s * area / Math.max(truth[i]!, least); });
  const before = cover(null); let k = [0, 0, 0];
  const at = (q: readonly number[]) => axes.map((x) => x.map((v, a) => v * Math.exp(q[a]!))), solve = (A: number[][], b: number[]) => { for (let i = 0; i < 3; i++) for (let r = 0; r < 3; r++) if (r !== i) { const f = A[r]![i]! / A[i]![i]!; for (let c = 0; c < 3; c++) A[r]![c] = A[r]![c]! - f * A[i]![c]!; b[r] = b[r]! - f * b[i]!; } return b.map((x, i) => x / A[i]![i]!); };
  // Gauss and Newton on the logarithms of the three corrections, with measured slopes
  let y = cover(at(k));
  for (let round = 0; round < 5; round++) {
    const H = 0.05, J = [0, 1, 2].map((a) => cover(at(k.map((x, i) => x + (i === a ? H : 0)))).map((v, i) => (v - y[i]!) / H)), A = [0, 1, 2].map((a) => [0, 1, 2].map((b) => J[a]!.reduce((s, v, i) => s + v * J[b]![i]!, 0) + (a === b ? 1e-4 : 0))), d = solve(A, J.map((j) => -j.reduce((s, v, i) => s + v * (y[i]! - 1), 0)));
    k = k.map((x, i) => Math.max(-3, Math.min(3, x + Math.max(-0.7, Math.min(0.7, d[i]!))))); y = cover(at(k)); if (Math.max(...d.map(Math.abs)) < 0.01) break;
  }
  const codes = at(k).map((g) => g.map(gainCode));
  return { codes, gain: k.map(Math.exp), before, by: cover(codes.map((c) => c.map(gainOf))) };
}
