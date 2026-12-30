// The light on a stand-in for the device: which frames give the GPU work, and what the CPU says of a state that it reads
// some frames late.
// Verifies: Design 0113.8
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { sceneOf, world } from '../../tools/gi/world.ts';
import type { EngineGpu } from '../gpu/device.ts';
import type { RasterOps } from '../gpu/ext.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { Work } from '../gpu/work.ts';
import type { ClusterRaster } from './clusters.ts';
import { AT, ORDER, SIZE } from './gi-work.ts';
import type { GiTextures } from './gi-cells.ts';
import { follow } from './gi-focus.ts';
import { GiLight } from './gi.ts';
import { AGAIN } from './means.ts';
import type { MeshRaster } from './meshes.ts';

interface Back { label: string; done: (() => void) | null; mapAsync(): Promise<void>; getMappedRange(): ArrayBuffer; unmap(): void }
/** what the GPU would say of a frame. The volumes lie round an eye at (0, 8, 0) */
interface Said { shown?: number; todo?: number; left?: number; work?: number; traces?: number; fills?: number }
async function light() {
  const w = world(), state = new ArrayBuffer(SIZE.light + 16), I = new Int32Array(state); I.set([4, 16].flatMap((m) => [follow(null, 0, 8), follow(null, 8 / m + 0.8, 4), follow(null, 0, 8), 0])); let passes = 0;
  const taken = new Float32Array(4 * 64).fill(1).buffer; const told: number[] = [], tex = { at: {}, views: {} } as unknown as GiTextures;
  const say = (s: Said): void => { I[AT.shown] = s.shown ?? 1; I[AT.todo] = s.todo ?? 0; I[AT.left] = s.left ?? 0; I[AT.work] = s.work ?? 0; I[AT.traces] = s.traces ?? 0; I[AT.fills] = s.fills ?? 0; };
  const pass: object = new Proxy({}, { get: () => () => {} }), enc = { beginComputePass: () => { passes++; return pass; }, copyBufferToBuffer() {}, clearBuffer() {} };
  const backs: Back[] = [], buffer = (_n: number, _use: number, _a: string, _b: string, label: string): object => {
    if (!label.startsWith('gi state back') && label !== 'means back') return { label };
    const b: Back = { label, done: null, mapAsync: () => new Promise((ok) => { b.done = ok; }), getMappedRange: () => label === 'means back' ? taken : state, unmap() {} }; backs.push(b); return b;
  };
  const raster = { module: () => ({}), computeAsync: async () => ({ getBindGroupLayout: () => ({}) }), group: () => ({}), queue: { writeBuffer(to: object, _at: number, from: ArrayLike<number>) { if (to === tex.at) told.push(from[0]!); } }, querySet: () => null, nativeEncoder: () => enc };
  const eg = { raster, work: new Work(raster as unknown as RasterOps), buffer } as unknown as EngineGpu<'texprep'>;
  const vec = (names: string[]) => names.map((name, i) => ({ name, offset: i * 64, layout: { kind: 'vector', type: 'f32' } })), entry = (name: string) => ({ name, stage: 'compute', bindings: [] });
  const pack = { wgsl: '', bindings: [{ name: 'u', group: 0, binding: 0, layout: { kind: 'struct', size: 512, fields: vec(['sun', 'sunCol', 'sky', 'shadow', 'map', 'land']) } }, { name: 'giAt', group: 0, binding: 1 }], entries: ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread', 'wipe', 'empty'].map(entry) } as unknown as RasterPack;
  const work = { wgsl: '', bindings: [], entries: [...new Set(ORDER.map(([n]) => n))].map(entry) } as unknown as RasterPack;
  // (a frame may not go through the clusters on the CPU. Of the plants there is nothing here to go through)
  const no = (o: object, k: string): void => { Object.defineProperty(o, k, { get() { throw new Error(`the CPU reads ${k}`); } }); }; const C = w.clusters, M = w.mesh; for (const k of ['kept', 'usable', 'slot']) no(C, k); no(M, 'runs'); M.inst.pool.high = 4;
  const any = {} as never;
  const g = new GiLight(eg, pack, M as unknown as MeshRaster, C as unknown as ClusterRaster, tex, { scene: sceneOf(w), height: any, ground: () => ({ view: any, n: 1 }), shadow: any, shadowSmp: any, smp: any, voxel: 0.25, ratio: 4, texel: 0.19, work });
  await g.ready;
  const settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return { g, C, M, backs, say, /** what the kernel says of the means: the fourth number of each is 0 where the images were empty */ taken: new Float32Array(taken), /** the first number of each GiPlace that the CPU wrote */ told, /** a frame: whether it gave the GPU work. late: its state does not come */ async frame(o: { x?: number; sun?: number; late?: boolean } = {}): Promise<boolean> {
    const n = passes; g.frame({ eye: [o.x ?? 0, 8, 0], sun: [0, o.sun ?? 1, 0], sunCol: [1, 1, 1], sky: [1, 1, 1] }); g.record({}, { vp: new Float32Array(16), on: true, bias: 0 }); g.read(); if (!o.late) { for (const b of backs) { b.done?.(); b.done = null; } await settle(); } return passes > n;
  }, async come(): Promise<void> { for (const b of backs) { b.done?.(); b.done = null; } await settle(); } };
}

test('frames give the GPU work until it tells that nothing is left, and then none does', async () => {
  const l = await light(); expect(l.g.atRest).toBe(false); l.say({ shown: 0, left: 9, todo: 8 }); for (let i = 0; i < 5; i++) { expect(await l.frame()).toBe(true); expect(l.g.atRest).toBe(false); }
  expect(l.g.stats.left).toEqual([9, 0]); l.say({ todo: 2 }); expect(await l.frame()).toBe(true); expect(l.g.atRest).toBe(false);
  l.say({}); expect(await l.frame()).toBe(true); expect(l.g.atRest).toBe(true); for (let i = 0; i < 30; i++) expect(await l.frame({ x: i / 100 })).toBe(false); expect(l.g.atRest).toBe(true);
});
test('it is not at rest before the state of the last frame with work has come', async () => {
  const l = await light(); l.say({}); await l.frame(); await l.frame({ late: true, sun: 0.9 }); expect(l.g.atRest).toBe(false); expect(await l.frame({ late: true, sun: 0.9 })).toBe(true); expect(l.g.atRest).toBe(false);
  await l.come(); expect(await l.frame({ sun: 0.9 })).toBe(false); expect(l.g.atRest).toBe(true);
});
test('a frame whose state nobody can keep is followed by another', async () => {
  const l = await light(); l.say({}); for (let i = 0; i < 3; i++) await l.frame({ late: true }); expect(await l.frame({ late: true })).toBe(true);   // (three buffers: the fourth state is lost)
  await l.come(); expect(l.g.atRest).toBe(false); expect(await l.frame()).toBe(true); expect(await l.frame()).toBe(false); expect(l.g.atRest).toBe(true);
});
test('the sun, a placement, an image and the switch each wake it, and an eye when a volume follows it', async () => {
  const l = await light(); l.say({}); const rest = async (o = {}): Promise<void> => { for (let i = 0; i < 5; i++) await l.frame(o); expect(l.g.atRest).toBe(true); expect(await l.frame(o)).toBe(false); }; await rest();
  expect(await l.frame({ sun: 0.8 })).toBe(true); await rest({ sun: 0.8 }); l.M.placedVersion++; expect(await l.frame({ sun: 0.8 })).toBe(true); await rest({ sun: 0.8 }); l.M.tex.set(3, { color: {} }); expect(await l.frame({ sun: 0.8 })).toBe(true); await rest({ sun: 0.8 });
  l.g.on = false; expect(await l.frame({ sun: 0.8 })).toBe(false); expect(l.g.atRest).toBe(true); l.g.on = true; expect(await l.frame({ sun: 0.8 })).toBe(true); await rest({ sun: 0.8 });
  expect(await l.frame({ sun: 0.8, x: 1 })).toBe(false); expect(await l.frame({ sun: 0.8, x: 9 })).toBe(true);
});
test('a mean whose images were read as empty wakes it later, until the image is there', async () => {
  const l = await light(); l.say({}); l.taken.fill(0); l.M.tex.set(3, { color: {} }); const work = async (n: number): Promise<number> => { let k = 0; for (let i = 0; i < n; i++) if (await l.frame()) k++; return k; };
  await work(5); expect(l.g.atRest).toBe(true); expect(await work(AGAIN)).toBeGreaterThan(0); l.taken.fill(1); expect(await work(2 * AGAIN + 5)).toBeGreaterThan(0); expect(await work(20 * AGAIN)).toBe(0); expect(l.g.atRest).toBe(true);
});
test('a page that came waits for others a while, and it is not at rest until then. One that left does not wait', async () => {
  const l = await light(), { C } = l; l.say({}); for (let i = 0; i < 20; i++) await l.frame(); expect(l.g.atRest).toBe(true);
  C.made = 1; expect(l.g.atRest).toBe(false); expect(await l.frame()).toBe(true); await l.frame(); expect(l.g.atRest).toBe(true);
  C.made = 2; let n = 0; while (!(await l.frame())) { n++; expect(l.g.atRest).toBe(false); expect(n).toBeLessThan(12); } expect(n).toBeGreaterThan(5); expect(l.g.atRest).toBe(true);
  C.made = 3; C.left = 1; expect(await l.frame()).toBe(true); expect(l.g.atRest).toBe(true);
  C.settled = false; expect(await l.frame()).toBe(false); expect(l.g.atRest).toBe(false);
});
test('the time of a frame is held against its own work, and a pass that had none has no time', async () => {
  const l = await light(), seen = l.g.clock.seen!; l.say({ work: 30000, traces: 4 }); await l.frame();
  const by = new Map([['plan', 1], ['fill', 0.01], ['trace', 2], ['light', 0.01]]); seen(3.02, 1, by); expect([...by.keys()]).toEqual(['plan', 'trace']);
  const far = new Map([['plan', 1], ['fill', 5]]); seen(6, 77, far); expect([...far.keys()]).toEqual(['plan']);   // (a frame that nobody told of)
});
test('the draws take the light by rule beside the volumes from the first frame on, also before a plan ran', async () => {
  const l = await light(); (l.C as { settled?: boolean }).settled = false; expect(await l.frame()).toBe(false); expect(l.told).toEqual([Number(/NIGH: f32 = ([\d.]+)/.exec(readFileSync(import.meta.dir + '/../../shaders/lib-gi.shade.ts', 'utf8'))![1])]);
  for (let i = 0; i < 3; i++) await l.frame(); expect(l.told).toEqual([0.25]);
  l.g.on = false; await l.frame(); await l.frame(); expect(l.told).toEqual([0.25, 0]); l.g.on = true; await l.frame(); expect(l.told).toEqual([0.25, 0, 0.25]);
});
