// The coverage of a crown's voxel levels, fitted to the crown's true outline.
// A voxel's coverage comes from the area of the surface in it as if that area were scattered (tools/b3/voxel.ts): right for
// needles. A broad leaf is one sheet over several voxels. A ray through it meets one or two voxels of 0.4 each, and half of
// the rays pass, where the leaf stops them all. One factor on the optical depth of every voxel of a level puts it right on
// the mean: the crown's expected cover, as the runtime draws voxels, equals the projected area of its triangles, summed
// over a ring of directions. What one factor cannot give is each single direction (a sheet seen from its edge).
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

/** the optical depth of a level's voxels (the grid's corner `lo` and step) on pixels of a quarter voxel, by direction */
function depths(vox: VoxCluster[], lo: number[], step: number, d: readonly [number, number]): { t: Float32Array; area: number } {
  const [u, v] = axes(d), at: number[] = []; let px = 0, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of vox) {
    const dv = new DataView(c.bytes.buffer, c.bytes.byteOffset, c.bytes.byteLength), e = step * 2 ** c.s; px = e / 4;
    for (let b = 0; b < c.nBricks; b++) {
      const w0 = dv.getUint32(b * 16, true), w1 = dv.getUint32(b * 16 + 4, true), m = [dv.getUint32(b * 16 + 8, true), dv.getUint32(b * 16 + 12, true)], o = [w0 & 65535, w0 >>> 16, w1 & 65535]; let k = w1 >>> 16;
      for (let i = 0; i < 64; i++) if ((m[i >> 5]! >>> (i & 31)) & 1) {
        const p = [i & 3, (i >> 2) & 3, i >> 4].map((q, a) => lo[a]! + o[a]! * step + (q + 0.5) * e), c4 = dv.getUint32(c.brickBytes + k++ * 4, true) >>> 28;
        const x = (p[0]! * u[0]! + p[1]! * u[1]! + p[2]! * u[2]!) / px, y = (p[0]! * v[0]! + p[1]! * v[1]! + p[2]! * v[2]!) / px;
        at.push(x, y, THIN * (c4 >= 15 ? FULL : -Math.log(1 - c4 / 15))); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
  }
  const h = 2 * SIDE, ox = Math.floor(x0 - h) - 1, oy = Math.floor(y0 - h) - 1, W = Math.ceil(x1 + h) - ox + 2, H = Math.ceil(y1 + h) - oy + 2, t = new Float32Array(W * H);
  for (let i = 0; i < at.length; i += 3) { const x = at[i]! - ox, y = at[i + 1]! - oy, a = Math.ceil(x - h - 0.5), b = Math.floor(x + h - 0.5), jb = Math.floor(y + h - 0.5); for (let j = Math.ceil(y - h - 0.5); j <= jb; j++) for (let k = a; k <= b; k++) t[j * W + k] = t[j * W + k]! + at[i + 2]!; }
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
