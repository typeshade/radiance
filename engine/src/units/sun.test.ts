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
