// The plan of the indirect light on the GPU (shaders/giplan.shade.ts, design record 0113, section 8): which blocks a frame fills and traces, and with
// what. src/units/gi.ts runs it in each frame that may have work. tools/gi/ holds it to a reference and times it.
// - The tables are written once, when the scene opens. In a frame the CPU writes `ask`: the eye, the work that the frame may do and five version
//   numbers. The commands of a frame are always the same, and the GPU says how many groups of each run.
// - What the draws and the passes of gi.shade.ts read is written by the kernels too (GiPlace), so it is right in the same frame.
// - A list that is full drops what does not fit. `asked` counts all that was asked for (over).
// - The CPU reads the state some frames late (Seen). Nothing that is drawn waits for it.
import type { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, type Binding, type Buf, type Resource, type View } from '../gpu/handles.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { made, Shader, type Commands, type Kernel, type Timed } from '../gpu/work.ts';

/** the kernels in the order of a frame, and where the groups of each lie in `go` (three words each; absent: one group in each frame) */
export const ORDER = [['follow'], ['cutCount', 0], ['cutStart', 3], ['cutFill', 0], ['enclose', 6], ['stand', 9], ['reach', 12], ['next'], ['reachParts', 15], ['next'], ['mark', 18], ['choose'], ['list', 21], ['next']] as const;
type Name = (typeof ORDER)[number][0];
/** where the groups of the passes of gi.shade.ts lie in `go`. relight: two, a volume each. wipe: the blocks to clear. see, rank, level: those of gisee.shade.ts (gi-see.ts) */
export const GROUPS = { splat: 24, ground: 27, resolve: 30, trace: 33, relight: 36, gather: 42, spread: 45, wipe: 48, finer: 51, see: 54, rank: 57, level: 60 } as const;
/** how many entries each list holds (giplan.shade.ts CUTS, ITEMS, CROWDS, JOBS). Before the cuts lie the balls of SHAPES shapes */
export const SHAPES = 4096, ROOM = { cuts: 262144, items: 262144, crowds: 16384, jobs: 32768 } as const;
/** bytes: of `ask`, of the state, of a shape, of a block (Ask, Light, Shape, Block), of a frame's blocks at work */
export const SIZE = { ask: 96, light: 304, place: 160, shape: 96, block: 64, atWork: 36 * 16 } as const;
const BLOCKS = 512, MODELS = 1024;
/** the words of `asked`: how full the lists are, and the counts of a look (lib-gifine.shade.ts) */
export const ASKS = 57;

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
/** what the GPU holds already. slots: per page of the scene its slot + 1 when it is usable, or 0 */
export interface GiInputs { readonly cbox: Buf; readonly slots: Buf; readonly pinst: Buf; readonly mats: Buf; readonly heightTex: View; /** what the draws read of the volumes (lib-gi.shade.ts GiPlace): the plan writes it */ readonly place: Buf }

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

/** what the CPU knows of the light: the state after the frame `tick` (-1: none yet) */
export interface Seen { tick: number; /** the lowest block of each volume */ readonly org: Int32Array; shown: boolean; /** rounds that still follow */ todo: number; /** blocks to fill and to trace */ fill: number; trace: number; unseen: number; rounds: number;
  /** of that frame: blocks filled, blocks traced, the light's steps, the work (lib-giplan.shade.ts UNIT) */ fills: number; traces: number; steps: number; work: number; /** cells that took a set of other ways */ sets: number; /** (giplan.shade.ts Light fine.w) such sets, or steps to them, are left */ finer: boolean; /** it took such a step */ glides: boolean; /** it looked for the cells that the picture reads */ looks: boolean;
  /** the other ways of this view: frames with sets, looks, the sets that cells took in it and since its last look, the cells on the list of that look and those that a set helps, and whether it may look again */ readonly view: { casts: number; looks: number; gone: number; spell: number; listed: number; wanted: number; open: boolean };
  /** since the start: blocks filled, blocks traced, entries that found no room. The clusters of the last frame that had some */ allFills: number; allTraces: number; over: number; jobs: number }
/** the places of the read numbers in the state (giplan.shade.ts Light), in words */
export const AT = { shown: 38, todo: 45, fills: 48, traces: 49, steps: 51, work: 52, rounds: 53, unseen: 54, left: 56, sets: 59, all: 60, fine: 64, seek: 68, gone: 72 } as const;
const ASKED = SIZE.light / 4, BACKS = 3, STEPS = 14;
/** lists of the plan that are fuller than their room lose blocks' contents: cuts, items, plants with loose part instances (the jobs are counted on the GPU) */
const lost = (asked: number, room: number): number => (asked > room ? asked - room : 0);

export class GiWork {
  readonly ready: Promise<void>;
  /** its GPU bytes */
  bytes = 0;
  /** the lists that gi.shade.ts reads (its jobs and blocks), the blocks to clear, and the groups of its passes (GROUPS) */
  readonly jobs: Buf; readonly atWork: Buf; readonly wipes: Buf; readonly go: Buf;
  /** the state of the light, what each block holds, and how much was asked of each list */
  readonly light: Buf; readonly blocks: Buf; readonly asked: Buf;
  /** the versions of what stands in the scene. A change of one has the plan look again */
  readonly version = { pages: 1, plants: 1, light: 1, /** the colours of the draws, and those of the grounds */ draws: 1, grounds: 1, /** the picture that the eye has */ view: 1 };
  /** the slots of plants to look at; how far off a surface the light is read (cells) */
  slots = 0; off = 0.6;
  /** `seen` holds a later frame now */
  told: (() => void) | null = null;
  readonly seen: Seen = { tick: -1, org: new Int32Array(8), shown: false, todo: 0, fill: 0, trace: 0, unseen: 0, rounds: 0, fills: 0, traces: 0, steps: 0, work: 0, sets: 0, finer: false, glides: false, looks: false, view: { casts: 0, looks: 0, gone: 0, spell: 0, listed: 0, wanted: 0, open: false }, allFills: 0, allTraces: 0, over: 0, jobs: 0 };
  readonly #ask: ArrayBuffer = new ArrayBuffer(SIZE.ask); readonly #f = new Float32Array(this.#ask); readonly #u = new Uint32Array(this.#ask); readonly #askBuf: Buf;
  readonly #steps: readonly { readonly kernel: Kernel; readonly name: Name; readonly at: number; bind: Binding | null }[]; readonly #own: Record<string, Resource>;
  /** the read-back buffers, the frame that each holds (-1: free), and the one that this frame was copied to */
  readonly #backs: readonly Buf[]; readonly #tick = new Int32Array(BACKS).fill(-1); #copied = -1;
  readonly #here: readonly ((b: ArrayBuffer) => void)[]; readonly #gone: readonly (() => void)[];
  #each: readonly Timed[] | null = null;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, scene: GiScene, on: GiInputs) {
    const S = BUF.STORAGE | BUF.COPY_DST, R = S | BUF.COPY_SRC, T = tablesOf(scene), shader = new Shader(eg.raster, pack, 'giplan');
    const buf = (n: number, use: number, label: string): Buf => { this.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); };
    const b = (buffer: Buf): Resource => ({ buffer });
    this.#askBuf = buf(SIZE.ask, BUF.UNIFORM | BUF.COPY_DST, 'gi ask'); this.light = buf(SIZE.light, R, 'gi state'); this.blocks = buf(BLOCKS * SIZE.block, R, 'gi block states'); this.asked = buf(ASKS * 4, R, 'gi asked');
    this.go = buf(63 * 4, R | BUF.INDIRECT, 'gi groups'); this.jobs = buf(ROOM.jobs * 16, R, 'gi jobs'); this.atWork = buf(SIZE.atWork, R, 'gi blocks'); this.wipes = buf(BLOCKS * 4, R, 'gi wipes');
    const table = buf(T.table.byteLength, S, 'gi tables'), shapes = buf(T.shapes.byteLength, S, 'gi shapes'), cuts = buf((SHAPES + ROOM.cuts) * 16, S, 'gi cuts'), items = buf(ROOM.items * 12 + ROOM.crowds * 8, S, 'gi items'), sums = buf(BLOCKS * 32, S, 'gi sums');
    eg.work.write(table, 0, T.table); eg.work.write(shapes, 0, T.shapes);
    this.#f[3] = scene.size; this.#f[6] = scene.voxel; this.#f[7] = scene.voxel * scene.ratio;
    this.#u.set([T.tour, T.count, 0, scene.mesh ? 1 : 0, T.at.tour, T.at.model, T.at.draw, T.at.loose], 12);
    this.#own = { ask: b(this.#askBuf), light: b(this.light), lightW: b(this.light), table: b(table), shapes: b(shapes), forms: b(shapes), formsW: b(shapes),
      slots: b(on.slots), cbox: b(on.cbox), pinst: b(on.pinst), mats: b(on.mats), giW: b(on.place), heightTex: on.heightTex, cuts: b(cuts), cutsW: b(cuts), items: b(items), itemsW: b(items), sums: b(sums), sumsW: b(sums), blocksW: b(this.blocks), asked: b(this.asked), go: b(this.go), jobsW: b(this.jobs), atWork: b(this.atWork), workR: b(this.atWork), wipes: b(this.wipes) };
    this.#backs = Array.from({ length: BACKS }, (_, k) => eg.buffer(SIZE.light + 24, BUF.COPY_DST | BUF.MAP_READ, 'readback', 'gi', 'gi state back ' + k));
    this.#here = this.#backs.map((_, k) => (bytes) => { this.#take(this.#tick[k]!, bytes); this.#tick[k] = -1; }); this.#gone = this.#backs.map((_, k) => () => { this.#tick[k] = -1; });
    const kernels = new Map<Name, Kernel>(); for (const [n] of ORDER) if (!kernels.has(n)) kernels.set(n, shader.kernel(n));
    this.#steps = ORDER.map(([name, at]) => ({ name, kernel: kernels.get(name)!, bind: null, at: at === undefined ? -1 : at * 4 })); this.ready = made(...kernels.values()).then(() => {});
  }
  /** the buffers of the cluster pages and of the plants, after `ready` and before the first frame, and again when one of them was made anew */
  bind(pages: Buf, insts: Buf): void {
    const own = this.#own; own['pages'] = { buffer: pages }; own['insts'] = { buffer: insts };
    for (let i = 0; i < STEPS; i++) { const s = this.#steps[i]!; s.bind = s.kernel.bind(own, 'gi ' + s.name); }
  }
  /** a measurement: every kernel has a pass of its own on this clock */
  timed(clock: PassClock | null): void { this.#each = clock && ORDER.map(([name]) => [clock, name] as const); }

  /** The kernels of a frame. room: the work that it may do when it fills, when it traces, and for other ways (gi-pace.ts) */
  record(work: Commands, x: number, y: number, z: number, fill: number, trace: number, other: number, plan?: Timed): void {
    const f = this.#f, u = this.#u, v = this.version, each = this.#each;
    f[0] = x; f[1] = y; f[2] = z; f[4] = fill; f[5] = trace; u[8] = v.pages; u[9] = v.plants; u[10] = v.light; u[11] = v.draws; u[20] = v.grounds; f[21] = this.off; f[22] = other; u[23] = v.view; u[14] = this.slots;
    if (this.slots > 1 << 20) throw new Error('more plants than an item of the plan can name'); this.eg.work.write(this.#askBuf, 0, this.#ask);
    let pass = each ? null : work.compute('gi plan', plan);
    for (let i = 0; i < STEPS; i++) {
      const s = this.#steps[i]!, p = pass ?? work.compute('gi step', each![i]); p.use(s.kernel);
      if (s.at < 0) p.run(s.bind!, 1); else p.runBy(s.bind!, this.go, s.at);
      if (!pass) p.end();
    }
    pass?.end();
  }
  /** the state after the frame `tick`, for `seen`. False: no buffer is free */
  keep(work: Commands, tick: number): boolean {
    const t = this.#tick, k = t[0]! < 0 ? 0 : t[1]! < 0 ? 1 : t[2]! < 0 ? 2 : -1; this.#copied = k; if (k < 0) return false;
    t[k] = tick; work.copy(this.light, 0, this.#backs[k]!, 0, SIZE.light); work.copy(this.asked, 0, this.#backs[k]!, SIZE.light, 24); return true;
  }
  /** the frame is submitted */
  read(): void { const k = this.#copied; this.#copied = -1; if (k >= 0) this.eg.work.read(this.#backs[k]!, this.#here[k]!).catch(this.#gone[k]); }
  #take(tick: number, bytes: ArrayBuffer): void {
    const s = this.seen, u = new Uint32Array(bytes); if (tick < s.tick) return;
    s.tick = tick; s.org[0] = u[0]!; s.org[1] = u[1]!; s.org[2] = u[2]!; s.org[4] = u[4]!; s.org[5] = u[5]!; s.org[6] = u[6]!; s.shown = u[AT.shown] !== 0; s.todo = u[AT.todo]!; s.fill = u[AT.left]!; s.trace = u[AT.left + 1]!; s.unseen = u[AT.unseen]!; s.rounds = u[AT.rounds]!;
    s.fills = u[AT.fills]!; s.traces = u[AT.traces]!; s.steps = u[AT.steps]!; s.work = u[AT.work]!; s.sets = u[AT.sets]!; s.finer = (u[AT.fine + 3]! & 1) !== 0; s.glides = (u[AT.fine + 3]! & 2) !== 0; s.looks = (u[AT.fine + 3]! & 8) !== 0; s.allFills = u[AT.all]!; s.allTraces = u[AT.all + 1]!; s.jobs = u[AT.all + 2]!;
    s.over = u[AT.all + 3]! + lost(u[ASKED]!, ROOM.cuts) + lost(u[ASKED + 1]!, ROOM.items) + lost(u[ASKED + 2]!, ROOM.crowds);
    const v = s.view; v.casts = u[AT.seek]!; v.looks = u[AT.fine]!; v.gone = u[AT.gone]!; v.spell = u[AT.gone + 1]!; v.listed = u[ASKED + 4]!; v.wanted = u[ASKED + 5]!; v.open = (u[AT.fine + 3]! & 4) !== 0;
    this.told?.();
  }
}
