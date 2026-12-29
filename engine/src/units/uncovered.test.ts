// What a thing that moved on left behind in the last picture (shaders/post.shade.ts keptOf): the shader's own code, run on the CPU.
import { expect, test } from 'bun:test';
import { TYPESHADE_SRC } from '../../tools/env.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';
import { basis } from '../scene/math.ts';
import { clipOf, invert4, mul4 } from './post.ts';

const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => { texels: Float32Array } };
const lib = shaderFns('post');

const W = 64, H = 36, EDGE = 32, B = basis(0, 0);
const clip = (x: number): number[] => clipOf(B.r, B.u, B.f, [x, 0, 0], 1, W / H);
/** the depth value of a point straight ahead */
const depth = (m: number): number => { const c = clip(0), z = -m; return (c[10]! * z + c[14]!) / (c[11]! * z + c[15]!); };
type Kept = { share: number[]; thin: number; beside: number };
/** a rock `near` metres off over the texels left of EDGE of the last picture, before a wall `far` metres off; the camera went `walk` metres to its
 *  right since. What the last picture holds of the point that lay `f` texels right of the middle of the texel x then: a point of the wall, or of the rock */
function held(x: number, near: number, far: number, walk: number, o: { f?: number; rock?: boolean; front?: boolean } = {}): Kept {
  const t = new CpuTexture(W, H, 'r32float'), own = depth(o.rock ? near : far); for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) t.texels[j * W + i] = depth(i < EDGE ? near : far);
  const f = o.f ?? 0.25, back = mul4(clip(0), invert4(clip(walk))), at = [(x + 0.5 + f) / W * 2 - 1, 0], now = mul4(clip(walk), invert4(clip(0))), p = [0, 1, 2, 3].map((r) => now[r]! * at[0]! + now[8 + r]! * own + now[12 + r]!);
  return lib['keptOf']!(t, [x, 18], [f, 0], [W - 1, H - 1], back, [p[0]! / p[3]!, 0], [at[0], 0, own], [W / 2, H / 2], 1, o.front ? 1 : 0) as Kept;
}
const sum = (k: Kept): number => k.share.reduce((a, b) => a + b, 0);

test('a point keeps nothing of the texels where a nearer thing hid it, and one next to them is held closer', () => {
  expect(sum(held(EDGE - 5, 2, 20, 0.2))).toBe(0);
  expect(held(EDGE - 1, 2, 20, 0.2).share).toEqual([0, 0.25, 0, 0]);   // (its right texel alone shows the wall)
  expect([sum(held(EDGE, 2, 20, 0.2)), held(EDGE, 2, 20, 0.2).beside]).toEqual([1, 1]);
  expect([sum(held(EDGE + 1, 2, 20, 0.2)), held(EDGE + 1, 2, 20, 0.2).beside]).toEqual([1, 0]);
});
test('a point of the nearer thing keeps nothing of the ground that it passes over', () => {
  expect(sum(held(EDGE - 5, 2, 20, 0.2, { rock: true }))).toBe(1);
  expect(held(EDGE - 1, 2, 20, 0.2, { rock: true }).share).toEqual([0.75, 0, 0, 0]);
  expect(sum(held(EDGE + 2, 2, 20, 0.2, { rock: true }))).toBe(0);
  expect(sum(held(EDGE + 2, 2, 20, 0.2, { rock: true, front: true }))).toBe(1);   // (a pixel of the ground that goes with the rock beside it)
});
test('all of it stays where the camera stands still, or where both go the same way: a leaf that is in some of the frames is not lost', () => {
  for (const rock of [false, true]) for (const x of [EDGE - 5, EDGE - 1, EDGE, EDGE + 1]) { expect(sum(held(x, 2, 20, 0, { rock }))).toBe(1); expect(held(x, 2, 20, 0, { rock }).beside).toBe(0); expect(sum(held(x, 200, 400, 0.02, { rock }))).toBe(1); }
});
test('only a place of two surfaces is one of thin things, where the history may lie off the colours of now', () => {
  expect(held(EDGE, 2, 20, 0).thin).toBe(1); expect(held(EDGE - 1, 2, 20, 0, { rock: true }).thin).toBe(1);
  expect(held(EDGE + 2, 2, 20, 0).thin).toBe(0); expect(held(EDGE, 20, 20.5, 0).thin).toBe(0);
});
test('an old colour that lies too far off fades on one surface at rest, and goes at once at an edge or where something moves', () => {
  expect(lib['excessOf']!(0, 0.6, 1, 0)).toBeCloseTo(0.6, 6);
  expect(lib['excessOf']!(0, 0.6, 1, 1)).toBe(0); expect(lib['excessOf']!(0, 0.6, 0, 0)).toBe(0);
  expect(lib['excessOf']!(1, 0.6, 0, 1)).toBe(1);
});
test('a frame never weighs more than all: the mean of the first ones, then the least weight', () => {
  for (const [held, w] of [[0, 1], [1, 0.5], [3, 0.25], [20, 0.07]] as const) expect(lib['weightOf']!(held, 0.07, 0, 1)).toBeCloseTo(w, 6);
  expect(lib['weightOf']!(0, 0.07, 0.5, 1)).toBe(1);
});
