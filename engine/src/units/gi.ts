// The indirect light that follows a moving sun (docs/gi.md; shaders/gi.shade.ts, lib-gi.shade.ts): what stands where, and what each frame does.
// Two nested volumes round the eye hold the scene as voxels, 128 x 64 x 128 each. They wrap: a block of 16 voxels a side keeps its place in the
// buffers while it is inside, and a block that comes in takes the place of the one that left.
// - A block is filled from the resident cluster pages (a cut of each model at half a voxel of error) and the terrain. Nothing is fetched for it.
//   It is filled again when finer pages of what stands in it have come, and when a plant in it came or went.
// - The cells of a block are traced when it or one next to it was filled, and once more when all else is done. The coarse volume comes first:
//   until it is there the picture has the old light. A way that comes to a block that is not filled yet counts as unknown, never as the sky.
// - The light goes round in rounds of STEPS steps, each round a bounce more. ROUNDS of them follow every change (the sun, a fill, a trace). Then each
//   cell looks along other ways once, and nothing runs any more: a scene at rest costs the reads alone.
// The kernels of units/gi-work.ts say what a frame does, on what the GPU holds already. They write where the volumes lie (GiPlace) for the draws and
// the passes of the same frame. The CPU looks whether something changed (gi-look.ts), and records the passes.
import type { EngineGpu } from '../gpu/device.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, type Binding, type Buf, type Resource, type Smp, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, type Commands, type Kernel, type Timed } from '../gpu/work.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { MeshRaster } from './meshes.ts';
import { NEAR } from './contact.ts';
import { CELL_FORMATS, CELLS, LAYERS, type GiTextures } from './gi-cells.ts';
import { GiLook, type GiFrame, type GiTune } from './gi-look.ts';
import { GiMeans, RUN } from './gi-means.ts';
import { Pace } from './gi-pace.ts';
import { GiSee, type Near } from './gi-see.ts';
import { GiWork, GROUPS, type GiScene } from './gi-work.ts';

/** blocks of a volume */
const BLOCKS = 256;
/** blocks filled in a frame at most (the buffers' size) */
const FILL = 12;
const ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
/** the far shadow map: world -> clip, whether there is one, and its depth bias */
export interface GiMap { readonly vp: ArrayLike<number>; readonly on: boolean; readonly bias: number }
/** What a measurement adds to the frames, which go on while it is there. room: the work that a frame gives to other ways */
export interface GiProbe {
  readonly room: number;
  before(work: Commands, plan: GiWork, see: GiSee): void; after(work: Commands, tick: number): void; read(): void;
  /** the ms of the passes of a frame, the cells that took a set (-1: nobody knows), and whether it was a look */ seen(tick: number, by: ReadonlyMap<string, number>, cells: number, looked: boolean): void;
}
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
  /** the shader of units/gi-see.ts */
  readonly see: RasterPack;
}

const KERNELS = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread', 'wipe', 'empty', 'finer'] as const;
type Pipes = Record<(typeof KERNELS)[number], Kernel>;
const PASSES = ['plan', 'fill', 'trace', 'other', 'look', 'light'] as const;
/** the units of work of the GPU (lib-giplan.shade.ts UNIT) in one of the pace: a filled block takes a sixth, a traced one an eighth */
const WORK = 30000;
/** ways of a set, a list with fewer cells ends the other ways of a view, and so do so many frames with sets (giplan.shade.ts) */
const WAYS = 32, FEW = 64, CASTS = 90;
/** the first numbers of GiPlace without the light, and with it before the plan has said where the volumes lie (lib-gi.shade.ts NIGH) */
const NONE = new Float32Array(4), NIGH = new Float32Array([0.25, 0, 0, 0]);

export class GiLight {
  on = true;
  /** a measurement (gi-curve.ts), or null */
  probe: GiProbe | null = null;
  readonly ready: Promise<void>;
  readonly stats = { fills: 0, traces: 0, rounds: 0, /** blocks to fill and to trace */ left: [0, 0], /** blocks that nothing is known of */ unseen: 0, /** clusters splatted in the last frame that filled, and those that found no room */ jobs: 0, over: 0, bytes: 0,
    /** the other ways of this view: cells and ways of the last frame with sets, the sets and the frames with sets of the view, its looks, the cells that the last look wanted and those of them that took no set since, and what ended it (null: it goes on) */ other: { cells: 0, ways: 0, sets: 0, frames: 0, looks: 0, wanted: 0, left: 0, end: null as null | 'empty' | 'frames' | 'looks' } };
  readonly clock: PassClock;
  /** a frame fills or traces, never both: each has its own pace */
  readonly #pace = [new Pace(), new Pace()] as const;
  /** The other ways come beside the light of a frame, and nobody waits for them. 512 cells are an eighth of a unit. In a dense wood they took 0.8 ms
   *  on an RTX 2080, so the first frames take half as many */
  readonly #calm = new Pace(0.55, 0.06, 0.02, 3, 0.01);
  readonly tune: GiTune = { off: 0.6, back: 0.92, tight: 0.8 };
  #live = false; /** what GiPlace says: the light is on, or off (null: nobody has written it) */ #says: boolean | null = null;
  #pipes!: Pipes;
  #u: StructData; #uBuf: Buf; #runBuf: Buf; #acc: Buf; #mats: Buf;
  #vol: Buf; #lamp: Buf; #full: Buf; #rays: Buf; #cells: Buf; #raw: Buf; #more: Buf; #mend: Buf; #parts: Buf;
  #bg: Record<string, Binding> | null = null; #boundTo = -1; #boundPool: Buf | null = null; readonly #four = new Float32Array(4);
  /** the passes that the clock times, by their kind */
  readonly #timed: Readonly<Record<(typeof PASSES)[number], Timed>>;
  readonly #grounds: number; #f: GiFrame | null = null; #tick = 0;
  // ---- the plan, and whether it has work
  readonly #work: GiWork; readonly #look: GiLook; readonly #see: GiSee;
  /** the work of the last frames that the GPU told of, by frame & 7 */
  readonly #did = Array.from({ length: 8 }, () => ({ tick: -1, work: 0, sets: 0, traced: false, filled: false, lit: false, calm: false, looked: false }));
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const shader = new Shader(eg.raster, pack, 'gi'), buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = BUF.STORAGE | BUF.COPY_DST;
    this.#u = shader.values('u'); this.#uBuf = buf(this.#u.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'gi values');
    // the runs: volume 0, volume 1, and the first block to trace
    const ND = this.#draws, NG = this.#grounds = o.ground().n, runs = new Uint32Array(3 * RUN / 4); runs[RUN / 4] = 1; runs[2 * RUN / 4] = FILL;
    this.#runBuf = buf(3 * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi runs'); eg.work.write(this.#runBuf, 0, runs);
    const means = buf((ND + NG) * RUN, BUF.UNIFORM | BUF.COPY_DST, 'gi mean runs');
    this.#acc = buf(FILL * 4096 * ACC, S, 'gi splats');
    this.#mats = buf((ND + NG) * 16, S, 'gi materials');
    const V = 2 * BLOCKS;
    this.#vol = buf(V * 4096 * 4, S, 'gi voxels'); this.#lamp = buf(V * 4096 * 4, S, 'gi voxel light'); this.#full = buf(V * 64 * 8, S, 'gi bricks');
    this.#rays = buf(V * 512 * 32 * 3, S, 'gi ways'); this.#cells = buf(V * 512 * 4, S, 'gi cells'); this.#raw = buf(V * 512 * 16, S, 'gi cell light'); this.#more = buf(V * 512 * 8, S, 'gi other ways'); this.#mend = buf(V * 512 * 8, S, 'gi mends');
    this.stats.bytes += CELL_FORMATS.reduce((a, [, bytes]) => a + bytes, 0) * CELLS[0] * CELLS[1] * 2 * LAYERS + 2 * NEAR[0] * NEAR[1] * 4;
    // the part values of the draws, one after another: the cut's own, else a record that no job reads
    this.#parts = clusters?.partValues ?? buf(1024, S, 'gi parts');
    const no = this.#mats, W = this.#work = new GiWork(eg, o.work, this.#scene(), { cbox: clusters?.boxes ?? no, slots: clusters?.slotOf ?? no, pinst: clusters?.partInst.buf ?? no, mats: no, heightTex: o.height, place: tex.at });
    W.told = () => this.#hear(); this.stats.bytes += W.bytes;
    const P = Object.fromEntries(KERNELS.map((n) => [n, shader.kernel(n)])) as Pipes;
    this.#look = new GiLook(W, new GiMeans(eg, mesh, clusters, P.mean, means, this.#mats, ND, o.ground, o.smp), mesh, clusters, this.tune, o.voxel, o.ratio);
    this.#see = new GiSee(eg, o.see, W, tex, this.#cells); this.stats.bytes += this.#see.bytes;
    this.ready = Promise.all([made(...Object.values(P)), W.ready, this.#see.ready]).then(() => { this.#pipes = P; this.#live = true; });
    this.clock = new PassClock(eg, 6, 'gi'); this.#timed = Object.fromEntries(PASSES.map((k) => [k, [this.clock, k]])) as unknown as Record<(typeof PASSES)[number], Timed>;
    this.clock.seen = (ms, tick, by) => this.#timesOf(ms, tick, by);
  }
  /** the records of `parts` (the grounds' colours lie after as many) */
  get #draws(): number { return Math.max(this.clusters?.draws.length ?? 0, 1); }

  /** nothing is left to do for the scene and the sun of now */
  get atRest(): boolean { return !this.on || this.#look.calm; }

  /** its light has gone all its rounds: from here on it only gets finer */
  get even(): boolean { return !this.on || this.#look.even; }

  /** a frame begins, after the table of the usable pages is made (clusters.settle) */
  frame(f: GiFrame, near?: Near): void { this.#f = f; this.#see.near = near ?? null; }
  /** the buffer of the cluster pages, or a stand-in that nothing is read of */
  get #pool(): Buf { return this.clusters?.pool.chunks[0]?.buf ?? this.#mats; }
  #scene(): GiScene {
    const C = this.clusters, o = this.o;
    return { models: C?.models ?? [], pages: (C?.assets ?? []).map((a) => a.pages.length), base: C?.base ?? [], draws: this.#draws, parts: C?.partInst.data ?? new Float32Array(0), balls: this.mesh.info.map((m) => m.sphere), size: o.scene.size, voxel: o.voxel, ratio: o.ratio, mesh: C?.o.mode === 'mesh' };
  }
  #bind(): void {
    const pool = this.#pool; if (this.#bg && this.#boundTo === this.mesh.version && this.#boundPool === pool) return; this.#boundTo = this.mesh.version; this.#boundPool = pool;
    const b = (buffer: Buf) => ({ buffer }), run = (k: number) => ({ buffer: this.#runBuf, offset: k * RUN, size: 16 }), v = this.tex.views, P = this.#pipes, W = this.#work;
    const r: Record<string, Resource> = { u: b(this.#uBuf), giAt: b(this.tex.at), insts: b(this.mesh.inst.insts), parts: b(this.#parts), pages: b(pool), jobs: b(W.jobs), pinst: b(this.clusters?.partInst.buf ?? this.#mats), blocks: b(W.atWork), acc: b(this.#acc), matsR: b(this.#mats), volW: b(this.#vol), vol: b(this.#vol), lampW: b(this.#lamp), lamp: b(this.#lamp), fullW: b(this.#full), full: b(this.#full), raysW: b(this.#rays), rays: b(this.#rays), cellW: b(this.#cells), cells: b(this.#cells), rawW: b(this.#raw), raw: b(this.#raw), moreW: b(this.#more), more: b(this.#more), mendW: b(this.#mend), doneW: b(this.#see.done), seen: b(this.#see.list), giAW: v.giA, giRW: v.giR, giGW: v.giG, giBW: v.giB,
      giA: v.giA, giR: v.giR, giG: v.giG, giB: v.giB, giSmp: v.giSmp, heightTex: this.o.height, shadowMap: this.o.shadow, shadowSmp: this.o.shadowSmp };
    const g = (e: keyof Pipes, k: number) => P[e].bind({ ...r, run: run(k) }, 'gi ' + e);
    this.#bg = { splat: g('splat', 0), ground: g('ground', 0), resolve: g('resolve', 0), trace: g('trace', 2), finer: g('finer', 2), relight0: g('relight', 0), relight1: g('relight', 1), gather0: g('gather', 0), gather1: g('gather', 1), spread0: g('spread', 0), spread1: g('spread', 1) };
    W.bind(pool, this.mesh.inst.insts); this.#bg['wipe'] = P.wipe.bind({ ...r, wipes: b(W.wipes) }, 'gi wipe'); this.#bg['empty'] = P.empty.bind({ accW: b(this.#acc) }, 'gi empty');
  }
  /** the frame's work, after the shadow maps and before the draws that read the light */
  record(encoder: object, map: GiMap): void {
    this.clock.begin(); this.#tick++; if (this.#says !== this.on) { this.#says = this.on; this.eg.work.write(this.tex.at, 0, this.on ? NIGH : NONE); } if (!this.on) { this.#look.off(); return; }
    const f = this.#f; if (!f || !this.#live) return;
    if (this.clusters?.settled === false) return;   // (pages came and their table is not made: a slot may hold another page than it says)
    const work = this.eg.work.of(encoder);
    const probe = this.probe; probe?.before(work, this.#work, this.#see);
    if (this.#look.look(work, this.#tick, f) || probe) this.#passes(work, f, map);
    probe?.after(work, this.#tick);
  }
  #put(name: string, x: number, y: number, z: number, w: number): void { const v = this.#four; v[0] = x; v[1] = y; v[2] = z; v[3] = w; this.#u.put(name, v); }
  /** the sun, the sky, the shadow map and what else the CPU alone says */
  #values(f: GiFrame, map: GiMap): void {
    const U = this.#u, t = this.tune; this.#put('sun', f.sun[0]!, f.sun[1]!, f.sun[2]!, 0); this.#put('sunCol', f.sunCol[0]!, f.sunCol[1]!, f.sunCol[2]!, f.sunCol[3] ?? 0); this.#put('sky', f.sky[0]!, f.sky[1]!, f.sky[2]!, 0);
    U.put('shadow', map.vp); this.#put('map', this.o.texel, map.bias, map.on ? 1 : 0, 0); this.#put('land', this.o.scene.size, this.#grounds, t.back, t.tight); this.eg.work.write(this.#uBuf, 0, U.bytes);
  }

  #passes(work: Commands, f: GiFrame, map: GiMap): void {
    this.#bind(); this.#values(f, map); const W = this.#work, bg = this.#bg!, P = this.#pipes, T = this.#timed, go = W.go, e = f.eye; W.off = this.tune.off;
    W.record(work, e[0]!, e[1]!, e[2]!, this.#pace[0].room, this.#pace[1].room, this.probe?.room ?? this.#calm.room, T.plan);
    work.compute('gi fill', T.fill).use(P.wipe).runBy(bg['wipe']!, go, GROUPS.wipe * 4).use(P.empty).runBy(bg['empty']!, go, GROUPS.resolve * 4).use(P.splat).runBy(bg['splat']!, go, GROUPS.splat * 4).use(P.ground).runBy(bg['ground']!, go, GROUPS.ground * 4).use(P.resolve).runBy(bg['resolve']!, go, GROUPS.resolve * 4).end();
    work.compute('gi trace', T.trace).use(P.trace).runBy(bg['trace']!, go, GROUPS.trace * 4).end();
    work.compute('gi other', T.other).use(P.finer).runBy(bg['finer']!, go, GROUPS.finer * 4).end();
    this.#see.record(work, T.look);
    work.compute('gi light', T.light).use(P.relight).runBy(bg['relight0']!, go, GROUPS.relight * 4).runBy(bg['relight1']!, go, GROUPS.relight * 4 + 12)
      .use(P.gather).runBy(bg['gather0']!, go, GROUPS.gather * 4).runBy(bg['gather1']!, go, GROUPS.gather * 4).use(P.spread).runBy(bg['spread0']!, go, GROUPS.spread * 4).runBy(bg['spread1']!, go, GROUPS.spread * 4).end();
    this.#look.sent(this.#tick, W.keep(work, this.#tick));
    work.time(this.clock, this.#tick);
  }
  /** the frame is submitted: its numbers come some frames later */
  read(): void { this.#work.read(); this.clock.read(); this.probe?.read(); }
  /** the GPU told of a frame (units/gi-work.ts Seen) */
  #hear(): void {
    const s = this.#work.seen, t = this.stats, d = this.#did[s.tick & 7]!; d.tick = s.tick; d.work = s.work / WORK; d.filled = s.fills > 0; d.sets = s.sets; d.traced = s.traces > 0; d.lit = s.steps > 0 || s.glides; d.calm = s.sets > 0; d.looked = s.looks;
    t.fills = s.allFills; t.traces = s.allTraces; t.rounds = s.rounds; t.left[0] = s.fill; t.left[1] = s.trace; t.unseen = s.unseen; t.jobs = s.jobs; t.over = s.over;
    const o = t.other, v = s.view; if (s.sets) { o.cells = s.sets; o.ways = s.sets * WAYS; } o.sets = v.gone; o.frames = v.casts; o.looks = v.looks; o.wanted = v.wanted; o.left = Math.max(v.wanted - v.spell, 0); o.end = v.open || !v.looks ? null : v.listed < FEW ? 'empty' : v.casts >= CASTS ? 'frames' : 'looks';
  }
  /** The time of the frame `tick`. Its passes are always there, so a kind that had no work is taken out. The pace is that of the fills and the ways: the plan has a time of its own */
  #timesOf(ms: number, tick: number, by: Map<string, number>): void {
    const d = this.#did[tick & 7]!, here = d.tick === tick; if (!here || !d.filled) by.delete('fill'); this.probe?.seen(tick, by, here ? d.sets : -1, d.looked);
    if (!here || !d.traced) by.delete('trace'); if (!here || !d.calm) by.delete('other'); if (!here || !d.looked) by.delete('look'); if (!here || !d.lit) by.delete('light');
    if (!here) return; if (d.calm) { if (!this.probe) this.#calm.seen(by.get('other') ?? 0, d.work); } else this.#pace[d.traced ? 1 : 0].seen(ms - (by.get('plan') ?? 0), d.work);
  }
}
