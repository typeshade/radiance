// The indirect light that follows a moving sun (docs/gi.md; shaders/gi.shade.ts, lib-gi.shade.ts): what stands where, and what each frame does.
// Two nested volumes round the eye hold the scene as voxels, 128 x 64 x 128 each. They wrap: a block of 16 voxels a side keeps its place in the
// buffers while it is inside, and a block that comes in takes the place of the one that left.
// - A block is filled from the resident cluster pages (a cut of each model at half a voxel of error) and the terrain. Nothing is fetched for it.
//   It is filled again when finer pages of what stands in it have come.
// - The cells of a block are traced when it or one next to it was filled, and once more when all else is done. The coarse volume comes first:
//   until it is there the picture has the old light. A way that comes to a block that is not filled yet counts as unknown, never as the sky.
// - The light goes round in rounds of STEPS steps, each round a bounce more. ROUNDS of them follow every change (the sun, a fill, a trace), then
//   nothing runs: a scene at rest costs the reads alone.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { MeshRaster } from './meshes.ts';
import { PassClock } from './clock.ts';
import { NEAR } from './contact.ts';
import { Budget, JOBS, LIST, Standing, type Block } from './standing.ts';

const B = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 } as const;
/** blocks of a volume a side, voxels of a block a side, blocks of a volume */
const NB = [8, 4, 8] as const, SIDE = 16, BLOCKS = 256;
/** blocks filled, or traced, in a frame at most (the buffers' size) */
const FILL = 12, TRACE = 24;
/** The work of a frame: a filled block, a cluster, a traced block take this much. */
const COST = { fill: 1 / 6, cluster: 1 / 5000, trace: 1 / 8 } as const;
const STEPS = 4, ROUNDS = 8, RUN = 256, ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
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

interface Volume { readonly vs: number; org: [number, number, number] | null; /** by place: what stands in it is known (it was filled, with pages of every model in it); to fill: 2 what stands in it, 1 its colours alone; to trace: 3 as soon as nothing round it waits to be known, 2 soon, 1 when all else is done; something is in it; its cells hold light; its clusters are asked for (1) and something came to stand in it since (2: finer clusters, 3: plants came or went); its block; how far off the eye it is (blocks) */ readonly seen: Uint8Array; readonly fill: Uint8Array; readonly trace: Uint8Array; readonly has: Uint8Array; readonly open: Uint8Array; readonly late: Uint8Array; readonly at: Int32Array; readonly far: Float64Array; /** its box in metres (none yet: turned inside out) */ readonly box: Float64Array; /** the middle of what the textures show */ shown: [number, number, number] }
interface Plan { readonly clear: readonly number[]; readonly fills: number; readonly jobs: number; readonly traces: number; /** the first of the light's steps, and how many (0: none) */ readonly step: number; readonly steps: number; /** COST; below 0: of tracing */ readonly work: number; readonly f: GiFrame }

export interface GiFrame { readonly eye: readonly number[]; /** a unit vector to the sun */ readonly sun: readonly number[]; readonly sunCol: readonly number[]; readonly sky: readonly number[] }
/** the far shadow map: world -> clip, whether there is one, and its depth bias */
export interface GiMap { readonly vp: ArrayLike<number>; readonly on: boolean; readonly bias: number }
export interface GiOptions {
  readonly scene: Scene; readonly heights: Uint16Array; readonly height: GPUTextureView;
  /** where the eye is when the scene opens */
  readonly eye: readonly number[];
  /** the grounds' colour images, and their number */
  readonly ground: () => { readonly view: GPUTextureView; readonly n: number };
  readonly shadow: GPUTextureView; readonly shadowSmp: GPUSampler; readonly smp: GPUSampler;
  /** metres a voxel of the fine volume, and how many times larger the coarse one's are */
  readonly voxel: number; readonly ratio: number;
  /** metres a texel of the far shadow map */
  readonly texel: number;
}

type Pipes = Record<'mean' | 'splat' | 'ground' | 'resolve' | 'trace' | 'relight' | 'gather' | 'spread', GPUComputePipeline>;
const axes = [0, 1, 2] as const;
/** ms of the CPU that a frame's plan may take for the jobs of `Standing` alone (until the picture shows the light, and then), and with the clusters of the next blocks; the blocks that wait with their clusters found, at most */
const CPU = [0.15, 0.4, 0.7] as const, AHEAD = 96;

/** How much work a frame may do: as much as takes MS on this GPU in this scene, by the times of the last frames. A slow frame counts at
 *  once and is forgotten slowly (the first few faster: the GPU has not got up to its speed then). Before the first time is known, and on a GPU that gives none, it is half of a unit (COST), and never more than MOST. */
const MS = 1.7, MOST = 3;
export class Pace {
  room = 0.5; #each = 0; #n = 0;
  seen(ms: number, work: number): void {
    if (work < 0.2) return;   // (such a frame says little: the light's own passes are most of it)
    const each = ms / work; this.#each = Math.max(each, this.#each + (each - this.#each) * Math.max(0.05, 1 / ++this.#n)); this.room = Math.min(Math.max(MS / this.#each, 0.25), MOST);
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
  /** the coarse volume has blocks that were never filled: nothing is traced then, for the ways would end there */
  #blind = true; /** what stands in the volume changed since every block was last traced */ readonly #stale: [boolean, boolean] = [true, true];
  #todo = 0; #step = 0; /** the light came from a change of what stands here, not of the sun alone */ #haste = false; #shown = false; readonly #light = new Float64Array(16);
  /** what stands where; the blocks whose clusters are found, in the order they are filled; the one that is being asked for */
  readonly #budget = new Budget(); readonly #standing: Standing; #ready: Block[] = []; #asked: { readonly to: Block; readonly go: Generator<void, void> } | null = null; #epoch = 0;
  /** the plans made. The first ones take up one part of the work after the other: code that runs for the first time is slow */
  #age = 0;
  /** what waits: blocks to fill, blocks to trace, whether the coarse volume has blocks that were never filled, and ones that were never traced */
  #wants = { fill: 0, trace: 0, blind: true, first: true };
  #plan: Plan | null = null;
  #pick = { v: 0 as 0 | 1, at: 0 };

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const ops = eg.raster, buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = B.STORAGE | B.COPY_DST;
    this.#prog = new RasterProgram(ops, pack, 'gi');
    const volume = (vs: number): Volume => ({ vs, org: null, seen: new Uint8Array(BLOCKS), fill: new Uint8Array(BLOCKS), trace: new Uint8Array(BLOCKS), has: new Uint8Array(BLOCKS), open: new Uint8Array(BLOCKS), late: new Uint8Array(BLOCKS), far: new Float64Array(BLOCKS), box: new Float64Array([1e9, 1e9, 1e9, -1e9, -1e9, -1e9]), at: new Int32Array(BLOCKS * 3).fill(1 << 30), shown: [0, 0, 0] });
    this.#vols = [volume(o.voxel), volume(o.voxel * o.ratio)];
    this.#u = new StructData(structOf(pack, 'u')); this.#uBuf = buf(this.#u.layout.size, B.UNIFORM | B.COPY_DST, 'gi values');
    // the runs: volume 0, volume 1, and the first block to trace
    const ND = this.#draws, NG = o.ground().n, runs = new Uint32Array(3 * RUN / 4); runs[RUN / 4] = 1; runs[2 * RUN / 4] = FILL;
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
    this.#standing = new Standing(clusters, mesh, o.scene, o.heights, [o.voxel, o.voxel * o.ratio], SIDE, this.#budget, this.#mark, (v) => this.#vols[v].box);
    const names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'] as const;
    this.ready = Promise.all(names.map((e) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } }))).then((p) => { this.#pipes = Object.fromEntries(names.map((n, i) => [n, p[i]!])) as Pipes; this.#live = true; });
    this.#follow(o.eye, []); this.#ahead(performance.now() + 20000);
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

  // ---- which blocks
  /** something in the box (metres) is not what the blocks hold that it touches */
  readonly #mark = (v: 0 | 1, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, anew: boolean): void => {
    const V = this.#vols[v], o = V.org; if (!o) return; const k = 1 / (V.vs * SIDE), ax = Math.max(Math.floor(x0 * k), o[0]), bx = Math.min(Math.floor(x1 * k), o[0] + NB[0] - 1), ay = Math.max(Math.floor(y0 * k), o[1]), by = Math.min(Math.floor(y1 * k), o[1] + NB[1] - 1), az = Math.max(Math.floor(z0 * k), o[2]), bz = Math.min(Math.floor(z1 * k), o[2] + NB[2] - 1);
    for (let z = az; z <= bz; z++) for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) { const at = placeOf(x, y, z); V.fill[at] = 2; if (anew) V.seen[at] = 0; if (V.late[at] && V.late[at] !== 3) V.late[at] = anew ? 3 : 2; }
  };
  /** the volumes follow the eye. The storage of the blocks that left goes to `clear` */
  #follow(eye: readonly number[], clear: number[]): void {
    for (const v of [0, 1] as const) {
      const V = this.#vols[v], size = V.vs * SIDE, was = V.org, ex = eye[0]! / size, ey = eye[1]! / size, ez = eye[2]! / size, x0 = follow(was ? was[0] : null, ex, NB[0]), y0 = follow(was ? was[1] : null, ey + 0.2 * NB[1], NB[1]), z0 = follow(was ? was[2] : null, ez, NB[2]);
      if (!was || was[0] !== x0 || was[1] !== y0 || was[2] !== z0) {
        V.org = [x0, y0, z0]; let kept = 0; for (const a of axes) { V.box[a] = V.org[a] * size; V.box[a + 3] = (V.org[a] + NB[a]) * size; }
        for (let z = z0; z < z0 + NB[2]; z++) for (let y = y0; y < y0 + NB[1]; y++) for (let x = x0; x < x0 + NB[0]; x++) {
          const at = placeOf(x, y, z), k = at * 3; if (V.at[k] === x && V.at[k + 1] === y && V.at[k + 2] === z) { kept++; continue; }
          V.at[k] = x; V.at[k + 1] = y; V.at[k + 2] = z; V.fill[at] = 2; V.seen[at] = V.trace[at] = V.has[at] = V.open[at] = 0; if (V.late[at]) V.late[at] = 3; clear.push(v * BLOCKS + at);
        }
        if (v === 1 && !kept) this.#shown = false;   // (a jump to another place: the light of the sky until its light is there)
      }
      for (let at = 0; at < BLOCKS; at++) { const x = V.at[at * 3]! + 0.5 - ex, y = V.at[at * 3 + 1]! + 0.5 - ey, z = V.at[at * 3 + 2]! + 0.5 - ez; V.far[at] = Math.sqrt(x * x + y * y + z * z) + v * 2; }
    }
  }
  /** the ways of a block of the coarse volume that never had any */
  #first(v: number, at: number): boolean { const V = this.#vols[1]; return v === 1 && V.trace[at] === 2 && !V.open[at]; }
  /** whether a block round `at` is to be filled that nothing is known of: the ways of `at` would be asked for again after that */
  #waits(V: Volume, at: number): boolean {
    const X = V.at[at * 3]!, Y = V.at[at * 3 + 1]!, Z = V.at[at * 3 + 2]!, o = V.org!;
    for (let z = Math.max(Z - 1, o[2]); z <= Math.min(Z + 1, o[2] + NB[2] - 1); z++) for (let y = Math.max(Y - 1, o[1]); y <= Math.min(Y + 1, o[1] + NB[1] - 1); y++) for (let x = Math.max(X - 1, o[0]); x <= Math.min(X + 1, o[0] + NB[0] - 1); x++) { const k = placeOf(x, y, z); if (V.fill[k] && !V.seen[k]) return true; }
    return false;
  }
  #count(): void {
    const w = this.#wants; w.fill = w.trace = 0; w.blind = w.first = false;
    for (let v = 0; v < 2; v++) { const V = this.#vols[v]!; for (let at = 0; at < BLOCKS; at++) { if (V.fill[at]) { w.fill++; if (v && !V.seen[at]) w.blind = true; } if (V.trace[at] === 3 && !this.#waits(V, at)) V.trace[at] = 2; if (V.trace[at]! % 3) { w.trace++; if (this.#first(v, at)) w.first = true; } } }
  }
  /** the block to fill next, or to trace next: the heavier and then the nearer first (`pick`). False: there is none */
  #next(fill: boolean): boolean {
    let best = Infinity;
    for (const v of [0, 1] as const) {
      const V = this.#vols[v];
      for (let at = 0; at < BLOCKS; at++) {
        // (to fill: the coarse volume first: it is there soon, and what it holds stops the ways that the fine one does not know. What only gets finer waits)
        const w = fill ? (V.fill[at] && !V.late[at] ? (V.seen[at] ? 1 : v ? 3 : 2) : 0) : this.#first(v, at) ? 3 : V.trace[at]! % 3; if (!w) continue;
        const d = V.far[at]! - w * 100; if (d < best) { best = d; this.#pick.v = v; this.#pick.at = at; }
      }
    }
    return best < Infinity;
  }
  /** the blocks round `at` (itself too): to be traced (soon), or whether something is in one of them */
  #round(V: Volume, at: number, soon: boolean): boolean {
    const X = V.at[at * 3]!, Y = V.at[at * 3 + 1]!, Z = V.at[at * 3 + 2]!, o = V.org!;
    for (let z = Math.max(Z - 1, o[2]); z <= Math.min(Z + 1, o[2] + NB[2] - 1); z++) for (let y = Math.max(Y - 1, o[1]); y <= Math.min(Y + 1, o[1] + NB[1] - 1); y++) for (let x = Math.max(X - 1, o[0]); x <= Math.min(X + 1, o[0] + NB[0] - 1); x++) { const k = placeOf(x, y, z); if (soon) V.trace[k] = 3; else if (V.has[k]) return true; }
    return false;
  }
  /** until the first frame, and for some seconds at most: what the CPU can find out by then, in pieces of 4 ms */
  #ahead(end: number): void {
    if (this.#age || performance.now() > end) return; this.#budget.start(4); setTimeout(() => this.#ahead(end), this.#standing.ahead() ? 20 : 0);
  }
  /** finds the clusters of the next blocks, until the time of the frame is used up */
  #ask(): void {
    const S = this.#standing;
    if (this.#epoch !== S.epoch) { this.#epoch = S.epoch; for (const b of this.#ready) this.#vols[b.v].late[b.at] = 0; if (this.#asked) this.#vols[this.#asked.to.v].late[this.#asked.to.at] = 0; this.#ready = []; this.#asked = null; S.top = 0; }
    for (;;) {
      if (!this.#asked) {
        if (S.top > LIST - JOBS || this.#ready.length >= AHEAD || !this.#next(true)) return;
        const { v, at } = this.#pick, V = this.#vols[v], to: Block = { v, at, from: S.top, n: 0, lacks: false }; V.late[at] = 1; this.#asked = { to, go: S.block(to, V.at[at * 3]!, V.at[at * 3 + 1]!, V.at[at * 3 + 2]!) };
      }
      const { to, go } = this.#asked, V = this.#vols[to.v];
      if (V.late[to.at] === 3) { V.late[to.at] = 0; S.top = to.from; this.#asked = null; if (this.#budget.spent(100)) return; continue; }
      if (!go.next().done) return; this.#ready.push(to); this.#asked = null; if (this.#budget.spent(100)) return;
    }
  }
  /** the first n blocks of `ready` are done with: their room in the list of jobs is free again */
  #drop(n: number): void {
    const S = this.#standing; if (n) this.#ready.splice(0, n); const b = this.#ready[0] ?? this.#asked?.to; if (!b) { S.top = 0; return; }
    const o = b.from; if (!o || S.top <= LIST - JOBS) return; S.jobs.copyWithin(0, o * 4, S.top * 4); S.top -= o; for (const r of this.#ready) r.from -= o; if (this.#asked) this.#asked.to.from -= o;
  }

  /** what this frame does: before its uniforms are written (values), after the table of the usable pages is made (clusters.settle) */
  plan(f: GiFrame): void {
    this.#plan = null; if (!this.on || !this.#live || this.clusters?.settled === false) return;   // (a cut of pages that are not usable yet would be kept as the cut of this version)
    const clear: number[] = [], C = this.clusters, W = this.#blockWords, S = this.#standing, J = this.#jobWords, B = this.#budget, t0 = B.now(), wants = this.#wants;
    this.#follow(f.eye, clear); S.look(); const age = this.#age++; if (!age) return;   // (all storage is empty still: there is nothing to clear)
    if (S.busy) { B.start(S.arriving ? CPU[2] : CPU[this.#shown ? 1 : 0]); S.work(); }
    this.#count(); if (wants.fill && age > 1 && !S.arriving) { B.start(CPU[2] - (B.now() - t0)); this.#ask(); }
    let fill = 0, jobs = 0, work = 0;
    // one kind of heavy work a frame: blocks that are found go first (each of them asks for ways again), then in turn. Every third frame at the latest
    // belongs to the light alone, or every sixth while what stands here changes: the light is not whole before all of it is traced
    const blind = wants.blind,
      // until the picture shows this light, the shortest way there: the coarse volume filled, then its ways, then a round
      early = !this.#shown && (blind || wants.first), tracing = !blind && (early || (this.#last === 0 && this.#ready.length < FILL)) && wants.trace > 0, room = this.#pace[tracing ? 1 : 0].room, rest = !early && this.#todo > 0 && this.#wait >= (this.#haste ? 5 : 2);
    let gone = 0;
    if (!rest && !tracing) for (const b of this.#ready) {
      const V = this.#vols[b.v], at = b.at, x = V.at[at * 3]!, y = V.at[at * 3 + 1]!, z = V.at[at * 3 + 2]!; if (V.late[at] === 3) { V.late[at] = 0; gone++; continue; }
      if (fill === FILL || (fill && (jobs + b.n > JOBS || work + COST.fill + b.n * COST.cluster > room + 0.001))) break; gone++;
      const some = b.n > 0 || S.landIn(b.v, x, y, z), had = V.has[at]!, anew = V.fill[at] === 2; let again = V.late[at] === 2;
      if (some) {
        for (let k = b.from * 4, e = k + b.n * 4; k < e; k += 4) { const id = S.jobs[k]!, g = id >>> 8; if (C!.usable[g] !== 1) { again = true; continue; } const j = 4 * jobs++; J[j] = (C!.slot[g]! << 8 | (id & 255)) >>> 0; J[j + 1] = S.jobs[k + 1]!; J[j + 2] = S.jobs[k + 2]!; J[j + 3] = (S.jobs[k + 3]! | fill) >>> 0; }
        const w = fill * 4; W[w] = x * SIDE; W[w + 1] = y * SIDE; W[w + 2] = z * SIDE; W[w + 3] = b.v << 8 | at; fill++; work += COST.fill + b.n * COST.cluster;
      } else if (had) clear.push(b.v * BLOCKS + at);
      V.late[at] = 0; V.fill[at] = again ? 2 : 0; V.has[at] = some ? 1 : 0; V.seen[at] = b.lacks ? 0 : 1;
      if (anew && (some || had)) { this.#round(V, at, true); this.#stale[b.v] = true; }
    }
    this.#drop(gone); if (gone) this.#count(); const busy = S.busy;
    // what a way meets may lie far off: once all are filled, every block's ways are traced again. Those of the coarse volume never enter the fine one
    if ((!wants.fill && !busy && (this.#stale[0] || this.#stale[1])) || (this.#blind && !blind)) {
      const [a, b] = this.#stale; this.#vols.forEach((V, v) => { if (b || (a && v === 0)) for (let at = 0; at < BLOCKS; at++) if (V.open[at] && !V.trace[at]) { V.trace[at] = 1; wants.trace++; } });
      this.#stale[0] = this.#stale[1] = false;
    }
    this.#blind = blind; let trace = 0; const pace = this.#pace[1].room;
    if (!rest && !fill && !blind) for (let k = 0; k < 64 && trace < TRACE && (!trace || work + COST.trace <= pace + 0.001) && this.#next(false); k++) {
      const { v, at } = this.#pick, V = this.#vols[v]; V.trace[at] = 0; wants.trace--;
      if (!this.#round(V, at, false)) { if (V.open[at]) clear.push(v * BLOCKS + at); V.open[at] = 0; continue; }
      const w = (FILL + trace) * 4; V.open[at] = 1; for (const a of axes) W[w + a] = V.at[at * 3 + a]! * SIDE; W[w + 3] = v << 8 | at; trace++; work += COST.trace;
    }
    if (this.#relit(f) || fill || trace || clear.length) { this.#todo = ROUNDS; if (fill || trace || clear.length) this.#haste = true; }
    if (work) this.#last = trace ? 1 : 0;
    // a frame that fills and traces nothing takes the whole rest of the round then; under a sun that moves alone, one step a frame
    let step = 0, steps = 0; const lit = !early && this.#todo > 0 && (rest || work <= (trace ? pace : room) / 2); this.#wait = lit || !this.#todo ? 0 : this.#wait + 1;
    if (lit) { step = this.#step; steps = this.#haste && !work ? STEPS - step : 1; this.#step = (step + steps) % STEPS; if (!this.#step) { this.#todo--; if (!this.#todo) this.#haste = false; this.stats.rounds++; if (!this.#shown) { this.#count(); this.#shown = !blind && !wants.first; } for (const V of this.#vols) for (const a of axes) V.shown[a] = (V.org![a] + NB[a] / 2) * V.vs * SIDE; } }
    let unseen = 0; for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (!V.seen[at]) unseen++;
    const T = this.stats; T.fills += fill; T.traces += trace; if (fill) T.jobs = jobs; T.left[0] = wants.fill + busy; T.left[1] = wants.trace; T.unseen = unseen; T.over = S.stats.over;
    this.#plan = { clear, fills: fill, jobs, traces: trace, step, steps, work: trace ? -work : work, f };
  }
  /** whether what lights the voxels changed since it was asked last: the sun, the sky, the numbers of `tune`, the casters in the sun's map (it shows them finer as their pages come) */
  #relit(f: GiFrame): boolean {
    const L = this.#light, C = this.clusters; let n = 0, k = 0, other = false; const put = (x: number): void => { if (L[k] !== x) { L[k] = x; other = true; } k++; };
    if (C) for (let a = 0; a < C.pagesVersion.length; a++) n += C.pagesVersion[a]!;
    put(n); put(this.mesh.version); for (let a = 0; a < 3; a++) { put(f.sun[a]!); put(f.sunCol[a]!); put(f.sky[a]!); } put(f.sunCol[3] ?? 0); put(this.tune.off); put(this.tune.back); put(this.tune.tight); return other;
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
    this.clusters?.draws.forEach((d, i) => { const m = d.tiles && !this.#meant.has('draw ' + i) ? this.clusters!.rockMean(i) : null; if (m) { come = true; this.#meant.add('draw ' + i); this.eg.raster.queue.writeBuffer(this.#mats, i * 16, new Float32Array([m[0]!, m[1]!, m[2]!, 1])); } });
    const now = todo.filter((t) => !this.#meant.has(t.key)); if (now.length) this.#mean(enc, now, any, G.view);
    if (come || now.length) for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (V.has[at] && !V.fill[at]) V.fill[at] = 1;   // (filled before the colour came)
  }
  #mean(enc: GPUCommandEncoder, now: readonly { key: string; at: number; color: GPUTextureView | null; layer: number }[], any: GPUTextureView, ground: GPUTextureView): void {
    const cp = enc.beginComputePass({ label: 'gi means' }), P = this.#pipes.mean; cp.setPipeline(P);
    for (const t of now) {
      this.#meant.add(t.key); this.eg.raster.queue.writeBuffer(this.#meanRun, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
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
