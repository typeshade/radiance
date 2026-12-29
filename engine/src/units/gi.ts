// The indirect light that follows a moving sun (docs/gi.md; shaders/gi.shade.ts, lib-gi.shade.ts): what stands where, and what each frame does.
// Two nested volumes round the eye hold the scene as voxels, 128 x 64 x 128 each. They wrap: a block of 16 voxels a side keeps its place in the
// buffers while it is inside, and a block that comes in takes the place of the one that left.
// - A block is filled from the resident cluster pages (a cut of each model at half a voxel of error) and the terrain. Nothing is fetched for it.
//   It is filled again when finer pages of what stands in it have come, and when a plant in it came or went.
// - The cells of a block are traced when it or one next to it was filled, and once more when all else is done. The coarse volume comes first:
//   until it is there the picture has the old light. A way that comes to a block that is not filled yet counts as unknown, never as the sky.
// - The light goes round in rounds of STEPS steps, each round a bounce more. ROUNDS of them follow every change (the sun, a fill, a trace), then
//   nothing runs: a scene at rest costs the reads alone.
// The kernels of units/gi-work.ts say what a frame does, on what the GPU holds already. They write where the volumes lie (GiPlace) for the draws and
// the passes of the same frame. The CPU looks whether something changed, and records the passes.
import type { EngineGpu } from '../gpu/device.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, TEX, type Binding, type Buf, type Resource, type Smp, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Commands, type Kernel, type Timed } from '../gpu/work.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { MeshRaster } from './meshes.ts';
import { NEAR } from './contact.ts';
import { GiWork, GROUPS, SIZE, type GiScene } from './gi-work.ts';

/** blocks of a volume a side, voxels of a block a side, blocks of a volume */
const NB = [8, 4, 8] as const, SIDE = 16, BLOCKS = 256;
/** blocks filled in a frame at most (the buffers' size) */
const FILL = 12;
const RUN = 256, ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
/** the cells of a volume a side */
const CELLS = [64, 32, 64] as const;

/** what the draws bind for it (mesh.shade.ts, terrain.shade.ts): where the volumes lie (lib-gi.shade.ts GiPlace), the cells' light and the ways of its three colours, and what stands close by (units/contact.ts) */
export interface GiViews { readonly giAt: { readonly buffer: Buf }; readonly giA: View; readonly giR: View; readonly giG: View; readonly giB: View; readonly giSmp: Smp; readonly nearTex: View }
export interface GiTextures { readonly near: Tex; readonly at: Buf; readonly views: GiViews }
/** along z a volume is its cells between a copy of the last and one of the first (lib-gi.shade.ts placeIn) */
const LAYERS = CELLS[2] + 2;
/** the four textures of the cells: the light, and the ways of its red, green and blue. The format and the bytes of a texel */
const CELL_FORMATS = [['rgba16float', 8], ['rgba8snorm', 4], ['rgba8snorm', 4], ['rgba8snorm', 4]] as const;
/** the textures of both volumes' cells (off: a texel) */
export function giTextures(eg: EngineGpu<'texprep'>, on: boolean): GiTextures {
  const size: [number, number, number] = on ? [CELLS[0], CELLS[1], 2 * LAYERS] : [1, 1, 1], n = size[0] * size[1] * size[2], wide = on ? NEAR : [1, 1];
  // (the kernel `spread` writes them: they start at zero, as each texture does)
  const tex = CELL_FORMATS.map(([format, bytes], i) => eg.rawTexture({ size, format, dimension: '3d', usage: TEX.READ | TEX.STORAGE, label: 'gi cells ' + i }, n * bytes, 'images', 'gi'));
  const near = eg.rawTexture({ size: [...wide], format: 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'contact' }, wide[0]! * wide[1]! * 4, 'images', 'gi'), v = tex.map((t) => viewOf(t));
  const at = eg.buffer(SIZE.place, BUF.UNIFORM | BUF.STORAGE | BUF.COPY_DST, 'images', 'gi', 'gi place');
  return { near, at, views: { giAt: { buffer: at }, giA: v[0]!, giR: v[1]!, giG: v[2]!, giB: v[3]!, giSmp: eg.nativeSampler('volume'), nearTex: viewOf(near) } };
}

/** the lowest block of a volume whose middle follows the eye e (in blocks): it moves when the eye is `slack` off the middle */
export function follow(was: number | null, e: number, n: number, slack = 0.75): number {
  return was !== null && Math.abs(e - (was + n / 2)) <= slack ? was : Math.round(e - n / 2);
}
export interface GiFrame { /** what the volumes lie round (gi-focus.ts) */ readonly eye: ArrayLike<number>; /** a unit vector to the sun */ readonly sun: readonly number[]; readonly sunCol: readonly number[]; readonly sky: readonly number[] }
/** the far shadow map: world -> clip, whether there is one, and its depth bias */
export interface GiMap { readonly vp: ArrayLike<number>; readonly on: boolean; readonly bias: number }
export interface GiOptions {
  readonly scene: Scene; readonly height: View;
  /** the grounds' colour images, and their number */
  readonly ground: () => { readonly view: View; readonly n: number };
  readonly shadow: View; readonly shadowSmp: Smp; readonly smp: Smp;
  /** metres a voxel of the fine volume, and how many times larger the coarse one's are */
  readonly voxel: number; readonly ratio: number;
  /** metres a texel of the far shadow map */
  readonly texel: number;
  /** the shader of units/gi-work.ts */
  readonly work: RasterPack;
}

const KERNELS = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread', 'wipe', 'empty'] as const;
type Pipes = Record<(typeof KERNELS)[number], Kernel>;
const PASSES = ['plan', 'fill', 'trace', 'light'] as const;
/** pages that came wait so many frames for each other at most */
const CUTS = 12;
/** the units of work of the GPU (lib-giplan.shade.ts UNIT) in one of the pace: a filled block takes a sixth, a traced one an eighth */
const WORK = 30000;
/** what stands for no light in the first numbers of GiPlace */
const NONE = new Float32Array(4);
/** How much work a frame may do: as much as takes MS on this GPU in this scene, by the times of the last frames. A slow frame counts at
 *  once and is forgotten slowly. Before the first time is known, and on a GPU that gives none, it is half of a unit (WORK), and never more than MOST. */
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
  /** a frame fills or traces, never both: each has its own pace */
  readonly #pace = [new Pace(), new Pace()] as const;
  /** off: how far off a surface the light is read (cells). back: the share of the last round's light that the voxels take (1; 0: one bounce, a test). tight: how much less a cell takes of the cells round it */
  readonly tune = { off: 0.6, back: 0.92, tight: 0.8 };
  #live = false;
  #pipes!: Pipes;
  #u: StructData; #uBuf: Buf; #runBuf: Buf; #meanRun: Buf; #acc: Buf; #mats: Buf;
  #vol: Buf; #lamp: Buf; #full: Buf; #rays: Buf; #cells: Buf; #raw: Buf; #parts: Buf;
  #bg: Record<string, Binding> | null = null; #boundTo = -1; #boundPool: Buf | null = null; readonly #four = new Float32Array(4);
  /** the passes that the clock times, by their kind */
  readonly #timed: Readonly<Record<(typeof PASSES)[number], Timed>>;
  #meant = new Set<string>();
  readonly #grounds: number; #f: GiFrame | null = null; #tick = 0;
  // ---- the plan, and what the CPU looks at to tell it that something changed
  readonly #work: GiWork;
  /** the numbers of the last look, and the last frame in which something was another one than before */
  readonly #was = new Float64Array(24).fill(NaN); #changed = 0; /** the last frame that the GPU was given */ #sent = -2; #cutAt = -CUTS; #cutOf = -1; #leftOf = -1; #told = true;
  /** the work of the last frames that the GPU told of, by frame & 7 */
  readonly #did = Array.from({ length: 8 }, () => ({ tick: -1, work: 0, traced: false, filled: false, lit: false }));
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const shader = new Shader(eg.raster, pack, 'gi'), buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = BUF.STORAGE | BUF.COPY_DST;
    this.#u = shader.values('u'); this.#uBuf = buf(this.#u.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'gi values');
    // the runs: volume 0, volume 1, and the first block to trace
    const ND = this.#draws, NG = this.#grounds = o.ground().n, runs = new Uint32Array(3 * RUN / 4); runs[RUN / 4] = 1; runs[2 * RUN / 4] = FILL;
    this.#runBuf = buf(3 * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi runs'); eg.work.write(this.#runBuf, 0, runs);
    this.#meanRun = buf((ND + NG) * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi mean runs');
    this.#acc = buf(FILL * 4096 * ACC, S, 'gi splats');
    this.#mats = buf((ND + NG) * 16, S, 'gi materials');
    const V = 2 * BLOCKS;
    this.#vol = buf(V * 4096 * 4, S, 'gi voxels'); this.#lamp = buf(V * 4096 * 4, S, 'gi voxel light'); this.#full = buf(V * 64 * 8, S, 'gi bricks');
    this.#rays = buf(V * 512 * 32 * 3, S, 'gi ways'); this.#cells = buf(V * 512 * 4, S, 'gi cells'); this.#raw = buf(V * 512 * 16, S, 'gi cell light');
    this.stats.bytes += CELL_FORMATS.reduce((a, [, bytes]) => a + bytes, 0) * CELLS[0] * CELLS[1] * 2 * LAYERS + 2 * NEAR[0] * NEAR[1] * 4;
    // the part values of the draws, one after another: the cut's own, else a record that no job reads
    this.#parts = clusters?.partValues ?? buf(1024, S, 'gi parts');
    const no = this.#mats, W = this.#work = new GiWork(eg, o.work, this.#scene(), { cbox: clusters?.boxes ?? no, slots: clusters?.slotOf ?? no, pinst: clusters?.partInst.buf ?? no, mats: no, heightTex: o.height, place: tex.at });
    W.told = () => this.#hear(); this.stats.bytes += W.bytes;
    const P = Object.fromEntries(KERNELS.map((n) => [n, shader.kernel(n)])) as Pipes;
    this.ready = Promise.all([made(...Object.values(P)), W.ready]).then(() => { this.#pipes = P; this.#live = true; });
    this.clock = new PassClock(eg, 6, 'gi'); this.#timed = Object.fromEntries(PASSES.map((k) => [k, [this.clock, k]])) as unknown as Record<(typeof PASSES)[number], Timed>;
    this.clock.seen = (ms, tick, by) => this.#timesOf(ms, tick, by);
  }
  /** the records of `parts` (the grounds' colours lie after as many) */
  get #draws(): number { return Math.max(this.clusters?.draws.length ?? 0, 1); }

  /** nothing is left to do for the scene and the sun of now */
  get atRest(): boolean { return !this.on || this.#calm; }

  /** a frame begins, after the table of the usable pages is made (clusters.settle) */
  frame(f: GiFrame): void { this.#f = f; }
  /** the buffer of the cluster pages, or a stand-in that nothing is read of */
  get #pool(): Buf { return this.clusters?.pool.chunks[0]?.buf ?? this.#mats; }
  #scene(): GiScene {
    const C = this.clusters, o = this.o;
    return { models: C?.models ?? [], pages: (C?.assets ?? []).map((a) => a.pages.length), base: C?.base ?? [], draws: this.#draws, parts: C?.partInst.data ?? new Float32Array(0), balls: this.mesh.info.map((m) => m.sphere), size: o.scene.size, voxel: o.voxel, ratio: o.ratio, mesh: C?.o.mode === 'mesh' };
  }
  #bind(): void {
    const pool = this.#pool; if (this.#bg && this.#boundTo === this.mesh.version && this.#boundPool === pool) return; this.#boundTo = this.mesh.version; this.#boundPool = pool;
    const b = (buffer: Buf) => ({ buffer }), run = (k: number) => ({ buffer: this.#runBuf, offset: k * RUN, size: 16 }), v = this.tex.views, P = this.#pipes, W = this.#work;
    const r: Record<string, Resource> = { u: b(this.#uBuf), giAt: b(this.tex.at), insts: b(this.mesh.inst.insts), parts: b(this.#parts), pages: b(pool), jobs: b(W.jobs), pinst: b(this.clusters?.partInst.buf ?? this.#mats), blocks: b(W.atWork), acc: b(this.#acc), matsR: b(this.#mats), volW: b(this.#vol), vol: b(this.#vol), lampW: b(this.#lamp), lamp: b(this.#lamp), fullW: b(this.#full), full: b(this.#full), raysW: b(this.#rays), rays: b(this.#rays), cellW: b(this.#cells), cells: b(this.#cells), rawW: b(this.#raw), raw: b(this.#raw), giAW: v.giA, giRW: v.giR, giGW: v.giG, giBW: v.giB,
      giA: v.giA, giR: v.giR, giG: v.giG, giB: v.giB, giSmp: v.giSmp, heightTex: this.o.height, shadowMap: this.o.shadow, shadowSmp: this.o.shadowSmp };
    const g = (e: keyof Pipes, k: number) => P[e].bind({ ...r, run: run(k) }, 'gi ' + e);
    this.#bg = { splat: g('splat', 0), ground: g('ground', 0), resolve: g('resolve', 0), trace: g('trace', 2), relight0: g('relight', 0), relight1: g('relight', 1), gather0: g('gather', 0), gather1: g('gather', 1), spread0: g('spread', 0), spread1: g('spread', 1) };
    W.bind(pool, this.mesh.inst.insts); this.#bg['wipe'] = P.wipe.bind({ ...r, wipes: b(W.wipes) }, 'gi wipe'); this.#bg['empty'] = P.empty.bind({ accW: b(this.#acc) }, 'gi empty');
  }
  /** the mean colours of the materials and grounds whose images have come. 1: one of a draw came, 2: one of a ground */
  #means(work: Commands): number {
    const G = this.o.ground(), todo: { key: string; at: number; color: View | null; layer: number }[] = [], any = [...this.mesh.tex.values()][0]?.color; if (!any) return 0;
    this.clusters?.draws.forEach((d, i) => { const t = d.mat >= 0 ? this.mesh.tex.get(d.mat) : undefined; if (t) todo.push({ key: 'draw ' + i, at: i, color: t.color, layer: 0 }); });
    for (let i = 0; i < G.n; i++) todo.push({ key: 'ground ' + i, at: this.#draws + i, color: null, layer: i });
    // the rocks with texture tiles name their mean colour, with the scene's tint on it (units/tiles.ts)
    let come = false;
    this.clusters?.draws.forEach((d, i) => { const m = d.tiles && !this.#meant.has('draw ' + i) ? this.clusters!.rockMean(i) : null; if (m) { come = true; this.#meant.add('draw ' + i); this.eg.work.write(this.#mats, i * 16, new Float32Array([m[0]!, m[1]!, m[2]!, 1])); } });
    const now = todo.filter((t) => !this.#meant.has(t.key)); if (now.length) this.#mean(work, now, any, G.view);
    return (come || now.some((t) => t.color) ? 1 : 0) + (now.some((t) => !t.color) ? 2 : 0);
  }
  #mean(work: Commands, now: readonly { key: string; at: number; color: View | null; layer: number }[], any: View, ground: View): void {
    const P = this.#pipes.mean, cp = work.compute('gi means').use(P);
    for (const t of now) {
      this.#meant.add(t.key); this.eg.work.write(this.#meanRun, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
      cp.bind(P.bind({ run: { buffer: this.#meanRun, offset: t.at * RUN, size: 16 }, mats: { buffer: this.#mats }, colorTex: t.color ?? any, groundTex: ground, smp: this.o.smp }, 'gi mean')).over(1);
    }
    cp.end();
  }

  /** the frame's work, after the shadow maps and before the draws that read the light */
  record(encoder: object, map: GiMap): void {
    this.clock.begin(); this.#tick++; if (!this.on) { if (this.#told) { this.#told = false; this.eg.work.write(this.tex.at, 0, NONE); } return; }
    const f = this.#f; if (!f || !this.#live) return;
    if (this.clusters?.settled === false) return;   // (pages came and their table is not made: a slot may hold another page than it says)
    const work = this.eg.work.of(encoder);
    if (this.#look(work, f)) this.#passes(work, f, map);
  }
  #put(name: string, x: number, y: number, z: number, w: number): void { const v = this.#four; v[0] = x; v[1] = y; v[2] = z; v[3] = w; this.#u.put(name, v); }
  /** the sun, the sky, the shadow map and what else the CPU alone says */
  #values(f: GiFrame, map: GiMap): void {
    const U = this.#u, t = this.tune; this.#put('sun', f.sun[0]!, f.sun[1]!, f.sun[2]!, 0); this.#put('sunCol', f.sunCol[0]!, f.sunCol[1]!, f.sunCol[2]!, f.sunCol[3] ?? 0); this.#put('sky', f.sky[0]!, f.sky[1]!, f.sky[2]!, 0);
    U.put('shadow', map.vp); this.#put('map', this.o.texel, map.bias, map.on ? 1 : 0, 0); this.#put('land', this.o.scene.size, this.#grounds, t.back, t.tight); this.eg.work.write(this.#uBuf, 0, U.bytes);
  }

  /** whether number i is another one than at the last look */
  #isNew(i: number, x: number): boolean { const w = this.#was; if (w[i] === x) return false; w[i] = x; return true; }
  /** What changed since the last frame goes into the versions. False: nothing did, and the GPU has told that nothing is left to do: such a frame
   *  would leave everything as it is */
  #look(work: Commands, f: GiFrame): boolean {
    const W = this.#work, C = this.clusters, M = this.mesh, v = W.version, t = this.tune, now = this.#tick; let some = false;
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
    if (moved && this.#leaves(f)) some = true;
    if (some) this.#changed = now; if (!some && this.#done) return false;
    for (let k = 0; k < 3; k++) this.#was[17 + k] = f.eye[k]!;
    return true;
  }
  /** whether a volume follows the eye to other blocks */
  #leaves(f: GiFrame): boolean {
    const o = this.#work.seen.org; for (let v = 0; v < 2; v++) for (let a = 0; a < 3; a++) { const n = NB[a]!, e = f.eye[a]! / (this.o.voxel * (v ? this.o.ratio : 1) * SIDE) + (a === 1 ? 0.2 * n : 0), at = o[4 * v + a]!; if (follow(at, e, n) !== at) return true; }
    return false;
  }
  /** the GPU has told of a frame after the last change, and nothing was left to do then */
  get #done(): boolean { const s = this.#work.seen; return s.tick >= this.#changed && !s.todo && !s.fill && !s.trace; }
  /** The GPU has told of the last frame that it was given, that frame left nothing to do, and no page waits for the plan */
  get #calm(): boolean { return this.#done && this.#work.seen.shown && this.#work.seen.tick === this.#sent && (!this.clusters || this.clusters.made === this.#cutOf && this.clusters.settled !== false); }
  #passes(work: Commands, f: GiFrame, map: GiMap): void {
    this.#bind(); this.#values(f, map); const W = this.#work, bg = this.#bg!, P = this.#pipes, T = this.#timed, go = W.go, e = f.eye; W.off = this.tune.off;
    W.record(work, e[0]!, e[1]!, e[2]!, this.#pace[0].room, this.#pace[1].room, T.plan);
    work.compute('gi fill', T.fill).use(P.wipe).runBy(bg['wipe']!, go, GROUPS.wipe * 4).use(P.empty).runBy(bg['empty']!, go, GROUPS.resolve * 4).use(P.splat).runBy(bg['splat']!, go, GROUPS.splat * 4).use(P.ground).runBy(bg['ground']!, go, GROUPS.ground * 4).use(P.resolve).runBy(bg['resolve']!, go, GROUPS.resolve * 4).end();
    work.compute('gi trace', T.trace).use(P.trace).runBy(bg['trace']!, go, GROUPS.trace * 4).end();
    work.compute('gi light', T.light).use(P.relight).runBy(bg['relight0']!, go, GROUPS.relight * 4).runBy(bg['relight1']!, go, GROUPS.relight * 4 + 12)
      .use(P.gather).runBy(bg['gather0']!, go, GROUPS.gather * 4).runBy(bg['gather1']!, go, GROUPS.gather * 4).use(P.spread).runBy(bg['spread0']!, go, GROUPS.spread * 4).runBy(bg['spread1']!, go, GROUPS.spread * 4).end();
    this.#sent = this.#tick; if (!W.keep(work, this.#tick)) this.#changed = this.#tick + 1;   // (no buffer was free: nobody will tell of this frame, so another one follows)
    work.time(this.clock, this.#tick);
  }
  /** the frame is submitted: its numbers come some frames later */
  read(): void { this.#work.read(); this.clock.read(); }
  /** the GPU told of a frame (units/gi-work.ts Seen) */
  #hear(): void {
    const s = this.#work.seen, t = this.stats, d = this.#did[s.tick & 7]!; d.tick = s.tick; d.work = s.work / WORK; d.filled = s.fills > 0; d.traced = s.traces > 0; d.lit = s.steps > 0;
    t.fills = s.allFills; t.traces = s.allTraces; t.rounds = s.rounds; t.left[0] = s.fill; t.left[1] = s.trace; t.unseen = s.unseen; t.jobs = s.jobs; t.over = s.over;
  }
  /** The time of the frame `tick`. Its passes are always there, so a kind that had no work is taken out. The pace is that of the fills and the ways: the plan has a time of its own */
  #timesOf(ms: number, tick: number, by: Map<string, number>): void {
    const d = this.#did[tick & 7]!, here = d.tick === tick; if (!here || !d.filled) by.delete('fill'); if (!here || !d.traced) by.delete('trace'); if (!here || !d.lit) by.delete('light');
    if (here) this.#pace[d.traced ? 1 : 0].seen(ms - (by.get('plan') ?? 0), d.work);
  }
}
