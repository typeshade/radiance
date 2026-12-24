import { describe, expect, test } from 'bun:test';
import { Mesh, type Cluster, type Group } from '../../tools/b3/build.ts';
import { areaOf, distance, pieceLevels, piecesOf, simplifyPiece, withoutTwins } from '../../tools/hero/pieces.ts';

const STEP = 0.0005;
/** a curled leaf of n x n squares, side 0.2 m with a notched outline, its corner at x; `skew` turns it over */
function leaf(M: Mesh, n: number, x: number, skew = false): number[] {
  const T: number[] = [], at = (i: number, j: number) => {
    const u = i / n, v = j / n, notch = j === n ? 0.02 * (i % 4 < 2 ? 1 : 0) : 0, y = 0.2 * v - notch, z = 0.5 + 0.03 * Math.sin(Math.PI * u) * Math.sin(Math.PI * v);
    return M.vertex(M.pidOf(Math.round((x + 0.2 * u) / STEP), Math.round((0.5 + y) / STEP), Math.round(z / STEP)), 0x8080, Math.round(u * 65535), Math.round(v * 65535));
  };
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1); T.push(...(skew ? [a, c, b, a, d, c] : [a, b, c, a, c, d])); }
  return T;
}

describe('triangle levels of loose pieces (tools/hero/pieces.ts)', () => {
  test('a leaf goes down in triangles, each level within its error, its area within the bound', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from(leaf(M, 16, 0.1)), errs = [0.001, 0.004, 0.016], L = simplifyPiece(M, T, errs), a0 = areaOf(M, T);
    L.forEach((l, i) => {
      expect(distance(M, T, l.tris)).toBeCloseTo(l.err, 9); expect(l.err).toBeLessThanOrEqual(errs[i]! * 1.5);
      expect(Math.abs(areaOf(M, l.tris) / a0 - 1)).toBeLessThan(0.05);
      if (i) expect(l.tris.length).toBeLessThan(L[i - 1]!.tris.length * 0.7);
    });
    expect(L[2]!.tris.length / 3).toBeLessThan(20);
  });
  test('pieces are the surfaces; a leaf that lies in another one is dropped, either way round', () => {
    const M = new Mesh([0, 0, 0], STEP), a = leaf(M, 4, 0.1), T = Int32Array.from([...a, ...leaf(M, 4, 0.6), ...leaf(M, 4, 0.1, true)]);
    const U = withoutTwins(M, T); expect(U.length).toBe(a.length * 2);
    expect(piecesOf(M, U).map((p) => p.length)).toEqual([a.length, a.length]);
  });
  test('the levels form groups of whole pieces: every group replaces all of its pieces, errors rise', () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from([0, 1, 2, 3, 4, 5].flatMap((k) => leaf(M, 12, 0.1 + 0.25 * k))), C: Cluster[] = [], G: Group[] = [];
    const o = pieceLevels(M, T, 7, C, G, { errs: [0.002, 0.008], floor: 0, double: true, groupTris: 600, groupBytes: 60000 });
    expect(o.pieces.length).toBe(6); expect(G.length).toBeGreaterThan(2);
    for (const g of G) {
      for (const c of g.members) { expect(C[c]!.ownErr).toBeLessThan(g.err); expect(C[c]!.parErr).toBe(g.err); expect(C[c]!.par).toBe(g.sphere); }
      for (const c of g.products) { expect(C[c]!.ownErr).toBe(g.err); expect(C[c]!.own).toBe(g.sphere); }
      // no edge of the group's triangles is one of another group's: the surfaces are whole
      const pts = (ids: number[]) => new Set(ids.flatMap((c) => Array.from(C[c]!.tris, (v) => M.vpid[v]!))), own = pts(g.members);
      for (const h of G) if (h !== g && h.level === g.level) for (const p of pts(h.members)) expect(own.has(p)).toBe(false);
    }
    // the finest level is the source, the last one is what is left without a parent
    expect(C.filter((c) => c.level === 0).reduce((s, c) => s + c.tris.length, 0)).toBe(T.length);
    expect(C.every((c) => c.part === 7 && c.tris.length <= 128 * 3)).toBe(true);
    expect(o.blocks.flatMap((b) => b.clusters).every((c) => C[c]!.memberOf === -1)).toBe(true);
  });
});
