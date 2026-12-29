// The soft shadow (shaders/lib-sun.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

const sun = shaderFns('lib-sun');

test('nearPart: narrow, the far map takes over at the split, as it did. Soft, little by little over the last tenth before it', () => {
  const part = (away: number, on: boolean): number => sun['nearPart']!(away, 30, on) as number;
  expect([0, 29.9, 30, 30.01, 60].map((a) => part(a, false))).toEqual([1, 1, 1, 0, 0]);
  expect([0, 27, 30, 60].map((a) => part(a, true))).toEqual([1, 1, 0, 0]); expect(part(28.5, true)).toBeCloseTo(0.5, 6);
  for (let a = 26; a < 31; a += 0.02) expect(Math.abs(part(a, true) - part(a + 0.02, true))).toBeLessThan(0.011);
});

const TALL = 6, crown = (over: number, light = 1) => ({ sun: light, over, uv: [0, 0], wide: 1 });
test('Crown part: all of the map near the ground, none of it where a caster that it counts may lie below the place, and no step between', () => {
  const part = (over: number): number => sun['Crown_part']!(crown(over)) as number;
  expect([-1, 0, 4.8, 5.83, 30].map(part)).toEqual([1, 1, 1, 0, 0]);
  for (let h = 3; h < TALL; h += 0.02) { expect(part(h)).toBeGreaterThanOrEqual(part(h + 0.02)); expect(part(h) - part(h + 0.02)).toBeLessThan(0.04); }
  // (where the crowns hang low the filter of the low casters does as well)
  expect(sun['Crown_part']!({ ...crown(0), wide: 0 })).toBe(0);
});

test('Crown told: the reads of the near maps count for nothing in a dim light, for all from 0.6 of the sun on, and for more and more between', () => {
  const told = (light: number): number => sun['Crown_told']!(crown(0, light)) as number;
  expect([0, 0.04, 0.08].map(told)).toEqual([0, 0, 0]); expect([0.6, 1].map(told)).toEqual([1, 1]);
  for (let s = 0; s < 1; s += 0.01) { const d = told(s + 0.01) - told(s); expect(d).toBeGreaterThanOrEqual(0); expect(d).toBeLessThan(0.04); }
});

test('Crown shift: the texels of the map stand still in the world, wherever the near map lies', () => {
  const n = 1024, at = [0.31, 0.74];   // a place, from the origin of the world (parts of the map)
  let was: number[] | null = null;
  for (let k = 0; k < 40; k++) {
    // (the near map moves by whole texels of its own, 2048 a side, and its layers by halves of them)
    const mid = [0.2 + k / 4096, 0.5 - 7 * k / 4096], shift = Array.from(sun['Crown_shift']!(mid, n) as number[]);
    for (const s of shift) { expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThan(1 / n); }
    const texel = at.map((p, i) => { const t = (p + mid[i]! - shift[i]!) * n; return t - Math.floor(t); });
    if (was) texel.forEach((t, i) => { const d = Math.abs(t - was![i]!); expect(Math.min(d, 1 - d)).toBeLessThan(1e-4); });
    was = texel;
  }
});

test('Crown open: all the light with no low caster, less with more of them, and all of it over them all. No step up the light', () => {
  for (const solid of [true, false]) {
  const open = (free: number[], over: number): number => sun['Crown_open']!(free, over, solid) as number;
  for (let h = 0; h <= TALL; h += 0.1) expect(open([1, 1, 1, 1], h)).toBeCloseTo(1, 9);
  expect(open([0, 0, 0, 0], 0)).toBe(0); expect(open([0.4, 0.6, 0.8, 1], 0)).toBeCloseTo(0.4, 9); expect(open([0.4, 0.6, 0.8, 1], 0.75 * TALL)).toBeCloseTo(1, 9); expect(open([0, 0, 0, 0], TALL)).toBe(1);
  for (let h = 0; h < TALL; h += 0.01) expect(Math.abs(open([0.4, 0.6, 0.8, 0.9], h) - open([0.4, 0.6, 0.8, 0.9], h + 0.01))).toBeLessThan(0.02);
  }
});

test('Crown lightOf: no light up to 0.004 of the sun, no step where it begins, and all but none of it lost where there is more', () => {
  const light = (share: number): number => sun['Crown_lightOf']!(share) as number;
  expect([0, 0.002, 0.004].map(light)).toEqual([0, 0, 0]); expect(light(1)).toBeCloseTo(1, 4); expect(0.04 - light(0.04)).toBeCloseTo(0.0004, 9);
  for (let s = 0; s < 1; s += 0.0001) { const d = light(s + 0.0001) - light(s); expect(d).toBeGreaterThanOrEqual(0); expect(d).toBeLessThan(0.0002001); }
});
