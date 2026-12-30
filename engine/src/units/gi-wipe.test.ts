// What the kernel `wipe` (shaders/gi.shade.ts) leaves of a block: the shader's own code, run on the CPU. A volume that moves gives the storage of a
// block that left to one that comes in at its other end, and it may do so between two steps of a round of the light.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../../tools/env.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => object };
const file = `${ENGINE}/shaders/gi.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
const M = compileModuleJs(r.module), fn = (name: string) => M.fns[name] as (...a: unknown[]) => number;

/** a texture that keeps what was stored in it, by texel */
class Kept extends (CpuTexture as new (w: number, h: number, format: string) => object) {
  readonly at = new Map<string, number[]>();
  constructor() { super(1, 1, 'rgba8unorm'); }
  store(p: readonly number[], v: readonly number[]): void { this.at.set(p.join(), [...v]); }
}
const BLOCKS = 256, CELLS = 512, OPEN = 0x87ffffff, BRIGHT = (256 | 256 << 9 | 256 << 18 | 20 << 27) >>> 0;

for (const lv of [0, 1]) test(`a block that comes into volume ${lv} between the gather and the spread of a round does not show the light of the one before it`, () => {
  const N = 2 * BLOCKS * CELLS, cells = new Uint32Array(N).fill(OPEN), raw: number[][] = Array.from({ length: N }, () => [BRIGHT, 127 << 24, 0, 0]), textures = [new Kept(), new Kept(), new Kept(), new Kept()];
  const at = fn('cellAt')(lv, [20, 12, 28]), block = Math.floor(at / CELLS);   // (a cell in the middle of its block)
  for (const [name, value] of Object.entries({ wipes: new Uint32Array([block]), volW: new Uint32Array(N * 8), lampW: new Uint32Array(N * 8), fullW: new Uint32Array(N / 4), cellW: cells, cells, rawW: raw, raw, u: { land: [0, 0, 0, 0.8] }, run: { a: [lv, 0, 0, 0] } })) M.setBinding(name, value as never);
  ['giAW', 'giRW', 'giGW', 'giBW'].forEach((n, i) => M.setBinding(n, textures[i] as never));
  const seen = (): { weight: number; light: number } => { fn('spread')([20 + 64 * 12 + 2048 * 28, 0, 0]); const [light, red] = textures.map((t) => [...t.at.values()].at(-1)!); return { weight: red![3]!, light: light![0]! }; };
  expect(seen()).toEqual({ weight: 1, light: 16 });
  for (let k = 0; k < 128; k++) fn('wipe')([0, 0, 0], k);
  expect(seen()).toEqual({ weight: 0, light: 0 });
  // the block alone is cleared
  expect(raw.filter((x) => x[1] !== 0).length).toBe(N - CELLS);
});
