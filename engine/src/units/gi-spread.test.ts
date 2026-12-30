// What the kernel `spread` (shaders/gi.shade.ts) puts into the four textures of the light: the shader's own code, run on the CPU. The draws and
// `relight` read these texels at the places that lib-gi.shade.ts placeIn says.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../../tools/env.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => object };
const file = `${ENGINE}/shaders/gi.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
const M = compileModuleJs(r.module);
const fn = (name: string) => M.fns[name] as (...a: unknown[]) => number;

/** a texture that keeps what was stored in it, by texel */
class Kept extends (CpuTexture as new (w: number, h: number, format: string) => object) {
  readonly at = new Map<string, number[]>();
  constructor() { super(1, 1, 'rgba8unorm'); }
  store(p: readonly number[], v: readonly number[]): void { this.at.set(p.join(), v.map(Math.fround)); }
}
/** a way as a byte of an snorm holds it */
const q = (x: number): number => Math.fround(Math.round(x * 127) / 127);
const WAYS = [[0.5, -0.25, 0.125], [-1, 0.75, 0.3], [0.2, 0.9, -0.6]] as const, LEAF = 0.4;

/** the four textures after `spread` of the one cell (x, y, z) of volume lv, which sees itself alone and holds the light word `light` */
function spread(lv: number, x: number, y: number, z: number, light: number): Kept[] {
  const cells = new Uint32Array(2 * 256 * 512), raw: number[][] = Array.from({ length: cells.length }, () => [0, 0, 0, 0]), textures = [new Kept(), new Kept(), new Kept(), new Kept()];
  const at = fn('cellAt')(lv, [x, y, z]); cells[at] = (1 << 31 | 1 << 13) >>> 0;
  const word = (v: readonly number[], w: number): number => [v[0]!, v[1]!, v[2]!, w].reduce((a, x, i) => (a | (Math.round(x * 127) & 255) << 8 * i) >>> 0, 0);
  raw[at] = [light, word(WAYS[0], 1), word(WAYS[1], 0), word(WAYS[2], LEAF)];
  M.setBinding('u', { land: [0, 0, 0, 0.8] } as never); M.setBinding('run', { a: [lv, 0, 0, 0] } as never); M.setBinding('cells', cells as never); M.setBinding('raw', raw as never);
  ['giAW', 'giRW', 'giGW', 'giBW'].forEach((n, i) => M.setBinding(n, textures[i] as never));
  fn('spread')([x + 64 * y + 2048 * z, 0, 0]);
  return textures;
}
/** the word of a light whose channels are all the same: m * 2^(e - 24) */
const grey = (m: number, e: number): number => (m | m << 9 | m << 18 | e << 27) >>> 0;

test('a cell stands at its place, and the first and the last layer again past the other end of its volume', () => {
  for (const lv of [0, 1]) for (const [z, layers] of [[0, [1, 65]], [5, [6]], [63, [64, 0]]] as const) {
    const want = layers.map((l) => [7, 9, lv * 66 + l].join()).sort();
    for (const t of spread(lv, 7, 9, z, grey(256, 16))) expect([...t.at.keys()].sort()).toEqual(want);
  }
});

test('each texture holds its own part: the light, the ways of red, of green and of blue', () => {
  // red 1, green 0.5, blue 0.25: 256, 128 and 64 of 2^-8
  const [light, red, green, blue] = spread(1, 1, 2, 3, (256 | 128 << 9 | 64 << 18 | 16 << 27) >>> 0).map((t) => [...t.at.values()][0]!);
  expect(light).toEqual([1, 0.5, 0.25, 1]);
  expect(red).toEqual([...WAYS[0].map(q), 1]);
  expect(green).toEqual([...WAYS[1].map(q), 1]);
  expect(blue).toEqual([...WAYS[2].map(q), q(LEAF)]);
});

/** the weight and the light that the cell (4, 5, 6) of volume lv gets from itself and the 26 round it, when `mute` of them (offsets, 13 is itself) know no light yet */
function among(lv: number, mute: readonly number[]): { weight: number; light: number } {
  const cells = new Uint32Array(2 * 256 * 512), raw: number[][] = Array.from({ length: cells.length }, () => [0, 0, 0, 0]), textures = [new Kept(), new Kept(), new Kept(), new Kept()];
  for (let i = 0; i < 27; i++) {
    const at = fn('cellAt')(lv, [4 + i % 3 - 1, 5 + Math.floor(i / 3) % 3 - 1, 6 + Math.floor(i / 9) - 1]);
    cells[at] = 0x87ffffff; raw[at] = mute.includes(i) ? [0, 0, 1, 0] : [grey(256, 16), 127 << 24, 0, 0];   // (open, it sees all 27)
  }
  M.setBinding('u', { land: [0, 0, 0, 0.8] } as never); M.setBinding('run', { a: [lv, 0, 0, 0] } as never); M.setBinding('cells', cells as never); M.setBinding('raw', raw as never);
  ['giAW', 'giRW', 'giGW', 'giBW'].forEach((n, i) => M.setBinding(n, textures[i] as never));
  fn('spread')([4 + 64 * 5 + 2048 * 6, 0, 0]);
  const [light, red] = textures.map((t) => [...t.at.values()][0]!);
  return { weight: red![3]!, light: light![0]! };
}

test('a cell of the fine volume says nothing while more than a tenth of what it takes is unknown', () => {
  // the cell counts 1, the 6 beside it 0.45 each, the 12 at an edge 0.20 each and the 8 at a corner 0.09 each: 6.84 in all
  expect(among(0, [])).toEqual({ weight: 1, light: 1 });
  expect(among(0, [12])).toEqual({ weight: 1, light: 1 });           // 7 %
  expect(among(0, [12, 14])).toEqual({ weight: 0, light: 0 });       // 13 %
  expect(among(0, [13])).toEqual({ weight: 0, light: 0 });           // 15 %: itself
  // all but one know nothing: the one must not speak for them
  expect(among(0, [...Array(27).keys()].filter((i) => i !== 12))).toEqual({ weight: 0, light: 0 });
});

test('a cell of the coarse volume speaks with what it knows, for no other volume stands in for it', () => {
  for (const mute of [[], [12, 14], [13], [...Array(27).keys()].filter((i) => i !== 12)]) expect(among(1, mute)).toEqual({ weight: 1, light: 1 });
});

test('an open cell whose ways are not known tells `spread` so, and a closed one does not', () => {
  const N = 2 * 256 * 512, cells = new Uint32Array(N), raw: number[][] = Array.from({ length: N }, () => [9, 9, 9, 9]), at = fn('cellAt')(0, [4, 5, 6]);
  M.setBinding('u', { sky: [1, 1, 1, 0] } as never); M.setBinding('run', { a: [0, 0, 0, 0] } as never); M.setBinding('giAt', { lo: [[0, 0, 0, 0.25], [0, 0, 0, 1]] } as never);
  M.setBinding('cells', cells as never); M.setBinding('rays', new Uint32Array(N * 24).fill(0xc0c0c0c0) as never); M.setBinding('lamp', new Uint32Array(1) as never); M.setBinding('rawW', raw as never);
  cells[at] = 0x80000000; fn('gather')([at, 0, 0]); expect([...raw[at]!]).toEqual([0, 0, 1, 0]);
  cells[at] = 1; fn('gather')([at, 0, 0]); expect([...raw[at]!]).toEqual([0, 0, 0, 0]);
});

test('the light is clamped before it goes into a 16-bit float, as in a word of rgb9e5', () => {
  // the largest word holds 65,408. The clamp of Rgb9e5 is 60,000, which rounds to 469 * 2^7
  const [light] = spread(0, 1, 2, 3, grey(511, 31));
  expect([...light!.at.values()][0]).toEqual([60032, 60032, 60032, 1]);
});

test('a 16-bit float holds each number of rgb9e5: the smallest ones as subnormals', () => {
  let odd = 0;
  for (let e = 0; e < 32; e++) for (let m = 0; m < 512; m++) {
    const v = m * 2 ** (e - 24), step = 2 ** (Math.max(Math.floor(Math.log2(v || 1)), -14) - 10);
    if (v > 65504 || v / step !== Math.round(v / step)) odd++;
  }
  expect(odd).toBe(0);
});
