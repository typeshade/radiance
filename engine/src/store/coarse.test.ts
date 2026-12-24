import { describe, expect, test } from 'bun:test';
import { Mesh, type Cluster, type Group } from '../../tools/b3/build.ts';
import { SPHERE, coarseLeaf, coarseTube, leafFrame, sameCover, soup, tubeLine } from '../../tools/hero/coarse.ts';
import { trueCover } from '../../tools/hero/cover.ts';
import { distance, pieceLevels } from '../../tools/hero/pieces.ts';

const STEP = 0.0005, mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
/** a leaf blade 0.12 m long and 0.07 m wide, pointed at both ends, folded along its middle rib and curled along it */
function blade(M: Mesh, x: number, n = 12): number[] {
  const T: number[] = [], at = (i: number, j: number) => {
    const u = i / n, v = j / 4 - 1, w = 0.035 * Math.sin(Math.PI * Math.min(1, u * 0.96 + 0.02)), p = [x + 0.12 * u, 0.5 + v * w, 0.5 + 0.012 * Math.sin(Math.PI * u) + 0.3 * Math.abs(v) * w];
    return M.vertex(M.pidOf(Math.round(p[0]! / STEP), Math.round(p[1]! / STEP), Math.round(p[2]! / STEP)), 0x8080, Math.round(u * 65535), Math.round((v + 1) / 2 * 65535));
  };
  for (let i = 0; i < n; i++) for (let j = 0; j < 8; j++) { const q = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)]; for (const t of [[q[0]!, q[1]!, q[2]!], [q[0]!, q[2]!, q[3]!]]) if (new Set(t.map((v) => M.vpid[v]!)).size === 3) T.push(...t); }
  return T;
}
/** a bent tube of ten sides, open at its base */
function twig(M: Mesh, n = 20): number[] {
  const at = (i: number, k: number) => { const u = i / n, r = 0.012 * (1 - 0.6 * u), a = k / 10 * 2 * Math.PI; return M.vertex(M.pidOf(Math.round((0.1 + 0.5 * u) / STEP), Math.round((0.5 + 0.06 * u * u + r * Math.cos(a)) / STEP), Math.round((0.5 + r * Math.sin(a)) / STEP)), 0x8080, 0, 0); };
  const T: number[] = []; for (let i = 0; i < n; i++) for (let k = 0; k < 10; k++) { const [a, b, c, d] = [at(i, k), at(i + 1, k), at(i + 1, (k + 1) % 10), at(i, (k + 1) % 10)]; T.push(a!, b!, c!, a!, c!, d!); } return T;
}

describe('the coarsest levels of a loose piece (tools/hero/coarse.ts)', () => {
  test('a leaf as four triangles, two and one keeps its mean cover, and the error is the distance both ways', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from(blade(M, 0.1)), f = leafFrame(M, T)!, goal = mean(trueCover(soup(M, T), 0.002, SPHERE)); let last = 0;
    expect(f.L).toBeGreaterThan(f.W);
    for (const n of [4, 2, 1] as const) {
      const s = coarseLeaf(M, f, n, (x) => distance(M, T, x))!; expect(s.tris.length / 3).toBe(n);
      expect(Math.abs(mean(trueCover(soup(M, s.tris), 0.002, SPHERE)) / goal - 1)).toBeLessThan(0.03);
      expect(s.err).toBeCloseTo(distance(M, T, s.tris), 9); expect(s.err).toBeGreaterThan(last); last = s.err;
    }
    expect(last).toBeLessThan(0.04);
  });
  test('a level that lost cover is moved out from its middle until it has the leaf\'s cover again', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from(blade(M, 0.1)), f = leafFrame(M, T)!, thin = Int32Array.from(blade(M, 0.1, 3)), goal = mean(f.cover), of = (t: Int32Array) => mean(trueCover(soup(M, t), f.px, SPHERE)) / goal;
    const o = sameCover(M, f, thin)!; expect(Math.abs(of(o) - 1)).toBeLessThan(0.01); expect(o.length).toBe(thin.length);
  });
  test('a tube becomes a prism of three sides with the area of the tube', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from(twig(M)), t = tubeLine(M, T)!, s = coarseTube(M, t, 0.016, (x) => distance(M, T, x))!;
    expect(s.tris.length / 3).toBeLessThan(20); expect(s.err).toBeLessThan(0.024);
    expect(Math.abs(mean(trueCover(soup(M, s.tris), 0.001, SPHERE)) / mean(trueCover(soup(M, T), 0.001, SPHERE)) - 1)).toBeLessThan(0.08);
  });
  test('a tube as one open sheet has half the area and the same mean cover', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from(twig(M)), t = tubeLine(M, T)!, s = coarseTube(M, t, 0.032, (x) => distance(M, T, x), true)!;
    expect(s.tris.length / 3).toBeLessThan(5); expect(Math.abs(mean(trueCover(soup(M, s.tris), 0.001, SPHERE)) / mean(trueCover(soup(M, T), 0.001, SPHERE)) - 1)).toBeLessThan(0.12);
  });
  test('the levels of three leaves end at one or two triangles a leaf with the option, far above it without', () => {
    const roots = (coarse: boolean) => {
      const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from([0, 1, 2].flatMap((k) => blade(M, 0.1 + 0.2 * k))), C: Cluster[] = [], G: Group[] = [];
      const o = pieceLevels(M, T, 7, C, G, { errs: [0.001, 0.004, 0.016, 0.032], floor: 0, double: true, groupTris: 600, groupBytes: 60000, ...(coarse ? { coarse } : {}) });
      for (const g of G) for (const c of g.members) expect(C[c]!.ownErr).toBeLessThan(g.err);
      return o.blocks.flatMap((b) => b.clusters).reduce((s, c) => s + C[c]!.tris.length / 3, 0);
    };
    expect(roots(true)).toBeLessThanOrEqual(6); expect(roots(false)).toBeGreaterThan(roots(true) * 2);
  }, 60000);
});
