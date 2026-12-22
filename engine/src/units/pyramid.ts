// Stage vis: the depth pyramid of the camera's picture (shaders/hzb.shade.ts), for the occlusion culling of the clusters
// (clusters.ts). Level 0 has a power of two texels a side, fewer than the picture has pixels; each texel of each level holds
// the farthest depth of every sample under it. It keeps the camera it was made with: the next frame's first phase asks it
// what lay in sight then.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, type RasterPack } from '../gpu/raster.ts';

/** the texels of level 0 for a picture: the largest power of two not over its pixels, a side */
export const pyramidSize = (w: number, h: number): [number, number] => [2 ** Math.floor(Math.log2(Math.max(w, 1))), 2 ** Math.floor(Math.log2(Math.max(h, 1)))];
/** the bytes of its levels */
export const pyramidBytes = (w: number, h: number): number => { let [x, y] = pyramidSize(w, h), n = 0; for (;;) { n += x * y * 4; if (x === 1 && y === 1) return n; x = Math.max(x >> 1, 1); y = Math.max(y >> 1, 1); } };

export class DepthPyramid {
  readonly ready: Promise<void>;
  /** the world -> clip of the picture it holds; null: none yet (a first frame, a new size) */
  vp: Float32Array | null = null;
  size: readonly [number, number] = [0, 0];
  view: GPUTextureView | null = null;
  #prog: RasterProgram; #pipes: { first: GPUComputePipeline; next: GPUComputePipeline } | null = null;
  #tex: GPUTexture | null = null; #levels: GPUTextureView[] = []; #next: GPUBindGroup[] = []; #first = new WeakMap<GPUTexture, GPUBindGroup>();

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number) {
    const ops = eg.raster; this.#prog = new RasterProgram(ops, pack, 'hzb');
    const cc = (e: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } });
    this.ready = Promise.all([cc(samples > 1 ? 'first' : 'firstOne'), cc('next')]).then(([first, next]) => { this.#pipes = { first, next }; });
  }
  get live(): boolean { return !!this.#pipes; }
  /** make it for a picture of this size; true: its views are new (bind them again) */
  fit(picture: readonly [number, number]): boolean {
    const [w, h] = pyramidSize(picture[0], picture[1]); if (this.#tex && this.size[0] === w && this.size[1] === h) return false;
    if (this.#tex) this.eg.free(this.#tex);
    const n = Math.log2(Math.max(w, h)) + 1;
    this.#tex = this.eg.rawTexture({ size: [w, h], format: 'r32float', mipLevelCount: n, usage: 4 /* TEXTURE_BINDING */ | 8 /* STORAGE_BINDING */, label: 'depth pyramid' }, pyramidBytes(w, h), 'targets', 'vis');
    this.size = [w, h]; this.vp = null; this.view = this.#tex.createView(); this.#first = new WeakMap();
    this.#levels = Array.from({ length: n }, (_, l) => this.#tex!.createView({ baseMipLevel: l, mipLevelCount: 1 }));
    this.#next = this.#levels.slice(1).map((dst, l) => this.#prog.group(this.#pipes!.next, ['next'], { src: this.#levels[l]!, dst }, 'pyramid level ' + (l + 1)));
    return true;
  }
  /** from the depth of the picture made with `vp` */
  build(enc: GPUCommandEncoder, depth: GPUTexture, vp: ArrayLike<number>): void {
    const P = this.#pipes!, e = this.samples > 1 ? 'first' : 'firstOne';
    let g = this.#first.get(depth);
    if (!g) { g = this.#prog.group(P.first, [e], { [e === 'first' ? 'depthMs' : 'depthOne']: depth.createView(), dst: this.#levels[0]! }, 'pyramid level 0'); this.#first.set(depth, g); }
    const cp = enc.beginComputePass({ label: 'depth pyramid' });
    let [w, h] = this.size;
    cp.setPipeline(P.first); cp.setBindGroup(0, g); cp.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    cp.setPipeline(P.next);
    for (const n of this.#next) { w = Math.max(w >> 1, 1); h = Math.max(h >> 1, 1); cp.setBindGroup(0, n); cp.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); }
    cp.end();
    this.vp = Float32Array.from(vp);
  }
}
