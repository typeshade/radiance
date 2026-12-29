// A scene of clustered models and of runs of plants, and today's indirect light (src/units/gi.ts) on a stand-in for the device that keeps what each
// block was filled with. For src/units/gi-plan.test.ts, and for the pages of tools/gi that hold the plan on the GPU to it and time it.
import type { EngineGpu } from '../../src/gpu/device.ts';
import type { RasterOps } from '../../src/gpu/ext.ts';
import type { RasterPack } from '../../src/gpu/raster.ts';
import { Work } from '../../src/gpu/work.ts';
import { groundGrad } from '../../src/store/plants.ts';
import type { Scene } from '../../src/store/types.ts';
import type { ClusterRaster } from '../../src/units/clusters.ts';
import { GiLight, type GiTextures } from '../../src/units/gi.ts';
import type { InstanceRun, MeshRaster } from '../../src/units/meshes.ts';

const REC = 16, ACC = 44, BLOCK = 4096, FILL = 12;
export const random = (seed: number) => (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

/** a cluster: its part, error, its parent's error, the page of its children in the asset (or none), its box, its flags (1 a voxel, 2 the parent is one) */
export interface Cl { part: number; err: number; up: number; child?: number; at: readonly [number, number, number]; half: number; flags?: number }
export const page = (l: readonly Cl[]) => {
  const rec = new Uint32Array(l.length * REC), F = new Float32Array(rec.buffer), box = new Float32Array(l.length * 8);
  l.forEach((c, i) => { F[i * REC + 4] = c.err; F[i * REC + 9] = c.up; rec[i * REC + 10] = c.child ?? 0; rec[i * REC + 13] = c.part << 16 | ((c.child === undefined ? 16 : 0) | (c.flags ?? 0)) << 24; box.set([...c.at, 0, c.half, c.half, c.half, 0], i * 8); });
  return { rec, box };
};
/** Two models. A bush: a coarse page, and a finer one that reaches farther. A tree: its trunk, and a library part in two places that comes later and
 *  then finer, farther out. Page g has the slot g. */
export const PAGES = [
  page([{ part: 0, err: 2, up: 9, child: 1, at: [0, 1, 0], half: 1 }]),
  page([{ part: 0, err: 0.05, up: 2, at: [-1, 1, 0], half: 1 }, { part: 0, err: 0.05, up: 2, at: [1, 1.5, 0], half: 1.2 }]),
  page([{ part: 0, err: 0.05, up: 9, at: [0, 5, 0], half: 5 }]),
  page([{ part: 1, err: 2, up: 9, child: 2, at: [0, 0, 0], half: 1 }]),
  page([{ part: 1, err: 0.05, up: 2, at: [0, 0, 0], half: 1 }, { part: 1, err: 0.05, up: 2, at: [3, 0, 0], half: 1 }]),
];
const BASE = [0, 2];
/** what a scene is made of. balls: by scene model. asm: the part instances of a model. mesh: no voxel is drawn */
export interface Spec {
  readonly pages: readonly ReturnType<typeof page>[]; readonly base: readonly number[];
  readonly models: readonly { readonly mi: number; readonly asset: number; readonly parts: readonly number[]; readonly drawBase: number; readonly asm: { readonly part: number; readonly first: number; readonly count: number } | null }[];
  readonly inst: Float32Array; readonly balls: readonly number[][]; readonly draws: { mat: number; tiles?: boolean }[]; readonly mesh: boolean; readonly size: number;
}
/** the library part stands at 8 m on two sides, half as large */
const two = (): Spec => {
  const inst = new Float32Array(32); [[4, 8, 0], [-4, 8, 1]].forEach(([x, y, z], i) => { inst.set([x!, y!, z!, 0.5, 0, 0, 0, 1], i * 16); inst[i * 16 + 12] = -1; inst[i * 16 + 13] = 1; });
  return { pages: PAGES, base: BASE, models: [{ mi: 0, asset: 0, parts: [0], drawBase: 0, asm: null }, { mi: 1, asset: 1, parts: [0], drawBase: 1, asm: { part: 0, first: 0, count: 2 } }], inst, balls: [[0, 1.5, 0, 4], [0, 5, 0, 9]], draws: [{ mat: -1, tiles: true }, { mat: -1 }, { mat: -1 }], mesh: false, size: 256 };
};

/** the scene that every light of a test looks at */
export function world(s: Spec = two()) {
  const mesh = { placedRuns: new Set<InstanceRun>(), placedVersion: 0, version: 0, info: s.balls.map((sphere) => ({ sphere })), inst: { insts: {} }, tex: new Map<number, { color: object }>() };
  const clusters = {
    models: s.models, base: s.base, kept: s.pages.map(() => null) as (typeof PAGES[0] | null)[], usable: new Uint32Array(s.pages.length), slot: Int32Array.from(s.pages, (_, g) => g), pagesVersion: s.base.map(() => 0),
    assets: s.base.map((b, a) => ({ pages: Array<number>((s.base[a + 1] ?? s.pages.length) - b).fill(0) })),
    partInst: { data: s.inst, buf: {} }, partValues: {}, pool: { chunks: [] }, draws: s.draws, o: { mode: s.mesh ? 'mesh' : 'compute' }, settled: true, rock: null as number[] | null, rockMean() { return this.rock; },
  };
  let slot = 0; const at = (v: number): number => Math.round((v / s.size + 0.5) * 16383);
  return {
    spec: s, mesh, clusters,
    /** page g comes (into the slot `to`) or goes */ page(g: number, here: boolean, to = clusters.slot[g]!): void { if (!!clusters.kept[g] === here) return; clusters.kept[g] = here ? s.pages[g]! : null; clusters.usable[g] = here ? 1 : 0; clusters.slot[g] = to; clusters.pagesVersion[s.base.filter((b) => b <= g).length - 1]!++; },
    land(plants: readonly (readonly [model: number, x: number, z: number])[], first = slot): InstanceRun {
      const words = new Uint32Array(plants.length * 2); plants.forEach(([mi, x, z], i) => { words[2 * i] = at(x) | at(z) << 14; words[2 * i + 1] = mi | (i * 37 & 255) << 10 | (i * 11 & 127) << 18; });
      const run = { first, count: plants.length, words, perModel: new Map(), range: {} } as unknown as InstanceRun; slot = Math.max(slot, first + plants.length); mesh.placedRuns.add(run); mesh.placedVersion++; return run;
    },
    drop(run: InstanceRun): void { mesh.placedRuns.delete(run); mesh.placedVersion++; },
  };
}

export type World = ReturnType<typeof world>;
/** how the plants of each model stand, and the ground */
export const PARAMS = { smin: 0.8, smax: 1.3, lean: 0.3, sink: 0.02 }, LAND = { n: 65, min: 0, max: 12 };
export const HEIGHTS = Uint16Array.from({ length: LAND.n ** 2 }, (_, i) => 30000 + 9000 * Math.sin((i % LAND.n) / 9) * Math.cos(Math.floor(i / LAND.n) / 7));
/** the record of plant i of a run: its place, size, turn and model (shaders/place.shade.ts, with 64 bits a number) */
export function recordOf(w: World, run: InstanceRun, i: number): number[] {
  const a = run.words[2 * i]!, b = run.words[2 * i + 1]!, S = sceneOf(w), x = ((a & 16383) / 16383 - 0.5) * S.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * S.size, yaw = ((b >>> 10) & 255) / 256 * 2 * Math.PI, s = PARAMS.smin + (PARAMS.smax - PARAMS.smin) * ((b >>> 18) & 127) / 127;
  const [h, gx, gz] = groundGrad(HEIGHTS, S, x, z), L = Math.hypot(gx, 1, gz), nx = -gx / L * PARAMS.lean, nz = -gz / L * PARAMS.lean, ny = 1 + (1 / L - 1) * PARAMS.lean, l = Math.hypot(nx, ny, nz), ux = nx / l, uy = ny / l, uz = nz / l, f = 1 / Math.hypot(uz, ux, 1 + uy);
  const ax = uz * f, az = -ux * f, aw = (1 + uy) * f, sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
  return [x, h - PARAMS.sink * s, z, s, cy * ax - az * sy, aw * sy, cy * az + ax * sy, aw * cy, b & 1023, 0, 0, 0];
}
export const sceneOf = (w: World): Scene => ({ size: w.spec.size, modelParams: w.spec.balls.map(() => PARAMS), height: LAND }) as unknown as Scene;
/** a light on a device that keeps, for each block, what it was filled with last: its place and its clusters */
export async function light(w: World) {
  /** the blocks of the fine volume whose ways were traced last while a block was unknown */ const guessed = new Set<number>();
  const held = new Map<number, string[]>(), /** the last frame: the blocks filled, traced, cleared */ last = { fills: [] as number[], traces: [] as number[], clears: [] as number[], /** a bit for each block that is known, when the frame had work for the GPU */ known: null as Uint32Array | null }, names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'];
  interface Buf { label: string } let jobs = new Uint32Array(0), blocks = new Int32Array(0), jobN = 0;
  const pass = new Proxy({}, { get: () => () => {} });
  const enc = {
    beginComputePass: () => pass, copyBufferToTexture() {},
    clearBuffer(b: Buf, from: number, n: number) {
      if (b.label === 'gi voxels') { last.clears.push(from / (BLOCK * 4)); held.delete(from / (BLOCK * 4)); guessed.delete(from / (BLOCK * 4)); }
      if (b.label === 'gi splats') for (let k = 0; k < n / (BLOCK * ACC); k++) {
        const word = blocks[4 * k + 3]!, l = [`at ${blocks.slice(4 * k, 4 * k + 3).join()}`]; for (let i = 0; i < jobN; i++) if ((jobs[4 * i + 3]! & 255) === k) l.push([jobs[4 * i], jobs[4 * i + 1], jobs[4 * i + 2], jobs[4 * i + 3]! >>> 8].join());
        last.fills.push(word); held.set((word >> 8) * 256 + (word & 255), l.sort());
      }
    },
  };
  const queue = { writeBuffer(b: Buf, _at: number, data: Uint32Array | Int32Array, _from = 0, n = data.length ?? Infinity) { if (b.label === 'gi jobs') { jobs = Uint32Array.from(data.subarray(0, n)); jobN = n / 4; } if (b.label === 'gi place' && n > 4) last.known = Uint32Array.from(new Uint32Array(ArrayBuffer.isView(data) ? data.buffer : data, 6 * 64, 16)); if (b.label === 'gi blocks') blocks = Int32Array.from(data); } };
  const raster = { module: () => ({}), computeAsync: async () => ({ getBindGroupLayout: () => ({}) }), group: () => ({}), queue, querySet: () => null, nativeEncoder: () => enc };
  const eg = { raster, work: new Work(raster as unknown as RasterOps), buffer: (_n: number, _use: number, _a: string, _b: string, label: string): Buf => ({ label }) } as unknown as EngineGpu<'texprep'>;
  const field = (name: string, i: number, count = 1, type = 'f32') => ({ name, offset: i * 64, layout: count > 1 ? { kind: 'array', length: count, stride: 16, element: { kind: 'vector', type } } : { kind: 'vector', type: 'f32' } });
  const u = { kind: 'struct', size: 1024, fields: ['sun', 'sunCol', 'sky', 'shadow', 'map', 'land'].map((n, i) => field(n, i)) };
  const giAt = { kind: 'struct', size: 1024, fields: [...['gi', 'mid0', 'mid1', 'dark'].map((n, i) => field(n, i)), field('lo', 4, 2), field('known', 6, 4, 'u32')] };
  const pack = { wgsl: '', bindings: [{ name: 'u', group: 0, binding: 0, layout: u }, { name: 'giAt', group: 0, binding: 1, layout: giAt }], entries: names.map((name) => ({ name, stage: 'compute', bindings: [] })) } as unknown as RasterPack;
  const tex = { tex: [{}, {}, {}, {}], at: { label: 'gi place' }, views: {} } as unknown as GiTextures, any = {} as never;
  const g = new GiLight(eg, pack, w.mesh as unknown as MeshRaster, w.clusters as unknown as ClusterRaster, tex, { scene: sceneOf(w), heights: HEIGHTS, height: any, ground: () => ({ view: any, n: 1 }), shadow: any, shadowSmp: any, smp: any, voxel: 0.25, ratio: 4, texel: 0.19 });
  await g.ready;
  const plan = (x: number, z: number, y = 8, sun: readonly [number, number, number] = [0, 1, 0]): void => g.plan({ eye: [x, y, z], sun, sunCol: [1, 1, 1], sky: [1, 1, 1] });
  const frame = (x: number, z: number, sun: readonly [number, number, number] = [0, 1, 0], y = 8): void => {
    const S = g.stats, t = S.traces; jobN = 0; last.fills = []; last.traces = []; last.clears = []; last.known = null; plan(x, z, y, sun); g.record({}, { vp: new Float32Array(16), on: true, bias: 0 });
    for (let i = 0; i < S.traces - t; i++) { const word = blocks[(FILL + i) * 4 + 3]!; last.traces.push(word); if (word >> 8) continue; if (S.unseen) guessed.add(word & 255); else guessed.delete(word & 255); }
  };
  return { g, held, last, guessed, plan, frame, /** (finer pages are looked for every 12 frames) */ rest(x: number, z: number, y = 8): void { for (let i = 0, still = 0; still < 13; i++) { if (i > 20000) throw new Error('the light finds no rest'); frame(x, z, undefined, y); still = g.atRest ? still + 1 : 0; } } };
}
