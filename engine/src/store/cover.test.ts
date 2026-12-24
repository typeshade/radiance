import { describe, expect, test } from 'bun:test';
import { Mesh } from '../../tools/b3/build.ts';
import { rng } from '../../tools/b3/lib.ts';
import { Samples, voxelize } from '../../tools/b3/voxel.ts';
import { DOME, facing, fitDirections, fitLevel, gainCode, gainOf, trueCover, voxelCover } from '../../tools/hero/cover.ts';

const STEP = 0.0005, LO = [-8, -8, -8];
/** n square leaves of side a, each flat and turned at random (or near level: `flat`) in a ball of radius r, as triangles and as samples of their area */
function leaves(n: number, a: number, r: number, flat = false) {
  const R = rng(3), tri: number[] = [], S = new Samples(), tilt = (v: number[]) => { const w = [v[0]! * 0.4, 1, v[2]! * 0.4], l = Math.hypot(...w); return w.map((x) => x / l); };
  for (let i = 0; i < n; i++) {
    const unit = () => { for (;;) { const v = [R() * 2 - 1, R() * 2 - 1, R() * 2 - 1], l = Math.hypot(...v); if (l > 0.05 && l < 1) return v.map((x) => x / l); } };
    const c = unit().map((x) => x * r * Math.cbrt(R())), n0 = flat ? tilt(unit()) : unit(), k = unit(), d = k[0]! * n0[0]! + k[1]! * n0[1]! + k[2]! * n0[2]!, e = k.map((x, j) => x - d * n0[j]!), l = Math.hypot(...e), u = e.map((x) => x / l), v = [n0[1]! * u[2]! - n0[2]! * u[1]!, n0[2]! * u[0]! - n0[0]! * u[2]!, n0[0]! * u[1]! - n0[1]! * u[0]!];
    const at = (s: number, t: number) => [0, 1, 2].map((j) => c[j]! + (s - 0.5) * a * u[j]! + (t - 0.5) * a * v[j]!);
    tri.push(...at(0, 0), ...at(1, 0), ...at(1, 1), ...at(0, 0), ...at(1, 1), ...at(0, 1));
    for (let q = 0; q < 400; q++) S.push(at(R(), R()), a * a / 400, [90, 110, 40, 255], n0);
  }
  return { tri: Float32Array.from(tri), S };
}

describe('the fitted coverage of a crown\'s voxels (tools/hero/cover.ts)', () => {
  test('the area of a square in each direction', () => {
    const sq = Float32Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0]);
    expect(trueCover(sq, 0.01, [[0, 0]])[0]).toBeCloseTo(1, 1); expect(trueCover(sq, 0.01, [[60, 0]])[0]).toBeCloseTo(0.5, 1); expect(trueCover(sq, 0.01, [[90, 0]])[0]).toBeLessThan(0.02);
  });
  test('broad leaves lose cover as scattered area, and the fit gives it back at two voxel sizes', () => {
    const { tri, S } = leaves(120, 0.2, 0.8), M = new Mesh(LO, STEP), truth = trueCover(tri, 0.01), idx = Int32Array.from({ length: S.n }, (_, i) => i);
    for (const s of [7, 8]) {
      const vox = voxelize(S, idx, s, M, false, 6).map((v) => v.vox), f = fitLevel(vox, LO, STEP, truth);
      expect(f.before).toBeLessThan(0.93); expect(Math.abs(f.after - 1)).toBeLessThan(0.02); expect(f.gain).toBeGreaterThan(1.1);
      const now = voxelCover(vox, LO, STEP).reduce((a, b) => a + b, 0) / truth.reduce((a, b) => a + b, 0); expect(now).toBeCloseTo(f.after, 6);
    }
  });
  test('near level leaves: one factor misses the view from the side, a factor for each axis meets every elevation', () => {
    const { tri, S } = leaves(120, 0.2, 0.8, true), M = new Mesh(LO, STEP), idx = Int32Array.from({ length: S.n }, (_, i) => i), truth = trueCover(tri, 0.01, DOME), facing = [0.25, 2, 0.25];
    const vox = voxelize(S, idx, 7, M, false, 6).map((v) => v.vox), by = (g: number) => voxelCover(vox, LO, STEP, g, DOME).map((x, i) => x / truth[i]!), f = fitDirections(vox, vox.map(() => facing), LO, STEP, truth);
    // the mean of each elevation: unfitted 1.21, 0.98, 0.71 and 0.63 of the true cover, so no single factor meets them all
    const rows = (y: number[]) => [0, 1, 2, 3].map((e) => y.slice(e * 3, e * 3 + 3).reduce((a, b) => a + b, 0) / 3), one = rows(by(1)); expect(one[0]! / one[3]!).toBeGreaterThan(1.7);
    for (const x of rows(f.by)) expect(Math.abs(x - 1)).toBeLessThan(0.1);
    for (const c of f.codes) { expect(c[1]!).toBeGreaterThan(c[0]!); for (const x of c) { expect(x).toBeGreaterThan(0); expect(x).toBeLessThan(256); } }
  });
  test('a factor as eight bits: 1 is 128, within 1.1 % of the factor, never 0', () => {
    expect(gainCode(1)).toBe(128); expect(gainCode(0)).toBe(1); for (const g of [0.1, 0.33, 0.7, 1.3, 2.9, 7]) expect(Math.abs(gainOf(gainCode(g)) / g - 1)).toBeLessThan(0.011);
  });
  test('between the axes the factor follows the mean of |n . v| of leaves turned about the vertical', () => {
    const D = Math.PI / 180, of = (tilt: number, el: number) => { let s = 0; for (let i = 0; i < 40; i++) for (let j = 0; j < 60; j++) { const a = tilt * (i + 0.5) / 40 * D, p = (j + 0.5) * 3 * D; s += Math.abs(Math.cos(a) * Math.sin(el * D) + Math.sin(a) * Math.cos(p) * Math.cos(el * D)); } return 2 * s / 2400; };
    for (const tilt of [25, 50, 70]) { const h = of(tilt, 0), g = [h, of(tilt, 90), h]; for (const el of [8, 20, 40, 60]) expect(Math.abs(facing(g, [Math.cos(el * D), Math.sin(el * D), 0]) / of(tilt, el) - 1)).toBeLessThan(0.045); }
    expect(facing([1, 1, 1], [0.6, 0.64, 0.48])).toBeCloseTo(1, 6);
  });
});
