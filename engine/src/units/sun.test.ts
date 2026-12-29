// The soft shadow (shaders/lib-sun.shade.ts and shaders/math/penumbra.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

const soft = shaderFns('math/penumbra'), sun = shaderFns('lib-sun');
type Row = { at: number[]; w: number[] };
const rowOf = (x: number, r: number): Row => soft['SoftPair_around']!(x, r) as Row;
/** the weight of each texel in the reads of a filtered texture */
const texels = ({ at, w }: Row): Map<number, number> => {
  const out = new Map<number, number>(); const add = (i: number, v: number): void => { if (v > 1e-12) out.set(i, (out.get(i) ?? 0) + v); };
  for (let k = 0; k < 2; k++) { const i = Math.floor(at[k]! - 0.5), f = at[k]! - 0.5 - i; add(i, w[k]! * (1 - f)); add(i + 1, w[k]! * f); }
  return out;
};

test('a row of the soft filter gives each texel the weight 1 - (d / radius)^2, and all of them 1', () => {
  for (const r of [0.75, 1, 1.3, 1.75, 2]) for (let x = 40; x < 43; x += 0.037) {
    const want = new Map(Array.from({ length: 14 }, (_, k) => 34 + k).map((i) => [i, Math.max(1 - ((i + 0.5 - x) / r) ** 2, 0)] as const)), sum = [...want.values()].reduce((a, b) => a + b, 0), got = texels(rowOf(x, r));
    expect([...got.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    for (const [i, w] of want) expect(Math.abs((got.get(i) ?? 0) - w / sum)).toBeLessThan(1e-4);
  }
});
test('no weight jumps where the place or the radius changes by a little', () => {
  let last = texels(rowOf(40, 2));
  for (let x = 40; x < 42; x += 0.002) { const now = texels(rowOf(x, 2)); for (let i = 34; i < 48; i++) expect(Math.abs((now.get(i) ?? 0) - (last.get(i) ?? 0))).toBeLessThan(0.003); last = now; }
  last = texels(rowOf(40.3, 1));
  for (let r = 1; r <= 2; r += 0.002) { const now = texels(rowOf(40.3, r)); for (let i = 34; i < 48; i++) expect(Math.abs((now.get(i) ?? 0) - (last.get(i) ?? 0))).toBeLessThan(0.003); last = now; }
});
test('nearPart: narrow, the far map takes over at the split, as it did. Soft, little by little over the last tenth before it', () => {
  const part = (away: number, on: boolean): number => sun['nearPart']!(away, 30, on) as number;
  expect([0, 29.9, 30, 30.01, 60].map((a) => part(a, false))).toEqual([1, 1, 1, 0, 0]);
  expect([0, 27, 30, 60].map((a) => part(a, true))).toEqual([1, 1, 0, 0]); expect(part(28.5, true)).toBeCloseTo(0.5, 6);
  for (let a = 26; a < 31; a += 0.02) expect(Math.abs(part(a, true) - part(a + 0.02, true))).toBeLessThan(0.011);
});
test('a voxel takes the same whole number of texels wherever it is, round its middle, and in the mean its true width', () => {
  const texelsOf = (x: number, width: number, r: number): number[] => soft['evenTexels']!([x, 7], width, [r, 0.5]) as number[];
  for (const width of [0.3, 1, 1.22, 2.7]) {
    let mean = 0;
    for (let k = 0; k < 100; k++) {
      const r = (k + 0.5) / 100, n = texelsOf(5, width, r)[2]! - texelsOf(5, width, r)[0]!; mean += n / 100; expect(Math.abs(n - width)).toBeLessThan(1);
      for (let x = 5; x < 7; x += 0.037) { const [a, , b] = texelsOf(x, width, r) as [number, number, number]; expect(b - a).toBe(n); expect(Math.abs((a + b) / 2 - x)).toBeLessThanOrEqual(0.5 + 1e-6); }
    }
    expect(mean).toBeCloseTo(width, 1);
  }
});
