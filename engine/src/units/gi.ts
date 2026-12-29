// The indirect light that follows a moving sun (docs/gi.md; shaders/gi.shade.ts, lib-gi.shade.ts): what stands where, and what each frame does.
// Two nested volumes round the eye hold the scene as voxels, 128 x 64 x 128 each. They wrap: a block of 16 voxels a side keeps its place in the
// buffers while it is inside, and a block that comes in takes the place of the one that left.
// - A block is filled from the resident cluster pages (a cut of each model at half a voxel of error) and the terrain. Nothing is fetched for it.
//   It is filled again when finer pages of what stands in it have come, and when a plant in it came or went. The plants are kept by the run
//   (units/meshes.ts) that brought them, so a run that comes or goes costs its own plants, not the scene's.
// - The cells of a block are traced when it or one next to it was filled, and once more when all else is done. The coarse volume comes first:
//   until it is there the picture has the old light. A way that comes to a block that is not filled yet counts as unknown, never as the sky.
// - The light goes round in rounds of STEPS steps, each round a bounce more. ROUNDS of them follow every change (the sun, a fill, a trace), then
//   nothing runs: a scene at rest costs the reads alone.
// Who says what a frame does: the kernels of units/gi-work.ts, on what the GPU holds already. The CPU says it (`plan`) with `giplan=0` alone: the two are
// compared so, and `plan` goes when the forest is measured. Each writes where the volumes lie (GiPlace) for the draws and the passes of the same frame.
import type { EngineGpu } from '../gpu/device.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, TEX, type Binding, type Buf, type Resource, type Smp, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Commands, type Kernel, type Timed } from '../gpu/work.ts';
import { groundAt, groundGrad } from '../store/plants.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { InstanceRun, MeshRaster } from './meshes.ts';
import { NEAR } from './contact.ts';
import { GiWork, GROUPS, SIZE, type GiScene } from './gi-work.ts';

/** blocks of a volume a side, voxels of a block a side, blocks of a volume */
const NB = [8, 4, 8] as const, SIDE = 16, BLOCKS = 256;
/** blocks filled, or traced, in a frame at most (the buffers' size), the clusters splatted in a frame at most */
const FILL = 12, TRACE = 24, JOBS = 32768;
/** The work of a frame: a filled block, a cluster, a traced block take this much. */
const COST = { fill: 1 / 6, cluster: 1 / 5000, trace: 1 / 8 } as const;
const STEPS = 4, ROUNDS = 8, RUN = 256, REC = 16, ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
/** the cells of a volume a side */
const CELLS = [64, 32, 64] as const;

/** what the draws bind for it (mesh.shade.ts, terrain.shade.ts): where the volumes lie (lib-gi.shade.ts GiPlace), the cells' light and the ways of its three colours, and what stands close by (units/contact.ts) */
export interface GiViews { readonly giAt: { readonly buffer: Buf }; readonly giA: View; readonly giR: View; readonly giG: View; readonly giB: View; readonly giSmp: Smp; readonly nearTex: View }
export interface GiTextures { readonly tex: readonly Tex[]; readonly near: Tex; readonly at: Buf; readonly views: GiViews }
/** along z a volume is its cells between a copy of the last and one of the first (lib-gi.shade.ts placeIn) */
const LAYERS = CELLS[2] + 2;
/** the textures of both volumes' cells (off: a texel) */
export function giTextures(eg: EngineGpu<'texprep'>, on: boolean): GiTextures {
  const size: [number, number, number] = on ? [CELLS[0], CELLS[1], 2 * LAYERS] : [1, 1, 1], n = size[0] * size[1] * size[2] * 4, wide = on ? NEAR : [1, 1];
  const tex = (['rgb9e5ufloat', 'rgba8snorm', 'rgba8snorm', 'rgba8snorm'] as const).map((format, i) => eg.rawTexture({ size, format, dimension: '3d', usage: TEX.READ | TEX.COPY_DST, label: 'gi cells ' + i }, n, 'images', 'gi'));
  const near = eg.rawTexture({ size: [...wide], format: 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'contact' }, wide[0]! * wide[1]! * 4, 'images', 'gi'), v = tex.map((t) => viewOf(t));
  const at = eg.buffer(SIZE.place, BUF.UNIFORM | BUF.STORAGE | BUF.COPY_DST, 'images', 'gi', 'gi place');
  return { tex, near, at, views: { giAt: { buffer: at }, giA: v[0]!, giR: v[1]!, giG: v[2]!, giB: v[3]!, giSmp: eg.nativeSampler('volume'), nearTex: viewOf(near) } };
}

/** the lowest block of a volume whose middle follows the eye e (in blocks): it moves when the eye is `slack` off the middle */
export function follow(was: number | null, e: number, n: number, slack = 0.75): number {
  return was !== null && Math.abs(e - (was + n / 2)) <= slack ? was : Math.round(e - n / 2);
}
/** the place of the block (x, y, z) in its volume's storage */
export const placeOf = (x: number, y: number, z: number): number => (x & 7) + (y & 3) * 8 + (z & 7) * 32;

/** the clusters that stand for a model in a volume */
interface Cut { readonly ver: number; /** page << 8 | cluster, whatever slot the page has */ readonly ids: readonly number[]; /** page slot << 8 | cluster */ readonly ref: Uint32Array; readonly draw: Uint32Array; /** the middle and the half sides of each, in the model's frame */ readonly box: Float32Array; /** how much coarser than wanted it is */ readonly lack: number; /** no page of the model is here: nothing is known of it */ readonly none: boolean }
type V3 = [number, number, number];
/** the matrix (row by row) of a turn */
export const turn = (x: number, y: number, z: number, w: number): Float64Array => new Float64Array([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]);
/** where a part instance (its place, size and turn in the plant's frame, 8 numbers) of the plant at p with the size s and the turn q stands */
export function stood(p: V3, s: number, q: readonly [number, number, number, number], at: ArrayLike<number>): { p: V3; s: number; m: Float64Array } {
  const m = turn(...q), [x, y, z, w] = q, X = at[4]!, Y = at[5]!, Z = at[6]!, W = at[7]!, place = (r: number): number => p[r]! + s * (m[3 * r]! * at[0]! + m[3 * r + 1]! * at[1]! + m[3 * r + 2]! * at[2]!);
  return { p: [place(0), place(1), place(2)], s: s * at[3]!, m: turn(w * X + W * x + y * Z - z * Y, w * Y + W * y + z * X - x * Z, w * Z + W * z + x * Y - y * X, w * W - x * X - y * Y - z * Z) };
}
/** what a cut is made of: parts of a clustered model (its own, or one library part that an assembly stands up) */
interface Shape { readonly j: number; readonly parts: ReadonlySet<number> }
/** a plant, or a part instance of one that no aggregate stands for: its slot among the instances, its place, size, turn (a matrix) and the ball round it */
interface Plant { readonly slot: number; /** the part instance (units/clusters.ts partInst) + 1, or 0: the plant's own parts */ readonly tag: number; /** its place among `shapes` */ readonly of: number; readonly p: readonly [number, number, number]; readonly s: number; readonly m: Float64Array; readonly c: readonly [number, number, number]; readonly r: number }
type Ball = readonly [x: number, y: number, z: number, r: number];
interface Volume { readonly vs: number; org: [number, number, number] | null; /** by place: what stands in it is known (it was filled, with pages of every model in it); to fill: 2 what stands in it, 1 its colours alone; to trace: 2 soon, 1 when all else is done; something is in it; its cells hold light; a draw in it had no colour yet; its block */ readonly seen: Uint8Array; readonly fill: Uint8Array; readonly trace: Uint8Array; readonly has: Uint8Array; readonly open: Uint8Array; readonly pale: Uint8Array; readonly at: Int32Array; /** the middle of what the textures show */ shown: [number, number, number] }
interface Plan { readonly clear: readonly number[]; readonly fills: number; readonly jobs: number; readonly traces: number; /** the first of the light's steps, and how many (0: none) */ readonly step: number; readonly steps: number; /** COST; below 0: of tracing */ readonly work: number; readonly f: GiFrame }

export interface GiFrame { /** what the volumes lie round (gi-focus.ts) */ readonly eye: ArrayLike<number>; /** a unit vector to the sun */ readonly sun: readonly number[]; readonly sunCol: readonly number[]; readonly sky: readonly number[] }
/** the far shadow map: world -> clip, whether there is one, and its depth bias */
export interface GiMap { readonly vp: ArrayLike<number>; readonly on: boolean; readonly bias: number }
export interface GiOptions {
  readonly scene: Scene; readonly heights: Uint16Array; readonly height: View;
  /** the grounds' colour images, and their number */
  readonly ground: () => { readonly view: View; readonly n: number };
  readonly shadow: View; readonly shadowSmp: Smp; readonly smp: Smp;
  /** metres a voxel of the fine volume, and how many times larger the coarse one's are */
  readonly voxel: number; readonly ratio: number;
  /** metres a texel of the far shadow map */
  readonly texel: number;
  /** the shader of units/gi-work.ts: the GPU makes the plan. Absent: the CPU does */
  readonly work?: RasterPack | undefined;
}

type Pipes = Record<'mean' | 'splat' | 'ground' | 'resolve' | 'trace' | 'relight' | 'gather' | 'spread', Kernel>;
type Gpu = Record<'wipe' | 'empty', Kernel>;
const PASSES = ['plan', 'fill', 'trace', 'light'] as const;
/** pages that came wait so many frames for each other at most, with either plan */
const CUTS = 12;
/** the first number of GiPlace while the light is made (lib-gi.shade.ts NIGH) */
const NIGH = 0.25;
/** the units of work of the GPU (lib-giplan.shade.ts UNIT) in one of COST */
const WORK = 30000;
/** the size of a texture of the cells, and what stands for no light in the first numbers of GiPlace */
const WHOLE = [CELLS[0], CELLS[1], 2 * LAYERS] as const, NONE = new Float32Array(4);
/** metres a side of a column of the ground, and its number */
const BIN = 16, axes = [0, 1, 2] as const, column = (X: number, Z: number): number => (X + 4096) * 8192 + Z + 4096;

/** How much work a frame may do: as much as takes MS on this GPU in this scene, by the times of the last frames. A slow frame counts at
 *  once and is forgotten slowly. Before the first time is known, and on a GPU that gives none, it is half of a unit (COST), and never more than MOST. */
const MS = 1.7, MOST = 3;
export class Pace {
  room = 0.5; #each = 0;
  seen(ms: number, work: number): void {
    if (work < 0.2) return;   // (such a frame says little: the light's own passes are most of it)
    const each = ms / work; this.#each = Math.max(each, this.#each + (each - this.#each) * 0.05); this.room = Math.min(Math.max(MS / this.#each, 0.25), MOST);
  }
}

export class GiLight {
  on = true;
  readonly ready: Promise<void>;
  readonly stats = { fills: 0, traces: 0, rounds: 0, /** blocks to fill and to trace */ left: [0, 0], /** blocks that nothing is known of */ unseen: 0, /** clusters splatted in the last frame that filled, and those that found no room */ jobs: 0, over: 0, bytes: 0 };
  readonly clock: PassClock;
  /** a frame fills or traces, never both: each has its own pace. last: 1 when the last of them traced; wait: the frames the light's round has waited */
  readonly #pace = [new Pace(), new Pace()] as const; #last = 1; #wait = 0;
  /** off: how far off a surface the light is read (cells). back: the share of the last round's light that the voxels take (1; 0: one bounce, a test). tight: how much less a cell takes of the cells round it */
  readonly tune = { off: 0.6, back: 0.92, tight: 0.8 };
  #live = false;
  #pipes!: Pipes;
  #u: StructData; #uBuf: Buf; #runBuf: Buf; #meanRun: Buf; readonly #place: StructData; #jobs: Buf; #blocks: Buf; #acc: Buf; #mats: Buf;
  #vol: Buf; #lamp: Buf; #full: Buf; #rays: Buf; #cells: Buf; #raw: Buf; #texels: Buf; #parts: Buf;
  #bg: Record<string, Binding> | null = null; #boundTo = -1; #boundPool: Buf | null = null; readonly #four = new Float32Array(4);
  /** the passes that the clock times, by their kind */
  readonly #timed: Readonly<Record<(typeof PASSES)[number], Timed>>;
  #meant = new Set<string>();
  readonly #coloured: Uint8Array; readonly #grounds: number; #f: GiFrame | null = null; #tick = 0;
  // ---- the plan on the GPU: what the CPU looks at to tell it that something changed
  readonly #work: GiWork | null; #kernels: Gpu | null = null;
  /** the numbers of the last look, and the last frame in which something was another one than before */
  readonly #was = new Float64Array(24).fill(NaN); #changed = 0; /** the last frame that the GPU was given */ #sent = -2; #cutAt = -CUTS; #cutOf = -1; #leftOf = -1; #told = true;
  /** the work of the last frames that the GPU told of, by frame & 7 */
  readonly #did = Array.from({ length: 8 }, () => ({ tick: -1, work: 0, traced: false, filled: false, lit: false }));
  /** the texels of each texture: all of its layers */
  readonly #texelsOf: readonly { readonly buffer: Buf; readonly offset: number; readonly bytesPerRow: number; readonly rowsPerImage: number }[];
  // ---- the plan on the CPU (`plan`). None of it is made when the GPU makes the plan (#books)
  #vols!: readonly [Volume, Volume];
  #jobWords!: Uint32Array; #blockWords!: Int32Array; /** a bit for each block that was filled */ #known!: Uint32Array;
  /** by clustered model: the part instances that no aggregate stands for (their cell has no error) */
  #loose!: readonly (readonly { readonly tag: number; readonly of: number; readonly at: Float32Array }[])[];
  /** the last block that was asked for (#jobsOf) has a model in it of which no page is here */
  #lacks = false; /** the block of the last #jobsOf holds a draw whose mean colour is not here */ #pale = false;
  /** the coarse volume has blocks that were never filled: nothing is traced then, for the ways would end there */
  #blind = true; /** what stands in the volume changed since every block was last traced */ readonly #stale: [boolean, boolean] = [true, true]; /** ways were traced while blocks were unknown */ #guessed = false;
  #todo = 0; #step = 0; /** the rounds that still follow a change of what stands here: these go fast, those of the sun alone do not */ #haste = 0; #shown = false; #light = ''; #looks = 0;
  #plan: Plan | null = null;
  #cuts!: Map<number, Cut>; #filled!: Map<number, Cut>; #shapes!: Shape[]; #placed = -1;
  /** the plants by the run that brought them, and by the columns of the ground they stand in; the balls round the library parts */
  #runs!: Map<InstanceRun, Plant[]>; #bins!: Map<number, Plant[]>; #balls!: Map<number, Ball>;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const shader = new Shader(eg.raster, pack, 'gi'), buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = BUF.STORAGE | BUF.COPY_DST;
    this.#u = shader.values('u'); this.#place = shader.values('giAt'); this.#uBuf = buf(this.#u.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'gi values');
    // the runs: volume 0, volume 1, and the first block to trace
    this.#coloured = new Uint8Array(this.#draws); const ND = this.#draws, NG = this.#grounds = o.ground().n, runs = new Uint32Array(3 * RUN / 4); runs[RUN / 4] = 1; runs[2 * RUN / 4] = FILL;
    this.#runBuf = buf(3 * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi runs'); eg.work.write(this.#runBuf, 0, runs);
    this.#meanRun = buf((ND + NG) * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi mean runs');
    this.#acc = buf(FILL * 4096 * ACC, S, 'gi splats');
    this.#mats = buf((ND + NG) * 16, S, 'gi materials');
    const V = 2 * BLOCKS;
    this.#vol = buf(V * 4096 * 4, S, 'gi voxels'); this.#lamp = buf(V * 4096 * 4, S, 'gi voxel light'); this.#full = buf(V * 64 * 8, S, 'gi bricks');
    this.#rays = buf(V * 512 * 32 * 3, S, 'gi ways'); this.#cells = buf(V * 512 * 4, S, 'gi cells'); this.#raw = buf(V * 512 * 16, S, 'gi cell light');
    const texture = LAYERS * 2 * CELLS[0] * CELLS[1] * 4; this.#texels = buf(4 * texture, S | BUF.COPY_SRC, 'gi texels');
    this.#texelsOf = [0, 1, 2, 3].map((i) => ({ buffer: this.#texels, offset: i * texture, bytesPerRow: CELLS[0] * 4, rowsPerImage: CELLS[1] }));
    this.stats.bytes += 4 * CELLS[0] * CELLS[1] * 2 * LAYERS * 4 + 2 * NEAR[0] * NEAR[1] * 4;
    // the part values of the draws, one after another: the cut's own, else a record that no job reads
    this.#parts = clusters?.partValues ?? buf(1024, S, 'gi parts');
    if (o.work) { const no = this.#mats; this.#work = new GiWork(eg, o.work, this.#scene(), { cbox: clusters?.boxes ?? no, slots: clusters?.slotOf ?? no, pinst: clusters?.partInst.buf ?? no, mats: no, heightTex: o.height, place: tex.at }); this.#work.told = () => this.#hear(); this.#jobs = this.#work.jobs; this.#blocks = this.#work.atWork; this.stats.bytes += this.#work.bytes; }
    else { this.#work = null; this.#jobs = buf(JOBS * 16, S, 'gi jobs'); this.#blocks = buf((FILL + TRACE) * 16, S, 'gi blocks'); this.#books(); }
    const names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'] as const;
    const P = Object.fromEntries(names.map((n) => [n, shader.kernel(n)])) as Pipes; this.#kernels = this.#work && { wipe: shader.kernel('wipe'), empty: shader.kernel('empty') };
    this.ready = Promise.all([made(...Object.values(P), ...Object.values(this.#kernels ?? {})), this.#work?.ready]).then(() => { this.#pipes = P; this.#live = true; });
    this.clock = new PassClock(eg, 6, 'gi'); this.#timed = Object.fromEntries(PASSES.map((k) => [k, [this.clock, k]])) as unknown as Record<(typeof PASSES)[number], Timed>;
    this.clock.seen = this.#work ? (ms, tick, by) => this.#timesOf(ms, tick, by) : (ms, work) => this.#pace[work < 0 ? 1 : 0].seen(ms, Math.abs(work));
  }
  /** what the plan on the CPU keeps */
  #books(): void {
    const { clusters, o } = this;
    const volume = (vs: number): Volume => ({ vs, org: null, seen: new Uint8Array(BLOCKS), fill: new Uint8Array(BLOCKS), trace: new Uint8Array(BLOCKS), has: new Uint8Array(BLOCKS), open: new Uint8Array(BLOCKS), pale: new Uint8Array(BLOCKS), at: new Int32Array(BLOCKS * 3).fill(1 << 30), shown: [0, 0, 0] });
    this.#jobWords = new Uint32Array(JOBS * 4); this.#blockWords = new Int32Array((FILL + TRACE) * 4); this.#known = new Uint32Array(2 * BLOCKS / 32); this.#cuts = new Map(); this.#filled = new Map(); this.#runs = new Map(); this.#bins = new Map(); this.#balls = new Map();
    this.#vols = [volume(o.voxel), volume(o.voxel * o.ratio)];
    this.#shapes = (clusters?.models ?? []).map((M, j) => ({ j, parts: new Set(M.parts) }));
    this.#loose = (clusters?.models ?? []).map((M, j) => {
      const D = clusters!.partInst.data, by = new Map<number, number>(), l: { tag: number; of: number; at: Float32Array }[] = [];
      for (let i = M.asm?.first ?? 0, e = i + (M.asm?.count ?? 0); i < e; i++) {
        if (D[16 * i + 12]! >= 0) continue; const part = D[16 * i + 13]!; let of = by.get(part); if (of === undefined) by.set(part, of = this.#shapes.push({ j, parts: new Set([part]) }) - 1);
        l.push({ tag: i + 1, of, at: D.subarray(16 * i, 16 * i + 8) });
      }
      return l;
    });
  }
  /** the records of `parts` (the grounds' colours lie after as many) */
  get #draws(): number { return Math.max(this.clusters?.draws.length ?? 0, 1); }

  /** what the plan on the CPU tells the draws (lib-gi.shade.ts GiPlace) */
  get values(): { gi: number[]; giMid0: number[]; giMid1: number[] } {
    const [a, b] = this.#vols;
    return { gi: [!this.on ? 0 : this.#shown ? 1 : NIGH, a.vs * 2, b.vs * 2, this.tune.off], giMid0: [...a.shown, 0], giMid1: [...b.shown, 0] };
  }
  /** nothing is left to do for the scene and the sun of now */
  get atRest(): boolean { return !this.on || (this.#work ? this.#calm : this.#live && this.#shown && this.#todo === 0 && !this.stats.left[0] && !this.stats.left[1]); }

  // ---- the plants, as the placement kernel stands them (place.shade.ts)
  /** the plants of the runs that came stand up, and those of the runs that went go */
  #index(): void {
    const R = this.mesh.placedRuns; if (this.#placed === this.mesh.placedVersion) return; this.#placed = this.mesh.placedVersion; if (!this.clusters) return;
    const gone: Plant[] = []; for (const [run, l] of this.#runs) if (!R.has(run)) { for (const p of l) gone.push(p); this.#runs.delete(run); }
    if (gone.length) this.#leave(gone);
    for (const run of R) if (!this.#runs.has(run)) { const l: Plant[] = []; this.#runs.set(run, l); this.#rise(run, l); }
  }
  /** the plants of a run (of one clustered model alone: `only`), with their part instances, onto the list `to` */
  #rise({ first, words }: InstanceRun, to: Plant[], only?: number): void {
    const C = this.clusters!, S = this.o.scene, H = this.o.heights, of = new Map(C.models.map((M, j) => [M.mi, j]));
    for (let i = 0; i < words.length / 2; i++) {
      const a = words[2 * i]!, b = words[2 * i + 1]!, mi = b & 1023, mj = of.get(mi); if (mj === undefined || (only !== undefined && mj !== only)) continue;
      const P = S.modelParams[mi]!, x = ((a & 16383) / 16383 - 0.5) * S.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * S.size, yaw = ((b >>> 10) & 255) / 256 * 2 * Math.PI, s = P.smin + (P.smax - P.smin) * ((b >>> 18) & 127) / 127;
      // the way up between the vertical and the ground's normal, and the turn that leads there
      const [h, gx, gz] = groundGrad(H, S, x, z), L = Math.hypot(gx, 1, gz), nx = -gx / L * P.lean, nz = -gz / L * P.lean, ny = 1 + (1 / L - 1) * P.lean, l = Math.hypot(nx, ny, nz);
      const ux = nx / l, uy = ny / l, uz = nz / l, k = 1 / Math.hypot(uz, ux, 1 + uy), ax = uz * k, az = -ux * k, aw = (1 + uy) * k, sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
      const qx = cy * ax - az * sy, qy = aw * sy, qz = cy * az + ax * sy, qw = aw * cy;
      const m = turn(qx, qy, qz, qw), p: V3 = [x, h - P.sink * s, z];
      this.#stand(to, { slot: first + i, tag: 0, of: mj, p, s, m }, this.mesh.info[mi]!.sphere);
      for (const l of this.#loose[mj]!) {
        const ball = this.#balls.get(l.of); if (!ball) continue;   // (nothing of it is here yet: #better)
        this.#stand(to, { slot: first + i, tag: l.tag, of: l.of, ...stood(p, s, [qx, qy, qz, qw], l.at) }, ball);
      }
    }
  }
  /** a plant or a part instance among the plants: the ball round it, and the columns of the ground it stands in */
  #stand(to: Plant[], o: Omit<Plant, 'c' | 'r'>, ball: ArrayLike<number>): void {
    const { p, s, m } = o, r = ball[3]! * s + 0.1, c = axes.map((e) => p[e] + s * (m[3 * e]! * ball[0]! + m[3 * e + 1]! * ball[1]! + m[3 * e + 2]! * ball[2]!)) as [number, number, number], q: Plant = { ...o, c, r };
    to.push(q); this.#anew(q); this.#columns(q, (key) => { const bin = this.#bins.get(key); if (bin) bin.push(q); else this.#bins.set(key, [q]); });
  }
  /** plants go: out of their columns */
  #leave(l: readonly Plant[]): void {
    const gone = new Set(l), keys = new Set<number>(); for (const p of l) { this.#anew(p); this.#columns(p, (key) => keys.add(key)); }
    for (const key of keys) { const bin = this.#bins.get(key)!.filter((p) => !gone.has(p)); if (bin.length) this.#bins.set(key, bin); else this.#bins.delete(key); }
  }
  #columns({ c, r }: Plant, fn: (key: number) => void): void {
    for (let X = Math.floor((c[0] - r) / BIN); X <= Math.floor((c[0] + r) / BIN); X++) for (let Z = Math.floor((c[2] - r) / BIN); Z <= Math.floor((c[2] + r) / BIN); Z++) fn(column(X, Z));
  }
  /** a plant came or went: the blocks that its ball reaches are filled again */
  #anew({ c, r }: Plant, vols: readonly Volume[] = this.#vols): void {
    for (const V of vols) {
      const o = V.org, size = V.vs * SIDE; if (!o) continue;
      const lo = (a: 0 | 1 | 2): number => Math.max(Math.floor((c[a] - r) / size), o[a]), hi = (a: 0 | 1 | 2): number => Math.min(Math.floor((c[a] + r) / size), o[a] + NB[a] - 1), X = hi(0), Y = hi(1), Z = hi(2);
      for (let x = lo(0); x <= X; x++) for (let z = lo(2); z <= Z; z++) for (let y = lo(1); y <= Y; y++) { const at = placeOf(x, y, z); V.fill[at] = 2; V.seen[at] = 0; }
    }
  }
  /** the ball round a library part, from the clusters that are here (finer ones may stand out by the error of these). Whether it is another one now */
  #enclose(of: number): boolean {
    const b = this.#cut(of, 1).box, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], was = this.#balls.get(of); if (!b.length) return false;
    for (let k = 0; k < b.length; k += 6) for (const a of axes) { lo[a] = Math.min(lo[a]!, b[k + a]! - b[k + 3 + a]!); hi[a] = Math.max(hi[a]!, b[k + a]! + b[k + 3 + a]!); }
    const h = axes.map((a) => (hi[a]! - lo[a]!) / 2), c = axes.map((a) => lo[a]! + h[a]!), r = Math.hypot(...h); if (was && Math.hypot(...axes.map((a) => c[a]! - was[a])) + r <= was[3]) return false;
    this.#balls.set(of, [c[0]!, c[1]!, c[2]!, r * 1.05 + 0.1]); return true;
  }

  /** the cut of shape `of` in volume v from the pages that are here. An aggregate's first level stands for the part instances under it */
  #cut(of: number, v: 0 | 1): Cut {
    const C = this.clusters!, mine = this.#shapes[of]!.parts, M = C.models[this.#shapes[of]!.j]!, key = of * 2 + v, ver = C.pagesVersion[M.asset]!, have = this.#cuts.get(key); if (have && have.ver === ver) return have;
    const T = this.#vols[v].vs * 0.5, b0 = C.base[M.asset]!, ref: number[] = [], draw: number[] = [], box: number[] = [], ids: number[] = [], mesh = C.o.mode === 'mesh'; let lack = 0, none = true;
    C.assets[M.asset]!.pages.forEach((_, k) => {
      const g = b0 + k, pg = C.kept[g]; if (!pg || C.usable[g] !== 1) return; none = false;
      const F = new Float32Array(pg.rec.buffer, pg.rec.byteOffset, pg.rec.length);
      for (let c = 0; c < pg.rec.length / REC; c++) {
        const r = c * REC, w13 = pg.rec[r + 13]!, part = (w13 >>> 16) & 255, err = F[r + 4]!, flags = w13 >>> 24, last = (flags & 16) !== 0; if (!mine.has(part) || (F[r + 9]! <= T && !(mesh && flags & 2))) continue;
        if ((err > T || (mesh && flags & 1)) && !last && C.usable[b0 + pg.rec[r + 10]!] === 1) continue;
        const h = c * 8, B6 = pg.box, x = B6[h + 4]!, y = B6[h + 5]!, z = B6[h + 6]!; ref.push((C.slot[g]! << 8 | c) >>> 0); draw.push(M.drawBase + part); ids.push(g * 256 + c); box.push(B6[h]!, B6[h + 1]!, B6[h + 2]!, x, y, z);
        if (err > T && !last) lack += (err / T - 1) * Math.max(x * y, y * z, z * x);
      }
    });
    const cut: Cut = { ver, ids, ref: Uint32Array.from(ref), draw: Uint32Array.from(draw), box: Float32Array.from(box), lack, none }; this.#cuts.set(key, cut); return cut;
  }
  /** finer pages have come: the blocks that the new clusters stand in, or the ones they replace stood in, are filled again */
  #better(): void {
    const C = this.clusters; if (!C) return;
    let by: Map<number, Plant[]> | null = null; const other = new Set<number>();
    this.#shapes.forEach((sh, j) => {
      const M = C.models[sh.j]!;
      for (const v of [0, 1] as const) {
        const key = j * 2 + v, was = this.#filled.get(key); if (was && (was.ver === C.pagesVersion[M.asset] || (was.lack === 0 && was.ref.length > 0))) continue;   // (nothing here yet: it is not whole)
        const cut = this.#cut(j, v), came = !!was?.none && !cut.none; if (was && !came && (was.ref.length ? cut.lack >= was.lack * (cut.lack > 0 ? 0.98 : 1) : !cut.ref.length)) continue;
        this.#filled.set(key, cut); const old = new Set(was?.ids ?? []), now = new Set(cut.ids), V = this.#vols[v];
        if (v === 1 && j >= C.models.length && this.#enclose(j)) other.add(sh.j);
        if (!by) { by = new Map(); for (const l of this.#runs.values()) for (const p of l) { const same = by.get(p.of); if (same) same.push(p); else by.set(p.of, [p]); } }
        // (its first page: each block that its ball reaches was filled without knowing it, also where none of its clusters stands)
        if (came) for (const p of by.get(j) ?? []) this.#anew(p, [V]);
        for (const p of by.get(j) ?? []) if (this.#inside(V, p)) for (let i = 0; i < cut.ref.length; i++) if (!old.has(cut.ids[i]!)) this.#mark(V, p, cut.box, i * 6);
        // (what the finer ones took the place of may have reached into other blocks)
        if (was) for (const p of by.get(j) ?? []) if (this.#inside(V, p)) for (let i = 0; i < was.ref.length; i++) if (!now.has(was.ids[i]!)) this.#mark(V, p, was.box, i * 6);
      }
    });
    // a library part came, or reaches farther than it did: the plants that are made of it stand up anew
    for (const j of other) for (const [run, l] of this.#runs) {
      const its = l.filter((p) => this.#shapes[p.of]!.j === j), now = l.filter((p) => this.#shapes[p.of]!.j !== j); if (!its.length) continue;
      this.#leave(its); this.#rise(run, now, j); this.#runs.set(run, now);
    }
  }
  #inside(V: Volume, p: Plant): boolean { const z = V.vs * SIDE; return !!V.org && axes.every((a) => p.c[a] + p.r >= V.org![a] * z && p.c[a] - p.r <= (V.org![a] + NB[a]) * z); }
  /** the blocks that box k of a plant touches are to be filled */
  #mark(V: Volume, p: Plant, box: Float32Array, k: number): void {
    const size = V.vs * SIDE, lo = [0, 0, 0], hi = [0, 0, 0], m = p.m, s = p.s;
    for (const r of axes) {
      const a = m[3 * r]!, b = m[3 * r + 1]!, e = m[3 * r + 2]!, q = p.p[r] + s * (a * box[k]! + b * box[k + 1]! + e * box[k + 2]!), h = s * (Math.abs(a) * box[k + 3]! + Math.abs(b) * box[k + 4]! + Math.abs(e) * box[k + 5]!);
      lo[r] = Math.max(Math.floor((q - h) / size), V.org![r]); hi[r] = Math.min(Math.floor((q + h) / size), V.org![r] + NB[r] - 1);
    }
    for (let z = lo[2]!; z <= hi[2]!; z++) for (let y = lo[1]!; y <= hi[1]!; y++) for (let x = lo[0]!; x <= hi[0]!; x++) V.fill[placeOf(x, y, z)] = 2;
  }

  /** the clusters of the block at (x, y, z), written from job n on (at: its place among the frame's blocks); how many */
  #jobsOf(V: Volume, v: 0 | 1, x: number, y: number, z: number, n: number, at: number): number {
    this.#lacks = this.#pale = false; if (!this.clusters) return 0;
    const size = V.vs * SIDE, lo = [x * size, y * size, z * size], hi = lo.map((a) => a + size), n0 = n, seen = new Set<Plant>(), J = this.#jobWords;
    for (let X = Math.floor(lo[0]! / BIN); X <= Math.floor(hi[0]! / BIN); X++) for (let Z = Math.floor(lo[2]! / BIN); Z <= Math.floor(hi[2]! / BIN); Z++) for (const p of this.#bins.get(column(X, Z)) ?? []) {
      if (seen.has(p)) continue; seen.add(p);
      let d = 0; for (const a of axes) d += Math.max(lo[a]! - p.c[a], p.c[a] - hi[a]!, 0) ** 2; if (d > p.r * p.r) continue;
      const cut = this.#cut(p.of, v), box = cut.box, m = p.m, s = p.s, best = this.#filled.get(p.of * 2 + v); if (cut.none) this.#lacks = true;
      // (finer pages were here and went, or none is here: when they come, this block is filled again)
      if (cut.none ? !best?.none : best?.ref.length && (!cut.ref.length || cut.lack > best.lack)) this.#filled.set(p.of * 2 + v, cut);
      for (let c = 0, k = 0; c < cut.ref.length; c++, k += 6) {
        let out = false;
        for (let r = 0; r < 3 && !out; r++) { const a = m[3 * r]!, b = m[3 * r + 1]!, e = m[3 * r + 2]!, q = p.p[r]! + s * (a * box[k]! + b * box[k + 1]! + e * box[k + 2]!), h = s * (Math.abs(a) * box[k + 3]! + Math.abs(b) * box[k + 4]! + Math.abs(e) * box[k + 5]!); out = q + h < lo[r]! || q - h > hi[r]!; }
        if (out) continue;
        if (n >= JOBS) { this.stats.over++; return n - n0; }
        J[4 * n] = cut.ref[c]!; J[4 * n + 1] = p.slot; J[4 * n + 2] = cut.draw[c]!; if (!this.#coloured[cut.draw[c]!]) this.#pale = true; J[4 * n + 3] = (p.tag << 8 | at) >>> 0; n++;
      }
    }
    return n - n0;
  }
  /** whether the ground runs through the block */
  #landIn(V: Volume, x: number, y: number, z: number): boolean {
    const S = this.o.scene, size = V.vs * SIDE, half = S.size / 2, step = size / 8; let lo = Infinity, hi = -Infinity;
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) { const X = x * size + i * step, Z = z * size + j * step; if (Math.abs(X) > half || Math.abs(Z) > half) continue; const h = groundAt(this.o.heights, S, X, Z); lo = Math.min(lo, h); hi = Math.max(hi, h); }
    return hi + step >= y * size && lo - step <= (y + 1) * size;
  }
  /** the places round `at` (itself too) whose blocks are inside */
  #round(V: Volume, at: number, fn: (k: number) => void): void {
    const [X, Y, Z] = [V.at[at * 3]!, V.at[at * 3 + 1]!, V.at[at * 3 + 2]!], o = V.org!;
    for (let z = Math.max(Z - 1, o[2]); z <= Math.min(Z + 1, o[2] + 7); z++) for (let y = Math.max(Y - 1, o[1]); y <= Math.min(Y + 1, o[1] + 3); y++) for (let x = Math.max(X - 1, o[0]); x <= Math.min(X + 1, o[0] + 7); x++) fn(placeOf(x, y, z));
  }
  /** the blocks with something to do by its weight, the heavier and then the nearer first */
  #order(eye: ArrayLike<number>, of: (V: Volume, at: number) => number): { v: 0 | 1; at: number; d: number }[] {
    const l: { v: 0 | 1; at: number; d: number }[] = [];
    for (const v of [0, 1] as const) { const V = this.#vols[v], size = V.vs * SIDE; for (let at = 0; at < BLOCKS; at++) { const w = of(V, at); if (w) l.push({ v, at, d: Math.hypot(...axes.map((a) => V.at[at * 3 + a]! + 0.5 - eye[a]! / size)) + v * 2 - w * 100 }); } }
    return l.sort((a, b) => a.d - b.d);
  }

  /** a frame begins, after the table of the usable pages is made (clusters.settle) */
  frame(f: GiFrame): void { this.#f = f; if (!this.#work) this.plan(f); }
  /** the reference: what this frame does, said by the CPU. No frame runs it unless the engine was opened with `giplan=0` */
  plan(f: GiFrame): void {
    this.#plan = null; if (!this.on || !this.#live || this.clusters?.settled === false) return;   // (a cut of pages that are not usable yet would be kept as the cut of this version)
    const clear: number[] = [], C = this.clusters, W = this.#blockWords;
    // the volumes follow the eye
    this.#vols.forEach((V, v) => {
      const size = V.vs * SIDE, was = V.org, e = [f.eye[0]! / size, f.eye[1]! / size + 0.2 * NB[1], f.eye[2]! / size], org = axes.map((a) => follow(was ? was[a] : null, e[a]!, NB[a])) as [number, number, number];
      if (was && org.every((o, a) => o === was[a])) return;
      V.org = org; let kept = 0;
      for (let z = org[2]; z < org[2] + NB[2]; z++) for (let y = org[1]; y < org[1] + NB[1]; y++) for (let x = org[0]; x < org[0] + NB[0]; x++) {
        const at = placeOf(x, y, z), k = at * 3; if (V.at[k] === x && V.at[k + 1] === y && V.at[k + 2] === z) { kept++; continue; }
        if (V.has[at]) this.#stale[v] = true;   // (ways met what stood in the block that leaves)
        V.at.set([x, y, z], k); V.fill[at] = 2; V.seen[at] = V.trace[at] = V.has[at] = V.open[at] = V.pale[at] = 0; clear.push(v * BLOCKS + at);
      }
      if (v === 1 && !kept) this.#shown = false;   // (a jump to another place: the light of the sky until its light is there)
    });
    this.#index(); if (this.#looks++ % CUTS === 0) this.#better();
    // the coarse volume first: it is there soon, and what it holds stops the ways that the fine one does not know. What only gets finer waits
    const fills = this.#order(f.eye, (V, at) => (V.fill[at] ? (V.seen[at] ? 1 : V === this.#vols[1] ? 3 : 2) : 0)); let fill = 0, jobs = 0, done = 0, work = 0;
    // one kind of heavy work a frame, in turn while both wait; every third frame at the latest belongs to the light alone
    const blind = this.#vols[1].fill.some((w, at) => w > 0 && !this.#vols[1].seen[at]), first = (V: Volume, at: number): boolean => V === this.#vols[1] && V.trace[at] === 2 && !V.open[at],
      // until the picture shows this light, the shortest way there: the coarse volume filled, then its ways, then a round
      early = !this.#shown && (blind || this.#vols[1].trace.some((_, at) => first(this.#vols[1], at))), tracing = !blind && (early || this.#last === 0) && this.#vols.some((V) => V.trace.some((w) => w > 0)), room = this.#pace[tracing ? 1 : 0].room, rest = !early && this.#todo > 0 && this.#wait >= 2;
    if (!rest && !tracing) for (const { v, at } of fills) {
      if (fill === FILL || (fill && work + COST.fill > room + 0.001)) break;
      const V = this.#vols[v], [x, y, z] = [V.at[at * 3]!, V.at[at * 3 + 1]!, V.at[at * 3 + 2]!], n = this.#jobsOf(V, v, x, y, z, jobs, fill);
      if (fill && (jobs + n >= JOBS || work + COST.fill + n * COST.cluster > room + 0.001)) break;
      const some = n > 0 || this.#landIn(V, x, y, z), had = V.has[at]!, knew = V.seen[at]!, anew = V.fill[at] === 2; V.fill[at] = 0; V.has[at] = some ? 1 : 0; V.seen[at] = this.#lacks ? 0 : 1; V.pale[at] = this.#pale ? 1 : 0; done++;
      if (some) { W.set([x * SIDE, y * SIDE, z * SIDE, v << 8 | at], fill * 4); fill++; jobs += n; work += COST.fill + n * COST.cluster; } else if (had) clear.push(v * BLOCKS + at);
      if (anew && (some || had)) { this.#round(V, at, (k) => { V.trace[k] = 2; }); this.#stale[v] = true; }
      // (an empty one: the ways that came to it before it was known found nothing out)
      else if (!knew && V.seen[at] && this.#guessed) this.#stale[v] = true;
    }
    // what a way meets may lie far off: once all are filled, every block's ways are traced again. Those of the coarse volume never enter the fine one
    if ((done && done === fills.length) || (this.#blind && !blind)) {
      const [a, b] = this.#stale; this.#vols.forEach((V, v) => { if (b || (a && v === 0)) for (let at = 0; at < BLOCKS; at++) if (V.open[at] && !V.trace[at]) V.trace[at] = 1; });
      this.#stale[0] = this.#stale[1] = false; if (!this.#vols.some((V) => V.seen.includes(0))) this.#guessed = false;   // (a model may still lack its page)
    }
    this.#blind = blind;
    const traces = this.#order(f.eye, (V, at) => (first(V, at) ? 3 : V.trace[at]!)); let trace = 0, through = 0; const pace = this.#pace[1].room;
    if (!rest && !fill && !blind) for (const { v, at } of traces) {
      if (trace === TRACE || (trace && work + COST.trace > pace + 0.001)) break; const V = this.#vols[v]; let some = false; this.#round(V, at, (k) => { if (V.has[k]) some = true; }); V.trace[at] = 0; through++;
      if (!some) { if (V.open[at]) clear.push(v * BLOCKS + at); V.open[at] = 0; continue; }
      V.open[at] = 1; W.set([V.at[at * 3]! * SIDE, V.at[at * 3 + 1]! * SIDE, V.at[at * 3 + 2]! * SIDE, v << 8 | at], (FILL + trace) * 4); trace++; work += COST.trace;
    }
    if (trace && this.#vols.some((V) => V.seen.includes(0))) this.#guessed = true;
    // (the pages: the sun's map shows its casters finer as they come. The runs: what stands outside the volumes throws its shadow into them)
    const light = [C ? [...C.pagesVersion].reduce((a, b) => a + b, 0) : 0, this.mesh.version, this.mesh.placedVersion, this.mesh.tex.size /* (a new image: its mean is found) */, ...f.sun, ...f.sunCol, ...f.sky, ...Object.values(this.tune)].join(); if (light !== this.#light || fill || trace || clear.length) { this.#todo = ROUNDS; this.#light = light; if (fill || trace || clear.length) this.#haste = ROUNDS; }
    if (work) this.#last = trace ? 1 : 0;
    // a frame that fills and traces nothing takes the whole rest of the round then; under a sun that moves alone, one step a frame
    let step = 0, steps = 0; const lit = !early && this.#todo > 0 && (rest || work <= (trace ? pace : room) / 2); this.#wait = lit || !this.#todo ? 0 : this.#wait + 1;
    if (lit) { step = this.#step; steps = this.#haste && !work ? STEPS - step : 1; this.#step = (step + steps) % STEPS; if (!this.#step) { this.#todo--; if (this.#haste) this.#haste--; this.stats.rounds++; if (!this.#shown) this.#shown = !blind && !this.#vols[1].trace.some((_, at) => first(this.#vols[1], at)); for (const V of this.#vols) V.shown = axes.map((a) => (V.org![a] + NB[a] / 2) * V.vs * SIDE) as [number, number, number]; } }
    this.stats.fills += fill; this.stats.traces += trace; if (fill) this.stats.jobs = jobs; this.stats.left = [fills.length - done, traces.length - through]; this.stats.unseen = this.#vols.reduce((n, V) => n + V.seen.reduce((k, x) => k + (x ? 0 : 1), 0), 0);
    this.#plan = { clear, fills: fill, jobs, traces: trace, step, steps, work: trace ? -work : work, f };
  }

  /** the buffer of the cluster pages, or a stand-in that nothing is read of */
  get #pool(): Buf { return this.clusters?.pool.chunks[0]?.buf ?? this.#mats; }
  #scene(): GiScene {
    const C = this.clusters, o = this.o;
    return { models: C?.models ?? [], pages: (C?.assets ?? []).map((a) => a.pages.length), base: C?.base ?? [], draws: this.#draws, parts: C?.partInst.data ?? new Float32Array(0), balls: this.mesh.info.map((m) => m.sphere), size: o.scene.size, voxel: o.voxel, ratio: o.ratio, mesh: C?.o.mode === 'mesh' };
  }
  #bind(): void {
    const pool = this.#pool; if (this.#bg && this.#boundTo === this.mesh.version && this.#boundPool === pool) return; this.#boundTo = this.mesh.version; this.#boundPool = pool;
    const b = (buffer: Buf) => ({ buffer }), run = (k: number) => ({ buffer: this.#runBuf, offset: k * RUN, size: 16 }), v = this.tex.views, P = this.#pipes;
    const r: Record<string, Resource> = { u: b(this.#uBuf), giAt: b(this.tex.at), insts: b(this.mesh.inst.insts), parts: b(this.#parts), pages: b(pool), jobs: b(this.#jobs), pinst: b(this.clusters?.partInst.buf ?? this.#mats), blocks: b(this.#blocks), acc: b(this.#acc), matsR: b(this.#mats), volW: b(this.#vol), vol: b(this.#vol), lampW: b(this.#lamp), lamp: b(this.#lamp), fullW: b(this.#full), full: b(this.#full), raysW: b(this.#rays), rays: b(this.#rays), cellW: b(this.#cells), cells: b(this.#cells), rawW: b(this.#raw), raw: b(this.#raw), texels: b(this.#texels),
      giA: v.giA, giR: v.giR, giG: v.giG, giB: v.giB, giSmp: v.giSmp, heightTex: this.o.height, shadowMap: this.o.shadow, shadowSmp: this.o.shadowSmp };
    const g = (e: keyof Pipes, k: number) => P[e].bind({ ...r, run: run(k) }, 'gi ' + e);
    this.#bg = { splat: g('splat', 0), ground: g('ground', 0), resolve: g('resolve', 0), trace: g('trace', 2), relight0: g('relight', 0), relight1: g('relight', 1), gather0: g('gather', 0), gather1: g('gather', 1), spread0: g('spread', 0), spread1: g('spread', 1) };
    const W = this.#work, K = this.#kernels; if (W && K) { W.bind(pool, this.mesh.inst.insts); this.#bg['wipe'] = K.wipe.bind({ ...r, wipes: b(W.wipes) }, 'gi wipe'); this.#bg['empty'] = K.empty.bind({ accW: b(this.#acc) }, 'gi empty'); }
  }
  /** the mean colours of the materials and grounds whose images have come. 1: one of a draw came, 2: one of a ground */
  #means(work: Commands): number {
    const G = this.o.ground(), todo: { key: string; at: number; color: View | null; layer: number }[] = [], any = [...this.mesh.tex.values()][0]?.color; if (!any) return 0;
    this.clusters?.draws.forEach((d, i) => { const t = d.mat >= 0 ? this.mesh.tex.get(d.mat) : undefined; if (t) todo.push({ key: 'draw ' + i, at: i, color: t.color, layer: 0 }); });
    for (let i = 0; i < G.n; i++) todo.push({ key: 'ground ' + i, at: this.#draws + i, color: null, layer: i });
    // the rocks with texture tiles name their mean colour, with the scene's tint on it (units/tiles.ts)
    let come = false;
    this.clusters?.draws.forEach((d, i) => { const m = d.tiles && !this.#meant.has('draw ' + i) ? this.clusters!.rockMean(i) : null; if (m) { come = true; this.#meant.add('draw ' + i); this.#coloured[i] = 1; this.eg.work.write(this.#mats, i * 16, new Float32Array([m[0]!, m[1]!, m[2]!, 1])); } });
    const now = todo.filter((t) => !this.#meant.has(t.key)); if (now.length) this.#mean(work, now, any, G.view);
    const drawn = come || now.some((t) => t.color), ground = now.some((t) => !t.color); if (this.#work) return (drawn ? 1 : 0) + (ground ? 2 : 0);
    // the blocks that were filled before a colour came. A draw's mean holds its opacity too, and without it the draw left no wall: what the ways meet
    // changes with it. A ground's mean is a colour alone
    if (drawn || ground) for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (drawn && V.pale[at]) V.fill[at] = 2; else if (ground && V.has[at] && !V.fill[at]) V.fill[at] = 1;
    return 0;
  }
  #mean(work: Commands, now: readonly { key: string; at: number; color: View | null; layer: number }[], any: View, ground: View): void {
    const P = this.#pipes.mean, cp = work.compute('gi means').use(P);
    for (const t of now) {
      this.#meant.add(t.key); if (t.color) this.#coloured[t.at] = 1; this.eg.work.write(this.#meanRun, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
      cp.bind(P.bind({ run: { buffer: this.#meanRun, offset: t.at * RUN, size: 16 }, mats: { buffer: this.#mats }, colorTex: t.color ?? any, groundTex: ground, smp: this.o.smp }, 'gi mean')).over(1);
    }
    cp.end();
  }

  /** the frame's work, after the shadow maps and before the draws that read the light */
  record(encoder: object, map: GiMap): void {
    this.clock.begin(); this.#tick++; if (!this.on) { if (this.#told) { this.#told = false; this.eg.work.write(this.tex.at, 0, NONE); } return; }
    const f = this.#f, W = this.#work; if (!W) { if (this.#plan) this.#byCpu(this.eg.work.of(encoder), this.#plan, map); return; }
    if (!f || !this.#live) return;
    if (this.clusters?.settled === false) return;   // (pages came and their table is not made: a slot may hold another page than it says)
    const work = this.eg.work.of(encoder);
    if (this.#look(work, W, f)) this.#byGpu(work, W, f, map);
  }
  #put(name: string, x: number, y: number, z: number, w: number): void { const v = this.#four; v[0] = x; v[1] = y; v[2] = z; v[3] = w; this.#u.put(name, v); }
  /** the sun, the sky, the shadow map and what else the CPU alone says */
  #values(f: GiFrame, map: GiMap): void {
    const U = this.#u, t = this.tune; this.#put('sun', f.sun[0]!, f.sun[1]!, f.sun[2]!, 0); this.#put('sunCol', f.sunCol[0]!, f.sunCol[1]!, f.sunCol[2]!, f.sunCol[3] ?? 0); this.#put('sky', f.sky[0]!, f.sky[1]!, f.sky[2]!, 0);
    U.put('shadow', map.vp); this.#put('map', this.o.texel, map.bias, map.on ? 1 : 0, 0); this.#put('land', this.o.scene.size, this.#grounds, t.back, t.tight); this.eg.work.write(this.#uBuf, 0, U.bytes);
  }

  // ---- a frame whose plan the GPU makes
  /** whether number i is another one than at the last look */
  #isNew(i: number, x: number): boolean { const w = this.#was; if (w[i] === x) return false; w[i] = x; return true; }
  /** What changed since the last frame goes into the versions. False: nothing did, and the GPU has told that nothing is left to do: such a frame
   *  would leave everything as it is */
  #look(work: Commands, W: GiWork, f: GiFrame): boolean {
    const C = this.clusters, M = this.mesh, v = W.version, t = this.tune, now = this.#tick; let some = false;
    // (a look at each draw of the scene only when an image, a page or a plant came)
    const come = this.#isNew(0, M.tex.size), again = this.#isNew(1, M.version), plants = this.#isNew(2, M.placedVersion), pages = this.#isNew(3, C?.moves ?? 0); let light = come || again || plants || pages;
    if (light) { const got = this.#means(work); if (got & 1) v.draws++; if (got & 2) v.grounds++; if (got) some = true; }
    if (plants || again) { v.plants++; W.slots = M.inst.pool.high; some = true; }
    // Pages that came may wait for each other: a cut of the clusters that were here before is still right. After a page has left its slot it is not
    if (C && C.made !== this.#cutOf && (C.left !== this.#leftOf || now - this.#cutAt >= CUTS)) { this.#cutOf = C.made; this.#leftOf = C.left; this.#cutAt = now; v.pages++; some = true; }
    for (let k = 0; k < 3; k++) { if (this.#isNew(4 + k, f.sun[k]!)) light = true; if (this.#isNew(7 + k, f.sunCol[k]!)) light = true; if (this.#isNew(10 + k, f.sky[k]!)) light = true; }
    if (this.#isNew(13, f.sunCol[3] ?? 0)) light = true; if (this.#isNew(14, t.back)) light = true; if (this.#isNew(15, t.tight)) light = true; if (this.#isNew(16, t.off)) light = true;
    if (light) { v.light++; some = true; }
    if (!this.#told) { this.#told = true; some = true; }
    // (an eye that stands where a frame has asked the GPU already moves no volume)
    let moved = false; for (let k = 0; k < 3; k++) if (this.#was[17 + k] !== f.eye[k]!) moved = true;
    if (moved && this.#leaves(W, f)) some = true;
    if (some) this.#changed = now; if (!some && this.#done) return false;
    for (let k = 0; k < 3; k++) this.#was[17 + k] = f.eye[k]!;
    return true;
  }
  /** whether a volume follows the eye to other blocks */
  #leaves(W: GiWork, f: GiFrame): boolean {
    const o = W.seen.org; for (let v = 0; v < 2; v++) for (let a = 0; a < 3; a++) { const n = NB[a]!, e = f.eye[a]! / (this.o.voxel * (v ? this.o.ratio : 1) * SIDE) + (a === 1 ? 0.2 * n : 0), at = o[4 * v + a]!; if (follow(at, e, n) !== at) return true; }
    return false;
  }
  /** the GPU has told of a frame after the last change, and nothing was left to do then */
  get #done(): boolean { const s = this.#work!.seen; return s.tick >= this.#changed && !s.todo && !s.fill && !s.trace; }
  /** The GPU has told of the last frame that it was given, that frame left nothing to do, and no page waits for the plan */
  get #calm(): boolean { return this.#done && this.#work!.seen.shown && this.#work!.seen.tick === this.#sent && (!this.clusters || this.clusters.made === this.#cutOf && this.clusters.settled !== false); }
  #byGpu(work: Commands, W: GiWork, f: GiFrame, map: GiMap): void {
    this.#bind(); this.#values(f, map); const bg = this.#bg!, P = this.#pipes, K = this.#kernels!, T = this.#timed, go = W.go, e = f.eye; W.off = this.tune.off;
    W.record(work, e[0]!, e[1]!, e[2]!, this.#pace[0].room, this.#pace[1].room, T.plan);
    work.compute('gi fill', T.fill).use(K.wipe).runBy(bg['wipe']!, go, GROUPS.wipe * 4).use(K.empty).runBy(bg['empty']!, go, GROUPS.resolve * 4).use(P.splat).runBy(bg['splat']!, go, GROUPS.splat * 4).use(P.ground).runBy(bg['ground']!, go, GROUPS.ground * 4).use(P.resolve).runBy(bg['resolve']!, go, GROUPS.resolve * 4).end();
    work.compute('gi trace', T.trace).use(P.trace).runBy(bg['trace']!, go, GROUPS.trace * 4).end();
    work.compute('gi light', T.light).use(P.relight).runBy(bg['relight0']!, go, GROUPS.relight * 4).runBy(bg['relight1']!, go, GROUPS.relight * 4 + 12)
      .use(P.gather).runBy(bg['gather0']!, go, GROUPS.gather * 4).runBy(bg['gather1']!, go, GROUPS.gather * 4).use(P.spread).runBy(bg['spread0']!, go, GROUPS.spread * 4).runBy(bg['spread1']!, go, GROUPS.spread * 4).end();
    // (whether a round ended the GPU alone knows. The texels are those of the last round until the next one ends, so a copy too many changes nothing)
    this.#copy(work); this.#sent = this.#tick; if (!W.keep(work, this.#tick)) this.#changed = this.#tick + 1;   // (no buffer was free: nobody will tell of this frame, so another one follows)
    work.time(this.clock, this.#tick);
  }
  /** the texels into the textures */
  #copy(work: Commands): void { for (let i = 0; i < 4; i++) work.fill(this.#texelsOf[i]!, this.tex.tex[i]!, undefined, WHOLE); }
  /** the frame is submitted: its numbers come some frames later */
  read(): void { this.#work?.read(); this.clock.read(); }
  /** the GPU told of a frame (units/gi-work.ts Seen) */
  #hear(): void {
    const s = this.#work!.seen, t = this.stats, d = this.#did[s.tick & 7]!; d.tick = s.tick; d.work = s.work / WORK; d.filled = s.fills > 0; d.traced = s.traces > 0; d.lit = s.steps > 0;
    t.fills = s.allFills; t.traces = s.allTraces; t.rounds = s.rounds; t.left[0] = s.fill; t.left[1] = s.trace; t.unseen = s.unseen; t.jobs = s.jobs; t.over = s.over;
  }
  /** The time of the frame `tick`. Its passes are always there, so a kind that had no work is taken out. The pace is that of the fills and the ways: the plan has a time of its own */
  #timesOf(ms: number, tick: number, by: Map<string, number>): void {
    const d = this.#did[tick & 7]!, here = d.tick === tick; if (!here || !d.filled) by.delete('fill'); if (!here || !d.traced) by.delete('trace'); if (!here || !d.lit) by.delete('light');
    if (here) this.#pace[d.traced ? 1 : 0].seen(ms - (by.get('plan') ?? 0), d.work);
  }

  // ---- a frame whose plan the CPU made
  #byCpu(work: Commands, p: Plan, map: GiMap): void {
    const G = this.#place, v = this.values; G.put('gi', v.gi); G.put('mid0', v.giMid0); G.put('mid1', v.giMid1); G.put('dark', [this.stats.unseen ? 1 : 0, 0, 0, 0]);
    this.#vols.forEach((V, i) => G.put('lo', [...V.org!.map((x) => x * SIDE), V.vs], 0, i));
    this.#known.fill(0); this.#vols.forEach((V, v) => V.seen.forEach((s, at) => { if (s) this.#known[v * 8 + (at >> 5)]! |= 1 << (at & 31); })); for (let i = 0; i < 4; i++) G.put('known', this.#known.subarray(i * 4, i * 4 + 4), 0, i);
    this.eg.work.write(this.tex.at, 0, G.bytes); this.#told = true;
    if (!p.clear.length && !p.fills && !p.traces && !p.steps) return;
    const P = this.#pipes; this.#means(work); this.#bind(); const bg = this.#bg!; this.#values(p.f, map);
    if (p.jobs) this.eg.work.write(this.#jobs, 0, this.#jobWords, p.jobs * 4);
    if (p.fills || p.traces) this.eg.work.write(this.#blocks, 0, this.#blockWords);
    for (const at of p.clear) { work.clear(this.#vol, 16384, at * 16384); work.clear(this.#lamp, 16384, at * 16384); work.clear(this.#full, 512, at * 512); work.clear(this.#cells, 2048, at * 2048); }
    if (p.fills) { work.clear(this.#acc, p.fills * 4096 * ACC); const cp = work.compute('gi fill', this.#timed.fill); if (p.jobs) cp.use(P.splat).run(bg['splat']!, p.jobs); cp.use(P.ground).run(bg['ground']!, 2, 2, p.fills).use(P.resolve).run(bg['resolve']!, 64, p.fills).end(); }
    if (p.traces) work.compute('gi trace', this.#timed.trace).use(P.trace).run(bg['trace']!, 8, p.traces).end();
    if (p.steps) {
      const a = p.step, z = a + p.steps, cp = work.compute('gi light', this.#timed.light);
      if (a < 1) cp.use(P.relight).run(bg['relight0']!, 32, 16, 32); if (a < 2 && z > 1) cp.use(P.relight).run(bg['relight1']!, 32, 16, 32);
      if (a < 3 && z > 2) cp.use(P.gather).run(bg['gather0']!, 2048).run(bg['gather1']!, 2048); if (z > 3) cp.use(P.spread).run(bg['spread0']!, 2048).run(bg['spread1']!, 2048);
      cp.end(); if (z > 3) this.#copy(work);
    }
    work.time(this.clock, p.work);
  }
}
