// The texture tiles of the scanned rocks (docs/convert.md "The textures of the rocks"): a pool of tiles of 512 texels, one layer
// of two texture arrays each, and the table that says where a tile is (shaders/mesh.shade.ts fsRock).
// - A tile is the unit of fetch, of GPU residency and of eviction: one manager unit, one slot of the pool. The browser decodes its
//   two pictures, two short kernels put them together with four coarser levels of their own (shaders/tiles.shade.ts), and the
//   block encoder of the images (ground.ts) makes BC3 and BC5 of them (on a phone ETC2 and EAC), 2 B a texel. Without the encoder: rgba8, 8 B.
// - The root of a piece, its level of one tile, is a first unit and never leaves. A tile that is not there shows the finest one
//   above it, so there is no hole, and one that comes fades in from that.
// - The picture says which tiles it wants: a kernel looks at a few drawn triangles of each cluster (ask), a read-back every few
//   frames brings the pixels a tile, and the plan (store/tiles.ts planTiles) holds what fits.
// Pure names: nothing here knows a scene.
import type { DetailOf } from '../store/contract.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { levelLayout } from '../gpu/ledger.ts';
import { layerView } from '../gpu/ext.ts';
import { PoolFull } from '../gpu/pool.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import { bitmapOf, BLOCK_FORMATS, type Encoder } from './ground.ts';
import { detailOf, fillTable, levelAt, NO_TILE, openTile, planTiles, rootOf, tilePath, tilesOf, tileWord, greyOf, tinted, type Tint, type TileAsset, type TileIndex, type TilePlan } from '../store/tiles.ts';

const B = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 } as const, T = { COPY_SRC: 1, COPY_DST: 2, TEXTURE: 4, STORAGE: 8, RENDER: 16 } as const;
/** the levels of a slot: the tile and four coarser ones. (The two smallest, 2 % of the bytes, are for the roots: a small stone far off shows its whole picture on a few pixels) */
const MIPS = 5;
/** how long a tile fades in (ms), the frames that ask between two read-backs, the share of the picture under which a tile is not worth its bytes, what is left of an old wish at each read-back, and how
 *  much of a larger one counts at once (a read-back looks at a few places by chance: with the largest of them a tile near the least would come and go for ever) */
const FADE = 400, EVERY = 6, LEAST = 0.0004, KEEP = 0.8, RISE = 0.5;
/** a wish is sent once it was there at so many read-backs in a row (a coarse mesh that is about to go asks for others), and kept so long (ms) after the last one. A tile on its way is kept longer: the read-backs look at a few
 *  triangles, so a wish of few pixels goes and comes back, and a tile that is called back is fetched twice. WEAK: the read-backs for a wish near the least area */
const STEADY = 2, WEAK = 8, HOLD = 1000, COMING = 4000;
/** but when no read-back asked for any tile of its piece for so long (ms), the piece is out of the picture: what is on its way for it stops, whatever is left of the wish */
const LEFT = 500;
/** the same while cluster pages are coming, and how long (ms) after the last one that counts: what a coarse mesh shows, and what it does not hide yet, asks for tiles that the picture needs for a moment only */
const MOVING = 14, REST = 250;
/** the read-backs without a tile to come after which the picture has all it asks for (each looks at other triangles) */
const SURE = 10;

/** the bytes of a slot */
export function tileSlotBytes(side: number, blocks: boolean): number {
  let n = 0; for (let l = 0; l < MIPS; l++) n += blocks ? 2 * levelLayout('bc5-rg-unorm', side, side, l).bytesPerRow * levelLayout('bc5-rg-unorm', side, side, l).rows : 2 * 4 * (side >> l) ** 2;
  return n;
}
/** the slots of the pool: `asked` of the scene (else 256) on a desktop, half on a laptop and on a phone, half of that again without block compression; at least the roots, at most the tiles there are and the layers the device takes */
export function tileSlots(tier: string, bc: boolean, asked: number | undefined, roots: number, all: number, layers: number): number {
  const n = (asked ?? 256) * (tier === 'desktop' ? 1 : 0.5) * (bc ? 1 : 0.5);
  return Math.max(1, Math.min(Math.max(Math.round(n), roots), all, layers));
}
export const tileId = (asset: string, l: number, y: number, x: number): string => `tile:${asset}:${l}/${y}_${x}`;
/** a tile of a piece: its place in the table and in the piece */
export interface TileRef { readonly asset: string; readonly at: number; readonly l: number; readonly y: number; readonly x: number; readonly path: string; readonly n: number; /** its place in the file `path`, of `file` bytes (absent: the file is the tile) */ readonly from?: number; readonly file?: number }
export interface TileRun { readonly at: number; readonly slot: number }
interface Piece { readonly id: string; readonly a: TileAsset; readonly N: number; readonly base: number; readonly own: Uint32Array; dirty: boolean }

/** the tiles of the pieces a scene draws, roots first */
export function tileList(d: TileIndex, ids: readonly string[]): { readonly pieces: { readonly id: string; readonly N: number; readonly base: number }[]; readonly tiles: TileRef[]; readonly total: number } {
  const pieces: { id: string; N: number; base: number }[] = [], tiles: TileRef[] = []; let base = 0;
  for (const id of ids) {
    const a = d.assets[id]!, N = a.size / d.tile; pieces.push({ id, N, base });
    a.bytes.forEach((row, l) => { const W = N >> l, at = base + levelAt(N, l); row.forEach((n, i) => { const y = Math.floor(i / W), x = i % W; const own = d.roots && l === rootOf(a) ? { path: d.roots.p, from: d.roots.at[id]!, file: d.roots.n } : { path: tilePath(id, a, l, y, x) }; tiles.push({ asset: id, at: at + i, l, y, x, n, ...own }); }); });
    base += tilesOf(a);
  }
  return { pieces, tiles, total: base };
}

/** what a frame's cut leaves for the kernel that asks for tiles (clusters.ts askSet) */
export interface AskSet { readonly insts: GPUBuffer; readonly parts: GPUBuffer; readonly pages: GPUBuffer; readonly pinst: GPUBuffer; readonly found: GPUBuffer; readonly tris: GPUBuffer; readonly work: GPUBuffer; readonly disp: GPUBuffer; /** the triangles were tested one by one */ readonly trim: boolean }

export class TileSet {
  readonly ready: Promise<void>;
  readonly table: GPUBuffer;
  readonly a: GPUTexture; readonly b: GPUTexture;
  readonly stats = { resident: 0, /** tiles the view asks for (after the bias) */ wanted: 0, /** those of them that are not there */ missing: 0, /** steps of half an octave that the least area of a tile rose, because the pool does not hold them all */ bias: 0, loaded: 0, dropped: 0, readbacks: 0, /** ms from a frame's submit to its wishes */ backMs: 0 };
  /** a wish came that is not there: the host pumps its needs at once */
  fresh = false;
  readonly #pieces: Piece[]; readonly #by: Map<string, Piece>;
  readonly #refs: (TileRef | undefined)[] = [];
  readonly #prog: RasterProgram; #pipes: { join: GPUComputePipeline; halve: GPUComputePipeline; ask: GPUComputePipeline } | null = null;
  readonly #free: number[];
  readonly #area: Float32Array; #plan: TilePlan | null = null; #pixels = 0; readonly #times: Uint8Array; readonly #until: Float64Array; readonly #seen: Float64Array;
  readonly #asks: GPUBuffer; readonly #back: GPUBuffer[]; readonly #busy = [false, false]; #asked = 0; #pending = -1;
  readonly #view: StructData; readonly #viewBuf: GPUBuffer; #bound: { set: AskSet; bg: GPUBindGroup } | null = null;
  readonly #late: Uint8Array; readonly #gone: Uint8Array; readonly #rests = new Map<number, number>();
  readonly #fading = new Map<number, { p: Piece; slot: number; level: number; d: number; t0: number }>();
  #calm = 0; #frame = 0; #pages = -1; #came = -1e9;
  readonly #side: number; readonly #scratch: { color: GPUTexture; normal: GPUTexture; half: GPUTexture; a: GPUTexture; b: GPUTexture; blocks: GPUBuffer | null; jobs: GPUBuffer; levels: GPUBuffer };

  /** list: tileList of the pieces the scene draws; enc: the block encoder (null: rgba8); tints: the scene's, by asset */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly index: TileIndex, readonly list: ReturnType<typeof tileList>, readonly slots: number, readonly enc: Encoder | null, readonly tints: Readonly<Record<string, Tint>> = {}, /** the scene's repeating detail: its piece is the first of the list */ readonly detail: { readonly metres: number; readonly assets: Readonly<Record<string, DetailOf>> } | null = null, /** the weather's finer relief, by asset (docs/weather.md) */ readonly relief: Readonly<Record<string, readonly number[]>> = {}) {
    const ops = eg.raster, S = this.#side = index.tile + 2 * index.edge, own = 'tiles', bc = !!enc, f = enc ? BLOCK_FORMATS[enc.blocks] : null;
    this.#pieces = list.pieces.map((p) => ({ ...p, a: index.assets[p.id]!, own: new Uint32Array(tilesOf(index.assets[p.id]!)).fill(NO_TILE), dirty: true })); this.#by = new Map(this.#pieces.map((p) => [p.id, p]));
    for (const t of list.tiles) this.#refs[t.at] = t;
    this.#free = Array.from({ length: slots }, (_, i) => slots - 1 - i);
    this.#area = new Float32Array(list.total); this.#times = new Uint8Array(list.total); this.#until = new Float64Array(list.total); this.#seen = new Float64Array(list.pieces.length).fill(-Infinity); this.#late = new Uint8Array(list.total); this.#gone = new Uint8Array(list.total);
    const pool = (format: GPUTextureFormat, label: string): GPUTexture => eg.rawTexture({ size: [S, S, slots], format, mipLevelCount: MIPS, usage: T.TEXTURE | T.COPY_DST, label }, slots * tileSlotBytes(S, bc) / 2, 'images', own);
    this.a = pool(f?.rgba ?? 'rgba8unorm', 'tiles, colour'); this.b = pool(f?.rg ?? 'rgba8unorm', 'tiles, normal');
    this.table = eg.buffer(Math.max(list.total, 1) * 4, B.STORAGE | B.COPY_DST, 'images', own, 'tile table');
    this.#asks = eg.buffer(Math.max(list.total, 1) * 4, B.STORAGE | B.COPY_DST | B.COPY_SRC, 'culling', own, 'tile wishes');
    this.#back = [0, 1].map((k) => eg.buffer(Math.max(list.total, 1) * 4, B.COPY_DST | B.MAP_READ, 'readback', own, 'tile wishes back ' + k));
    this.#prog = new RasterProgram(ops, pack, 'tiles');
    this.#view = new StructData(structOf(pack, 'view')); this.#viewBuf = eg.buffer(this.#view.layout.size, B.UNIFORM | B.COPY_DST, 'culling', own, 'tile view');
    const input = (n: number, label: string): GPUTexture => eg.rawTexture({ size: [n, n], format: 'rgba8unorm', usage: T.TEXTURE | T.COPY_DST | T.RENDER, label }, n * n * 4, 'work', own);
    const joined = (label: string): GPUTexture => eg.rawTexture({ size: [S, S], format: 'rgba8unorm', mipLevelCount: MIPS, usage: T.TEXTURE | T.STORAGE | T.COPY_SRC, label }, tileSlotBytes(S, false) / 2, 'work', own);
    // the places of the blocks of the two images' levels, one after another, a row of blocks a multiple of 256 bytes
    let at = 0; const levels = new Uint32Array(2 * MIPS * 64);
    for (let k = 0; k < 2 * MIPS; k++) { const lay = levelLayout('bc5-rg-unorm', S, S, k % MIPS), stride = Math.ceil(lay.bytesPerRow / 256) * 256; levels.set([lay.bytesPerRow / 16, lay.rows, stride / 4, at / 4], k * 64); at += stride * lay.rows; }
    this.#levels = levels;
    this.#scratch = { color: input(S, 'tile colour'), normal: input(S, 'tile normal'), half: input(S / 2, 'tile normal, half'), a: joined('tile A'), b: joined('tile B'), blocks: bc ? eg.buffer(at, B.STORAGE | B.COPY_SRC, 'work', own, 'tile blocks') : null, jobs: eg.buffer(512, B.UNIFORM | B.COPY_DST, 'work', own, 'tile jobs'), levels: eg.buffer(levels.byteLength, B.UNIFORM | B.COPY_DST, 'work', own, 'tile levels') };
    ops.queue.writeBuffer(this.#scratch.jobs, 256, new Uint32Array([1, 0, 0, 0])); ops.queue.writeBuffer(this.#scratch.levels, 0, levels);
    const cc = (e: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } });
    this.ready = Promise.all([cc('join'), cc('halve'), cc('ask')]).then(([join, halve, ask]) => { this.#pipes = { join, halve, ask }; });
    this.ready.catch(() => undefined);
    this.#write();
  }
  readonly #levels: Uint32Array<ArrayBuffer>;
  /** what the draws of a piece take of it (lib-plant.shade.ts Part csz, look, axis, mix0), or null: the piece has no tiles. axis: how strongly it takes the detail, how often that repeats in a metre, 1 / the mean occlusion, the saturation. mean[3], even[0]: how far dark and bright places come to the mean, and that power of the mean; even[1..3]: the weather's finer relief. `mean`: its colour with the scene's tint, for the indirect light and until a tile is there */
  valuesOf(asset: string): { readonly csz: readonly number[]; readonly look: readonly number[]; readonly axis: readonly number[]; readonly mean: readonly number[]; readonly even: readonly number[] } | null {
    const p = this.#by.get(asset), t = this.tints[asset] ?? [1, 1, 1, 1], even = t[4] ?? 0, [much, metres] = detailOf(this.detail, asset); return p ? { csz: [p.base, p.a.size, rootOf(p.a), p.a.rough], look: [t[0], t[1], t[2], 0], axis: [much, metres ? 1 / metres : 0, 1 / (p.a.open ?? 1), t[3]], mean: [...tinted(p.a.mean, t), even], even: [greyOf(p.a.mean) ** even, ...(this.relief[asset] ?? [0, 0, 0])] } : null;
  }

  /** the pictures of a tile into a slot of the pool; the picture shows it from the next frame on */
  async load(t: TileRef, bytes: Uint8Array): Promise<TileRun> {
    const f = openTile(t.from === undefined ? bytes : bytes.subarray(t.from, t.from + t.n), this.index, t.path), S = this.#side;
    const [c, n] = await Promise.all([bitmapOf(f.color), bitmapOf(f.normal)]);
    try {
      const nn = f.half ? S / 2 : S; if (c.width !== S || c.height !== S || n.width !== nn || n.height !== nn) throw new Error(`${t.path}: pictures of ${c.width} and ${n.width} texels, not ${S} and ${nn}`);
      await this.ready;
      const work = async (): Promise<number> => { const slot = this.#free.pop(); if (slot === undefined) throw new PoolFull('no free slot for a tile', 'tiles', tileSlotBytes(S, !!this.enc), 0); this.#put(slot, c, n, f.half, t.l === 0); return slot; };
      const slot = this.enc ? await this.enc.lock(work) : await work();
      this.#show(t, slot); this.stats.loaded++; this.stats.resident++;
      return { at: t.at, slot };
    } finally { c.close(); n.close(); }
  }
  drop(r: TileRun): void {
    const t = this.#refs[r.at]!, p = this.#by.get(t.asset)!; this.#fading.delete(r.at); p.own[r.at - p.base] = NO_TILE; p.dirty = true; this.#free.push(r.slot); this.stats.resident--; this.stats.dropped++;
  }
  /** the finest resident level over a tile (not itself), or -1 */
  #over(p: Piece, t: TileRef): number { for (let l = t.l + 1; l <= rootOf(p.a); l++) { const k = l - t.l; if (p.own[levelAt(p.N, l) + (t.y >> k) * (p.N >> l) + (t.x >> k)] !== NO_TILE) return l; } return -1; }
  #show(t: TileRef, slot: number): void {
    const p = this.#by.get(t.asset)!, over = this.#over(p, t), d = over < 0 ? 0 : over - t.l;
    if (d) this.#fading.set(t.at, { p, slot, level: t.l, d, t0: performance.now() });
    p.own[t.at - p.base] = tileWord(slot, t.l, d ? 0 : 1, d); p.dirty = true; this.#late[t.at] = 0;
  }
  #put(slot: number, c: ImageBitmap, n: ImageBitmap, half: boolean, slope: boolean): void {
    const S = this.#side, X = this.#scratch, P = this.#pipes!, ops = this.eg.raster, q = ops.queue, to = half ? X.half : X.normal;
    q.copyExternalImageToTexture({ source: c }, { texture: X.color, premultipliedAlpha: false }, [S, S]);
    q.copyExternalImageToTexture({ source: n }, { texture: to, premultipliedAlpha: false }, [n.width, n.height]);
    const e = ops.encoder('tile'), p = e.beginComputePass({ label: 'tile' }), job = { buffer: X.jobs, offset: slope ? 256 : 0, size: 16 };
    p.setPipeline(P.join); p.setBindGroup(0, this.#prog.group(P.join, ['join'], { colorIn: X.color.createView(), normalIn: to.createView(), smp: this.eg.nativeSampler('screen'), outA: layerView(X.a), outB: layerView(X.b) }, 'join')); p.dispatchWorkgroups(S / 8, S / 8);
    p.setPipeline(P.halve);
    for (let l = 1; l < MIPS; l++) { const w = Math.ceil((S >> l) / 8); p.setBindGroup(0, this.#prog.group(P.halve, ['halve'], { job, srcA: layerView(X.a, { level: l - 1 }), srcB: layerView(X.b, { level: l - 1 }), outA: layerView(X.a, { level: l }), outB: layerView(X.b, { level: l }) }, 'halve')); p.dispatchWorkgroups(w, w); }
    if (this.enc) for (let k = 0; k < 2 * MIPS; k++) {
      const L = this.#levels; this.enc.run(p, k < MIPS ? 'rgba' : 'rg', { enc: { buffer: X.levels, offset: k * 256, size: 16 }, src: layerView(k < MIPS ? X.a : X.b, { level: k % MIPS }), out: { buffer: X.blocks! } }, L[k * 64]! * L[k * 64 + 1]!);
    }
    p.end();
    for (let k = 0; k < 2 * MIPS; k++) {
      const l = k % MIPS, w = S >> l, dst = { texture: k < MIPS ? this.a : this.b, mipLevel: l, origin: [0, 0, slot] }, L = this.#levels;
      if (X.blocks) e.copyBufferToTexture({ buffer: X.blocks, offset: L[k * 64 + 3]! * 4, bytesPerRow: L[k * 64 + 2]! * 4, rowsPerImage: L[k * 64 + 1]! }, dst, [Math.ceil(w / 4) * 4, Math.ceil(w / 4) * 4, 1]);
      else e.copyTextureToTexture({ texture: k < MIPS ? X.a : X.b, mipLevel: l }, dst, [w, w, 1]);
    }
    q.submit([e.finish()]);
  }
  /** the words of the pieces that changed */
  #write(): void {
    const q = this.eg.raster.queue;
    for (const p of this.#pieces) { if (!p.dirty) continue; const w = new Uint32Array(p.own.length); fillTable(p.own, p.N, w); q.writeBuffer(this.table, p.base * 4, w); p.dirty = false; }
  }
  /** before a frame's draws: the tiles that came and went, and the ones that fade in */
  begin(now = performance.now()): void {
    for (const [at, f] of this.#fading) { const k = (now - f.t0) / FADE; f.p.own[at - f.p.base] = tileWord(f.slot, f.level, k, k >= 1 ? 0 : f.d); f.p.dirty = true; if (k >= 1) this.#fading.delete(at); }
    this.#write();
  }

  /** which tiles the frame asks for, into its encoder after its last cut (clusters.ts) */
  ask(encoder: object, s: AskSet, vp: ArrayLike<number>, size: readonly [number, number], texel: number): void {
    const P = this.#pipes; if (!P) return; this.#pixels = size[0] * size[1];
    const enc = this.eg.raster.nativeEncoder(encoder), q = this.eg.raster.queue, V = this.#view;
    V.put('now', vp); V.put('size', [...size, this.#frame++ % 65536, texel]); V.put('how', [s.trim ? 1 : 0, 0, 0, 0]); q.writeBuffer(this.#viewBuf, 0, V.bytes);
    const was = this.#bound?.set;
    if (!was || (Object.keys(s) as (keyof AskSet)[]).some((k) => was[k] !== s[k])) this.#bound = { set: s, bg: this.#prog.group(P.ask, ['ask'], { view: { buffer: this.#viewBuf }, asks: { buffer: this.#asks }, ...Object.fromEntries((['insts', 'parts', 'pages', 'pinst', 'found', 'tris', 'work'] as const).map((k) => [k, { buffer: s[k] }])) }, 'ask for tiles') };
    const cp = enc.beginComputePass({ label: 'ask for tiles' }); cp.setPipeline(P.ask); cp.setBindGroup(0, this.#bound!.bg); cp.dispatchWorkgroupsIndirect(s.disp, s.trim ? 72 : 12); cp.end();
  }
  /** after them all: every few frames the wishes go to a read-back and start from none */
  collect(encoder: object): void {
    if (!this.#pipes || ++this.#asked < EVERY) return;
    const k = this.#busy.indexOf(false); if (k < 0) return;
    const enc = this.eg.raster.nativeEncoder(encoder); enc.copyBufferToBuffer(this.#asks, 0, this.#back[k]!, 0, Math.max(this.list.total, 1) * 4); enc.clearBuffer(this.#asks); this.#pending = k;
  }
  /** after the frame's submit */
  afterSubmit(): void {
    const k = this.#pending; this.#pending = -1; if (k < 0) return;
    const b = this.#back[k]!, n = this.#asked, t0 = performance.now(); this.#asked = 0; this.#busy[k] = true;
    b.mapAsync(B.MAP_READ).then(() => {
      const w = new Uint32Array(b.getMappedRange()), A = this.#area; for (let i = 0; i < A.length; i++) { const d = w[i]! / 16 / n - A[i]!; A[i]! += d * (d > 0 ? RISE : 1 - KEEP); }
      const now = performance.now(); this.#pieces.forEach((p, j) => { for (let i = p.base; i < p.base + p.own.length; i++) if (w[i]! > 0) { this.#seen[j] = now; break; } }); b.unmap(); this.#busy[k] = false;
      this.stats.backMs = performance.now() - t0; this.stats.readbacks++; this.#replan();
    }, () => { this.#busy[k] = false; });
  }
  #replan(): void {
    const now = performance.now(); this.#gone.fill(0); for (const [at, end] of this.#rests) if (end > now) this.#gone[at] = 1; else this.#rests.delete(at);
    const p = this.#plan = planTiles(this.#area, this.#pieces, this.slots - this.#pieces.length, LEAST * this.#pixels, this.#plan, this.#gone), s = this.stats;
    s.bias = p.bias; s.wanted = p.count; s.missing = 0;
    for (const q of this.#pieces) for (let i = 0; i < q.own.length; i++) { const k = q.base + i, w = p.want[k]!; this.#times[k] = w > 0 ? Math.min(this.#times[k]! + 1, MOVING) : 0; if (q.own[i] === NO_TILE && !this.#late[k] && (w >= 2 * p.low || (w > 0 && this.#times[k]! >= WEAK))) s.missing++; }
    if (s.missing) { this.#calm = 0; this.fresh = true; } else this.#calm++;
  }
  /** a tile that is slow or failed does not hold up the rest of the view, and one that is not asked for again for `rest` ms leaves its place to the tile above */
  without(t: TileRef, rest: number): void { this.#late[t.at] = 1; if (rest) this.#rests.set(t.at, performance.now() + rest); }
  /** nothing that the picture asks for is to come, and nothing fades */
  get atRest(): boolean { return this.#calm >= SURE && !this.#fading.size; }
  /** the tiles to hold and to fetch, by how many pixels they sharpen and by how much. The unit is the pages': an error of so many pixels.
   *  `pages`: a number that changes when a cluster page has come */
  needs(out: Map<string, number>, pages = 0, now = performance.now()): void {
    if (pages !== this.#pages) { this.#pages = pages; this.#came = now; } const steady = now - this.#came < REST ? MOVING : STEADY;
    this.fresh = false; if (!this.#plan) return; const low = this.#plan.low;
    for (const [j, p] of this.#pieces.entries()) for (let i = 0; i < p.own.length; i++) {
      const k = p.base + i, w = this.#plan.want[k]!, sent = this.#until[k]! > now;
      if (p.own[i] === NO_TILE && now - this.#seen[j]! >= LEFT) { this.#until[k] = 0; continue; }
      if (!(w > 0) && !sent) continue;
      if (w > 0 && this.#times[k]! < (w < 2 * low ? Math.max(steady, WEAK) : steady) && !sent && p.own[i] === NO_TILE) continue;
      if (w > 0) this.#until[k] = now + (p.own[i] === NO_TILE ? COMING : HOLD);
      const t = this.#refs[k]!, gain = p.own[i] === NO_TILE ? this.#over(p, t) - t.l : 1;
      out.set(tileId(t.asset, t.l, t.y, t.x), 2 ** Math.round(Math.log2(Math.max(Math.sqrt(w) / 64 * gain, 0.05))));   // (whole powers of two: a score that wavers is no news to the manager)
    }
  }
}
