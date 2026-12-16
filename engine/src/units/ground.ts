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
// - nra (normal x, normal y, roughness, occlusion: four channels the shaders read, mesh.shade.ts n0.xy/z/w): BC7
//   mode 6 (1 B a texel, 1/4). BC5 + BC4 would need a third texture and new bindings in every shader that reads nra.
// The scratch pair is freed as soon as its blocks are copied; at most two encodes at a time (`Encoder.lock`), so the
// ledger holds at most two scratch pairs over the compressed pairs. Without the feature (or `bc` off): rgba8 as before.
// ASTC and ETC2 encoders are not written: an adapter without BC gets rgba8.
import type { EngineGpu, Layered } from '../gpu/device.ts';
import { layerView } from '../gpu/ext.ts';
import { levelLayout, textureBytes } from '../gpu/ledger.ts';
import { RasterProgram, type RasterPack } from '../gpu/raster.ts';
import type { Material } from '../store/catalog.ts';

export type Bitmaps = readonly [ImageBitmap, ImageBitmap];
export const bitmapOf = (bytes: Uint8Array): Promise<ImageBitmap> => createImageBitmap(new Blob([bytes as BlobPart]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });

const BU = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 } as const;

/** one image's check (measurement only): PSNR (dB) of the compressed level 0 against the rgba8 one */
export interface TexCheck { readonly owner: string; readonly layer: number; readonly cls: string; readonly format: string; readonly size: number; readonly psnr: readonly number[]; readonly channels: string }
export interface EncodeStats { images: number; encodeMs: number[]; putMs: number[]; scratchPeak: number; readonly checks: TexCheck[] }

/** the compute encoder of the block formats, and its numbers */
export class Encoder {
  readonly prog: RasterProgram;
  pipe!: Record<'bc1' | 'bc3' | 'bc7' | 'texels', GPUComputePipeline>;
  readonly stats: EncodeStats = { images: 0, encodeMs: [], putMs: [], scratchPeak: 0, checks: [] };
  readonly #ready: Promise<void>;
  #free: number;
  readonly #waiting: (() => void)[] = [];
  #scratch = 0;
  /** slots: encodes at a time (each holds its scratch pair: the ledger holds at most `slots` scratch pairs) */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly measure: boolean, readonly slots = 2) {
    this.prog = new RasterProgram(eg.raster, pack, 'bcenc');
    this.#free = slots;
    // the pipelines are compiled off the page's thread while the first files come; the first encode waits for them
    const names = ['bc1', 'bc3', 'bc7', 'texels'] as const;
    this.#ready = Promise.all(names.map((n) => eg.raster.computeAsync({ layout: 'auto', compute: { module: this.prog.module, entryPoint: n } }))).then((p) => {
      this.pipe = { bc1: p[0]!, bc3: p[1]!, bc7: p[2]!, texels: p[3]! };
    });
    this.#ready.catch(() => undefined);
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

export async function prepPipelines(eg: EngineGpu<'texprep'>, bc?: { readonly pack: RasterPack; readonly on: boolean; readonly measure?: boolean }) {
  const p = eg.programs.texprep;
  return {
    unpack: await p.render({ vertex: 'vs', fragment: 'unpack', targets: ['rgba8unorm'] }),
    mipColor: await p.render({ vertex: 'vs', fragment: 'mipColor', targets: ['rgba8unorm'] }),
    mipNra: await p.render({ vertex: 'vs', fragment: 'mipNra', targets: ['rgba8unorm'] }),
    enc: bc?.on ? new Encoder(eg, bc.pack, !!bc.measure) : null,
  };
}
export type Prep = Awaited<ReturnType<typeof prepPipelines>>;
type Draw = Prep['unpack'];

/** the formats of a pair: rgba8, or the block formats when the encoder is on */
export const pairFormats = (enc: boolean, alpha: boolean, size: number): { color: GPUTextureFormat; nra: GPUTextureFormat } =>
  enc && size >= 4 && size % 4 === 0 ? { color: alpha ? 'bc3-rgba-unorm' : 'bc1-rgba-unorm', nra: 'bc7-rgba-unorm' } : { color: 'rgba8unorm', nra: 'rgba8unorm' };

/** the GPU bytes a load of one layer holds for a while over its pair (under the pair's owner, category `work`, freed
 *  when the layer is done): the packed normal image (2S x 1.5S rgba8); with a block format also the rgba8 scratch pair
 *  with its mips, the blocks of every level (rows padded to 256 bytes) and the encoder's parameters. Not counted: the
 *  error check's buffers (a test switch). */
export function loadScratch(size: number, color: string): number {
  const packed = size * size * 12;
  if (color === 'rgba8unorm') return packed;
  const levels = Math.log2(size) + 1;
  let blocks = 0;
  for (const f of [color, 'bc7-rgba-unorm']) for (let l = 0; l < levels; l++) { const lay = levelLayout(f, size, size, l); blocks += Math.ceil(lay.bytesPerRow / 256) * 256 * lay.rows; }
  return packed + 2 * textureBytes(size, size, 1, 'rgba8unorm', levels) + blocks + 2 * levels * 256;
}

export class TexturePair {
  readonly color: Layered;
  readonly nra: Layered;
  readonly compressed: boolean;
  /** prep: its encoder decides the formats; alpha: a layer holds an alpha-tested material (BC3, not BC1) */
  constructor(readonly eg: EngineGpu<'texprep'>, readonly size: number, readonly layers: number, readonly div: number, readonly owner: string, prep?: Prep, readonly alpha = false) {
    const levels = Math.log2(size) + 1, f = pairFormats(!!prep?.enc, alpha, size);
    this.compressed = f.color !== 'rgba8unorm';
    this.color = eg.layered({ size: [size, size, layers], format: f.color, mipLevelCount: levels }, 'images', owner, 'colour');
    this.nra = eg.layered({ size: [size, size, layers], format: f.nra, mipLevelCount: levels }, 'images', owner, 'nra');
  }

  /** let go of both arrays (the run's handle: its unload, or a load that failed) */
  free(): void { this.eg.free(this.color); this.eg.free(this.nra); }

  /** the two images of a material into layer `layer`, and the mip chains. gains: the opacity gain of each level */
  async put(prep: Prep, m: Material, layer: number, [cb, nb]: Bitmaps, gains?: readonly number[]): Promise<void> {
    const S = this.size;
    if (cb.width !== S || cb.height !== S || nb.width !== 2 * S || nb.height !== S * 1.5) throw new Error(`texture size of ${m.name}`);
    if (m.alpha && this.color.format === 'bc1-rgba-unorm') throw new Error(`${m.name} is alpha-tested: its pair needs BC3`);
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
    const S = this.size, eg = this.eg, tmp = eg.layered({ size: [2 * S, S * 1.5, 1], format: 'rgba8unorm', mipLevelCount: 1 }, 'work', this.owner, 'packed normal');
    try {
      color.putBitmap(cb, at); tmp.putBitmap(nb, 0); cb.close(); nb.close();
      const f = eg.frame();
      const run = (pipe: Draw, src: GPUTextureView, dst: GPUTextureView, s: number, gain: number) =>
        f.pass({ color: [{ target: dst, load: 'clear' }] }, (p) => p.draw(pipe, { prep: { p: [0, s, Math.round(gain * 4096), 0] }, src }, { count: 3 }));
      run(prep.unpack, layerView(tmp.texture), layerView(nra.texture, { layer: at }), S, 1);
      for (let l = 1; l < color.texture.mipLevelCount; l++) {
        run(prep.mipColor, layerView(color.texture, { layer: at, level: l - 1 }), layerView(color.texture, { layer: at, level: l }), 0, gains ? gains[Math.min(l - 1, gains.length - 1)]! : 1);
        run(prep.mipNra, layerView(nra.texture, { layer: at, level: l - 1 }), layerView(nra.texture, { layer: at, level: l }), 0, 1);
      }
      if (after) after(eg.raster.nativeEncoder(f.encoder));
      await f.submit();
    } finally { eg.free(tmp); }
  }

  /** the buffers of the blocks of every level of the scratch pair, and the recording of the encode and the copies into
   *  layer `layer` of the pair (into the encoder that made the scratch pair's levels, after them) */
  #encode(enc: Encoder, sc: Layered, sn: Layered, layer: number, levels: number, held: object[]): (e: GPUCommandEncoder) => void {
    const eg = this.eg, ops = eg.raster, S = this.size, own = this.owner;
    type Job = { src: Layered; dst: Layered; level: number; pipe: GPUComputePipeline; at: number; stride: number; bx: number; by: number };
    const jobs: Job[] = []; let total = 0;
    for (const [src, dst] of [[sc, this.color], [sn, this.nra]] as const) {
      const pipe = dst.format === 'bc1-rgba-unorm' ? enc.pipe.bc1 : dst.format === 'bc3-rgba-unorm' ? enc.pipe.bc3 : enc.pipe.bc7;
      for (let l = 0; l < levels; l++) {
        const lay = levelLayout(dst.format, S, S, l), stride = Math.ceil(lay.bytesPerRow / 256) * 256;
        jobs.push({ src, dst, level: l, pipe, at: total, stride, bx: lay.bytesPerRow / (dst.format === 'bc1-rgba-unorm' ? 8 : 16), by: lay.rows });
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
    jobs.forEach((j, i) => {
      p.setPipeline(j.pipe);
      p.setBindGroup(0, enc.prog.group(j.pipe, [j.pipe === enc.pipe.bc1 ? 'bc1' : j.pipe === enc.pipe.bc3 ? 'bc3' : 'bc7'], { enc: { buffer: params, offset: i * 256, size: 16 }, src: layerView(j.src.texture, { level: j.level }), out: { buffer: blocks } }, 'encode'));
      p.dispatchWorkgroups(Math.ceil(j.bx * j.by / 64));
    });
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
    const out = eg.buffer(n * 16, BU.STORAGE | BU.COPY_SRC, 'work', own, 'check'); held.push(out);
    const back = eg.buffer(n * 16, BU.COPY_DST | BU.MAP_READ, 'readback', own, 'check back'); held.push(back);
    const params = eg.buffer(4 * 256, BU.UNIFORM | BU.COPY_DST, 'work', own, 'check params'); held.push(params);
    const views = [layerView(sc.texture), layerView(this.color.texture, { layer }), layerView(sn.texture), layerView(this.nra.texture, { layer })];
    const pv = new Uint32Array(4 * 64); views.forEach((_v, i) => pv.set([S, S, 0, i * n], i * 64)); ops.queue.writeBuffer(params, 0, pv);
    const e = ops.encoder('check blocks'), p = e.beginComputePass();
    views.forEach((v, i) => { p.setPipeline(enc.pipe.texels); p.setBindGroup(0, enc.prog.group(enc.pipe.texels, ['texels'], { enc: { buffer: params, offset: i * 256, size: 16 }, src: v, out: { buffer: out } }, 'check')); p.dispatchWorkgroups(Math.ceil(n / 64)); });
    p.end(); e.copyBufferToBuffer(out, 0, back, 0, n * 16); ops.queue.submit([e.finish()]);
    await back.mapAsync(BU.MAP_READ);
    const w = new Uint8Array(back.getMappedRange().slice(0)); back.unmap();
    const psnr = (a: number, b: number, chans: readonly number[], mask?: (i: number) => boolean): number => {
      let se = 0, k = 0;
      for (let i = 0; i < n; i++) { if (mask && !mask(i)) continue; for (const c of chans) { const d = w[(a * n + i) * 4 + c]! - w[(b * n + i) * 4 + c]!; se += d * d; k++; } }
      const mse = se / Math.max(k, 1); return mse === 0 ? 99 : +(10 * Math.log10(255 * 255 / mse)).toFixed(2);
    };
    const ground = this.layers > 1, opaque = (i: number) => w[i * 4 + 3]! >= 128;
    if (this.color.format === 'bc3-rgba-unorm') enc.stats.checks.push({ owner: this.owner, layer, cls: 'colour alpha-tested', format: this.color.format, size: S, psnr: [psnr(0, 1, [0, 1, 2]), psnr(0, 1, [0, 1, 2], opaque), psnr(0, 1, [3])], channels: 'rgb all, rgb where a>=0.5, alpha' });
    else enc.stats.checks.push({ owner: this.owner, layer, cls: ground ? 'colour ground' : 'colour opaque', format: this.color.format, size: S, psnr: [psnr(0, 1, [0, 1, 2])], channels: 'rgb' });
    enc.stats.checks.push({ owner: this.owner, layer, cls: ground ? 'nra ground' : m.alpha ? 'nra alpha-tested' : 'nra', format: this.nra.format, size: S, psnr: [psnr(2, 3, [0, 1]), psnr(2, 3, [2]), psnr(2, 3, [3])], channels: 'normal xy, roughness, occlusion' });
  }
}
