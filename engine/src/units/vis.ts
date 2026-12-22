// Stage vis: the camera's visibility buffer (shaders/vis.shade.ts). The cut's voxels and bricks of about a pixel are
// rasterised by a compute pass into one 64-bit key a sample (atomicStoreMax: depth in the high word, the cluster and its voxel
// in the low word); the resolve (mesh.shade.ts fsResolve) shades each sample's nearest one, once, in the main pass. It needs the
// device feature `atomic-vec2u-min-max` (gpu/ext.ts caps.atomicVec2u): the shader's module does not compile without it.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';

const B = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 } as const;
/** the camera's near and far planes (frame/uniforms.ts), for the depth of a key */
const NEAR = 0.15, FAR = 3000;
/** the depth at w metres: [0] + [1] / w */
export const depthOf = (): readonly [number, number] => [FAR / (FAR - NEAR), -NEAR * FAR / (FAR - NEAR)];
/** the bytes of the visibility buffer of a picture */
export const visBytes = (w: number, h: number, samples: number): number => w * h * samples * 8;

/** the buffers of the camera's cut (clusters.ts) and of the plants (meshes.ts) the programs read */
export interface VisInputs { readonly frame: GPUBuffer; readonly insts: GPUBuffer; readonly pinst: GPUBuffer; readonly pages: GPUBuffer; readonly found: GPUBuffer; readonly list: GPUBuffer; readonly work: GPUBuffer; readonly dstart: GPUBuffer; readonly dargs: GPUBuffer; readonly disp: GPUBuffer }
export interface VisLight { readonly smpTile: GPUSampler; readonly shadowMap: GPUTextureView; readonly shadowSmp: GPUSampler; readonly coverTex: GPUTextureView }

export class VisRaster {
  readonly ready: Promise<void>;
  #prog: RasterProgram;
  #pipes: { args: GPUComputePipeline; setup: GPUComputePipeline; voxels: GPUComputePipeline; bricks: GPUComputePipeline; resolve: GPURenderPipeline } | null = null;
  #set: StructData; #setBuf: GPUBuffer; #parts: GPUBuffer; #vargs: GPUBuffer[]; #xf: GPUBuffer;
  #vis: GPUBuffer | null = null; #size: readonly [number, number] = [0, 0];
  #in: readonly VisInputs[] = []; #light: VisLight | null = null;
  #bg: { args: GPUBindGroup; setup: GPUBindGroup; voxels: GPUBindGroup; bricks: GPUBindGroup; resolve: GPUBindGroup }[] | null = null;
  #wrote = false;
  /** false: the hardware draws the voxels of a pixel (an A/B in one page: a picture test) */
  on = true;

  /** `parts`: the cut's part values, one after another with no padding; `cap`: the entries `found` holds */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: RasterProgram, parts: ArrayBuffer, readonly draws: number, cap: number, readonly o: { format: GPUTextureFormat; samples: number }) {
    const ops = eg.raster;
    this.#prog = new RasterProgram(ops, pack, 'vis');
    this.#set = new StructData(structOf(pack, 'vset'));
    this.#setBuf = eg.buffer(this.#set.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'vis', 'vis set');
    this.#parts = eg.buffer(parts.byteLength, B.STORAGE | B.COPY_DST, 'culling', 'vis', 'vis parts'); ops.queue.writeBuffer(this.#parts, 0, parts);
    this.#vargs = [0, 1].map((k) => eg.buffer(64, B.STORAGE | B.INDIRECT, 'culling', 'vis', 'vis dispatch ' + k));
    this.#xf = eg.buffer(cap * 64, B.STORAGE, 'culling', 'vis', 'vis transforms');
    const cc = (e: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } }), M = mesh.module;
    this.ready = Promise.all([cc('args'), cc('setup'), cc('voxels'), cc('bricks'), ops.renderAsync({ layout: 'auto', vertex: { module: M, entryPoint: 'vsResolve', buffers: [] }, fragment: { module: M, entryPoint: 'fsResolve', targets: [{ format: o.format }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: o.samples } })]).then(([args, setup, voxels, bricks, resolve]) => { this.#pipes = { args, setup, voxels, bricks, resolve }; });
  }
  /** the cut's buffers changed (clusters.ts binds again): one set of them a phase of the occlusion culling */
  bind(i: readonly VisInputs[], light: VisLight): void { this.#in = i; this.#light = light; this.#bg = null; }

  /** rasterise the camera's cut, after it, into the frame's encoder (phase 1: what the second phase added, on top) */
  record(enc: GPUCommandEncoder, size: readonly [number, number], pixelsAtOne: number, phase: 0 | 1): void {
    if (phase === 0) this.#wrote = false; else if (!this.#wrote) return;
    const P = this.#pipes, I = this.#in[phase]; if (!this.on || !P || !I || !this.#light) return;
    const [w, h] = size, S = this.o.samples;
    if (!this.#vis || this.#size[0] !== w || this.#size[1] !== h) {
      if (this.#vis) this.eg.free(this.#vis);
      this.#vis = this.eg.buffer(visBytes(w, h, S), B.STORAGE | B.COPY_DST, 'targets', 'vis', 'visibility buffer'); this.#size = [w, h]; this.#bg = null;
      this.#set.put('size', [w, h, S, this.draws]);
    }
    const vis = this.#vis;
    this.#set.put('depth', [...depthOf(), pixelsAtOne, 0]);
    this.eg.raster.queue.writeBuffer(this.#setBuf, 0, this.#set.bytes);
    if (!this.#bg) {
      const b = (buffer: GPUBuffer) => ({ buffer }), g = this.#prog, L = this.#light;
      this.#bg = this.#in.map((I, k) => {
      const va = this.#vargs[k]!;
      const r: Record<string, GPUBindingResource> = { frame: b(I.frame), vset: b(this.#setBuf), parts: b(this.#parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), found: b(I.found), list: b(I.list), work: b(I.work), dstart: b(I.dstart), dargs: b(I.dargs),
        vargsOut: b(va), vargs: b(va), xfOut: b(this.#xf), xf: b(this.#xf), vis: b(vis) };
      return { args: g.group(P.args, ['args'], r), setup: g.group(P.setup, ['setup'], r), voxels: g.group(P.voxels, ['voxels'], r), bricks: g.group(P.bricks, ['bricks'], r),
        resolve: this.mesh.group(P.resolve, ['vsResolve', 'fsResolve'], { frame: b(I.frame), vset: b(this.#setBuf), visb: b(vis), parts: b(this.#parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), cfound: b(I.found), ...L }, 'vis resolve') };
      });
    }
    if (phase === 0) enc.clearBuffer(vis);
    const bg = this.#bg[phase]!, va = this.#vargs[phase]!, cp = enc.beginComputePass({ label: 'vis' });
    cp.setPipeline(P.args); cp.setBindGroup(0, bg.args); cp.dispatchWorkgroups(1);
    cp.setPipeline(P.setup); cp.setBindGroup(0, bg.setup); cp.dispatchWorkgroupsIndirect(I.disp, 12);
    cp.setPipeline(P.voxels); cp.setBindGroup(0, bg.voxels); cp.dispatchWorkgroupsIndirect(va, 0);
    cp.setPipeline(P.bricks); cp.setBindGroup(0, bg.bricks); cp.dispatchWorkgroupsIndirect(va, 12);
    cp.end();
    this.#wrote = true;
  }
  /** whether this frame's voxels are in the buffer (else the hardware draws them) */
  get live(): boolean { return this.#wrote; }
  /** shade the buffer's samples into the main pass, and write their depth: the pass's first draw (phase 1: the samples of
   *  the second phase's clusters) */
  resolve(e: GPURenderPassEncoder, phase: 0 | 1): void {
    if (!this.#wrote) return;
    e.setPipeline(this.#pipes!.resolve); e.setBindGroup(0, this.#bg![phase]!.resolve); e.drawIndirect(this.#vargs[phase]!, 48);
  }
}
