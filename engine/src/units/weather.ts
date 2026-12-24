// The weather of a scene (docs/weather.md): what has come over its rocks since they stood there. It is dust, the ground at their feet, drip
// streaks, stains and one painting. The draws of the rocks with texture tiles read it in the world (shaders/mesh.shade.ts fsRockAged), so it
// goes on from piece to piece. This unit makes the noise once (shaders/weather.shade.ts) and holds the values. A scene without the field makes none of it.
import type { EngineGpu } from '../gpu/device.ts';
import { layerView } from '../gpu/ext.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import type { WeatherDoc } from '../store/contract.ts';

/** the noise volume: its side and its levels */
const SIDE = 64, LEVELS = 5;
const U = { TEXTURE: 4, STORAGE: 8, COPY_DST: 2, RENDER: 16 } as const;
/** GPU bytes of the noise */
export const noiseBytes = (): number => { let n = 0; for (let l = 0; l < LEVELS; l++) n += (SIDE >> l) ** 3 * 4; return n; };
/** the words of the levels before level l in the buffer that the kernels fill: rows of 64 words */
export const wordsBefore = (l: number): number => { let n = 0; for (let k = 0; k < l; k++) n += SIDE * (SIDE >> k) ** 2; return n; };
const levelsOf = (w: number, h: number): number => 1 + Math.floor(Math.log2(Math.min(w, h)));

/** the values of the shader's Weather (lib-weather.shade.ts), by field. `metres`: what one repeat of the first ground's texture covers; `size`: metres across the terrain */
export function weatherValues(d: WeatherDoc, metres: number, size: number, painted: boolean, bare = 0): Record<string, number[][]> {
  const u = d.dust, f = d.foot, r = d.drips, a = d.painting, places = d.places ?? [], s = a ? Math.sin(a.yaw) : 0, c = a ? Math.cos(a.yaw) : 1;
  return {
    dust: [[u?.amount ?? 0, u?.ragged ?? 1, u ? u.film ?? 0.5 : 0, 1 / metres]], foot: [[f?.height ?? 0, size, f?.ragged ?? 1, f?.damp ?? 0]],
    drip: [[...(r?.color ?? [0.05, 0.04, 0.03]), r?.amount ?? 0]], count: [[places.length, a && painted ? 1 : 0, u?.pale ?? 1, bare]],
    at: places.map((p) => [...p.at, p.strength ?? 1]), inv: places.map((p) => [...p.size.map((v) => 1 / v), p.streaks ?? 0]), colour: places.map((p) => [...p.color, p.damp ?? 0]),
    // (the wall looks along -z at yaw 0, turned as a view is)
    ...(a ? { artAt: [[...a.at, a.strength ?? 1]], artX: [[c / a.size[0], 0, s / a.size[0], 0]], artY: [[0, 1 / a.size[1], 0, 0]], artZ: [[-s * 2 / a.depth, 0, c * 2 / a.depth, a.worn ?? 0.5]] } : {}),
  };
}

export interface WeatherShared { /** 0: terrain.shade.ts draws the ground; else 1 + the layer of the ground's textures that gives its colour (sand.shade.ts) */ readonly bare: number; readonly land: GPUTextureView; /** the grounds' colours: another texture when finer images have come */ readonly sand: () => GPUTexture }

export class Weather {
  readonly ready: Promise<void>;
  /** counts up when a view changes: the draws bind again */
  version = 0;
  bytes = 0;
  readonly #values: StructData; readonly #buf: GPUBuffer; readonly #noise: GPUTexture; readonly #smp: GPUSampler; #art: GPUTexture; #sand: GPUTexture;
  readonly #prog: RasterProgram;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, mesh: RasterPack, readonly doc: WeatherDoc, readonly metres: number, readonly size: number, readonly shared: WeatherShared) {
    const ops = eg.raster; this.#prog = new RasterProgram(ops, pack, 'weather'); this.#sand = shared.sand();
    this.#values = new StructData(structOf(mesh, 'weather')); this.#buf = eg.buffer(this.#values.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'targets', 'weather', 'weather values');
    this.#noise = eg.rawTexture({ size: [SIDE, SIDE, SIDE], dimension: '3d', format: 'rgba8unorm', mipLevelCount: LEVELS, usage: U.TEXTURE | U.COPY_DST, label: 'weather noise' }, noiseBytes(), 'images', 'weather');
    this.#art = eg.rawTexture({ size: [1, 1], format: 'rgba8unorm', usage: U.TEXTURE | U.COPY_DST, label: 'no painting' }, 4, 'images', 'weather'); this.#smp = eg.nativeSampler('field'); this.bytes = noiseBytes() + 4; this.#put(false);
    const cc = (entryPoint: string) => ops.computeAsync({ label: 'weather ' + entryPoint, layout: 'auto', compute: { module: this.#prog.module, entryPoint } });
    this.ready = Promise.all([cc('noise'), cc('soften')]).then(([noise, soften]) => {
      const words = eg.buffer(wordsBefore(LEVELS) * 4, 128 /* STORAGE */ | 4 /* COPY_SRC */, 'work', 'weather', 'weather noise words'), runs = eg.buffer(LEVELS * 256, 64 | 8, 'work', 'weather', 'weather noise levels'), R = new Uint32Array(LEVELS * 64);
      for (let l = 1; l < LEVELS; l++) R.set([wordsBefore(l - 1), wordsBefore(l), SIDE >> l], l * 64);
      ops.queue.writeBuffer(runs, 0, R);
      const e = ops.encoder('weather'), cp = e.beginComputePass({ label: 'weather noise' });
      for (let l = 0; l < LEVELS; l++) {
        const pipe = l ? soften! : noise!, entry = l ? 'soften' : 'noise', n = Math.ceil((SIDE >> l) / 4);
        cp.setPipeline(pipe); cp.setBindGroup(0, this.#prog.group(pipe, [entry], { words: { buffer: words }, ...(l ? { level: { buffer: runs, offset: l * 256, size: 16 } } : {}) }, 'weather noise')); cp.dispatchWorkgroups(n, n, n);
      }
      cp.end();
      for (let l = 0; l < LEVELS; l++) { const n = SIDE >> l; e.copyBufferToTexture({ buffer: words, offset: wordsBefore(l) * 4, bytesPerRow: SIDE * 4, rowsPerImage: n }, { texture: this.#noise, mipLevel: l }, [n, n, n]); }
      ops.queue.submit([e.finish()]); eg.free(words); eg.free(runs);
    });
    this.ready.catch(() => undefined);
  }
  #put(painted: boolean): void {
    for (const [name, rows] of Object.entries(weatherValues(this.doc, this.metres, this.size, painted, this.shared.bare))) rows.forEach((v, i) => this.#values.put(name, v, 0, i));
    this.eg.raster.queue.writeBuffer(this.#buf, 0, this.#values.bytes);
  }
  /** the painting has come: its texture with the coarser levels, and the values that show it. It takes the bitmap */
  async paint(b: ImageBitmap): Promise<void> {
    try {
      const ops = this.eg.raster, w = b.width, h = b.height, n = levelsOf(w, h), pipe = await ops.computeAsync({ label: 'weather fade', layout: 'auto', compute: { module: this.#prog.module, entryPoint: 'fade' } });
      let bytes = 0; for (let l = 0; l < n; l++) bytes += (w >> l) * (h >> l) * 4;
      const t = this.eg.rawTexture({ size: [w, h], format: 'rgba8unorm', mipLevelCount: n, usage: U.TEXTURE | U.STORAGE | U.COPY_DST | U.RENDER, label: 'painting' }, bytes, 'images', 'weather');
      ops.queue.copyExternalImageToTexture({ source: b }, { texture: t, premultipliedAlpha: false }, [w, h]);
      const e = ops.encoder('painting'), cp = e.beginComputePass({ label: 'painting' }); cp.setPipeline(pipe);
      for (let l = 1; l < n; l++) { cp.setBindGroup(0, this.#prog.group(pipe, ['fade'], { paintIn: layerView(t, { level: l - 1 }), paintOut: layerView(t, { level: l }) }, 'painting')); cp.dispatchWorkgroups(Math.ceil((w >> l) / 8), Math.ceil((h >> l) / 8)); }
      cp.end(); ops.queue.submit([e.finish()]);
      this.eg.free(this.#art); this.#art = t; this.bytes = noiseBytes() + bytes; this.#put(true); this.version++;
    } finally { b.close(); }
  }
  /** before a frame: the ground's images may be others now */
  begin(): void { const t = this.shared.sand(); if (t !== this.#sand) { this.#sand = t; this.version++; } }
  /** what the draws of the rocks take of it (mesh.shade.ts fsRockAged) */
  get views(): Readonly<Record<string, GPUBindingResource>> {
    return { weather: { buffer: this.#buf }, noiseTex: this.#noise.createView({ dimension: '3d' }), noiseSmp: this.#smp, landTex: this.shared.land, sandTex: this.#sand.createView({ dimension: '2d-array' }), artTex: this.#art.createView() };
  }
}
