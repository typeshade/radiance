import { describe, expect, test } from 'bun:test';
import { Mesh } from '../../tools/b3/build.ts';
import { rng } from '../../tools/b3/lib.ts';
import { Samples, voxelize } from '../../tools/b3/voxel.ts';
import { fitLevel, trueCover, voxelCover } from '../../tools/hero/cover.ts';

const STEP = 0.0005, LO = [-8, -8, -8];
/** n square leaves of side a, each flat and turned at random in a ball of radius r, as triangles and as samples of their area */
function leaves(n: number, a: number, r: number) {
  const R = rng(3), tri: number[] = [], S = new Samples();
  for (let i = 0; i < n; i++) {
    const unit = () => { for (;;) { const v = [R() * 2 - 1, R() * 2 - 1, R() * 2 - 1], l = Math.hypot(...v); if (l > 0.05 && l < 1) return v.map((x) => x / l); } };
    const c = unit().map((x) => x * r * Math.cbrt(R())), n0 = unit(), k = unit(), d = k[0]! * n0[0]! + k[1]! * n0[1]! + k[2]! * n0[2]!, e = k.map((x, j) => x - d * n0[j]!), l = Math.hypot(...e), u = e.map((x) => x / l), v = [n0[1]! * u[2]! - n0[2]! * u[1]!, n0[2]! * u[0]! - n0[0]! * u[2]!, n0[0]! * u[1]! - n0[1]! * u[0]!];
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
});
