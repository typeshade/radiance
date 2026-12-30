// How plants thin out and grow with the distance (shaders/algorithm/thinning.shade.ts), run on the CPU, and the files of plants that a
// scene with it has (tools/keep_plants.ts writes them with encodePlants).
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';
import { decodePlants, encodePlants } from '../store/plants.ts';

const lib = shaderFns('algorithm/thinning'), T = { start: 28, most: 2.5, end: 600 };
const of = (f: string, ...a: number[]): number => lib['Thinning_' + f]!(T, ...a) as number;
const orders = Array.from({ length: 4000 }, (_, i) => (i + 0.5) / 4000), HIGH = 1;

test('nearer than the start every plant stands in its own size', () => {
  for (const d of [0, 1, 15, 28]) for (const o of [0, 0.3, 0.999999]) for (const up of [0, 0.2, 1]) expect(of('size', o, d, up)).toBeCloseTo(1, 9);
});
test('the plants that stand cover the ground as all of them would, until they grow no more', () => {
  for (const d of [28.5, 30, 34, 40, 60]) {
    expect(of('growth', d, HIGH)).toBeLessThan(T.most);
    expect(orders.reduce((s, o) => s + of('size', o, d, HIGH) ** 2, 0) / orders.length).toBeCloseTo(1, 2);
  }
});
test('their number on a piece of the picture stays the same', () => {
  const many = (d: number): number => orders.filter((o) => of('stands', o, d, 1) > 0).length * d * d;
  expect(many(200) / many(60)).toBeCloseTo(1, 1); expect(many(400) / many(60)).toBeCloseTo(1, 1);
});
test('no plant changes in one step: 1 % more distance changes no size by more than 8 % of the most', () => {
  for (const o of [0, 0.004, 0.05, 0.3, 0.7, 0.999]) for (let d = 5; d < 700; d *= 1.01) {
    expect(Math.abs(of('size', o, d * 1.01, HIGH) - of('size', o, d, HIGH))).toBeLessThan(0.08 * T.most);
  }
});
test('a plant is gone from the distance that `gone` says, and stands just before it. The last one goes at the end', () => {
  for (const o of [0.01, 0.1, 0.5, 0.99]) { const g = of('gone', o); expect(of('stands', o, g * 1.0001, 1)).toBe(0); expect(of('stands', o, g * 1.0001, 0)).toBe(0); expect(of('stands', o, g * 0.999, 1)).toBeGreaterThan(0); }
  expect(of('gone', 0)).toBe(T.end); expect(of('stands', 0, 599, 1)).toBeGreaterThan(0); expect(of('stands', 0, 600, 1)).toBe(0);
});
test('a flat view has fewer plants, and they do not grow', () => {
  expect(of('growth', 200, 0)).toBe(1); expect(of('growth', 200, 1)).toBe(T.most); expect(of('share', 56, 0)).toBeCloseTo(1 / 16, 9); expect(of('share', 56, 1)).toBeCloseTo(1 / 4, 9);
  for (const o of [0, 0.01, 0.1, 0.5]) for (const d of [30, 60, 200]) for (let up = 0; up < 0.6; up += 0.01) expect(of('stands', o, d, up + 0.01)).toBeGreaterThanOrEqual(of('stands', o, d, up) - 1e-9);
});
test('the order keeps to the plant\'s random number, and tells the plants of one number apart', () => {
  const order = (a: number, b: number): number => lib['orderOf']!(a, b) as number, l = Array.from({ length: 500 }, (_, i) => order(i * 7919, (5 << 25) >>> 0));
  expect(Math.min(...l)).toBeGreaterThanOrEqual(5 / 128); expect(Math.max(...l)).toBeLessThan(6 / 128); expect(new Set(l).size).toBe(500);
});
test('a file of plants comes back as it was', () => {
  let s = 7; const next = (n: number): number => Math.floor((s = s * 48271 % 2147483647) / 2147483647 * n);
  const words = Uint32Array.from(Array.from({ length: 900 }, () => [(next(16384) | (next(16384) << 14) | (next(16) << 28)) >>> 0, (next(5) | (next(256) << 10) | (next(128) << 18) | (next(128) << 25)) >>> 0]).flat());
  const pairs = (w: Uint32Array): string[] => Array.from({ length: w.length / 2 }, (_, i) => `${w[2 * i]} ${w[2 * i + 1]}`).sort(), back = decodePlants(encodePlants(words));
  expect(pairs(back.words)).toEqual(pairs(words)); expect(back.runs.reduce((a, r) => a + r[1], 0)).toBe(900);
  expect(() => encodePlants(words, 0, 4 ** 11)).toThrow('off the square');
});
