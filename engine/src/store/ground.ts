// How near the plants of a model may be, from the cells of the map they stand in (port of
// out/lane_mob/src/app/store.js: groundCells, nearestBound). See that file for the derivation.
import type { ModelParams, Scene } from './types.ts';

export const GROUND_MARGIN = 0.6;

/** The ground of each cell of an og x og grid: lowest, highest (widened by GROUND_MARGIN), sine and cosine of the steepest slope. */
export function groundCells(heights: Uint16Array, scene: Scene, og: number): Float64Array {
  const n = scene.height.n, lo = scene.height.min, k = (scene.height.max - lo) / 65535, step = scene.size / (n - 1), out = new Float64Array(og * og * 4);
  const at = (i: number, j: number) => heights[i + n * j]! * k + lo;
  const range = (c: number): [number, number] => [Math.max(Math.floor(c / og * (n - 1)) - 1, 0), Math.min(Math.ceil((c + 1) / og * (n - 1)) + 1, n - 1)];
  for (let cj = 0; cj < og; cj++) for (let ci = 0; ci < og; ci++) {
    const [i0, i1] = range(ci), [j0, j1] = range(cj); let a = Infinity, b = -Infinity, gx = 0, gz = 0;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const h = at(i, j); a = Math.min(a, h); b = Math.max(b, h);
      if (i < i1) gx = Math.max(gx, Math.abs(at(i + 1, j) - h) / step);
      if (j < j1) gz = Math.max(gz, Math.abs(at(i, j + 1) - h) / step);
    }
    const t = 1.25 * Math.hypot(gx, gz) + 0.05, o = 4 * (ci + og * cj);
    out[o] = a - GROUND_MARGIN; out[o + 1] = b + GROUND_MARGIN; out[o + 2] = t / Math.hypot(1, t); out[o + 3] = 1 / Math.hypot(1, t);
  }
  return out;
}

/** A distance no plant of a model is nearer than to the eye, as the culling kernel measures it. */
export function nearestBound(cyl: readonly number[], P: ModelParams, cells: readonly number[], ground: Float64Array, og: number, size: number, eye: readonly number[]): number {
  const R = cyl[0]!, y0 = cyl[1]!, y1 = cyl[2]!, Y = Math.max(Math.abs(y0), Math.abs(y1)), cs = size / og, ex = eye[0]! / cs + og / 2, ez = eye[2]! / cs + og / 2; let best = Infinity;
  for (const c of cells) {
    const i = c % og, j = (c - i) / og, dx = Math.max(i - ex, ex - i - 1, 0) * cs, dz = Math.max(j - ez, ez - j - 1, 0) * cs, o = 4 * c;
    const sa = ground[o + 2]!, ca = ground[o + 3]!, tl = P.lean * sa / Math.max(1 - P.lean + P.lean * ca, 1e-6), sl = tl / Math.hypot(1, tl), cl = 1 / Math.hypot(1, tl);
    const across = Math.max(Math.hypot(dx, dz) - P.smax * (R + Y * sl), 0);
    const down = Math.min(P.smin * (y0 * cl - R * sl - P.sink), P.smax * (y0 * cl - R * sl - P.sink)), up = Math.max(P.smin * (y1 * cl + R * sl - P.sink), P.smax * (y1 * cl + R * sl - P.sink));
    const along = Math.max(ground[o]! + down - eye[1]!, eye[1]! - ground[o + 1]! - up, 0), d = Math.hypot(across, along);
    if (d < best) best = d;
  }
  return best;
}
