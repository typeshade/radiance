import { describe, expect, test } from 'bun:test';
import { Mesh, type Cluster, type Group } from '../../tools/b3/build.ts';
import { areaOf, stretchOf } from '../../tools/hero/pieces.ts';
import { prisms, skeletonLevels, tubeLevels } from '../../tools/hero/skeleton.ts';

const STEP = 0.0005, ERRS = [0.0002, 0.002, 0.008, 0.032, 0.064];
/** a bent tube along x from `at`, open at both ends */
function tube(M: Mesh, at: number[], len: number, r: number, rings: number, sides: number): number[] {
  const v = (i: number, k: number) => { const u = i / rings, a = k / sides * 2 * Math.PI, R = r * (1 - 0.6 * u); return M.vertex(M.pidOf(...([at[0]! + len * u, at[1]! + 0.1 * len * u * u + R * Math.cos(a), at[2]! + R * Math.sin(a)].map((x) => Math.round(x / STEP)) as [number, number, number])), 0x8080, 0, 0); };
  const T: number[] = []; for (let i = 0; i < rings; i++) for (let k = 0; k < sides; k++) { const [a, b, c, d] = [v(i, k), v(i + 1, k), v(i + 1, (k + 1) % sides), v(i, (k + 1) % sides)]; T.push(a, b, c, a, c, d); } return T;
}

describe('the levels of a tree\'s trunk and branches (tools/hero/skeleton.ts)', () => {
  test('each cut of the levels holds all of the skeleton, and the last one is a few prisms', async () => {
    const M = new Mesh([0, 0, 0], STEP), T = Int32Array.from([...tube(M, [1, 1, 1], 6, 0.12, 120, 24), ...[0, 1, 2, 3].flatMap((k) => tube(M, [1 + k, 1.3, 1], 1.5, 0.02, 30, 8))]), C: Cluster[] = [], G: Group[] = [];
    const tubes = await tubeLevels(M, T, ERRS, 0), area = areaOf(M, T); expect(tubes.pieces.length).toBe(5);
    for (const l of tubes.levels) { prisms(M, l, ERRS); for (let k = 0; k < l.length; k++) { expect(l[k]!.err).toBeLessThanOrEqual(ERRS[k]! * 1.15 + 1e-9); if (k) expect(l[k]!.tris.length).toBeLessThanOrEqual(l[k - 1]!.tris.length); } }
    const o = skeletonLevels(M, tubes, ERRS, 3, C, G, 60000);
    // every group's error is over its members', and its sphere holds what takes their place
    for (const [i, g] of G.entries()) {
      for (const c of g.members) { expect(C[c]!.ownErr).toBeLessThan(g.err); expect(C[c]!.memberOf).toBe(i); }
      for (const c of g.products) { expect(C[c]!.src).toBe(i); for (const v of C[c]!.tris) { const p = M.vpid[v]! * 3; expect(Math.hypot(M.pidP[p]! - g.sphere[0], M.pidP[p + 1]! - g.sphere[1], M.pidP[p + 2]! - g.sphere[2])).toBeLessThanOrEqual(g.sphere[3] + 1e-6); } }
    }
    // the trunk is cut by the boxes: its triangles on a border are in two of them, so a cut has the skeleton's area or more (this trunk is straight, its triangles become as long as a box)
    for (const e of [0, 0.002, 0.01, 0.05]) { const cut = C.filter((c) => c.ownErr <= e && c.parErr > e), a = cut.reduce((s, c) => s + areaOf(M, c.tris), 0) / area; expect(a).toBeGreaterThan(0.93); expect(a).toBeLessThan(1.5); }
    const root = o.roots.reduce((s, c) => s + C[c]!.tris.length / 3, 0); expect(root).toBeLessThan(120); expect(o.roots.length).toBeLessThan(4);
    for (const c of C) { expect(c.part).toBe(3); expect(c.tris.length / 3).toBeLessThanOrEqual(128); }
  }, 60000);
  test('a bound of the stretch keeps the picture even on the walls of the bark', async () => {
    // a tube with furrows 12 mm deep: the uv is that of the round tube, so the walls stretch it
    const M = new Mesh([0, 0, 0], STEP), n = 48, m = 60, v = (i: number, k: number) => { const a = k / n * 2 * Math.PI, r = 0.12 - (k % 6 === 0 ? 0.012 : 0) * (1 + Math.sin(i * 0.7)) / 2; return M.vertex(M.pidOf(...([1 + i * 0.01, 1 + r * Math.cos(a), 1 + r * Math.sin(a)].map((x) => Math.round(x / STEP)) as [number, number, number])), 0x8080, Math.round(i / m * 65535), Math.round(k / n * 65535)); };
    const T: number[] = []; for (let i = 0; i < m; i++) for (let k = 0; k < n; k++) { const [a, b, c, d] = [v(i, k), v(i + 1, k), v(i + 1, k + 1), v(i, k + 1)]; T.push(a, b, c, a, c, d); }
    const size = [0.6, 2 * Math.PI * 0.12] as const, errs = [0.004, 0.008], P = (x: number) => [0, 1, 2].map((a) => M.pidP[M.vpid[x]! * 3 + a]!);
    const worst = (t: ArrayLike<number>) => { let w = 0; for (let i = 0; i < t.length; i += 3) { const q = [t[i]!, t[i + 1]!, t[i + 2]!]; w = Math.max(w, stretchOf(q.map(P), q.map((x) => [M.vuv[x * 2]! / 65535 * size[0], M.vuv[x * 2 + 1]! / 65535 * size[1]] as const))); } return w; };
    const free = await tubeLevels(M, Int32Array.from(T), errs, 0), held = await tubeLevels(M, Int32Array.from(T), errs, 0, { size, most: 1.5 }), was = worst(T);
    expect(stretchOf([[0, 0, 0], [2, 0, 0], [0, 1, 0]], [[0, 0], [1, 0], [0, 1]])).toBeCloseTo(2, 6);
    expect(worst(held.levels[0]![0]!.tris)).toBeLessThanOrEqual(Math.max(was, 1.5) + 1e-9); expect(worst(held.levels[0]![0]!.tris)).toBeLessThan(worst(free.levels[0]![0]!.tris));
    expect(held.levels[0]![0]!.tris.length).toBeLessThan(T.length * 0.7);
  }, 60000);
});
