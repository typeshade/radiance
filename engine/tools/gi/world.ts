// A scene of clustered models and of runs of plants, for the tests of the plan of the indirect light (src/units/gi-plan.test.ts) and for the pages of
// tools/gi. buffers.ts puts it on a device.
import { groundGrad } from '../../src/store/plants.ts';
import type { Scene } from '../../src/store/types.ts';

const REC = 16;
/** the plants of a tile: their slots, and two packed words for each */
export interface Run { readonly first: number; readonly count: number; readonly words: Uint32Array }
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
  const mesh = { runs: new Set<Run>(), placedVersion: 0, version: 0, info: s.balls.map((sphere) => ({ sphere })), inst: { insts: {}, pool: { high: 0 } }, tex: new Map<number, { color: object }>() };
  const clusters = {
    models: s.models, base: s.base, usable: new Uint32Array(s.pages.length), slot: Int32Array.from(s.pages, (_, g) => g), moves: 0, made: 0, left: 0,
    assets: s.base.map((b, a) => ({ pages: Array<number>((s.base[a + 1] ?? s.pages.length) - b).fill(0) })),
    partInst: { data: s.inst, buf: {} }, partValues: {}, boxes: {}, slotOf: {}, pool: { chunks: [] as { buf: object }[] }, draws: s.draws, o: { mode: s.mesh ? 'mesh' : 'compute' }, settled: true, rock: null as number[] | null, rockMean() { return this.rock; },
  };
  let slot = 0; const at = (v: number): number => Math.round((v / s.size + 0.5) * 16383);
  return {
    spec: s, mesh, clusters,
    /** page g comes (into the slot `to`) or goes */
    page(g: number, here: boolean, to = clusters.slot[g]!): void {
      if ((clusters.usable[g] === 1) === here) return;
      clusters.usable[g] = here ? 1 : 0; clusters.slot[g] = to; clusters.moves++; clusters.made++; if (!here) clusters.left++;
    },
    land(plants: readonly (readonly [model: number, x: number, z: number])[], first = slot): Run {
      const words = new Uint32Array(plants.length * 2); plants.forEach(([mi, x, z], i) => { words[2 * i] = at(x) | at(z) << 14; words[2 * i + 1] = mi | (i * 37 & 255) << 10 | (i * 11 & 127) << 18; });
      const run = { first, count: plants.length, words }; slot = Math.max(slot, first + plants.length); mesh.inst.pool.high = slot; mesh.runs.add(run); mesh.placedVersion++; return run;
    },
    drop(run: Run): void { mesh.runs.delete(run); mesh.placedVersion++; },
  };
}

export type World = ReturnType<typeof world>;
/** how the plants of each model stand, and the ground */
export const PARAMS = { smin: 0.8, smax: 1.3, lean: 0.3, sink: 0.02 }, LAND = { n: 65, min: 0, max: 12 };
export const HEIGHTS = Uint16Array.from({ length: LAND.n ** 2 }, (_, i) => 30000 + 9000 * Math.sin((i % LAND.n) / 9) * Math.cos(Math.floor(i / LAND.n) / 7));
/** the record of plant i of a run: its place, size, turn and model (shaders/place.shade.ts, with 64 bits a number) */
export function recordOf(w: World, run: Run, i: number): number[] {
  const a = run.words[2 * i]!, b = run.words[2 * i + 1]!, S = sceneOf(w), x = ((a & 16383) / 16383 - 0.5) * S.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * S.size, yaw = ((b >>> 10) & 255) / 256 * 2 * Math.PI, s = PARAMS.smin + (PARAMS.smax - PARAMS.smin) * ((b >>> 18) & 127) / 127;
  const [h, gx, gz] = groundGrad(HEIGHTS, S, x, z), L = Math.hypot(gx, 1, gz), nx = -gx / L * PARAMS.lean, nz = -gz / L * PARAMS.lean, ny = 1 + (1 / L - 1) * PARAMS.lean, l = Math.hypot(nx, ny, nz), ux = nx / l, uy = ny / l, uz = nz / l, f = 1 / Math.hypot(uz, ux, 1 + uy);
  const ax = uz * f, az = -ux * f, aw = (1 + uy) * f, sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
  return [x, h - PARAMS.sink * s, z, s, cy * ax - az * sy, aw * sy, cy * az + ax * sy, aw * cy, b & 1023, 0, 0, s];
}
export const sceneOf = (w: World): Scene => ({ size: w.spec.size, modelParams: w.spec.balls.map(() => PARAMS), height: LAND }) as unknown as Scene;
