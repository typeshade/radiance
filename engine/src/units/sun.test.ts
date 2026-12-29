// The soft shadow (shaders/lib-sun.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { TYPESHADE_SRC } from '../../tools/env.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';
import { basis } from '../scene/math.ts';
import { KEPT, NEAR } from './contact.ts';
import { clipOf } from './post.ts';

const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => { texels: Float32Array } };

const sun = shaderFns('lib-sun');

test('nearPart: narrow, the far map takes over at the split, as it did. Soft, little by little over the last tenth before it', () => {
  const part = (away: number, on: boolean): number => sun['nearPart']!(away, 30, on) as number;
  expect([0, 29.9, 30, 30.01, 60].map((a) => part(a, false))).toEqual([1, 1, 1, 0, 0]);
  expect([0, 27, 30, 60].map((a) => part(a, true))).toEqual([1, 1, 0, 0]); expect(part(28.5, true)).toBeCloseTo(0.5, 6);
  for (let a = 26; a < 31; a += 0.02) expect(Math.abs(part(a, true) - part(a + 0.02, true))).toBeLessThan(0.011);
});

test('the history knows the shadow of a surface where it was, and nothing of another surface or of what was not in the picture', () => {
  const [W, H] = KEPT, tex = new CpuTexture(W, NEAR[1] + H, 'r32float'), code = shaderFns('lib-gi')['nearCode']! as (v: number, z: number) => number;
  // the last picture: from a camera at x = 0, a wall 10 m off, in the shade right of its middle, and a post 2 m off before its left side
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) tex.texels[(NEAR[1] + y) * W + x] = x < 200 ? code(1, 2) : code(x < W / 2 ? 1 : 0.25, 10);
  const B = basis(0, 0), was = clipOf(B.r, B.u, B.f, [0, 0, 0], 1, W / H), at = (p: number[]): number[] => sun['kept']!(p, was, tex) as number[];
  const sunny = at([-1, 0, -10]), dark = at([1, 0, -10]); expect(sunny[1]).toBe(1); expect(dark[1]).toBe(1);
  expect(sunny[0]!).toBeCloseTo(1, 2); expect(dark[0]!).toBeCloseTo(0.25, 2);
  expect(at([-8, 0, -10])[1]).toBe(0);      // (the post hid it)
  expect(at([1, 0, -8])[1]).toBe(0);        // (a surface before the wall)
  expect(at([20, 0, -10])[1]).toBe(0);      // (beside the picture)
  expect(at([1, 0, 10])[1]).toBe(0);        // (behind the camera)
});
