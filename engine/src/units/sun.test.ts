// The soft shadow (shaders/lib-sun.shade.ts and shaders/math/penumbra.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

const soft = shaderFns('math/penumbra'), sun = shaderFns('lib-sun');
type Row = { at: number[]; w: number[] };
const rowOf = (x: number, r: number): Row => soft['SoftRow_around']!(x, r) as Row;
/** the weight of each texel in the reads of a filtered texture */
const texels = ({ at, w }: Row): Map<number, number> => {
  const out = new Map<number, number>(); const add = (i: number, v: number): void => { if (v > 1e-12) out.set(i, (out.get(i) ?? 0) + v); };
  for (let k = 0; k < 4; k++) { const i = Math.floor(at[k]! - 0.5), f = at[k]! - 0.5 - i; add(i, w[k]! * (1 - f)); add(i + 1, w[k]! * f); }
  return out;
};

test('a row of the soft filter gives each texel the weight 1 - (d / radius)^2, and all of them 1', () => {
  for (const r of [0.75, 1, 1.75, 2.6, 3.5]) for (let x = 40; x < 43; x += 0.037) {
    const want = new Map(Array.from({ length: 14 }, (_, k) => 34 + k).map((i) => [i, Math.max(1 - ((i + 0.5 - x) / r) ** 2, 0)] as const)), sum = [...want.values()].reduce((a, b) => a + b, 0), got = texels(rowOf(x, r));
    expect([...got.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    for (const [i, w] of want) expect(Math.abs((got.get(i) ?? 0) - w / sum)).toBeLessThan(1e-4);
  }
});
test('no weight jumps where the place or the radius changes by a little', () => {
  let last = texels(rowOf(40, 3.5));
  for (let x = 40; x < 42; x += 0.002) { const now = texels(rowOf(x, 3.5)); for (let i = 34; i < 48; i++) expect(Math.abs((now.get(i) ?? 0) - (last.get(i) ?? 0))).toBeLessThan(0.002); last = now; }
  last = texels(rowOf(40.3, 1.75));
  for (let r = 1.75; r <= 3.5; r += 0.002) { const now = texels(rowOf(40.3, r)); for (let i = 34; i < 48; i++) expect(Math.abs((now.get(i) ?? 0) - (last.get(i) ?? 0))).toBeLessThan(0.002); last = now; }
});
test('spread4: 16 numbers, evenly between 0 and 1, and each quarter of the square has the same mean to an eighth', () => {
  const at = (x: number, y: number): number => soft['spread4']!(x, y) as number, all = Array.from({ length: 16 }, (_, k) => at(k & 3, k >> 2));
  expect([...all].sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, k) => (k + 0.5) / 16));
  for (const [x, y] of [[0, 0], [2, 0], [0, 2], [2, 2]] as const) expect(Math.abs((at(x, y) + at(x + 1, y) + at(x, y + 1) + at(x + 1, y + 1)) / 4 - 0.5)).toBeLessThanOrEqual(0.125);
});
test('nearPart: narrow, the far map takes over at the split, as it did. Soft, little by little over the last tenth before it', () => {
  const part = (away: number, on: boolean): number => sun['nearPart']!(away, 30, on) as number;
  expect([0, 29.9, 30, 30.01, 60].map((a) => part(a, false))).toEqual([1, 1, 1, 0, 0]);
  expect([0, 27, 30, 60].map((a) => part(a, true))).toEqual([1, 1, 0, 0]); expect(part(28.5, true)).toBeCloseTo(0.5, 6);
  for (let a = 26; a < 31; a += 0.02) expect(Math.abs(part(a, true) - part(a + 0.02, true))).toBeLessThan(0.011);
});
