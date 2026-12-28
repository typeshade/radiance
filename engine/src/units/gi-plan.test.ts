// What a frame of the indirect light asks of the GPU (gi.ts plan, record), on a stand-in for the device: which blocks are filled, and with what.
import { expect, test } from 'bun:test';
import type { EngineGpu } from '../gpu/device.ts';
import type { RasterOps } from '../gpu/ext.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { Work } from '../gpu/work.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import { GiLight, type GiTextures } from './gi.ts';
import type { InstanceRun, MeshRaster } from './meshes.ts';

const SIZE = 256, REC = 16, ACC = 44, BLOCK = 4096, FILL = 12, SEEDS = 6;
const random = (seed: number) => (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

/** a cluster: its part, error, its parent's error, the page of its children (or none), its box */
interface Cl { part: number; err: number; up: number; child?: number; at: readonly [number, number, number]; half: number }
const page = (l: readonly Cl[]) => {
  const rec = new Uint32Array(l.length * REC), F = new Float32Array(rec.buffer), box = new Float32Array(l.length * 8);
  l.forEach((c, i) => { F[i * REC + 4] = c.err; F[i * REC + 9] = c.up; rec[i * REC + 10] = c.child ?? 0; rec[i * REC + 13] = c.part << 16 | (c.child === undefined ? 16 : 0) << 24; box.set([...c.at, 0, c.half, c.half, c.half, 0], i * 8); });
  return { rec, box };
};
/** Two models. A bush: a coarse page, and a finer one that reaches farther. A tree: its trunk, and a library part in two places that comes later and
 *  then finer, farther out. Page g has the slot g. */
const PAGES = [
  page([{ part: 0, err: 2, up: 9, child: 1, at: [0, 1, 0], half: 1 }]),
  page([{ part: 0, err: 0.05, up: 2, at: [-1, 1, 0], half: 1 }, { part: 0, err: 0.05, up: 2, at: [1, 1.5, 0], half: 1.2 }]),
  page([{ part: 0, err: 0.05, up: 9, at: [0, 5, 0], half: 5 }]),
  page([{ part: 1, err: 2, up: 9, child: 2, at: [0, 0, 0], half: 1 }]),
  page([{ part: 1, err: 0.05, up: 2, at: [0, 0, 0], half: 1 }, { part: 1, err: 0.05, up: 2, at: [3, 0, 0], half: 1 }]),
];
const BASE = [0, 2];

/** the scene that every light of a test looks at */
function world() {
  const mesh = { placedRuns: new Set<InstanceRun>(), placedVersion: 0, version: 0, info: [{ sphere: [0, 1.5, 0, 4] }, { sphere: [0, 5, 0, 9] }], inst: { insts: {} }, tex: new Map<number, { color: object }>() };
  // the library part stands at 8 m on two sides, half as large
  const inst = new Float32Array(32); [[4, 8, 0], [-4, 8, 1]].forEach(([x, y, z], i) => { inst.set([x!, y!, z!, 0.5, 0, 0, 0, 1], i * 16); inst[i * 16 + 12] = -1; inst[i * 16 + 13] = 1; });
  const clusters = {
    models: [{ mi: 0, asset: 0, parts: [0], drawBase: 0, asm: null }, { mi: 1, asset: 1, parts: [0], drawBase: 1, asm: { part: 0, first: 0, count: 2 } }],
    assets: [{ pages: [0, 0] }, { pages: [0, 0, 0] }], base: BASE, kept: PAGES.map(() => null) as (typeof PAGES[0] | null)[], usable: new Uint32Array(5), slot: Int32Array.from([0, 1, 2, 3, 4]), pagesVersion: [0, 0],
    partInst: { data: inst, buf: {} }, partValues: {}, pool: { chunks: [] }, draws: [{ mat: -1, tiles: true }, { mat: -1 }, { mat: -1 }], o: { mode: 'compute' }, settled: true, rock: null as number[] | null, rockMean() { return this.rock; },
  };
  let slot = 0; const at = (v: number): number => Math.round((v / SIZE + 0.5) * 16383);
  return {
    mesh, clusters,
    page(g: number, here: boolean): void { if (!!clusters.kept[g] === here) return; clusters.kept[g] = here ? PAGES[g]! : null; clusters.usable[g] = here ? 1 : 0; clusters.pagesVersion[g >= BASE[1]! ? 1 : 0]!++; },
    land(plants: readonly (readonly [model: number, x: number, z: number])[], first = slot): InstanceRun {
      const words = new Uint32Array(plants.length * 2); plants.forEach(([mi, x, z], i) => { words[2 * i] = at(x) | at(z) << 14; words[2 * i + 1] = mi | (i * 37 & 255) << 10 | (i * 11 & 127) << 18; });
      const run = { first, count: plants.length, words, perModel: new Map(), range: {} } as unknown as InstanceRun; slot = Math.max(slot, first + plants.length); mesh.placedRuns.add(run); mesh.placedVersion++; return run;
    },
    drop(run: InstanceRun): void { mesh.placedRuns.delete(run); mesh.placedVersion++; },
  };
}

/** a light on a device that keeps, for each block, what it was filled with last: its place and its clusters */
async function light(w: ReturnType<typeof world>) {
  /** the blocks of the fine volume whose ways were traced last while a block was unknown */ const guessed = new Set<number>();
  const held = new Map<number, string[]>(), names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'];
  interface Buf { label: string } let jobs = new Uint32Array(0), blocks = new Int32Array(0), jobN = 0;
  const pass = new Proxy({}, { get: () => () => {} });
  const enc = {
    beginComputePass: () => pass, copyBufferToTexture() {},
    clearBuffer(b: Buf, from: number, n: number) {
      if (b.label === 'gi voxels') { held.delete(from / (BLOCK * 4)); guessed.delete(from / (BLOCK * 4)); }
      if (b.label === 'gi splats') for (let k = 0; k < n / (BLOCK * ACC); k++) {
        const word = blocks[4 * k + 3]!, l = [`at ${blocks.slice(4 * k, 4 * k + 3).join()}`]; for (let i = 0; i < jobN; i++) if ((jobs[4 * i + 3]! & 255) === k) l.push([jobs[4 * i], jobs[4 * i + 1], jobs[4 * i + 2], jobs[4 * i + 3]! >>> 8].join());
        held.set((word >> 8) * 256 + (word & 255), l.sort());
      }
    },
  };
  const queue = { writeBuffer(b: Buf, _at: number, data: Uint32Array | Int32Array, _from = 0, n = data.length) { if (b.label === 'gi jobs') { jobs = Uint32Array.from(data.subarray(0, n)); jobN = n / 4; } if (b.label === 'gi blocks') blocks = Int32Array.from(data); } };
  const raster = { module: () => ({}), computeAsync: async () => ({ getBindGroupLayout: () => ({}) }), group: () => ({}), queue, querySet: () => null, nativeEncoder: () => enc };
  const eg = { raster, work: new Work(raster as unknown as RasterOps), buffer: (_n: number, _use: number, _a: string, _b: string, label: string): Buf => ({ label }) } as unknown as EngineGpu<'texprep'>;
  const field = (name: string, i: number, count = 1, type = 'f32') => ({ name, offset: i * 64, layout: count > 1 ? { kind: 'array', length: count, stride: 16, element: { kind: 'vector', type } } : { kind: 'vector', type: 'f32' } });
  const u = { kind: 'struct', size: 1024, fields: [field('lo', 0, 2), field('known', 15, 4, 'u32'), ...['gi', 'mid0', 'mid1', 'sun', 'sunCol', 'sky', 'shadow', 'map', 'land'].map((n, i) => field(n, i + 1))] };
  const pack = { wgsl: '', bindings: [{ name: 'u', group: 0, binding: 0, layout: u }], entries: names.map((name) => ({ name, stage: 'compute', bindings: [] })) } as unknown as RasterPack;
  const params = { smin: 0.8, smax: 1.3, lean: 0.3, sink: 0.02 }, n = 65, heights = new Uint16Array(n * n); for (let i = 0; i < n * n; i++) heights[i] = 30000 + 9000 * Math.sin((i % n) / 9) * Math.cos(Math.floor(i / n) / 7);
  const scene = { size: SIZE, modelParams: [params, params], height: { n, min: 0, max: 12 } } as unknown as Scene, tex = { tex: [{}, {}, {}, {}], views: {} } as unknown as GiTextures, any = {} as never;
  const g = new GiLight(eg, pack, w.mesh as unknown as MeshRaster, w.clusters as unknown as ClusterRaster, tex, { scene, heights, height: any, ground: () => ({ view: any, n: 1 }), shadow: any, shadowSmp: any, smp: any, voxel: 0.25, ratio: 4, texel: 0.19 });
  await g.ready;
  const frame = (x: number, z: number, sun: readonly [number, number, number] = [0, 1, 0], y = 8): void => {
    const S = g.stats, t = S.traces; jobN = 0; g.plan({ eye: [x, y, z], sun, sunCol: [1, 1, 1], sky: [1, 1, 1] }); g.record({}, { vp: new Float32Array(16), on: true, bias: 0 });
    for (let i = 0; i < S.traces - t; i++) { const word = blocks[(FILL + i) * 4 + 3]!; if (word >> 8) continue; if (S.unseen) guessed.add(word & 255); else guessed.delete(word & 255); }
  };
  return { g, held, guessed, frame, /** (finer pages are looked for every 12 frames) */ rest(x: number, z: number, y = 8): void { for (let i = 0, still = 0; still < 13; i++) { if (i > 20000) throw new Error('the light finds no rest'); frame(x, z, undefined, y); still = g.atRest ? still + 1 : 0; } } };
}

test('whatever came and went, every block holds what a light that starts now puts there', async () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const R = random(seed), w = world(), l = await light(w), runs: InstanceRun[] = [], pick = (n: number): number => Math.floor(R() * n);
    const some = () => { const X = (R() - 0.5) * 160, Z = (R() - 0.5) * 160; return Array.from({ length: 1 + pick(12) }, () => [pick(2), X + (R() - 0.5) * 40, Z + (R() - 0.5) * 40] as const); };
    let x = 0, z = 0, y = 8;
    for (let step = 0; step < 120; step++) {
      const k = pick(10);
      if (k < 4) runs.push(w.land(some()));
      else if (k === 4 && runs.length) w.drop(runs.splice(pick(runs.length), 1)[0]!);
      else if (k === 5 && runs.length) { const i = pick(runs.length), was = runs[i]!; w.drop(was); runs[i] = w.land(some().slice(0, was.count), was.first); }   // (the same slots in the same frame)
      else if (k < 8) w.page(pick(PAGES.length), R() < 0.7);
      else if (k === 8) { x = (R() - 0.5) * 60; z = (R() - 0.5) * 60; }
      else y = 4 + R() * 24;
      for (let i = pick(3) ? pick(40) : 0; i > 0; i--) l.frame(x, z, undefined, y);
    }
    PAGES.forEach((_, g) => w.page(g, true));
    // (an eye on a corner of the blocks: both lights have their volumes at one place)
    const fresh = await light(w); // (all pages are here: every block is known, and no way of the fine volume was traced before that)
    l.rest(x, z, y); expect(l.g.stats.unseen).toBe(0); expect([...l.guessed]).toEqual([]); l.rest(16, -16); fresh.rest(16, -16); expect([...l.guessed]).toEqual([]);
    expect(runs.length).toBeGreaterThan(3); expect([...fresh.held.values()].filter((b) => b.length > 1).length).toBeGreaterThan(20);
    expect([...l.held].sort((a, b) => a[0] - b[0])).toEqual([...fresh.held].sort((a, b) => a[0] - b[0]));
  }
});

test('a run that comes or goes fills the blocks round its plants again, and no others', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 20, 20], [1, -20, 10]]); l.rest(0, 0);
  const before = new Map(l.held), all = l.g.stats.fills; const run = w.land([[0, 2, 2]]); l.rest(0, 0);
  const more = l.g.stats.fills - all; expect(more).toBeGreaterThan(0); expect(more).toBeLessThan(60);
  expect([...l.held.values()].filter((b) => b.some((s) => s.split(',')[1] === String(run.first))).length).toBeGreaterThan(1);
  w.drop(run); l.rest(0, 0); expect(l.held).toEqual(before);   // (a block in the air that lost its last plant is empty again)
});

test('a run outside the volumes fills nothing, but the light goes round again for its shadow', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); l.rest(0, 0);
  const { fills, rounds } = l.g.stats; w.land([[1, 100, 100]]); l.rest(0, 0);
  expect(l.g.stats.fills).toBe(fills); expect(l.g.stats.rounds).toBe(rounds + 8);
});

test('no way is traced before the coarse volume is filled, and the light shows after its ways are there', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2], [1, -20, 10]]);
  let i = 0; for (; !l.g.stats.traces && i < 5000; i++) { l.frame(0, 0); if (!l.g.stats.traces) expect(l.g.stats.rounds).toBe(0); }
  // (the fine volume may still wait then: at most its own 256 blocks)
  expect(l.g.stats.traces).toBeGreaterThan(0); expect(l.g.stats.unseen).toBeLessThanOrEqual(256); expect(l.g.values.gi[0]).toBe(0);
  l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.g.values.gi[0]).toBe(1);
});

test('a block with a model of which no page is here stays unknown until a page comes', async () => {
  const w = world(), l = await light(w); w.land([[0, 2, 2]]); l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  PAGES.forEach((_, g) => w.page(g, true)); l.rest(0, 0); expect(l.g.stats.unseen).toBe(0);
});

test('a colour that comes late fills the blocks of its draw again, traces the ways round them, and no other block', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.mesh.tex.set(0, { color: {} }); w.land([[0, 2, 2]]); l.rest(0, 0);
  const { fills, traces } = l.g.stats, its = [...l.held.values()].filter((b) => b.length > 1).length; w.clusters.rock = [0.2, 0.2, 0.2]; w.land([[1, 100, 100]]); l.rest(0, 0);
  expect(its).toBeGreaterThan(0); expect(l.g.stats.fills - fills).toBe(its); expect(its).toBeLessThan(l.held.size);
  expect(l.g.stats.traces).toBeGreaterThan(traces);
  // (and once: the colour is here now)
  const now = l.g.stats.fills; w.land([[1, 100, 100]]); l.rest(0, 0); expect(l.g.stats.fills).toBe(now);
});

test('under a sun that moves in every frame the light takes one step a frame once the blocks are filled', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2]]); l.rest(0, 0);
  const turn = (n: number): number => { const { rounds } = l.g.stats; for (let i = 0; i < n; i++) l.frame(0, 0, [Math.sin(++at / 1000), Math.cos(at / 1000), 0]); return l.g.stats.rounds - rounds; }; let at = 0;
  expect(turn(400)).toBe(100); w.land([[0, 4, 4]]); turn(400); expect(turn(400)).toBe(100);
});


test('an image that comes while the light is at rest wakes it', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.clusters.draws[1]!.mat = 5; w.mesh.tex.set(0, { color: {} }); w.land([[1, 2, 2]]); l.rest(0, 0);
  const { fills, traces } = l.g.stats; w.mesh.tex.set(5, { color: {} }); l.frame(0, 0); expect(l.g.atRest).toBe(false);
  l.rest(0, 0); expect(l.g.stats.fills).toBeGreaterThan(fills); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('the ways that met a block that left the volume are traced again, also when only sky comes in', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[1, 2, 2]]); l.rest(0, 0);
  const { traces } = l.g.stats; l.rest(0, 0, 14); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('the ways that were traced while a block of the sky was unknown are traced again', async () => {
  // (the eye rises 7 frames after it went aside: ways are traced in the frame in which the sky comes in, before it is known)
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2], [1, -8, 6]]); l.rest(0, 0, 4);
  for (let i = 0; i < 7; i++) l.frame(4, 0, undefined, 4);
  l.rest(4, 0, 8); expect([...l.guessed]).toEqual([]);
});

test('a first page that comes after a colour, and brings only blocks of the sky, has the ways traced again', async () => {
  // (a tree outside the volume whose ball alone reaches into it, high above the ground)
  const w = world(), l = await light(w), page = (g: number): void => w.page(g, true); w.mesh.info[1]!.sphere = [0, 24, 0, 9]; w.clusters.draws = [{ mat: 0 }, { mat: 1 }, { mat: 1 }];
  [0, 1].forEach(page); w.land([[1, 70, 2]]); l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  w.mesh.tex.set(0, { color: {} }); w.land([[0, 126, 126]]); l.rest(0, 0);
  const { traces } = l.g.stats; w.mesh.tex.set(1, { color: {} }); page(2); l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.g.stats.traces).toBeGreaterThan(traces);
});
