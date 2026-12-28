// What stands close by, read where the last picture did not show the point (shaders/lib-gi.shade.ts nearRead): the shader's own code, run on the CPU.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TYPESHADE_SRC } from '../../tools/env.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => { texels: Float32Array } };
const file = fileURLToPath(new URL('../../shaders/lib-gi.shade.ts', import.meta.url));
const lib = compileModuleJs(compile(readFileSync(file, 'utf8'), { fileName: file }).module) as unknown as { fns: Record<string, (...a: unknown[]) => number> };
const call = (name: string, ...a: unknown[]): number => lib.fns[name]!(...a);

const W = 64, H = 36, F = 2;   // the texels of the picture, and its lens: x = F * right / away
/** a picture of a ledge `edge` texels wide, `front` metres off, before a ceiling `back` metres off; how open each is */
function picture(front: number, back: number, edge = 32, openFront = 0.9, openBack = 0.4) {
  const t = new CpuTexture(W, H, 'r32float');
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) t.texels[y * W + x] = x < edge ? call('nearCode', openFront, front) : call('nearCode', openBack, back);
  return t;
}
const proj = [F, 0, 0, 0, 0, F, 0, 0, 0, 0, -1, -1, 0, 0, 0, 0];
/** the openness of the point `away` metres off that lies at the texel (x, y) of the last picture */
const read = (t: object, x: number, y: number, away: number, strong = 1): number => call('nearRead', [((x + 0.5) / W * 2 - 1) * away / F, (1 - (y + 0.5) / H * 2) * away / F, -away], proj, [W, H, strong, 1], t);

test('a point that the last picture showed reads its own texels', () => {
  const t = picture(2, 3); expect(read(t, 50, 18, 3)).toBeCloseTo(0.4, 2); expect(read(t, 10, 18, 2)).toBeCloseTo(0.9, 2);
});
test('a point that an edge hid in the last picture is as shaded as the surface it lies on, not open', () => {
  for (const [front, back] of [[2, 3], [1, 6], [2, 2.3]] as const) { const t = picture(front, back); for (const x of [29, 30, 31]) { const got = read(t, x, 18, back); expect(got).toBeGreaterThan(0.35); expect(got).toBeLessThan(0.55); } }
});
test('the strength still scales it, and a hidden point far from every texel of its surface takes the mean of what is there', () => {
  const t = picture(2, 3); expect(read(t, 30, 18, 3, 0)).toBe(1); expect(read(t, 5, 18, 3)).toBeCloseTo(0.9, 1);
});
