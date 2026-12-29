// The plan of the indirect light on the GPU (shaders/giplan.shade.ts, design record 0113, section 8). It is the trial of step 5: nothing in the
// engine runs it yet. tools/gi/ holds it to today's plan (gi.ts) and times it.
// - The tables are written once, when the scene opens. In a frame the CPU writes `ask`: the eye, the work that the frame may do and five version
//   numbers. The commands of a frame are always the same, and the GPU says how many groups of each run.
// - A list that is full drops what does not fit. `asked` counts all that was asked for (over).
import type { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, type Binding, type Buf, type Resource, type View } from '../gpu/handles.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { made, Shader, type Commands, type Kernel } from '../gpu/work.ts';

/** the kernels in the order of a frame, and where the groups of each lie in `go` (three words each; absent: one group in each frame) */
export const ORDER = [['follow'], ['cutCount', 0], ['cutStart', 3], ['cutFill', 0], ['enclose', 6], ['stand', 9], ['reach', 12], ['next'], ['reachParts', 15], ['next'], ['mark', 18], ['choose'], ['list', 21], ['next']] as const;
type Name = (typeof ORDER)[number][0];
/** where the groups of the passes of gi.shade.ts lie in `go`. relight: two, a volume each. wipe: the blocks to clear */
export const GROUPS = { splat: 24, ground: 27, resolve: 30, trace: 33, relight: 36, gather: 42, spread: 45, wipe: 48 } as const;
/** how many entries each list holds (giplan.shade.ts CUTS, ITEMS, CROWDS, JOBS). Before the cuts lie the balls of SHAPES shapes */
export const SHAPES = 4096, ROOM = { cuts: 262144, items: 262144, crowds: 16384, jobs: 32768 } as const;
/** bytes: of `ask`, of the state, of a shape, of a block (Ask, Light, Shape, Block), of a frame's blocks at work */
export const SIZE = { ask: 96, light: 240, shape: 96, block: 64, atWork: 36 * 16 } as const;
const BLOCKS = 512, MODELS = 1024;

/** what is fixed while a scene is open */
export interface GiScene {
  readonly models: readonly { readonly mi: number; readonly asset: number; readonly parts: readonly number[]; readonly drawBase: number; readonly asm: { readonly first: number; readonly count: number } | null }[];
  /** by asset: its pages, and the first of them in the scene */
  readonly pages: readonly number[]; readonly base: readonly number[];
  readonly draws: number;
  /** the part instances (units/clusters.ts partInst) */
  readonly parts: Float32Array;
  /** by scene model: the ball round it */
  readonly balls: readonly (ArrayLike<number> | undefined)[];
  /** metres across the terrain, a voxel of the fine volume, how many times larger the coarse one's are */
  readonly size: number; readonly voxel: number; readonly ratio: number;
  /** no voxel is drawn (geo=mesh) */
  readonly mesh: boolean;
}
/** what the GPU holds already. slots: per page of the scene its slot + 1 when it is usable, or 0. (Today's `usable` holds 1 there, and each shader asks for more than 0) */
export interface GiInputs { readonly pages: Buf; readonly cbox: Buf; readonly slots: Buf; readonly insts: Buf; readonly pinst: Buf; readonly mats: Buf; readonly heightTex: View }

/** the tables of a scene, and the first state of its shapes */
export function tablesOf(s: GiScene): { table: Uint32Array; at: { tour: number; model: number; draw: number; loose: number }; tour: number; shapes: ArrayBuffer; count: number } {
  const tour: number[] = [], first: number[] = [], loose: number[] = [], drawShape = new Uint32Array(s.draws), of = new Uint32Array(MODELS), rec: { ball: ArrayLike<number>; model: number; lib: number }[] = [];
  s.models.forEach((M, j) => {
    if (M.mi >= MODELS) throw new Error(`scene model ${M.mi}, a plant names at most ${MODELS}`);
    of[M.mi] = j + 1; rec.push({ ball: s.balls[M.mi]!, model: j, lib: 0 }); for (const p of M.parts) drawShape[M.drawBase + p] = j + 1;
    for (let k = 0; k < s.pages[M.asset]!; k++) tour.push(j, s.base[M.asset]! + k, M.drawBase, s.base[M.asset]!);
  });
  s.models.forEach((M, j) => {
    const at = loose.length / 2, by = new Map<number, number>();
    for (let i = M.asm?.first ?? 0, e = i + (M.asm?.count ?? 0); i < e; i++) {
      if (s.parts[16 * i + 12]! >= 0) continue; const part = s.parts[16 * i + 13]!; let shape = by.get(part);
      if (shape === undefined) {
        if (drawShape[M.drawBase + part]) throw new Error(`part ${part} of model ${j} is its own and a library part`);
        by.set(part, shape = rec.push({ ball: [0, 0, 0, -1], model: j, lib: 1 }) - 1); drawShape[M.drawBase + part] = shape + 1;
      }
      loose.push(i, shape);
    }
    first.push(at, loose.length / 2 - at);
  });
  if (s.parts.length / 16 >= 1 << 23 || loose.length / 2 >= 1 << 25) throw new Error('more part instances than an item of the plan can name'); if (rec.length > SHAPES) throw new Error(`${rec.length} shapes, an item of the plan names at most ${SHAPES}`);
  const at = { tour: 0, model: tour.length, draw: tour.length + MODELS + first.length, loose: tour.length + MODELS + first.length + s.draws };
  const table = new Uint32Array(at.loose + Math.max(loose.length, 2)); table.set(tour); table.set(of, at.model); table.set(first, at.model + MODELS); table.set(drawShape, at.draw); table.set(loose, at.loose);
  const shapes = new ArrayBuffer(Math.max(rec.length, 1) * SIZE.shape), F = new Float32Array(shapes), U = new Uint32Array(shapes), W = SIZE.shape / 4;
  rec.forEach((r, i) => { F.set([0, 1, 2, 3].map((k) => r.ball[k]!), i * W); U[i * W + 22] = r.model; U[i * W + 23] = r.lib; });
  return { table, at, tour: tour.length / 4, shapes, count: rec.length };
}

export class GiWork {
  readonly ready: Promise<void>;
  /** GPU bytes that today's light does not have */
  bytes = 0;
  /** the lists that gi.shade.ts reads (its jobs and blocks), the blocks to clear, and the groups of its passes (GROUPS) */
  readonly jobs: Buf; readonly atWork: Buf; readonly wipes: Buf; readonly go: Buf;
  /** the state of the light, what each block holds, and how much was asked of each list: for the read-back */
  readonly light: Buf; readonly blocks: Buf; readonly asked: Buf;
  /** the versions of what stands in the scene. A change of one has the plan look again */
  readonly version = { pages: 1, plants: 1, light: 1, /** the colours of the draws, and those of the grounds */ draws: 1, grounds: 1 };
  /** the slots of plants to look at */
  slots = 0;
  readonly #ask: ArrayBuffer = new ArrayBuffer(SIZE.ask); readonly #f = new Float32Array(this.#ask); readonly #u = new Uint32Array(this.#ask); readonly #askBuf: Buf;
  #steps: readonly { readonly name: Name; readonly kernel: Kernel; readonly bind: Binding; readonly at: number }[] = [];

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, scene: GiScene, on: GiInputs) {
    const S = BUF.STORAGE | BUF.COPY_DST, R = S | BUF.COPY_SRC, T = tablesOf(scene), shader = new Shader(eg.raster, pack, 'giplan');
    const buf = (n: number, use: number, label: string): Buf => { this.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); };
    const b = (buffer: Buf): Resource => ({ buffer });
    this.#askBuf = buf(SIZE.ask, BUF.UNIFORM | BUF.COPY_DST, 'gi ask'); this.light = buf(SIZE.light, R, 'gi state'); this.blocks = buf(BLOCKS * SIZE.block, R, 'gi block states'); this.asked = buf(16, R, 'gi asked');
    this.go = buf(51 * 4, R | BUF.INDIRECT, 'gi groups'); this.jobs = eg.buffer(ROOM.jobs * 16, R, 'images', 'gi', 'gi jobs'); this.atWork = eg.buffer(SIZE.atWork, R, 'images', 'gi', 'gi blocks'); this.wipes = buf(BLOCKS * 4, R, 'gi wipes');
    const table = buf(T.table.byteLength, S, 'gi tables'), shapes = buf(T.shapes.byteLength, S, 'gi shapes'), cuts = buf((SHAPES + ROOM.cuts) * 16, S, 'gi cuts'), items = buf(ROOM.items * 12 + ROOM.crowds * 8, S, 'gi items'), sums = buf(BLOCKS * 32, S, 'gi sums');
    eg.work.write(table, 0, T.table); eg.work.write(shapes, 0, T.shapes);
    this.#f[3] = scene.size; this.#f[6] = scene.voxel; this.#f[7] = scene.voxel * scene.ratio;
    this.#u.set([T.tour, T.count, 0, scene.mesh ? 1 : 0, T.at.tour, T.at.model, T.at.draw, T.at.loose], 12);
    const things: Record<string, Resource> = { ask: b(this.#askBuf), light: b(this.light), lightW: b(this.light), table: b(table), slots: b(on.slots), pages: b(on.pages), cbox: b(on.cbox), insts: b(on.insts), pinst: b(on.pinst), mats: b(on.mats), shapes: b(shapes), forms: b(shapes), formsW: b(shapes),
      cuts: b(cuts), cutsW: b(cuts), items: b(items), itemsW: b(items), sums: b(sums), sumsW: b(sums), blocksW: b(this.blocks), asked: b(this.asked), go: b(this.go), jobsW: b(this.jobs), atWork: b(this.atWork), workR: b(this.atWork), wipes: b(this.wipes), heightTex: on.heightTex };
    const kernels = new Map<Name, Kernel>(); for (const [n] of ORDER) if (!kernels.has(n)) kernels.set(n, shader.kernel(n));
    this.ready = made(...kernels.values()).then(() => {
      const binds = new Map([...kernels].map(([n, k]) => [n, k.bind(things, 'gi ' + n)]));
      this.#steps = ORDER.map(([name, at]) => ({ name, kernel: kernels.get(name)!, bind: binds.get(name)!, at: at === undefined ? -1 : at * 4 }));
    });
  }

  /** The kernels of a frame. room: the work that it may do when it fills, and when it traces (gi.ts Pace). each: every kernel has a pass of its own on this clock */
  record(work: Commands, x: number, y: number, z: number, fill: number, trace: number, each?: PassClock): void {
    const f = this.#f, u = this.#u, v = this.version;
    f[0] = x; f[1] = y; f[2] = z; f[4] = fill; f[5] = trace; u[8] = v.pages; u[9] = v.plants; u[10] = v.light; u[11] = v.draws; u[20] = v.grounds; u[14] = this.slots;
    if (this.slots > 1 << 20) throw new Error('more plants than an item of the plan can name'); this.eg.work.write(this.#askBuf, 0, this.#ask);
    let pass = each ? null : work.compute('gi plan');
    for (const s of this.#steps) {
      const p = pass ?? work.compute('gi ' + s.name, [each!, s.name]); p.use(s.kernel);
      if (s.at < 0) p.run(s.bind, 1); else p.runBy(s.bind, this.go, s.at);
      if (!pass) p.end();
    }
    pass?.end();
  }
}
