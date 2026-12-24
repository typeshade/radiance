// What stands within half a metre of the surfaces in the picture (docs/gi.md; shaders/contact.shade.ts): a small picture of how open each point
// is, made from the depth of a frame and read by the draws of the next one. It darkens the light of the volumes (units/gi.ts) and nothing else.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import { PassClock } from './clock.ts';

/** its texels at most: a picture of any size costs the same */
export const NEAR = [960, 540] as const;
type Pipes = Record<'first' | 'search' | 'soften', GPUComputePipeline>;

export class Contact {
  readonly ready: Promise<void>;
  /** strength: 0 none, 1 all of it; reach: metres that are looked at; most: texels at most */
  readonly tune = { strength: 1, reach: 0.5, most: 48 };
  readonly clock: PassClock;
  #prog: RasterProgram; #pipes: Pipes | null = null; #set: StructData; #buf: GPUBuffer; #other: GPUTexture; #views: readonly [GPUTextureView, GPUTextureView];
  #first = new WeakMap<GPUTexture, GPUBindGroup>(); #rest: readonly [GPUBindGroup, GPUBindGroup] | null = null; #size: readonly [number, number] = [0, 0]; #vp: Float32Array | null = null;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number, /** what the draws read (giTextures) */ out: GPUTexture) {
    const ops = eg.raster; this.#prog = new RasterProgram(ops, pack, 'contact'); this.#set = new StructData(structOf(pack, 'near'));
    this.#buf = eg.buffer(this.#set.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'targets', 'gi', 'contact values');
    this.#other = eg.rawTexture({ size: [...NEAR], format: 'r32float', usage: 4 | 8 /* TEXTURE_BINDING, STORAGE_BINDING */, label: 'contact work' }, NEAR[0] * NEAR[1] * 4, 'images', 'gi');
    this.#views = [out.createView(), this.#other.createView()]; this.clock = new PassClock(eg, 1, 'contact');
    const cc = (entryPoint: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint } });
    this.ready = Promise.all([cc(samples > 1 ? 'first' : 'firstOne'), cc('search'), cc('soften')]).then(([first, search, soften]) => { this.#pipes = { first, search, soften }; });
  }
  /** the frame's part of the draws' uniform (lib-common.shade.ts Frame) */
  get values(): { nearProj: number[]; near: number[] } { return { nearProj: Array.from(this.#vp ?? new Float32Array(16)), near: [this.#size[0], this.#size[1], this.tune.strength, this.#vp && this.tune.strength > 0 ? 1 : 0] }; }

  /** from the depth of the picture just drawn. vp: its world -> clip; fov: across its height */
  record(encoder: object, depth: GPUTexture, o: { readonly vp: ArrayLike<number>; readonly size: readonly [number, number]; readonly fov: number; readonly near: number; readonly far: number }): void {
    const P = this.#pipes; if (!P || this.tune.strength <= 0) { this.#vp = null; return; }
    const enc = this.eg.raster.nativeEncoder(encoder), S = this.#set, w = Math.min(NEAR[0], o.size[0]), h = Math.min(NEAR[1], o.size[1]), t = Math.tan(o.fov / 2);
    S.put('size', [w, h, o.size[0], o.size[1]]); S.put('lens', [t * o.size[0] / o.size[1], t, o.near, o.far]); S.put('look', [this.tune.reach, this.tune.most, 0, 0]);
    this.eg.raster.queue.writeBuffer(this.#buf, 0, S.bytes);
    const near = { buffer: this.#buf }, e = this.samples > 1 ? 'first' : 'firstOne', [a, b] = this.#views;
    let g = this.#first.get(depth); if (!g) this.#first.set(depth, g = this.#prog.group(P.first, [e], { near, [e === 'first' ? 'depthMs' : 'depthOne']: depth.createView(), dst: a }, 'contact first'));
    this.#rest ??= [this.#prog.group(P.search, ['search'], { near, src: a, dst: b }, 'contact search'), this.#prog.group(P.soften, ['soften'], { near, src: b, dst: a }, 'contact soften')];
    this.clock.begin(); const cp = enc.beginComputePass({ label: 'contact', ...this.clock.pass('contact') }), x = Math.ceil(w / 8), y = Math.ceil(h / 8);
    cp.setPipeline(P.first); cp.setBindGroup(0, g); cp.dispatchWorkgroups(x, y);
    cp.setPipeline(P.search); cp.setBindGroup(0, this.#rest[0]); cp.dispatchWorkgroups(x, y);
    cp.setPipeline(P.soften); cp.setBindGroup(0, this.#rest[1]); cp.dispatchWorkgroups(x, y); cp.end(); this.clock.end(enc);
    this.#size = [w, h]; this.#vp = Float32Array.from(o.vp);
  }
}
