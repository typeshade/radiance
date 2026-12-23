// The indirect light that follows a moving sun (docs/gi.md; shaders/gi.shade.ts, lib-gi.shade.ts): what stands where, and what each frame does.
// Two nested volumes round the eye hold the scene as voxels, 128 x 64 x 128 each. They wrap: a block of 16 voxels a side keeps its place in the
// buffers while it is inside, and a block that comes in takes the place of the one that left.
// - A block is filled from the resident cluster pages (a cut of each model at half a voxel of error) and the terrain. Nothing is fetched for it.
//   It is filled again when finer pages of what stands in it have come.
// - The cells of a block are traced when it or one next to it was filled, and once more when all else is done.
// - The light goes round in rounds of STEPS frames, each a bounce more. ROUNDS of them follow every change (the sun, a fill, a trace), then
//   nothing runs: a scene at rest costs the reads alone.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import { groundAt, groundGrad } from '../store/plants.ts';
import type { Scene } from '../store/types.ts';
import type { ClusterRaster } from './clusters.ts';
import type { MeshRaster } from './meshes.ts';

const B = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 } as const;
/** blocks of a volume a side, voxels of a block a side, blocks of a volume */
const NB = [8, 4, 8] as const, SIDE = 16, BLOCKS = 256;
/** blocks filled and traced in a frame at most, the clusters splatted in a frame (a block alone may take more, up to JOBS) */
const FILL = 8, TRACE = 6, SOFT = 4096, JOBS = 32768;
const STEPS = 4, ROUNDS = 8, RUN = 256, REC = 16, ACC = 44 /* bytes a voxel of the blocks at work (gi.shade.ts acc) */;
/** the cells of a volume a side */
const CELLS = [64, 32, 64] as const;

/** what the draws bind for it (mesh.shade.ts, terrain.shade.ts) */
export interface GiViews { readonly giA0: GPUTextureView; readonly giB0: GPUTextureView; readonly giA1: GPUTextureView; readonly giB1: GPUTextureView; readonly giSmp: GPUSampler }
export interface GiTextures { readonly tex: readonly GPUTexture[]; readonly views: GiViews }
/** the textures of the two volumes' cells: light and way each (off: a texel) */
export function giTextures(eg: EngineGpu<'texprep'>, on: boolean): GiTextures {
  const size: [number, number, number] = on ? [...CELLS] : [1, 1, 1], n = size[0] * size[1] * size[2] * 4;
  const tex = (['rgb9e5ufloat', 'rgba8snorm', 'rgb9e5ufloat', 'rgba8snorm'] as const).map((format, i) => eg.rawTexture({ size, format, dimension: '3d', usage: 4 | 2 /* TEXTURE_BINDING, COPY_DST */, label: 'gi cells ' + i }, n, 'images', 'gi'));
  const v = tex.map((t) => t.createView());
  return { tex, views: { giA0: v[0]!, giB0: v[1]!, giA1: v[2]!, giB1: v[3]!, giSmp: eg.nativeSampler('volume') } };
}

/** the lowest block of a volume whose middle follows the eye e (in blocks): it moves when the eye is `slack` off the middle */
export function follow(was: number | null, e: number, n: number, slack = 0.75): number {
  return was !== null && Math.abs(e - (was + n / 2)) <= slack ? was : Math.round(e - n / 2);
}
/** the place of the block (x, y, z) in its volume's storage */
export const placeOf = (x: number, y: number, z: number): number => (x & 7) + (y & 3) * 8 + (z & 7) * 32;

/** the clusters that stand for a model in a volume */
interface Cut { readonly ver: number; /** page << 8 | cluster, whatever slot the page has */ readonly ids: readonly number[]; /** page slot << 8 | cluster */ readonly ref: Uint32Array; readonly draw: Uint32Array; /** the middle and the half sides of each, in the model's frame */ readonly box: Float32Array; /** how much coarser than wanted it is */ readonly lack: number }
/** a plant: its slot among the instances, its place, size, turn (a matrix) and the ball round it */
interface Plant { readonly slot: number; readonly mj: number; readonly p: readonly [number, number, number]; readonly s: number; readonly m: Float64Array; readonly c: readonly [number, number, number]; readonly r: number }
interface Volume { readonly vs: number; org: [number, number, number] | null; /** by place: 1 to fill; to trace: 2 soon, 1 when all else is done; something is in it; its cells hold light; its block */ readonly fill: Uint8Array; readonly trace: Uint8Array; readonly has: Uint8Array; readonly open: Uint8Array; readonly at: Int32Array; /** the middle of what the textures show */ shown: [number, number, number] }
interface Plan { readonly clear: readonly number[]; readonly fills: number; readonly jobs: number; readonly traces: number; readonly step: number; readonly f: GiFrame }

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
const BIN = 16, axes = [0, 1, 2] as const;

export class GiLight {
  on = true;
  readonly ready: Promise<void>;
  readonly stats = { fills: 0, traces: 0, rounds: 0, /** blocks to fill and to trace */ left: [0, 0], /** clusters splatted in the last frame that filled, and those that found no room */ jobs: 0, over: 0, bytes: 0, /** GPU ms of the frames that did each kind of work, the last 600 */ ms: { fill: [] as number[], trace: [] as number[], light: [] as number[], frame: [] as number[] } };
  /** off: how far off a surface the light is read (cells). back: the share of the last round's light that the voxels take (1; 0: one bounce, a test) */
  readonly tune = { off: 0.6, back: 1 };
  #prog: RasterProgram; #live = false;
  #pipes!: Pipes;
  #vols: readonly [Volume, Volume];
  #u: StructData; #uBuf: GPUBuffer; #runBuf: GPUBuffer; #meanRun: GPUBuffer; #jobs: GPUBuffer; #blocks: GPUBuffer; #acc: GPUBuffer; #mats: GPUBuffer;
  #vol: GPUBuffer; #lamp: GPUBuffer; #full: GPUBuffer; #rays: GPUBuffer; #cells: GPUBuffer; #raw: GPUBuffer; #outA: GPUBuffer; #outB: GPUBuffer; #parts: GPUBuffer;
  #jobWords = new Uint32Array(JOBS * 4); #blockWords = new Int32Array((FILL + TRACE) * 4);
  #bg: Record<string, GPUBindGroup> | null = null; #bound = '';
  #meant = new Set<string>();
  #todo = 0; #step = 0; #shown = false; #light = ''; #tick = 0;
  #plan: Plan | null = null;
  #cuts = new Map<number, Cut>(); #filled = new Map<number, Cut>(); #plants: Plant[] = []; #bins = new Map<string, number[]>(); #placed = -1;
  #qs: GPUQuerySet | null; #qbuf: GPUBuffer | null = null; #qback: GPUBuffer[] = []; #qbusy = [false, false]; #qat = 0; #qpend: { k: number; kinds: string[] } | null = null;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tex: GiTextures, readonly o: GiOptions) {
    const ops = eg.raster, buf = (n: number, use: number, label: string) => { this.stats.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); }, S = B.STORAGE | B.COPY_DST;
    this.#prog = new RasterProgram(ops, pack, 'gi');
    const volume = (vs: number): Volume => ({ vs, org: null, fill: new Uint8Array(BLOCKS), trace: new Uint8Array(BLOCKS), has: new Uint8Array(BLOCKS), open: new Uint8Array(BLOCKS), at: new Int32Array(BLOCKS * 3).fill(1 << 30), shown: [0, 0, 0] });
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
    this.#rays = buf(V * 512 * 32 * 4, S, 'gi ways'); this.#cells = buf(V * 512 * 4, S, 'gi cells'); this.#raw = buf(V * 512 * 8, S, 'gi cell light');
    this.#outA = buf(BLOCKS * 512 * 4, S | B.COPY_SRC, 'gi texels a'); this.#outB = buf(BLOCKS * 512 * 4, S | B.COPY_SRC, 'gi texels b');
    this.stats.bytes += 4 * CELLS[0] * CELLS[1] * CELLS[2] * 4;
    // the part values of the draws, one after another: the cut's own, else a record that no job reads
    this.#parts = clusters?.partValues ?? buf(1024, S, 'gi parts');
    const names = ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread'] as const;
    this.ready = Promise.all(names.map((e) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } }))).then((p) => { this.#pipes = Object.fromEntries(names.map((n, i) => [n, p[i]!])) as Pipes; this.#live = true; });
    this.#qs = ops.querySet(8);
    if (this.#qs) { this.#qbuf = buf(64, 0x200 | B.COPY_SRC, 'gi timestamps'); this.#qback = [0, 1].map((k) => eg.buffer(64, B.COPY_DST | B.MAP_READ, 'readback', 'gi', 'gi timestamps back ' + k)); }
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
  #index(): void {
    if (this.#placed === this.mesh.placedVersion) return; this.#placed = this.mesh.placedVersion;
    this.#plants = []; this.#bins.clear(); for (const V of this.#vols) V.fill.fill(1);
    const C = this.clusters; if (!C) return;
    const S = this.o.scene, H = this.o.heights, of = new Map(C.models.map((M, j) => [M.mi, j]));
    for (const { first, words } of this.mesh.placedRuns) for (let i = 0; i < words.length / 2; i++) {
      const a = words[2 * i]!, b = words[2 * i + 1]!, mi = b & 1023, mj = of.get(mi); if (mj === undefined) continue;
      const P = S.modelParams[mi]!, x = ((a & 16383) / 16383 - 0.5) * S.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * S.size, yaw = ((b >>> 10) & 255) / 256 * 2 * Math.PI, s = P.smin + (P.smax - P.smin) * ((b >>> 18) & 127) / 127;
      // the way up between the vertical and the ground's normal, and the turn that leads there
      const [h, gx, gz] = groundGrad(H, S, x, z), L = Math.hypot(gx, 1, gz), nx = -gx / L * P.lean, nz = -gz / L * P.lean, ny = 1 + (1 / L - 1) * P.lean, l = Math.hypot(nx, ny, nz);
      const ux = nx / l, uy = ny / l, uz = nz / l, k = 1 / Math.hypot(uz, ux, 1 + uy), ax = uz * k, az = -ux * k, aw = (1 + uy) * k, sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
      const qx = cy * ax - az * sy, qy = aw * sy, qz = cy * az + ax * sy, qw = aw * cy;
      const m = new Float64Array([1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw), 2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw), 2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)]);
      const sp = this.mesh.info[mi]!.sphere, p: [number, number, number] = [x, h - P.sink * s, z], r = sp[3] * s + 0.1;
      const c = axes.map((e) => p[e] + s * (m[3 * e]! * sp[0] + m[3 * e + 1]! * sp[1] + m[3 * e + 2]! * sp[2])) as [number, number, number], n = this.#plants.length;
      this.#plants.push({ slot: first + i, mj, p, s, m, c, r });
      for (let X = Math.floor((c[0] - r) / BIN); X <= Math.floor((c[0] + r) / BIN); X++) for (let Z = Math.floor((c[2] - r) / BIN); Z <= Math.floor((c[2] + r) / BIN); Z++) { const key = X + ',' + Z; let bin = this.#bins.get(key); if (!bin) this.#bins.set(key, bin = []); bin.push(n); }
    }
  }

  /** the cut of model j in volume v from the pages that are here. An aggregate's first level stands for the part instances under it */
  #cut(j: number, v: 0 | 1): Cut {
    const C = this.clusters!, M = C.models[j]!, key = j * 2 + v, ver = C.pagesVersion[M.asset]!, have = this.#cuts.get(key); if (have && have.ver === ver) return have;
    const T = this.#vols[v].vs * 0.5, b0 = C.base[M.asset]!, mine = new Set(M.parts), ref: number[] = [], draw: number[] = [], box: number[] = [], ids: number[] = [], mesh = C.o.mode === 'mesh'; let lack = 0;
    C.assets[M.asset]!.pages.forEach((_, k) => {
      const g = b0 + k, pg = C.kept[g]; if (!pg || C.usable[g] !== 1) return;
      const F = new Float32Array(pg.rec.buffer, pg.rec.byteOffset, pg.rec.length);
      for (let c = 0; c < pg.rec.length / REC; c++) {
        const r = c * REC, w13 = pg.rec[r + 13]!, part = (w13 >>> 16) & 255, err = F[r + 4]!, flags = w13 >>> 24, last = (flags & 16) !== 0; if (!mine.has(part) || (F[r + 9]! <= T && !(mesh && flags & 2))) continue;
        if ((err > T || (mesh && flags & 1)) && !last && C.usable[b0 + pg.rec[r + 10]!] === 1) continue;
        const h = c * 8, B6 = pg.box, x = B6[h + 4]!, y = B6[h + 5]!, z = B6[h + 6]!; ref.push((C.slot[g]! << 8 | c) >>> 0); draw.push(M.drawBase + part); ids.push(g * 256 + c); box.push(B6[h]!, B6[h + 1]!, B6[h + 2]!, x, y, z);
        if (err > T && !last) lack += (err / T - 1) * Math.max(x * y, y * z, z * x);
      }
    });
    const cut: Cut = { ver, ids, ref: Uint32Array.from(ref), draw: Uint32Array.from(draw), box: Float32Array.from(box), lack }; this.#cuts.set(key, cut); return cut;
  }
  /** finer pages have come: the blocks that the new clusters stand in are filled again */
  #better(): void {
    const C = this.clusters; if (!C) return;
    let by: Map<number, Plant[]> | null = null;
    C.models.forEach((M, j) => {
      for (const v of [0, 1] as const) {
        const key = j * 2 + v, was = this.#filled.get(key); if (was && (was.ver === C.pagesVersion[M.asset] || was.lack === 0)) continue;
        const cut = this.#cut(j, v); if (was && cut.lack >= was.lack * 0.98) continue;
        this.#filled.set(key, cut); const old = new Set(was?.ids ?? []), V = this.#vols[v];
        if (!by) { by = new Map(); for (const p of this.#plants) { let l = by.get(p.mj); if (!l) by.set(p.mj, l = []); l.push(p); } }
        for (const p of by.get(j) ?? []) if (this.#inside(V, p)) for (let i = 0; i < cut.ref.length; i++) if (!old.has(cut.ids[i]!)) this.#mark(V, p, cut.box, i * 6);
      }
    });
  }
  #inside(V: Volume, p: Plant): boolean { const z = V.vs * SIDE; return !!V.org && axes.every((a) => p.c[a] + p.r >= V.org![a] * z && p.c[a] - p.r <= (V.org![a] + NB[a]) * z); }
  /** the blocks that box k of a plant touches are to be filled */
  #mark(V: Volume, p: Plant, box: Float32Array, k: number): void {
    const size = V.vs * SIDE, lo = [0, 0, 0], hi = [0, 0, 0], m = p.m, s = p.s;
    for (const r of axes) {
      const a = m[3 * r]!, b = m[3 * r + 1]!, e = m[3 * r + 2]!, q = p.p[r] + s * (a * box[k]! + b * box[k + 1]! + e * box[k + 2]!), h = s * (Math.abs(a) * box[k + 3]! + Math.abs(b) * box[k + 4]! + Math.abs(e) * box[k + 5]!);
      lo[r] = Math.max(Math.floor((q - h) / size), V.org![r]); hi[r] = Math.min(Math.floor((q + h) / size), V.org![r] + NB[r] - 1);
    }
    for (let z = lo[2]!; z <= hi[2]!; z++) for (let y = lo[1]!; y <= hi[1]!; y++) for (let x = lo[0]!; x <= hi[0]!; x++) V.fill[placeOf(x, y, z)] = 1;
  }

  /** the clusters of the block at (x, y, z), written from job n on (at: its place among the frame's blocks); how many */
  #jobsOf(V: Volume, v: 0 | 1, x: number, y: number, z: number, n: number, at: number): number {
    const size = V.vs * SIDE, lo = [x * size, y * size, z * size], hi = lo.map((a) => a + size), n0 = n, seen = new Set<number>(), J = this.#jobWords;
    for (let X = Math.floor(lo[0]! / BIN); X <= Math.floor(hi[0]! / BIN); X++) for (let Z = Math.floor(lo[2]! / BIN); Z <= Math.floor(hi[2]! / BIN); Z++) for (const i of this.#bins.get(X + ',' + Z) ?? []) {
      if (seen.has(i)) continue; seen.add(i);
      const p = this.#plants[i]!; let d = 0; for (const a of axes) d += Math.max(lo[a]! - p.c[a], p.c[a] - hi[a]!, 0) ** 2; if (d > p.r * p.r) continue;
      const cut = this.#cut(p.mj, v), box = cut.box, m = p.m, s = p.s;
      for (let c = 0, k = 0; c < cut.ref.length; c++, k += 6) {
        let out = false;
        for (let r = 0; r < 3 && !out; r++) { const a = m[3 * r]!, b = m[3 * r + 1]!, e = m[3 * r + 2]!, q = p.p[r]! + s * (a * box[k]! + b * box[k + 1]! + e * box[k + 2]!), h = s * (Math.abs(a) * box[k + 3]! + Math.abs(b) * box[k + 4]! + Math.abs(e) * box[k + 5]!); out = q + h < lo[r]! || q - h > hi[r]!; }
        if (out) continue;
        if (n >= JOBS) { this.stats.over++; return n - n0; }
        J[4 * n] = cut.ref[c]!; J[4 * n + 1] = p.slot; J[4 * n + 2] = cut.draw[c]!; J[4 * n + 3] = at; n++;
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
    this.#plan = null; if (!this.on || !this.#live) return;
    const clear: number[] = [], C = this.clusters, W = this.#blockWords;
    // the volumes follow the eye
    this.#vols.forEach((V, v) => {
      const size = V.vs * SIDE, was = V.org, e = [f.eye[0]! / size, f.eye[1]! / size + 0.2 * NB[1], f.eye[2]! / size], org = axes.map((a) => follow(was ? was[a] : null, e[a]!, NB[a])) as [number, number, number];
      if (was && org.every((o, a) => o === was[a])) return;
      V.org = org;
      for (let z = org[2]; z < org[2] + NB[2]; z++) for (let y = org[1]; y < org[1] + NB[1]; y++) for (let x = org[0]; x < org[0] + NB[0]; x++) {
        const at = placeOf(x, y, z), k = at * 3; if (V.at[k] === x && V.at[k + 1] === y && V.at[k + 2] === z) continue;
        V.at.set([x, y, z], k); V.fill[at] = 1; V.trace[at] = V.has[at] = V.open[at] = 0; clear.push(v * BLOCKS + at);
      }
    });
    this.#index(); if (this.#tick++ % 12 === 0) this.#better();
    const fills = this.#order(f.eye, (V, at) => V.fill[at]!); let fill = 0, jobs = 0, done = 0;
    for (const { v, at } of fills) {
      if (fill === FILL || jobs > SOFT) break;
      const V = this.#vols[v], [x, y, z] = [V.at[at * 3]!, V.at[at * 3 + 1]!, V.at[at * 3 + 2]!], n = C ? this.#jobsOf(V, v, x, y, z, jobs, fill) : 0;
      if (fill && jobs + n >= JOBS) break;
      const some = n > 0 || this.#landIn(V, x, y, z), had = V.has[at]!; V.fill[at] = 0; V.has[at] = some ? 1 : 0; done++;
      if (some) { W.set([x * SIDE, y * SIDE, z * SIDE, v << 8 | at], fill * 4); fill++; jobs += n; } else if (had) clear.push(v * BLOCKS + at);
      if (some || had) this.#round(V, at, (k) => { V.trace[k] = 2; });
    }
    // what a way meets may lie far off: once all are filled, every block's ways are traced again
    if (done && done === fills.length) for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (V.open[at] && !V.trace[at]) V.trace[at] = 1;
    const traces = this.#order(f.eye, (V, at) => V.trace[at]!); let trace = 0, through = 0;
    for (const { v, at } of traces) {
      if (trace === TRACE) break; const V = this.#vols[v]; let some = false; this.#round(V, at, (k) => { if (V.has[k]) some = true; }); V.trace[at] = 0; through++;
      if (!some) { if (V.open[at]) clear.push(v * BLOCKS + at); V.open[at] = 0; continue; }
      V.open[at] = 1; W.set([V.at[at * 3]! * SIDE, V.at[at * 3 + 1]! * SIDE, V.at[at * 3 + 2]! * SIDE, v << 8 | at], (FILL + trace) * 4); trace++;
    }
    const light = [...f.sun, ...f.sunCol, ...f.sky, this.tune.off, this.tune.back].join(); if (light !== this.#light || fill || trace || clear.length) { this.#todo = ROUNDS; this.#light = light; }
    let step = -1;
    if (this.#todo > 0) { step = this.#step; this.#step = (step + 1) % STEPS; if (step === STEPS - 1) { this.#todo--; this.stats.rounds++; this.#shown = true; for (const V of this.#vols) V.shown = axes.map((a) => (V.org![a] + NB[a] / 2) * V.vs * SIDE) as [number, number, number]; } }
    this.stats.fills += fill; this.stats.traces += trace; if (fill) this.stats.jobs = jobs; this.stats.left = [fills.length - done, traces.length - through];
    this.#plan = { clear, fills: fill, jobs, traces: trace, step, f };
  }

  #bind(): void {
    const pool = this.clusters?.pool.chunks[0]?.buf, key = `${this.mesh.version} ${pool ? 1 : 0}`; if (this.#bg && this.#bound === key) return; this.#bound = key;
    const b = (buffer: GPUBuffer) => ({ buffer }), run = (k: number) => ({ buffer: this.#runBuf, offset: k * RUN, size: 16 }), v = this.tex.views, P = this.#pipes;
    const r: Record<string, GPUBindingResource> = { u: b(this.#uBuf), insts: b(this.mesh.inst.insts), parts: b(this.#parts), pages: b(pool ?? this.#mats), jobs: b(this.#jobs), blocks: b(this.#blocks), acc: b(this.#acc), matsR: b(this.#mats), volW: b(this.#vol), vol: b(this.#vol), lampW: b(this.#lamp), lamp: b(this.#lamp), fullW: b(this.#full), full: b(this.#full), raysW: b(this.#rays), rays: b(this.#rays), cellW: b(this.#cells), cells: b(this.#cells), rawW: b(this.#raw), raw: b(this.#raw), outA: b(this.#outA), outB: b(this.#outB),
      a0: v.giA0, b0: v.giB0, a1: v.giA1, b1: v.giB1, giSmp: v.giSmp, heightTex: this.o.height, shadowMap: this.o.shadow, shadowSmp: this.o.shadowSmp };
    const g = (e: keyof Pipes, k: number) => this.#prog.group(P[e], [e], { ...r, run: run(k) }, 'gi ' + e);
    this.#bg = { splat: g('splat', 0), ground: g('ground', 0), resolve: g('resolve', 0), trace: g('trace', 2), relight0: g('relight', 0), relight1: g('relight', 1), gather0: g('gather', 0), gather1: g('gather', 1), spread0: g('spread', 0), spread1: g('spread', 1) };
  }
  /** the mean colours of the materials and grounds whose images have come */
  #means(enc: GPUCommandEncoder): void {
    const G = this.o.ground(), todo: { key: string; at: number; color: GPUTextureView | null; layer: number }[] = [], any = [...this.mesh.tex.values()][0]?.color; if (!any) return;
    this.clusters?.draws.forEach((d, i) => { const t = d.mat >= 0 ? this.mesh.tex.get(d.mat) : undefined; if (t) todo.push({ key: 'draw ' + i, at: i, color: t.color, layer: 0 }); });
    for (let i = 0; i < G.n; i++) todo.push({ key: 'ground ' + i, at: this.#draws + i, color: null, layer: i });
    const now = todo.filter((t) => !this.#meant.has(t.key)); if (!now.length) return;
    const cp = enc.beginComputePass({ label: 'gi means' }), P = this.#pipes.mean; cp.setPipeline(P);
    for (const t of now) {
      this.#meant.add(t.key); this.eg.raster.queue.writeBuffer(this.#meanRun, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
      cp.setBindGroup(0, this.#prog.group(P, ['mean'], { run: { buffer: this.#meanRun, offset: t.at * RUN, size: 16 }, mats: { buffer: this.#mats }, colorTex: t.color ?? any, groundTex: G.view, smp: this.o.smp }, 'gi mean')); cp.dispatchWorkgroups(1);
    }
    cp.end();
    for (const V of this.#vols) for (let at = 0; at < BLOCKS; at++) if (V.has[at]) V.fill[at] = 1;   // (filled before the colour came)
  }

  /** the frame's work, after the shadow maps and before the draws that read the light */
  record(encoder: object, map: GiMap): void {
    const p = this.#plan; this.#qpend = null; if (!p || (!p.clear.length && !p.fills && !p.traces && p.step < 0)) return;
    const ops = this.eg.raster, q = ops.queue, enc = ops.nativeEncoder(encoder), U = this.#u, P = this.#pipes, f = p.f, v = this.values;
    this.#means(enc); this.#bind(); const bg = this.#bg!;
    this.#vols.forEach((V, i) => U.put('lo', [...V.org!.map((x) => x * SIDE), V.vs], 0, i));
    U.put('gi', [1, v.gi[1]!, v.gi[2]!, this.tune.off]); U.put('mid0', v.giMid0); U.put('mid1', v.giMid1); U.put('sun', [...f.sun, 0]); U.put('sunCol', f.sunCol.slice(0, 4)); U.put('sky', [...f.sky, 0]);
    U.put('shadow', map.vp); U.put('map', [this.o.texel, map.bias, map.on ? 1 : 0, 0]); U.put('land', [this.o.scene.size, this.o.ground().n, this.tune.back, 0]);
    q.writeBuffer(this.#uBuf, 0, U.bytes);
    if (p.jobs) q.writeBuffer(this.#jobs, 0, this.#jobWords, 0, p.jobs * 4);
    if (p.fills || p.traces) q.writeBuffer(this.#blocks, 0, this.#blockWords);
    for (const at of p.clear) { enc.clearBuffer(this.#vol, at * 16384, 16384); enc.clearBuffer(this.#lamp, at * 16384, 16384); enc.clearBuffer(this.#full, at * 512, 512); enc.clearBuffer(this.#cells, at * 2048, 2048); }
    const kinds: string[] = [];
    const timed = (label: string): GPUComputePassEncoder => { const k = kinds.length * 2; kinds.push(label); return enc.beginComputePass({ label: 'gi ' + label, ...(this.#qs ? { timestampWrites: { querySet: this.#qs, beginningOfPassWriteIndex: k, endOfPassWriteIndex: k + 1 } } : {}) }); };
    const go = (cp: GPUComputePassEncoder, e: keyof Pipes, group: string, x: number, y = 1, z = 1): void => { cp.setPipeline(P[e]); cp.setBindGroup(0, bg[group]!); cp.dispatchWorkgroups(x, y, z); };
    if (p.fills) { enc.clearBuffer(this.#acc, 0, p.fills * 4096 * ACC); const cp = timed('fill'); if (p.jobs) go(cp, 'splat', 'splat', p.jobs); go(cp, 'ground', 'ground', 2, 2, p.fills); go(cp, 'resolve', 'resolve', 64, p.fills); cp.end(); }
    if (p.traces) { const cp = timed('trace'); go(cp, 'trace', 'trace', 8, p.traces); cp.end(); }
    if (p.step === 0 || p.step === 1) { const cp = timed('light'); go(cp, 'relight', 'relight' + p.step, 32, 16, 32); cp.end(); }
    if (p.step === 2) { const cp = timed('light'); go(cp, 'gather', 'gather0', 2048); go(cp, 'gather', 'gather1', 2048); cp.end(); }
    if (p.step === 3) for (const k of [0, 1]) {
      const cp = timed('light'); go(cp, 'spread', 'spread' + k, 2048); cp.end();
      [this.#outA, this.#outB].forEach((buffer, i) => enc.copyBufferToTexture({ buffer, bytesPerRow: CELLS[0] * 4, rowsPerImage: CELLS[1] }, { texture: this.tex.tex[k * 2 + i]! }, [...CELLS]));
    }
    const k = this.#qat; if (this.#qs && !this.#qbusy[k] && kinds.length) { enc.resolveQuerySet(this.#qs, 0, kinds.length * 2, this.#qbuf!, 0); enc.copyBufferToBuffer(this.#qbuf!, 0, this.#qback[k]!, 0, 64); this.#qpend = { k, kinds }; this.#qat ^= 1; }
  }
  afterSubmit(): void {
    const p = this.#qpend; this.#qpend = null; if (!p) return; const b = this.#qback[p.k]!; this.#qbusy[p.k] = true;
    b.mapAsync(B.MAP_READ).then(() => {
      const t = new BigUint64Array(b.getMappedRange()), M = this.stats.ms, by: Record<string, number> = {}; let all = 0;
      const add = (l: number[], x: number) => { l.push(x); if (l.length > 600) l.shift(); };
      p.kinds.forEach((kind, i) => { const ms = Number(t[2 * i + 1]! - t[2 * i]!) / 1e6; by[kind] = (by[kind] ?? 0) + ms; all += ms; });
      b.unmap(); this.#qbusy[p.k] = false; for (const [kind, ms] of Object.entries(by)) add(M[kind as 'fill' | 'trace' | 'light'], ms); add(M.frame, all);
    }, () => { this.#qbusy[p.k] = false; });
  }
}
