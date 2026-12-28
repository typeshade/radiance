// The images of a material (or of the ground's materials, one layer each) as one pair of texture arrays (colour;
// normal, roughness, occlusion planes), built on the GPU from the store's images through texprep.shade.ts (unpack
// and the mip chains), as main.js does (putImages). Through the allocator: each pair is entered in the ledger under
// its unit's id, so the unit's unload frees it.
//
// Block compression (stage B2). The store keeps its WebP files (no stored byte more); when the adapter has
// `texture-compression-bc`, the GPU copy is compressed at load: the images are put together in rgba8 as before, in a
// scratch pair of one layer, then a compute pass (shaders/bcenc.shade.ts) writes every level as blocks into a buffer
// that is copied into the pair. Formats, by what the channels hold:
// - colour of an opaque material: BC1 (0.5 B a texel, 1/8 of rgba8). Its alpha is never read.
// - colour of an alpha-tested material (leaves, leaf cards): BC3 (1 B a texel). The alpha is cut at 0.5 with
//   alpha-to-coverage and its smooth edge (fwidth) and the per-level gains matter; BC1's one-bit alpha would lose
//   both, BC3 keeps the alpha as its own 8-value channel.
// - the normal, roughness and occlusion planes (`NraCodec`), put together in one rgba8 image (texprep):
//   - 'bc5' (the default): two BC5 arrays, `nra` the normal's x, y and `ro` the roughness and occlusion (each channel
//     its own BC4 block; 2 B a texel for the two, 1/2 of rgba8).
//   - 'bc7': one BC7 mode 6 array of all four (1 B a texel, 1/4); `ro` is a 1 x 1 stand-in.
//   The shaders read the planes from `nraTex` and `roTex`; a 1 x 1 `roTex` says that `nraTex` holds all four
//   (mesh.shade.ts planes, terrain.shade.ts all4). Without the encoder: one rgba8 array of all four, as before.
// A phone has no BC. Where the adapter has `texture-compression-etc2`, shaders/etcenc.shade.ts writes blocks of the same size: ETC2 RGB for
// BC1, ETC2 RGBA for BC3, EAC RG11 for BC5. With neither, the pair stays rgba8.
// The scratch pair is freed as soon as its blocks are copied; at most two encodes at a time (`Encoder.lock`), so the
// ledger holds at most two scratch pairs over the compressed pairs. Without the feature (or `bc` off): rgba8 as before.
// ASTC and ETC2 encoders are not written: an adapter without BC gets rgba8.
import type { EngineGpu, Layered } from '../gpu/device.ts';
import { layerView } from '../gpu/ext.ts';
import { levelLayout, textureBytes } from '../gpu/ledger.ts';
import { RasterProgram, type RasterPack } from '../gpu/raster.ts';
import type { Material } from '../store/catalog.ts';
import type { TileRec } from '../store/types.ts';

export type Bitmaps = readonly [ImageBitmap, ImageBitmap];
/** fit: the width and height to make it (a tier that takes no image of its size) */
export const bitmapOf = (bytes: Uint8Array, fit?: readonly [number, number]): Promise<ImageBitmap> => createImageBitmap(new Blob([bytes as BlobPart]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none', ...(fit ? { resizeWidth: fit[0], resizeHeight: fit[1], resizeQuality: 'medium' as const } : {}) });

const BU = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 } as const;

/** one image's check (measurement only): PSNR (dB) of the compressed level 0 against the rgba8 one */
export interface TexCheck { readonly owner: string; readonly layer: number; readonly cls: string; readonly format: string; readonly size: number; readonly psnr: readonly number[]; readonly channels: string }
/** how the normal, roughness and occlusion planes are block-compressed: two BC5 images, or one BC7 image */
export type NraCodec = 'bc5' | 'bc7';
export const NRA_CODEC: NraCodec = 'bc5';
export interface EncodeStats { images: number; encodeMs: number[]; putMs: number[]; scratchPeak: number; readonly checks: TexCheck[] }

/** the block formats a device has: `bc` on a desktop, `etc2` on a phone. A block of the one takes the bytes of the other's */
export type Blocks = 'bc' | 'etc2';
/** what a block holds: `rgb` a colour, `rgba` a colour and its alpha, `rg` two unrelated channels (`ba`: the image's blue and alpha),
 *  `all` four of them (BC7: `bc` alone); `texels` the encoder's check */
type Entry = 'rgb' | 'rgba' | 'rg' | 'ba' | 'all' | 'texels';
/** the entries of shaders/bcenc.shade.ts and etcenc.shade.ts */
const ENTRIES: Readonly<Record<Blocks, Readonly<Partial<Record<Entry, string>>>>> = {
  bc: { rgb: 'bc1', rgba: 'bc3', rg: 'bc5', ba: 'bc5ba', all: 'bc7', texels: 'texels' }, etc2: { rgb: 'etc2rgb', rgba: 'etc2rgba', rg: 'eac', ba: 'eacba', texels: 'texels' },
};
export const BLOCK_FORMATS: Readonly<Record<Blocks, { readonly rgb: GPUTextureFormat; readonly rgba: GPUTextureFormat; readonly rg: GPUTextureFormat }>> = {
  bc: { rgb: 'bc1-rgba-unorm', rgba: 'bc3-rgba-unorm', rg: 'bc5-rg-unorm' }, etc2: { rgb: 'etc2-rgb8unorm', rgba: 'etc2-rgba8unorm', rg: 'eac-rg11unorm' },
};
/** the block formats to use on a device; null: rgba8 */
export const blocksOf = (caps: { readonly bc: boolean; readonly etc2: boolean }, wanted = true): Blocks | null => !wanted ? null : caps.bc ? 'bc' : caps.etc2 ? 'etc2' : null;

/** the compute encoder of the block formats, and its numbers */
export class Encoder {
  readonly prog: RasterProgram;
  #pipe!: Partial<Record<Entry, GPUComputePipeline>>;
  readonly nra: NraCodec;
  readonly stats: EncodeStats = { images: 0, encodeMs: [], putMs: [], scratchPeak: 0, checks: [] };
  readonly #ready: Promise<void>;
  #free: number;
  readonly #waiting: (() => void)[] = [];
  #scratch = 0;
  /** slots: encodes at a time (each holds its scratch pair: the ledger holds at most `slots` scratch pairs) */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly measure: boolean, readonly slots = 2, nra: NraCodec = NRA_CODEC, readonly blocks: Blocks = 'bc') {
    this.nra = blocks === 'bc' ? nra : 'bc5'; const names = Object.entries(ENTRIES[blocks]) as [Entry, string][];
    this.prog = new RasterProgram(eg.raster, pack, blocks === 'bc' ? 'bcenc' : 'etcenc');
    this.#free = slots;
    // the pipelines are compiled off the page's thread while the first files come; the first encode waits for them
    this.#ready = Promise.all(names.map(([, n]) => eg.raster.computeAsync({ layout: 'auto', compute: { module: this.prog.module, entryPoint: n } }))).then((p) => {
      this.#pipe = Object.fromEntries(names.map(([k], i) => [k, p[i]!]));
    });
    this.#ready.catch(() => undefined);
  }
  /** a dispatch over `blocks` blocks (`texels`: texels) into a compute pass: the blocks of a level (`enc`: shaders' Enc) from an rgba8 image */
  run(p: GPUComputePassEncoder, k: Entry, res: { readonly enc: GPUBindingResource; readonly src: GPUTextureView; readonly out: GPUBindingResource }, blocks: number): void {
    const pipe = this.#pipe[k]!; p.setPipeline(pipe); p.setBindGroup(0, this.prog.group(pipe, [ENTRIES[this.blocks][k]!], res, 'encode')); p.dispatchWorkgroups(Math.ceil(blocks / 64));
  }
  /** at most `slots` encodes at a time (a load waits for a slot), after the pipelines are made */
  async lock<T>(work: () => Promise<T>): Promise<T> {
    await this.#ready;
    if (this.#free > 0) this.#free--; else await new Promise<void>((ok) => this.#waiting.push(ok));
    try { return await work(); } finally { const next = this.#waiting.shift(); if (next) next(); else this.#free++; }
  }
  /** the scratch bytes the encodes in flight hold (their sum's peak is `stats.scratchPeak`) */
  hold(bytes: number): void { this.#scratch += bytes; this.stats.scratchPeak = Math.max(this.stats.scratchPeak, this.#scratch); }
}

export function prepPipelines(eg: EngineGpu<'texprep'>, blocks?: { readonly pack: RasterPack; readonly kind: Blocks | null; readonly measure?: boolean; readonly nra?: NraCodec }) {
  const p = eg.programs.texprep;
  // nothing waits here: an image waits for them when it is put (`made`), and all the other pipelines are asked for meanwhile
  const made = Promise.all([p.render({ vertex: 'vs', fragment: 'unpack', targets: ['rgba8unorm'] }),
    p.render({ vertex: 'vs', fragment: 'mipColor', targets: ['rgba8unorm'] }), p.render({ vertex: 'vs', fragment: 'mipNra', targets: ['rgba8unorm'] }), p.render({ vertex: 'vs', fragment: 'box', targets: ['rgba8unorm'] })]).then(([unpack, mipColor, mipNra, box]) => ({ unpack, mipColor, mipNra, box }));
  made.catch(() => undefined);   // (told by the image that waits for them)
  return { made, enc: blocks?.kind ? new Encoder(eg, blocks.pack, !!blocks.measure, 2, blocks.nra ?? NRA_CODEC, blocks.kind) : null };
}
export type Prep = ReturnType<typeof prepPipelines>;
type Draw = Awaited<Prep['made']>['unpack'];

/** the formats of a pair: rgba8, or the block formats when the encoder is on. ro: the roughness, occlusion array's
 *  format, or null when `nra` holds all four planes (the pair then has a 1 x 1 stand-in) */
export const pairFormats = (enc: Blocks | null, alpha: boolean, size: number, codec: NraCodec = NRA_CODEC): { color: GPUTextureFormat; nra: GPUTextureFormat; ro: GPUTextureFormat | null } =>
  enc && size >= 4 && size % 4 === 0
    ? { color: BLOCK_FORMATS[enc][alpha ? 'rgba' : 'rgb'], ...(codec === 'bc5' ? { nra: BLOCK_FORMATS[enc].rg, ro: BLOCK_FORMATS[enc].rg } : { nra: 'bc7-rgba-unorm' as const, ro: null }) }
    : { color: 'rgba8unorm', nra: 'rgba8unorm', ro: null };

/** the block formats of the planes' arrays of a codec (the encoded images of a load; ETC2's blocks have the same bytes) */
const planeFormats = (codec: NraCodec): string[] => codec === 'bc5' ? ['bc5-rg-unorm', 'bc5-rg-unorm'] : ['bc7-rgba-unorm'];

/** the GPU bytes a load of one layer holds for a while over its pair (under the pair's owner, category `work`, freed
 *  when the layer is done): the packed normal image (2S x 1.5S rgba8); with a block format also the rgba8 scratch pair
 *  with its mips, the blocks of every level (rows padded to 256 bytes) and the encoder's parameters. Not counted: the
 *  error check's buffers (a test switch). */
export function loadScratch(size: number, color: string, codec: NraCodec = NRA_CODEC): number {
  const packed = size * size * 12;
  if (color === 'rgba8unorm') return packed;
  const levels = Math.log2(size) + 1, images = [color, ...planeFormats(codec)];
  let blocks = 0;
  for (const f of images) for (let l = 0; l < levels; l++) { const lay = levelLayout(f, size, size, l); blocks += Math.ceil(lay.bytesPerRow / 256) * 256 * lay.rows; }
  return packed + 2 * textureBytes(size, size, 1, 'rgba8unorm', levels) + blocks + images.length * levels * 256;
}

export class TexturePair {
  readonly color: Layered;
  readonly nra: Layered;
  /** roughness and occlusion (BC5), or a 1 x 1 stand-in when `nra` holds all four planes (the shaders' sign) */
  readonly ro: Layered;
  readonly compressed: boolean;
  /** prep: its encoder decides the formats; alpha: a layer holds an alpha-tested material (a format with alpha) */
  constructor(readonly eg: EngineGpu<'texprep'>, readonly size: number, readonly layers: number, readonly div: number, readonly owner: string, prep?: Prep, readonly alpha = false) {
    const levels = Math.log2(size) + 1, f = pairFormats(prep?.enc?.blocks ?? null, alpha, size, prep?.enc?.nra);
    this.compressed = f.color !== 'rgba8unorm';
    this.color = eg.layered({ size: [size, size, layers], format: f.color, mipLevelCount: levels }, 'images', owner, 'colour');
    this.nra = eg.layered({ size: [size, size, layers], format: f.nra, mipLevelCount: levels }, 'images', owner, 'nra');
    this.ro = f.ro ? eg.layered({ size: [size, size, layers], format: f.ro, mipLevelCount: levels }, 'images', owner, 'ro')
      : eg.layered({ size: [1, 1, layers], format: 'rgba8unorm', mipLevelCount: 1 }, 'images', owner, 'ro stand-in');
  }

  /** the colour, nra and ro views a mesh draw samples (MeshRaster.setTexture) */
  views(): readonly [GPUTextureView, GPUTextureView, GPUTextureView] { return [this.color.texture.createView(), this.nra.texture.createView(), this.ro.texture.createView()]; }

  /** the detail tile of the material (types.ts TileRec) and its strength image, when it has one */
  tile: { readonly tile: Layered; readonly gain: Layered } | null = null;
  /** the two images of the tile's file, and the tile's mips (plain means: its values lie round 128, so they end in nothing) */
  async putTile(prep: Prep, m: Material, rec: TileRec, [tb, gb]: Bitmaps): Promise<void> {
    const eg = this.eg, T = rec.size, { box } = await prep.made;
    if (tb.width !== T || tb.height !== T || gb.width !== 128 || gb.height !== 128) throw new Error(`detail tile size of ${m.name}`);
    const levels = Math.log2(T) + 1;
    const tile = eg.layered({ size: [T, T, 1], format: 'rgba8unorm', mipLevelCount: levels }, 'images', this.owner, 'tile');
    const gain = eg.layered({ size: [128, 128, 1], format: 'rgba8unorm', mipLevelCount: 1 }, 'images', this.owner, 'tile strength');
    this.tile = { tile, gain };
    tile.putBitmap(tb, 0); gain.putBitmap(gb, 0); tb.close(); gb.close();
    const f = eg.frame();
    for (let l = 1; l < levels; l++) f.pass({ color: [{ target: layerView(tile.texture, { layer: 0, level: l }), load: 'clear' }] }, (p) => p.draw(box, { prep: { p: [0, 2, 0, 0] }, src: layerView(tile.texture, { layer: 0, level: l - 1 }) }, { count: 3 }));
    await f.submit();
  }

  /** let go of the arrays (the run's handle: its unload, or a load that failed) */
  free(): void { this.eg.free(this.color); this.eg.free(this.nra); this.eg.free(this.ro); if (this.tile) { this.eg.free(this.tile.tile); this.eg.free(this.tile.gain); this.tile = null; } }

  /** the two images of a material into layer `layer`, and the mip chains. gains: the opacity gain of each level */
  async put(prep: Prep, m: Material, layer: number, [cb, nb]: Bitmaps, gains?: readonly number[]): Promise<void> {
    const S = this.size; await prep.made;
    if (cb.width !== S || cb.height !== S || nb.width !== 2 * S || nb.height !== S * 1.5) throw new Error(`texture size of ${m.name}`);
    if (m.alpha && this.compressed && !this.alpha) throw new Error(`${m.name} is alpha-tested: its pair needs a format with alpha`);
    if (!this.compressed || !prep.enc) return this.#build(prep, layer, cb, nb, gains, this.color, this.nra, layer);
    const enc = prep.enc;
    return enc.lock(async () => {
      const t0 = performance.now(), eg = this.eg, levels = this.color.texture.mipLevelCount, own = this.owner;
      const sc = eg.layered({ size: [S, S, 1], format: 'rgba8unorm', mipLevelCount: levels }, 'work', own, 'scratch colour');
      const sn = eg.layered({ size: [S, S, 1], format: 'rgba8unorm', mipLevelCount: levels }, 'work', own, 'scratch nra');
      const held: object[] = [sc, sn];
      let scratch = 0;
      try {
        // texprep and the encoder in one submission: one wait on the GPU an image
        const record = this.#encode(enc, sc, sn, layer, levels, held);
        // the scratch pair, the blocks and the packed normal image #build makes (2S x 1.5S rgba8)
        scratch = loadScratch(S, this.color.format); enc.hold(scratch);
        const t1 = performance.now();
        await this.#build(prep, layer, cb, nb, gains, sc, sn, 0, record);
        enc.stats.encodeMs.push(performance.now() - t1);
        if (enc.measure) await this.#check(enc, m, sc, sn, layer, held);
        enc.stats.images++; enc.stats.putMs.push(performance.now() - t0);
      } finally { for (const h of held) eg.free(h); enc.hold(-scratch); }
    });
  }

  /** texprep: colour into `color` layer `at`, the planes unpacked into `nra`, and both mip chains */
  async #build(prep: Prep, _layer: number, cb: ImageBitmap, nb: ImageBitmap, gains: readonly number[] | undefined, color: Layered, nra: Layered, at: number, after?: (e: GPUCommandEncoder) => void): Promise<void> {
    const S = this.size, eg = this.eg, { unpack, mipColor, mipNra } = await prep.made, tmp = eg.layered({ size: [2 * S, S * 1.5, 1], format: 'rgba8unorm', mipLevelCount: 1 }, 'work', this.owner, 'packed normal');
    try {
      color.putBitmap(cb, at); tmp.putBitmap(nb, 0); cb.close(); nb.close();
      const f = eg.frame();
      const run = (pipe: Draw, src: GPUTextureView, dst: GPUTextureView, s: number, gain: number) =>
        f.pass({ color: [{ target: dst, load: 'clear' }] }, (p) => p.draw(pipe, { prep: { p: [0, s, Math.round(gain * 4096), 0] }, src }, { count: 3 }));
      run(unpack, layerView(tmp.texture), layerView(nra.texture, { layer: at }), S, 1);
      for (let l = 1; l < color.texture.mipLevelCount; l++) {
        run(mipColor, layerView(color.texture, { layer: at, level: l - 1 }), layerView(color.texture, { layer: at, level: l }), 0, gains ? gains[Math.min(l - 1, gains.length - 1)]! : 1);
        run(mipNra, layerView(nra.texture, { layer: at, level: l - 1 }), layerView(nra.texture, { layer: at, level: l }), 0, 1);
      }
      if (after) after(eg.raster.nativeEncoder(f.encoder));
      await f.submit();
    } finally { eg.free(tmp); }
  }

  /** the buffers of the blocks of every level of the scratch pair, and the recording of the encode and the copies into
   *  layer `layer` of the pair (into the encoder that made the scratch pair's levels, after them) */
  #encode(enc: Encoder, sc: Layered, sn: Layered, layer: number, levels: number, held: object[]): (e: GPUCommandEncoder) => void {
    const eg = this.eg, ops = eg.raster, S = this.size, own = this.owner;
    type Job = { src: Layered; dst: Layered; level: number; entry: Entry; at: number; stride: number; bx: number; by: number };
    const jobs: Job[] = []; let total = 0;
    // the colour; the planes: the normal (red, green) and the roughness, occlusion (blue, alpha) of the one rgba8 image
    const images: [Layered, Layered, Entry][] = [[sc, this.color, this.alpha ? 'rgba' : 'rgb']];
    if (enc.nra === 'bc5') images.push([sn, this.nra, 'rg'], [sn, this.ro, 'ba']); else images.push([sn, this.nra, 'all']);
    for (const [src, dst, entry] of images) {
      for (let l = 0; l < levels; l++) {
        const lay = levelLayout(dst.format, S, S, l), stride = Math.ceil(lay.bytesPerRow / 256) * 256;
        jobs.push({ src, dst, level: l, entry, at: total, stride, bx: lay.bytesPerRow / (entry === 'rgb' ? 8 : 16), by: lay.rows });
        total += stride * lay.rows;
      }
    }
    const blocks = eg.buffer(total, BU.STORAGE | BU.COPY_SRC, 'work', own, 'blocks'); held.push(blocks);
    const params = eg.buffer(jobs.length * 256, BU.UNIFORM | BU.COPY_DST, 'work', own, 'block params'); held.push(params);
    const pv = new Uint32Array(jobs.length * 64);
    jobs.forEach((j, i) => pv.set([j.bx, j.by, j.stride / 4, j.at / 4], i * 64));
    ops.queue.writeBuffer(params, 0, pv);
    return (e: GPUCommandEncoder) => {
    const p = e.beginComputePass();
    jobs.forEach((j, i) => enc.run(p, j.entry, { enc: { buffer: params, offset: i * 256, size: 16 }, src: layerView(j.src.texture, { level: j.level }), out: { buffer: blocks } }, j.bx * j.by));
    p.end();
    for (const j of jobs) {
      const lay = levelLayout(j.dst.format, S, S, j.level);
      e.copyBufferToTexture({ buffer: blocks, offset: j.at, bytesPerRow: j.stride, rowsPerImage: j.by }, { texture: j.dst.texture, mipLevel: j.level, origin: [0, 0, layer] }, [lay.copy[0], lay.copy[1], 1]);
    }
    };
  }

  /** measurement: level 0 of both images as the sampler reads them, compressed and rgba8; PSNR per channel */
  async #check(enc: Encoder, m: Material, sc: Layered, sn: Layered, layer: number, held: object[]): Promise<void> {
    const eg = this.eg, ops = eg.raster, S = this.size, n = S * S, own = this.owner;
    const two = enc.nra === 'bc5', V = two ? 5 : 4;
    const out = eg.buffer(n * 4 * V, BU.STORAGE | BU.COPY_SRC, 'work', own, 'check'); held.push(out);
    const back = eg.buffer(n * 4 * V, BU.COPY_DST | BU.MAP_READ, 'readback', own, 'check back'); held.push(back);
    const params = eg.buffer(V * 256, BU.UNIFORM | BU.COPY_DST, 'work', own, 'check params'); held.push(params);
    // 0: colour rgba8, 1: colour compressed, 2: planes rgba8, 3: nra compressed, 4: ro compressed (two BC5)
    const views = [layerView(sc.texture), layerView(this.color.texture, { layer }), layerView(sn.texture), layerView(this.nra.texture, { layer }), ...(two ? [layerView(this.ro.texture, { layer })] : [])];
    const pv = new Uint32Array(V * 64); views.forEach((_v, i) => pv.set([S, S, 0, i * n], i * 64)); ops.queue.writeBuffer(params, 0, pv);
    const e = ops.encoder('check blocks'), p = e.beginComputePass();
    views.forEach((v, i) => enc.run(p, 'texels', { enc: { buffer: params, offset: i * 256, size: 16 }, src: v, out: { buffer: out } }, n));
    p.end(); e.copyBufferToBuffer(out, 0, back, 0, n * 4 * V); ops.queue.submit([e.finish()]);
    await back.mapAsync(BU.MAP_READ);
    const w = new Uint8Array(back.getMappedRange().slice(0)); back.unmap();
    // chans: the channels of image a; of image b the same, or `bch` (the BC5 ro image holds blue, alpha in red, green)
    const psnr = (a: number, b: number, chans: readonly number[], mask?: (i: number) => boolean, bch: readonly number[] = chans): number => {
      let se = 0, k = 0;
      for (let i = 0; i < n; i++) { if (mask && !mask(i)) continue; chans.forEach((c, j) => { const d = w[(a * n + i) * 4 + c]! - w[(b * n + i) * 4 + bch[j]!]!; se += d * d; k++; }); }
      const mse = se / Math.max(k, 1); return mse === 0 ? 99 : +(10 * Math.log10(255 * 255 / mse)).toFixed(2);
    };
    const ground = this.layers > 1, opaque = (i: number) => w[i * 4 + 3]! >= 128;
    if (this.alpha) enc.stats.checks.push({ owner: this.owner, layer, cls: 'colour alpha-tested', format: this.color.format, size: S, psnr: [psnr(0, 1, [0, 1, 2]), psnr(0, 1, [0, 1, 2], opaque), psnr(0, 1, [3])], channels: 'rgb all, rgb where a>=0.5, alpha' });
    else enc.stats.checks.push({ owner: this.owner, layer, cls: ground ? 'colour ground' : 'colour opaque', format: this.color.format, size: S, psnr: [psnr(0, 1, [0, 1, 2])], channels: 'rgb' });
    const ro = (c: number) => two ? psnr(2, 4, [c], undefined, [c - 2]) : psnr(2, 3, [c]);
    enc.stats.checks.push({ owner: this.owner, layer, cls: ground ? 'nra ground' : m.alpha ? 'nra alpha-tested' : 'nra', format: two ? this.nra.format + ' x2' : this.nra.format, size: S, psnr: [psnr(2, 3, [0, 1]), ro(2), ro(3)], channels: 'normal xy, roughness, occlusion' });
  }
}
