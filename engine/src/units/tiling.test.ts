// A picture that repeats, laid so that no repeat shows (shaders/algorithm/tiling.shade.ts), and the grid of triangles under it
// (shaders/math/triangles.shade.ts), run on the CPU.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

const grid = shaderFns('math/triangles'), tiling = shaderFns('algorithm/tiling');
// a picture of one repeat a unit, bright in one corner and with fine waves, plain and laid
const trial = shaderFns('algorithm/tiling.trial', `"use typeshade";
import { Tiling } from "./tiling.shade.ts";
export function picture(uv: vec2): f32 {
  const t = uv * 6.28318531;
  return 0.5 + 0.12 * cos(t.x) + 0.1 * cos(t.y - 1.) + 0.08 * cos(2. * t.x + t.y) + 0.06 * sin(7. * t.x - 5. * t.y);
}
/** the picture at a place, and how many patches show there */
export function laid(p: vec2, seed: u32): vec2 {
  let sum = 0.;
  let whole = 0.;
  let count = 0.;
  Tiling.at(p, seed).each((patch) => {
    const color = picture(patch.uv);
    const share = patch.share * Tiling.standsOut(vec3(color), vec3(0.5));
    sum += color * share;
    whole += share;
    count += 1.;
  });
  return vec2(sum / whole, count);
}
export function mixed(p: vec2): bool { return Tiling.at(p, 1).mixed(); }`);
type V2 = [number, number];
type Triangle = { w: number[]; v0: number[]; v1: number[]; v2: number[] };
type Patch = { uv: V2; turn: V2; share: number };
const at = (p: V2): Triangle => grid['Triangle_at']!(p) as Triangle;
const place = (v: number[]): number[] => Array.from(grid['Triangle_place']!(v) as number[]);
const round = (v: V2, p: V2, seed: number): Patch => tiling['Patch_round']!(v, p, seed, 1) as Patch;
const pair = (f: string, p: Patch, d: V2): V2 => Array.from(tiling['Patch_' + f]!(p, d) as number[]) as V2;
const laid = (p: V2, seed = 1): V2 => trial['laid']!(p, seed) as V2;
let state = 7;
const part = (): number => (state = state * 48271 % 2147483647) / 2147483647;
const some = (wide: number): V2 => [(part() - 0.5) * wide, (part() - 0.5) * wide];
const near = (a: readonly number[], b: readonly number[], by = 1e-9): void => { expect(a.length).toBe(b.length); a.forEach((x, i) => expect(Math.abs(x - b[i]!)).toBeLessThanOrEqual(by)); };

test('a place is the mean of the three corners of its triangle by their shares, and all triangles have one shape', () => {
  for (let i = 0; i < 2000; i++) {
    const p = some(60), t = at(p), c = [t.v0, t.v1, t.v2], q = c.map(place);
    near([t.w[0]! + t.w[1]! + t.w[2]!], [1]);
    near([0, 1].map((k) => q[0]![k]! * t.w[0]! + q[1]![k]! * t.w[1]! + q[2]![k]! * t.w[2]!), p, 1e-6);
    near([[0, 1], [1, 2], [2, 0]].map(([a, b]) => Math.hypot(q[a!]![0]! - q[b!]![0]!, q[a!]![1]! - q[b!]![1]!)).sort(), [0.866, 1.065, 1.118], 1e-3);
    c.forEach((v, k) => near(Array.from(grid['Triangle_corner']!(t, k) as number[]), v));
  }
});
test('a step on the plane is the turned step in the picture, and `back` undoes it', () => {
  for (let i = 0; i < 500; i++) {
    const p = some(80), d = some(1), v: V2 = [Math.floor(part() * 90) - 45, Math.floor(part() * 90) - 45], a = round(v, p, i), b = round(v, [p[0] + d[0], p[1] + d[1]], i), step = pair('onto', a, d);
    near([b.uv[0] - a.uv[0], b.uv[1] - a.uv[1]], step, 1e-9); near([Math.hypot(...step)], [Math.hypot(...d)]); near(pair('back', a, step), d);
  }
});
test('a slope of the picture is turned back to the slope that the plane has', () => {
  const high = (u: V2): number => 0.3 * Math.sin(u[0] * 5) + 0.2 * Math.cos(u[1] * 7 + u[0]), h = 1e-5;
  const slope = (f: (p: V2) => number, p: V2): V2 => [(f([p[0] + h, p[1]]) - f([p[0] - h, p[1]])) / (2 * h), (f([p[0], p[1] + h]) - f([p[0], p[1] - h])) / (2 * h)];
  for (let i = 0; i < 300; i++) { const p = some(6), a = round([1, -2], p, i); near(pair('back', a, slope(high, a.uv)), slope((q) => high(round([1, -2], q, i).uv), p), 1e-6); }
});
test('the patches of two corners and of two seeds are not the same piece, and they are turned to all sides', () => {
  const uvs = new Set<string>(), quarter = [0, 0, 0, 0], N = 4000;
  for (let i = 0; i < N; i++) { const v: V2 = [i % 80 - 40, Math.floor(i / 80) - 25], a = round(v, place(v).map((x) => x * 0.5) as V2, 3); uvs.add(a.uv.map((x) => x.toFixed(6)).join()); quarter[(a.turn[0] < 0 ? 1 : 0) + (a.turn[1] < 0 ? 2 : 0)]!++; }
  expect(uvs.size).toBeGreaterThan(N - 3); for (const n of quarter) expect(Math.abs(n / N - 0.25)).toBeLessThan(0.04);
  expect(round([2, 3], [1, 1], 0).uv).not.toEqual(round([2, 3], [1, 1], 1).uv);
});
test('most places read the picture once: 1.26 reads on the mean, and never none', () => {
  let reads = 0; const N = 20000, count = [0, 0, 0, 0];
  for (let i = 0; i < N; i++) { const p = some(100), n = laid(p)[1]; reads += n / N; count[n]!++; expect(trial['mixed']!(p) as unknown as boolean).toBe(n > 1); }
  expect(count[0]).toBe(0); expect(Math.abs(reads - 1.26)).toBeLessThan(0.02); expect(count[1]! / N).toBeGreaterThan(0.74); expect(count[3]! / N).toBeLessThan(0.02);
});
test('no seam: the picture has no step from one place to the next', () => {
  // (a tenth of the way changes the picture by a tenth: a step would stay as high as it is)
  const most = (by: number, n: number): number => { let worst = 0; for (let k = 0; k < 6; k++) { const p = some(40), a = part() * 6.28, d: V2 = [Math.cos(a) * by, Math.sin(a) * by]; let was = laid(p)[0]; for (let i = 1; i < n; i++) { const v = laid([p[0] + d[0] * i, p[1] + d[1] * i])[0]; worst = Math.max(worst, Math.abs(v - was)); was = v; } } return worst; };
  expect(most(1e-4, 8000)).toBeLessThan(0.008); expect(most(1e-5, 40000)).toBeLessThan(0.0008);
});
test('the repeat is gone, and the mean and the contrast of the picture stay', () => {
  // the likeness of each place to the one a whole number of repeats away: 1 for a picture that repeats
  const N = 12000, of = (f: (p: V2) => number, step: V2) => { let a = 0, b = 0, aa = 0, bb = 0, ab = 0; for (let i = 0; i < N; i++) { const p = some(60), x = f(p), y = f([p[0] + step[0], p[1] + step[1]]); a += x / N; b += y / N; aa += x * x / N; bb += y * y / N; ab += x * y / N; } return { mean: a, spread: Math.sqrt(aa - a * a), like: (ab - a * b) / Math.sqrt((aa - a * a) * (bb - b * b)) }; };
  const plain = (p: V2) => trial['picture']!(p) as unknown as number, one = of(plain, [1, 0]);
  expect(one.like).toBeGreaterThan(0.9999);
  for (const step of [[1, 0], [0, 1], [1, 1], [2, 0], [0, 3]] as V2[]) {
    const l = of((p) => laid(p)[0], step);
    expect(Math.abs(l.like)).toBeLessThan(0.05); expect(Math.abs(l.mean - one.mean)).toBeLessThan(0.01); expect(l.spread / one.spread).toBeGreaterThan(0.95); expect(l.spread / one.spread).toBeLessThan(1.1);
  }
});
test('calm: a small pixel reads as it is, one longer than a patch reads half as wide again', () => {
  const calm = (a: V2, b: V2) => tiling['Tiling_calm']!(a, b) as unknown as number;
  near([calm([0, 0], [0, 0]), calm([0.5, 0], [0, 0.01]), calm([0, 0.01], [9, 9])], [1, 1.5, 1.5]); expect(calm([0.001, 0], [0, 0.001])).toBeLessThan(1.002);
});
