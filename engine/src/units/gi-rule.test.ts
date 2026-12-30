// The light by rule that stands beside the volumes of the indirect light (docs/gi.md, The light by rule), run on the CPU from the shaders' own code.
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

const L = shaderFns('lib-common'), G = shaderFns('lib-gi'), SUN = [0.55, 0.77, 0.33, 1], COLOUR = [2.6, 2.3, 1.9, 0.6], BACK = [-0.83, -0.2, -0.52, 0.77], UP = [0, 1, 0];
const light = (n: number[], cover: number, gi: number): number[] => Array.from(L['shadeLight']!(n, SUN, COLOUR, cover, 1, BACK, 1, gi) as number[]);
const leaf = (n: number[], cover: number, gi: number): number[] => Array.from(L['shadeThin']!(n, [0, 0, 0], SUN, COLOUR, cover, 1, BACK, 1, gi) as number[]);

test('is the same in the open with the volumes and without them, and dark under closed crowns beside the volumes alone', () => {
  light(UP, 0, 1).forEach((x, i) => expect(x).toBeCloseTo(light(UP, 0, 0)[i]!, 9));
  expect(light(UP, 1, 0)[1]! / light(UP, 0, 0)[1]!).toBeGreaterThan(0.8); expect(light(UP, 1, 1)[1]! / light(UP, 0, 1)[1]!).toBeLessThan(0.04);
});
test('falls with the cover without a step, and never to nothing', () => {
  let was = light(UP, 0, 1)[1]!; for (let c = 0.01; c <= 1.0001; c += 0.01) { const x = light(UP, Math.min(c, 1), 1)[1]!; expect(x).toBeLessThan(1.01 * was); expect(x).toBeGreaterThan(0.5 * was); was = x; } expect(was).toBeGreaterThan(0.002);
});
test('is one light for a leaf that lets none through and for any other surface', () => {
  for (const gi of [0, 0.25, 1]) for (const c of [0, 0.4, 0.9]) for (const n of [UP, [0.6, 0, 0.8], [0, -1, 0]]) leaf(n, c, gi).forEach((x, i) => { if (Math.abs(n[0]! * SUN[0]! + n[1]! * SUN[1]! + n[2]! * SUN[2]!) < 0.6) expect(x).toBeCloseTo(light(n, c, gi)[i]!, 6); });
});
test('takes over from the coarse volume along 8 m of its sides, and along 4 m of its floor', () => {
  const inside = (x: number, y: number): number => G['insideFar']!([x, y, 0], [0, 0, 0], 2) as number;
  expect(inside(53.9, 0)).toBe(1); expect(inside(58, 0)).toBeCloseTo(0.5, 6); expect(inside(62, 0)).toBe(0); expect(inside(0, -25.9)).toBe(1); expect(inside(0, -28)).toBeCloseTo(0.5, 6); expect(inside(0, -30)).toBe(0);
});
test('is under the crowns by the height of the plant itself, and no low plant loses the crowns above it', () => {
  const under = L['underCrowns'] as (y: number, tall: number) => number;
  for (const tall of [15, 17, 22, 30, 34]) { expect(under(0.25 * tall, tall)).toBe(1); expect(under(tall, tall)).toBe(0); expect(under(0.6 * tall, tall)).toBeGreaterThan(0.2); }
  expect(under(14, 30)).toBeGreaterThan(0.6);   // (before: 0, so the lower half of a tall tree had the open sky)
  for (const tall of [0.3, 2, 8]) for (const y of [0, 0.3, 2, 8]) if (y <= tall) expect(under(y, tall)).toBe(under(y, 1));
});
test('takes the mean depth of the crowns round a gap for the ground, and an even cover as it is', () => {
  const mean = L['meanCover'] as (here: number, round: number[]) => number;
  for (const c of [0, 0.3, 0.9]) expect(mean(c, [c, c, c, c])).toBeCloseTo(c, 6);
  expect(mean(0, [0.9, 0.9, 0.9, 0.9])).toBeCloseTo(1 - 0.1 ** 0.8, 6); expect(mean(0, [0.9, 0, 0, 0])).toBeCloseTo(1 - 0.1 ** 0.2, 6);
  expect(mean(1, [1, 1, 1, 1])).toBeLessThan(1);
});
