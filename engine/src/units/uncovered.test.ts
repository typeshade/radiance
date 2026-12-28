// What a thing that moved on left behind in the last picture (shaders/post.shade.ts leftBy): the shader's own code, run on the CPU.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TYPESHADE_SRC } from '../../tools/env.ts';
import { basis } from '../scene/math.ts';
import { clipOf, invert4, mul4 } from './post.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => { texels: Float32Array } };
const file = fileURLToPath(new URL('../../shaders/post.shade.ts', import.meta.url));
const lib = compileModuleJs(compile(readFileSync(file, 'utf8'), { fileName: file }).module) as unknown as { fns: Record<string, (...a: unknown[]) => number> };

const W = 64, H = 36, EDGE = 32, B = basis(0, 0);
const clip = (x: number): number[] => clipOf(B.r, B.u, B.f, [x, 0, 0], 1, W / H);
/** the depth value of a point straight ahead */
const depth = (m: number): number => { const c = clip(0), z = -m; return (c[10]! * z + c[14]!) / (c[11]! * z + c[15]!); };
/** a rock `near` metres off over the texels left of EDGE of the last picture, before a wall `far` metres off; the camera went `walk` metres to its
 *  right since. What the point of the wall that lay at the texel x then had round it */
function left(x: number, near: number, far: number, walk: number): number {
  const t = new CpuTexture(W, H, 'r32float'); for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) t.texels[j * W + i] = depth(i < EDGE ? near : far);
  const back = mul4(clip(0), invert4(clip(walk))), at = [(x + 0.5) / W * 2 - 1, 0], now = mul4(clip(walk), invert4(clip(0))), p = [0, 1, 2, 3].map((r) => now[r]! * at[0]! + now[8 + r]! * depth(far) + now[12 + r]!);
  return lib.fns['leftBy']!(t, [x, 18], [W - 1, H - 1], back, [p[0]! / p[3]!, 0], [at[0], 0, depth(far)], [W / 2, H / 2], 0.1);
}

test('a point that a nearer thing hid starts anew, one next to it is held closer, one farther off keeps its history', () => {
  expect(left(EDGE - 5, 2, 20, 0.1)).toBe(2);
  expect(left(EDGE - 1, 2, 20, 0.1)).toBe(2);
  expect(left(EDGE, 2, 20, 0.1)).toBe(1);
  expect(left(EDGE + 1, 2, 20, 0.1)).toBe(0);
});
test('nothing is uncovered where the camera stands still, or where both go the same way', () => {
  for (const x of [EDGE - 5, EDGE - 1, EDGE, EDGE + 1]) { expect(left(x, 2, 20, 0)).toBe(0); expect(left(x, 200, 400, 0.02)).toBe(0); }
});
