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
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import { groundAt, groundGrad } from '../store/plants.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { InstanceRun, MeshRaster } from './meshes.ts';
import { PassClock } from './clock.ts';
import { NEAR } from './contact.ts';

const B = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 } as const;
/** blocks of a volume a side, voxels of a block a side, blocks of a volume */
const NB = [8, 4, 8] as const, SIDE = 16, BLOCKS = 256;
/** blocks filled, or traced, in a frame at most (the buffers' size), the clusters splatted in a frame at most */
const FILL = 12, TRACE = 24, JOBS = 32768;
/** The work of a frame: a filled block, a cluster, a traced block take this much. */
const COST = { fill: 1 / 6, cluster: 1 / 5000, trace: 1 / 8 } as const;
const STEPS = 4, ROUNDS = 8, RUN = 256, REC = 16, ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
/** the cells of a volume a side */
const CELLS = [64, 32, 64] as const;

/** what the draws bind for it (mesh.shade.ts, terrain.shade.ts): the cells' light and the ways of its three colours, and what stands close by (units/contact.ts) */
export interface GiViews { readonly giA: GPUTextureView; readonly giR: GPUTextureView; readonly giG: GPUTextureView; readonly giB: GPUTextureView; readonly giSmp: GPUSampler; readonly nearTex: GPUTextureView }
export interface GiTextures { readonly tex: readonly GPUTexture[]; readonly near: GPUTexture; readonly views: GiViews }
/** along z a volume is its cells between a copy of the last and one of the first (lib-gi.shade.ts placeIn) */
const LAYERS = CELLS[2] + 2;
/** the textures of both volumes' cells (off: a texel) */
export function giTextures(eg: EngineGpu<'texprep'>, on: boolean): GiTextures {
  const size: [number, number, number] = on ? [CELLS[0], CELLS[1], 2 * LAYERS] : [1, 1, 1], n = size[0] * size[1] * size[2] * 4, wide = on ? NEAR : [1, 1];
  const tex = (['rgb9e5ufloat', 'rgba8snorm', 'rgba8snorm', 'rgba8snorm'] as const).map((format, i) => eg.rawTexture({ size, format, dimension: '3d', usage: 4 | 2 /* TEXTURE_BINDING, COPY_DST */, label: 'gi cells ' + i }, n, 'images', 'gi'));
  const near = eg.rawTexture({ size: [...wide], format: 'r32float', usage: 4 | 8 /* TEXTURE_BINDING, STORAGE_BINDING */, label: 'contact' }, wide[0]! * wide[1]! * 4, 'images', 'gi'), v = tex.map((t) => t.createView());
  return { tex, near, views: { giA: v[0]!, giR: v[1]!, giG: v[2]!, giB: v[3]!, giSmp: eg.nativeSampler('volume'), nearTex: near.createView() } };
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

export interface GiFrame { readonly eye: readonly number[]; /** a unit vector to the sun */ readonly sun: readonly number[]; readonly sunCol: readonly number[]; readonly sky: readonly number[] }
/** the far shadow map: world -> clip, whether there is one, and its depth bias */
export interface GiMap { readonly vp: ArrayLike<number>; readonly on: boolean; readonly bias: number }
export interface GiOptions {
  readonly scene: Scene; readonly heights: Uint16Array; readonly height: GPUTextureView;
  /** the grounds' colour images, and their number */
  readonly ground: () => { readonly view: GPUTextureView; readonly n: number };
  readonly shadow: GPUTextureView; readonly shadowSmp: GPUSampler; readonly smp: GPUSampler;
  /** metres a voxel of the fine volume, and how many times larger the coarse one's are */
  readonly voxel: number; readonly ratio: number;
  /** metres a texel of the far shadow map */
  readonly texel: number;
}

type Pipes = Record<'mean' | 'splat' | 'ground' | 'resolve' | 'trace' | 'relight' | 'gather' | 'spread', GPUComputePipeline>;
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
  #prog: RasterProgram; #live = false;
  #pipes!: Pipes;
  #vols: readonly [Volume, Volume];
  #u: StructData; #uBuf: GPUBuffer; #runBuf: GPUBuffer; #meanRun: GPUBuffer; #jobs: GPUBuffer; #blocks: GPUBuffer; #acc: GPUBuffer; #mats: GPUBuffer;
  #vol: GPUBuffer; #lamp: GPUBuffer; #full: GPUBuffer; #rays: GPUBuffer; #cells: GPUBuffer; #raw: GPUBuffer; #texels: GPUBuffer; #parts: GPUBuffer;
  #jobWords = new Uint32Array(JOBS * 4); #blockWords = new Int32Array((FILL + TRACE) * 4); /** a bit for each block that was filled */ readonly #known = new Uint32Array(2 * BLOCKS / 32);
  #bg: Record<string, GPUBindGroup> | null = null; #bound = '';
  #meant = new Set<string>();
  /** by clustered model: the part instances that no aggregate stands for (their cell has no error) */
  readonly #loose: readonly (readonly { readonly tag: number; readonly of: number; readonly at: Float32Array }[])[];
  /** the last block that was asked for (#jobsOf) has a model in it of which no page is here */
  #lacks = false; /** the block of the last #jobsOf holds a draw whose mean colour is not here */ #pale = false; readonly #coloured: Uint8Array;
  /** the coarse volume has blocks that were never filled: nothing is traced then, for the ways would end there */
  #blind = true; /** what stands in the volume changed since every block was last traced */ readonly #stale: [boolean, boolean] = [true, true]; /** ways were traced while blocks were unknown */ #guessed = false;
  #todo = 0; #step = 0; /** the rounds that still follow a change of what stands here: these go fast, those of the sun alone do not */ #haste = 0; #shown = false; #light = ''; #tick = 0;
  #plan: Plan | null = null;
  #cuts = new Map<number, Cut>(); #filled = new Map<number, Cut>(); #shapes: Shape[] = []; #placed = -1;
  /** the plants by the run that brought them, and by the columns of the ground they stand in; the balls round the library parts */
  readonly #runs = new Map<InstanceRun, Plant[]>(); readonly #bins = new Map<number, Plant[]>(); readonly #balls = new Map<number, Ball>();

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const ops = eg.raster, buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = B.STORAGE | B.COPY_DST;
    this.#prog = new RasterProgram(ops, pack, 'gi');
    const volume = (vs: number): Volume => ({ vs, org: null, seen: new Uint8Array(BLOCKS), fill: new Uint8Array(BLOCKS), trace: new Uint8Array(BLOCKS), has: new Uint8Array(BLOCKS), open: new Uint8Array(BLOCKS), pale: new Uint8Array(BLOCKS), at: new Int32Array(BLOCKS * 3).fill(1 << 30), shown: [0, 0, 0] });
    this.#vols = [volume(o.voxel), volume(o.voxel * o.ratio)];
    this.#u = new StructData(structOf(pack, 'u')); this.#uBuf = buf(this.#u.layout.size, B.UNIFORM | B.COPY_DST, 'gi values');
    // the runs: volume 0, volume 1, and the first block to trace
    this.#coloured = new Uint8Array(this.#draws); const ND = this.#draws, NG = o.ground().n, runs = new Uint32Array(3 * RUN / 4); runs[RUN / 4] = 1; runs[2 * RUN / 4] = FILL;
    this.#runBuf = buf(3 * RUN, B.UNIFORM | B.COPY_DST, 'gi runs'); ops.queue.writeBuffer(this.#runBuf, 0, runs);
    this.#meanRun = buf((ND + NG) * RUN, B.UNIFORM | B.COPY_DST, 'gi mean runs');
    this.#jobs = buf(JOBS * 16, S, 'gi jobs'); this.#blocks = buf((FILL + TRACE) * 16, S, 'gi blocks'); this.#acc = buf(FILL * 4096 * ACC, S, 'gi splats');
    this.#mats = buf((ND + NG) * 16, S, 'gi materials');
    const V = 2 * BLOCKS;
    this.#vol = buf(V * 4096 * 4, S, 'gi voxels'); this.#lamp = buf(V * 4096 * 4, S, 'gi voxel light'); this.#full = buf(V * 64 * 8, S, 'gi bricks');
    this.#rays = buf(V * 512 * 32 * 3, S, 'gi ways'); this.#cells = buf(V * 512 * 4, S, 'gi cells'); this.#raw = buf(V * 512 * 16, S, 'gi cell light');
    this.#texels = buf(BLOCKS * 512 * 4 * 4, S | B.COPY_SRC, 'gi texels');
    this.stats.bytes += 4 * CELLS[0] * CELLS[1] * 2 * LAYERS * 4 + 2 * NEAR[0] * NEAR[1] * 4;
    // the part values of the draws, one after another: the cut's own, else a record that no job reads
    this.#parts = clusters?.partValues ?? buf(1024, S, 'gi parts');
    this.#shapes = (clusters?.models ?? []).map((M, j) => ({ j, parts: new Set(M.parts) }));
    this.#loose = (clusters?.models ?? []).map((M, j) => {
      const D = clusters!.partInst.data, by = new Map<number, number>(), l: { tag: number; of: number; at: Float32Array }[] = [];
      for (let i = M.asm?.first ?? 0, e = i + (M.asm?.count ?? 0); i < e; i++) {
        if (D[16 * i + 12]! >= 0) continue; const part = D[16 * i + 13]!; let of = by.get(part); if (of === undefined) by.set(part, of = this.#shapes.push({ j, parts: new Set([part]) }) - 1);
        l.push({ tag: i + 1, of, at: D.subarray(16 * i, 16 * i + 8) });
      }
      return l;
    });
    const names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'] as const;
    this.ready = Promise.all(names.map((e) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } }))).then((p) => { this.#pipes = Object.fromEntries(names.map((n, i) => [n, p[i]!])) as Pipes; this.#live = true; });
    this.clock = new PassClock(eg, 6, 'gi'); this.clock.seen = (ms, work) => this.#pace[work < 0 ? 1 : 0].seen(ms, Math.abs(work));
  }
  /** the records of `parts` (the grounds' colours lie after as many) */
  get #draws(): number { return Math.max(this.clusters?.draws.length ?? 0, 1); }

  /** the frame's part of the draws' uniform (lib-common.shade.ts Frame) */
  get values(): { gi: number[]; giMid0: number[]; giMid1: number[] } {
    const [a, b] = this.#vols;
    return { gi: [this.on && this.#shown ? 1 : 0, a.vs * 2, b.vs * 2, this.tune.off], giMid0: [...a.shown, 0], giMid1: [...b.shown, 0] };
  }
  /** nothing is left to do for the scene and the sun of now */
  get atRest(): boolean { return !this.on || (this.#live && this.#shown && this.#todo === 0 && !this.stats.left[0] && !this.stats.left[1]); }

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
  #order(eye: readonly number[], of: (V: Volume, at: number) => number): { v: 0 | 1; at: number; d: number }[] {
    const l: { v: 0 | 1; at: number; d: number }[] = [];
    for (const v of [0, 1] as const) { const V = this.#vols[v], size = V.vs * SIDE; for (let at = 0; at < BLOCKS; at++) { const w = of(V, at); if (w) l.push({ v, at, d: Math.hypot(...axes.map((a) => V.at[at * 3 + a]! + 0.5 - eye[a]! / size)) + v * 2 - w * 100 }); } }
    return l.sort((a, b) => a.d - b.d);
  }

  /** what this frame does: before its uniforms are written (values), after the table of the usable pages is made (clusters.settle) */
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
    this.#index(); if (this.#tick++ % 12 === 0) this.#better();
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

  #bind(): void {
    const pool = this.clusters?.pool.chunks[0]?.buf, key = `${this.mesh.version} ${pool ? 1 : 0}`; if (this.#bg && this.#bound === key) return; this.#bound = key;
    const b = (buffer: GPUBuffer) => ({ buffer }), run = (k: number) => ({ buffer: this.#runBuf, offset: k * RUN, size: 16 }), v = this.tex.views, P = this.#pipes;
    const r: Record<string, GPUBindingResource> = { u: b(this.#uBuf), insts: b(this.mesh.inst.insts), parts: b(this.#parts), pages: b(pool ?? this.#mats), jobs: b(this.#jobs), pinst: b(this.clusters?.partInst.buf ?? this.#mats), blocks: b(this.#blocks), acc: b(this.#acc), matsR: b(this.#mats), volW: b(this.#vol), vol: b(this.#vol), lampW: b(this.#lamp), lamp: b(this.#lamp), fullW: b(this.#full), full: b(this.#full), raysW: b(this.#rays), rays: b(this.#rays), cellW: b(this.#cells), cells: b(this.#cells), rawW: b(this.#raw), raw: b(this.#raw), texels: b(this.#texels),
      giA: v.giA, giR: v.giR, giG: v.giG, giB: v.giB, giSmp: v.giSmp, heightTex: this.o.height, shadowMap: this.o.shadow, shadowSmp: this.o.shadowSmp };
    const g = (e: keyof Pipes, k: number) => this.#prog.group(P[e], [e], { ...r, run: run(k) }, 'gi ' + e);
    this.#bg = { splat: g('splat', 0), ground: g('ground', 0), resolve: g('resolve', 0), trace: g('trace', 2), relight0: g('relight', 0), relight1: g('relight', 1), gather0: g('gather', 0), gather1: g('gather', 1), spread0: g('spread', 0), spread1: g('spread', 1) };
  }
  /** the mean colours of the materials and grounds whose images have come */
  #means(enc: GPUCommandEncoder): void {
    const G = this.o.ground(), todo: { key: string; at: number; color: GPUTextureView | null; layer: number }[] = [], any = [...this.mesh.tex.values()][0]?.color; if (!any) return;
    this.clusters?.draws.forEach((d, i) => { const t = d.mat >= 0 ? this.mesh.tex.get(d.mat) : undefined; if (t) todo.push({ key: 'draw ' + i, at: i, color: t.color, layer: 0 }); });
    for (let i = 0; i < G.n; i++) todo.push({ key: 'ground ' + i, at: this.#draws + i, color: null, layer: i });
    // the rocks with texture tiles name their mean colour, with the scene's tint on it (units/tiles.ts)
    let come = false;
    this.clusters?.draws.forEach((d, i) => { const m = d.tiles && !this.#meant.has('draw ' + i) ? this.clusters!.rockMean(i) : null; if (m) { come = true; this.#meant.add('draw ' + i); this.#coloured[i] = 1; this.eg.raster.queue.writeBuffer(this.#mats, i * 16, new Float32Array([m[0]!, m[1]!, m[2]!, 1])); } });
    const now = todo.filter((t) => !this.#meant.has(t.key)); if (now.length) this.#mean(enc, now, any, G.view);
    // the blocks that were filled before a colour came. A draw's mean holds its opacity too, and without it the draw left no wall: what the ways meet
    // changes with it. A ground's mean is a colour alone
    const drawn = come || now.some((t) => t.color), ground = now.some((t) => !t.color);
    if (drawn || ground) for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (drawn && V.pale[at]) V.fill[at] = 2; else if (ground && V.has[at] && !V.fill[at]) V.fill[at] = 1;
  }
  #mean(enc: GPUCommandEncoder, now: readonly { key: string; at: number; color: GPUTextureView | null; layer: number }[], any: GPUTextureView, ground: GPUTextureView): void {
    const cp = enc.beginComputePass({ label: 'gi means' }), P = this.#pipes.mean; cp.setPipeline(P);
    for (const t of now) {
      this.#meant.add(t.key); if (t.color) this.#coloured[t.at] = 1; this.eg.raster.queue.writeBuffer(this.#meanRun, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
      cp.setBindGroup(0, this.#prog.group(P, ['mean'], { run: { buffer: this.#meanRun, offset: t.at * RUN, size: 16 }, mats: { buffer: this.#mats }, colorTex: t.color ?? any, groundTex: ground, smp: this.o.smp }, 'gi mean')); cp.dispatchWorkgroups(1);
    }
    cp.end();
  }

  /** the frame's work, after the shadow maps and before the draws that read the light */
  record(encoder: object, map: GiMap): void {
    const p = this.#plan; this.clock.begin(); if (!p || (!p.clear.length && !p.fills && !p.traces && !p.steps)) return;
    const ops = this.eg.raster, q = ops.queue, enc = ops.nativeEncoder(encoder), U = this.#u, P = this.#pipes, f = p.f, v = this.values;
    this.#means(enc); this.#bind(); const bg = this.#bg!;
    this.#vols.forEach((V, i) => U.put('lo', [...V.org!.map((x) => x * SIDE), V.vs], 0, i));
    U.put('gi', [1, v.gi[1]!, v.gi[2]!, this.tune.off]); U.put('mid0', v.giMid0); U.put('mid1', v.giMid1); U.put('sun', [...f.sun, 0]); U.put('sunCol', f.sunCol.slice(0, 4)); U.put('sky', [...f.sky, 0]);
    U.put('shadow', map.vp); U.put('map', [this.o.texel, map.bias, map.on ? 1 : 0, this.stats.unseen ? 1 : 0]); U.put('land', [this.o.scene.size, this.o.ground().n, this.tune.back, this.tune.tight]);
    this.#known.fill(0); this.#vols.forEach((V, v) => V.seen.forEach((s, at) => { if (s) this.#known[v * 8 + (at >> 5)]! |= 1 << (at & 31); })); for (let i = 0; i < 4; i++) U.put('known', this.#known.subarray(i * 4, i * 4 + 4), 0, i);
    q.writeBuffer(this.#uBuf, 0, U.bytes);
    if (p.jobs) q.writeBuffer(this.#jobs, 0, this.#jobWords, 0, p.jobs * 4);
    if (p.fills || p.traces) q.writeBuffer(this.#blocks, 0, this.#blockWords);
    for (const at of p.clear) { enc.clearBuffer(this.#vol, at * 16384, 16384); enc.clearBuffer(this.#lamp, at * 16384, 16384); enc.clearBuffer(this.#full, at * 512, 512); enc.clearBuffer(this.#cells, at * 2048, 2048); }
    const timed = (kind: string): GPUComputePassEncoder => enc.beginComputePass({ label: 'gi ' + kind, ...this.clock.pass(kind) });
    const go = (cp: GPUComputePassEncoder, e: keyof Pipes, group: string, x: number, y = 1, z = 1): void => { cp.setPipeline(P[e]); cp.setBindGroup(0, bg[group]!); cp.dispatchWorkgroups(x, y, z); };
    if (p.fills) { enc.clearBuffer(this.#acc, 0, p.fills * 4096 * ACC); const cp = timed('fill'); if (p.jobs) go(cp, 'splat', 'splat', p.jobs); go(cp, 'ground', 'ground', 2, 2, p.fills); go(cp, 'resolve', 'resolve', 64, p.fills); cp.end(); }
    if (p.traces) { const cp = timed('trace'); go(cp, 'trace', 'trace', 8, p.traces); cp.end(); }
    const on = (step: number): boolean => step >= p.step && step < p.step + p.steps;
    for (const k of [0, 1]) if (on(k)) { const cp = timed('light'); go(cp, 'relight', 'relight' + k, 32, 16, 32); cp.end(); }
    if (on(2)) { const cp = timed('light'); go(cp, 'gather', 'gather0', 2048); go(cp, 'gather', 'gather1', 2048); cp.end(); }
    if (on(3)) for (const k of [0, 1]) {
      const cp = timed('light'); go(cp, 'spread', 'spread' + k, 2048); cp.end();
      // each texture: the volume's cells, before them the last layer again and after them the first
      const layer = CELLS[0] * CELLS[1] * 4, copy = (i: number, from: number, to: number, n: number): void => enc.copyBufferToTexture({ buffer: this.#texels, offset: (i * CELLS[2] + from) * layer, bytesPerRow: CELLS[0] * 4, rowsPerImage: CELLS[1] }, { texture: this.tex.tex[i]!, origin: [0, 0, k * LAYERS + to] }, [CELLS[0], CELLS[1], n]);
      for (let i = 0; i < 4; i++) { copy(i, 0, 1, CELLS[2]); copy(i, CELLS[2] - 1, 0, 1); copy(i, 0, LAYERS - 1, 1); }
    }
    this.clock.end(enc, p.work);
  }
}
