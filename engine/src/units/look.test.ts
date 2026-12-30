// A material with a look (docs/scene.md, "The look of a material"): its files and bytes as a unit, when a view asks for
// its images, and the tiers that take less than its size.
import { expect, test } from 'bun:test';
import { tables } from '../store/catalog.ts';
import type { Catalog, Scene } from '../store/types.ts';
import { checkUnitSizes, type SceneDoc } from '../store/contract.ts';
import { sceneUnits, tileBytes } from './catalog.ts';
import { ANISO, kernelNeeds, needs, OG, PIX, texelAt, type Camera, type KernelWord, type NeedContext } from './need.ts';

const files = ['c', 'n', 'c4', 'n4', 'first', 'tile', 'lod', 'far'].map((p, i) => ({ p: 'a/' + p, n: 100 + i }));
const plain = { name: 'm', size: 2048, alpha: false, double: false, cutoff: 0, texel_mm: 0.28, first: { f: 4, size: 256, c: [0, 1], n: [1, 1] }, c: 0, n: 1, d: -1, steps: [{ div: 4, c: 2, n: 3 }] };
const look = { ...plain, aniso: 2, trunk: { texel_mm: 1.12, r: 0.35 }, look: { tint: [1, 1, 1], normal: 1, rough: [1, 0, 0, 1], mean: [0.8, 0.9] }, tile: { f: 5, size: 512, t: [0, 50], g: [50, 55], per: 8, gain: [1, 1], axis: [0.6, 0.6, 0.5] } };
const store = (m: object): Catalog => ({ format: 2, assets: { g: { kind: 'ground', files, materials: [plain] }, a: { kind: 'tree', files, materials: [m], models: [{ name: 't', nlod: 1, lo: [0, 0, 0], size: [1, 1, 1], parts: [{ uvo: [0, 0], umax: 1, sway: 0, mat: 0, lods: [{ nv: 3, ni: 3, f: 6 }] }] }] } } }) as unknown as Catalog;
const scene = { format: 2, ground: ['g'], models: ['a/t'], perModel: [1], modelParams: [{ smax: 1, far: 500 }], height: { file: { p: 'h', n: 1 }, n: 2 }, plants: { near: 0, tiles: 1, files: [null, null] }, count: 1, inline: 1 } as unknown as Scene;
const man = (m: object) => tables(store(m), scene);
const unitsOf = (m: object, o: { side?: number; clustered?: ReadonlySet<number>; tiled?: ReadonlySet<number> } = {}) => sceneUnits(man(m), scene, 'http://x/', 'http://x/s.json', { texel: 1.5, ...o });

test('the detail tile comes with the full image, and only with it', () => {
  const u = unitsOf(look), full = u.specs.find((s) => s.id.endsWith(':1') && s.id.startsWith('img:'))!, step = u.specs.find((s) => s.id.endsWith(':4') && s.id.startsWith('img:'))!;
  expect(full.files.map((f) => f.url)).toEqual(['http://x/a/c', 'http://x/a/n', 'http://x/a/tile']);
  expect(step.files.map((f) => f.url)).toEqual(['http://x/a/c4', 'http://x/a/n4']);
  const bare = unitsOf(plain).specs.find((s) => s.id === full.id)!;
  expect(bare.files).toHaveLength(2); expect(full.gpuBytes - bare.gpuBytes).toBe(tileBytes(512));
});

test('a tier that takes 1,024 texels a side holds a quarter of the bytes and still opens; a material without a look is refused there', () => {
  const id = (u: ReturnType<typeof unitsOf>) => u.specs.find((s) => s.id.startsWith('img:') && s.id.endsWith(':1'))!, big = unitsOf(plain), small = unitsOf(plain, { side: 1024 });
  expect(id(big).gpuBytes / id(small).gpuBytes).toBeCloseTo(4, 3);
  expect([...small.images.values()].map((i) => i.size).sort()).toEqual([1024, 512]);
  const doc = { meshes: [{ id: 'a/t' }], terrain: { grounds: [] } } as unknown as SceneDoc, cat = (m: object) => store(m) as unknown as Parameters<typeof checkUnitSizes>[1];
  expect(checkUnitSizes(doc, cat(look), 'phone')).toEqual([]);
  expect(checkUnitSizes(doc, cat(plain), 'phone')[0]).toContain('is 2,048 texels a side; phone takes at most 1,024');
  expect(checkUnitSizes(doc, cat({ ...look, size: 4096 }), 'desktop')[0]).toContain('is 4,096 texels a side; desktop takes at most 2,048');
});

test('the texels of a trunk count by the way to the plant\'s axis, those of its branches by the way to the plant', () => {
  const m = { texel_mm: 0.28, trunk: { texel_mm: 1.12, r: 0.35 } };
  expect(texelAt(m, 10, 10)).toBeCloseTo(Math.max(0.28e-3 / 10, 1.12e-3 / 9.65) / PIX, 6);
  expect(texelAt(m, 0.5, 20)).toBeCloseTo(0.28e-3 / 0.5 / PIX, 6);   // under a branch, far from the trunk
  expect(texelAt(m, 0, 0.1)).toBeGreaterThan(texelAt(m, 1, 1));       // inside the trunk's radius: no division by nothing
  expect(texelAt({ texel_mm: 0.28 }, 2, 0.1)).toBeCloseTo(0.28e-3 / 2 / PIX, 6);
});

test('a model with texture tiles asks for no more of its images than the first, unless a part of it is cut out', () => {
  const ids = (m: object, tiled: number[]) => unitsOf({ ...m, d: 7 }, { clustered: new Set([0]), tiled: new Set(tiled) }).specs.map((s) => s.id).filter((id) => /^(img|det|first:a)/.test(id)).map((id) => id.replace(/\|:/, ':'));
  const all = ids(plain, []); expect(all).toEqual(['first:a/first', 'img:a/c|a/n:4', 'img:a/c|a/n:1', 'det:a/far']);
  expect(ids(plain, [0])).toEqual(['first:a/first']);
  expect(ids({ ...plain, alpha: true }, [0])).toEqual(all);
});

test('the kernel\'s word asks for the step a view needs, and for no image because of a shadow', () => {
  const ask = (m: object, x: number, axis: number, cas = 0) => {
    const ctx = { man: man(m), scene, units: unitsOf(m), info: [{ lodDist: [], cyl: [1, 1, 1] }] } as unknown as NeedContext, out = new Map<string, number>();
    const w: KernelWord = { frame: 1, lod: [[99], [99]], dn: [[Infinity], [Infinity]], x: [x], cas: [cas], axis: [axis] };
    kernelNeeds(ctx, w, out, [0.01, 0.04]); return [...out.keys()].map((k) => k.split(':').pop());
  };
  expect(ask(look, 1, 1)).toEqual(['1']); expect(ask(look, 80, 80)).toEqual([]);
  // the full image: from where a texel of the step is wider than half a pixel (aniso 2) on the trunk
  const edge = 0.35 + 2 * 4 * 1.12e-3 / PIX;
  expect(ask(look, edge + 0.5, edge + 0.5)).toEqual(['4']); expect(ask(look, edge - 0.5, edge - 0.5)).toEqual(['1']);
  expect(ask(look, Infinity, Infinity, 1)).toEqual([]);
  expect(ANISO).toBe(8);
});

test('a material with a look waits for the kernel\'s word: the bound of a plant in the camera\'s own cell asks for no image of it', () => {
  const ask = (m: object, heard: boolean) => {
    const ctx = { man: man(m), scene: { ...scene, size: 320, modelParams: [{ smin: 1, smax: 1, far: 500, lean: 0, sink: 0 }] }, units: unitsOf(m), info: [{ lodDist: [], cyl: [1, 1, 1], reach: 0 }], cells: [Array.from({ length: OG * OG }, (_, c) => c)], tileBox: new Map(), ground: new Float64Array(OG * OG * 4) } as unknown as NeedContext;
    const cam: Camera = { pos: [1, 1.6, 1], yaw: 0, pitch: 0, fov: 0.9, eye: 1.6, aspect: 16 / 9, height: 1080 } as Camera;
    return [...needs(ctx, cam, { metres: 0, angle: 0 }, heard).keys()].filter((k) => k.startsWith('img:')).length;
  };
  expect(ask(plain, false)).toBe(1); expect(ask(plain, true)).toBe(1);
  expect(ask(look, false)).toBe(0); expect(ask(look, true)).toBe(1);
});
