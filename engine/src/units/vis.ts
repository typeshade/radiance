// Stage vis: the camera's visibility buffer (shaders/vis.shade.ts). The cut's voxels and bricks of about a pixel are
// rasterised by a compute pass into one 64-bit key a sample (atomicStoreMax: depth in the high word, the cluster and its voxel
// in the low word); the resolve (mesh.shade.ts fsResolve) shades each sample's nearest one, once, in the main pass. It needs the
// device feature `atomic-vec2u-min-max` (gpu/ext.ts caps.atomicVec2u): the shader's module does not compile without it.
// The voxels of the shadow cascades take the same way, before the camera's: their map is a part of the same buffer, a word a
// texel, and one full triangle copies it into the cascade's depth (sun, drawSun).
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';

const B = { COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 } as const;
/** the camera's near and far planes (frame/uniforms.ts), for the depth of a key */
const NEAR = 0.15, FAR = 3000;
/** the side of the picture's tiles (lib-plant.shade.ts VIS_TILE) */
const TILE = 16;
/** the depth at w metres: [0] + [1] / w */
export const depthOf = (): readonly [number, number] => [FAR / (FAR - NEAR), -NEAR * FAR / (FAR - NEAR)];
/** the bytes of the visibility buffer of a picture; `sun`: at least what the map of a shadow cascade of this side takes (canSun) */
export const visBytes = (w: number, h: number, samples: number, sun = 0): number => Math.max(w * h * samples * 8, sun ** 2 * 4);

/** the bytes of a phase's tiles of a picture (a word each) */
export const visTileBytes = (w: number, h: number): number => Math.ceil(w / TILE) * Math.ceil(h / TILE) * 4 + 4;

/** the buffers of the camera's cut (clusters.ts) and of the plants (meshes.ts) the programs read */
export interface VisInputs { readonly frame: GPUBuffer; readonly insts: GPUBuffer; readonly pinst: GPUBuffer; readonly pages: GPUBuffer; readonly found: GPUBuffer; readonly list: GPUBuffer; readonly work: GPUBuffer; readonly dstart: GPUBuffer; readonly dargs: GPUBuffer; readonly disp: GPUBuffer; readonly cbox: GPUBuffer; readonly hzb: GPUTextureView }
/** the depth pyramid that hides bricks: its picture's world -> clip and its size (null: none, no brick is tested) */
export interface VisOcc { readonly vp: ArrayLike<number>; readonly size: readonly [number, number] | null }
export interface VisLight { readonly smpTile: GPUSampler; readonly shadowMap: GPUTextureView; readonly shadowSmp: GPUSampler; readonly coverTex: GPUTextureView; readonly giA0: GPUTextureView; readonly giB0: GPUTextureView; readonly giA1: GPUTextureView; readonly giB1: GPUTextureView; readonly giSmp: GPUSampler }

/** the cut of a shadow cascade, and its frame uniform */
export type SunInputs = Omit<VisInputs, 'cbox' | 'hzb'>;
type SunGroups = { args: GPUBindGroup; setup: GPUBindGroup; voxels: GPUBindGroup; draw: GPUBindGroup };
type Groups = { args: GPUBindGroup; setup: GPUBindGroup; voxels: GPUBindGroup; bricks: GPUBindGroup; resolve: GPUBindGroup };

export class VisRaster {
  readonly ready: Promise<void>;
  #prog: RasterProgram;
  #pipes: { args: GPUComputePipeline; setup: GPUComputePipeline; voxels: GPUComputePipeline; bricks: GPUComputePipeline; resolve: GPURenderPipeline; setupSun: GPUComputePipeline; voxelsSun: GPUComputePipeline; sun: GPURenderPipeline } | null = null;
  #set: StructData; #setBuf: GPUBuffer[]; #occ: StructData; #occBuf: GPUBuffer[]; /** the cut's part values */ readonly parts: GPUBuffer; #vargs: GPUBuffer[]; #xf: GPUBuffer;
  /** per phase: the picture's tiles that its clusters reach (a word each) */
  #tiles: GPUBuffer[] = [];
  #vis: GPUBuffer | null = null; #size: readonly [number, number] = [0, 0];
  #in: readonly (VisInputs | null)[] = []; #light: VisLight | null = null;
  #bg: (Groups | null)[] | null = null;
  #wrote = [false, false];
  #sunSet: GPUBuffer[]; #sunArgs: GPUBuffer[]; #sunIn: readonly SunInputs[] = []; #sunBg: (SunGroups | null)[] = [null, null];
  /** false: the hardware draws the voxels of a pixel (an A/B in one page: a picture test) */
  on = true;
  /** it rasterises the frames from now on: the cut's list then holds runs of bricks, which the hardware draws cannot read */
  get can(): boolean { return this.on && !!this.#pipes; }

  /** `parts`: the cut's part values, one after another with no padding; `cap`: the entries `found` holds */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly mesh: RasterProgram, parts: ArrayBuffer, readonly draws: number, cap: number, readonly o: { formats: readonly GPUTextureFormat[]; samples: number; /** the texels of a shadow cascade, a side */ sun: number; room?: boolean }) {
    const ops = eg.raster;
    this.#prog = new RasterProgram(ops, pack, 'vis');
    this.#set = new StructData(structOf(pack, 'vset'));
    this.#setBuf = [0, 1].map((k) => eg.buffer(this.#set.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'vis', 'vis set ' + k));
    this.#sunSet = [1, 2].map((k) => eg.buffer(this.#set.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'vis', 'vis sun set ' + k));
    this.#set.put('size', [o.sun, o.sun, 1, draws]); this.#set.put('depth', [0, 0, 0, 0]); for (const b of this.#sunSet) ops.queue.writeBuffer(b, 0, this.#set.bytes);
    this.#sunArgs = [1, 2].map((k) => eg.buffer(96, B.STORAGE | B.INDIRECT, 'culling', 'vis', 'vis sun dispatch ' + k));
    this.#occ = new StructData(structOf(pack, 'occ'));
    this.#occBuf = [0, 1, 2].map((k) => eg.buffer(this.#occ.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'vis', 'vis pyramid ' + k));
    this.parts = eg.buffer(parts.byteLength, B.STORAGE | B.COPY_DST, 'culling', 'vis', 'vis parts'); ops.queue.writeBuffer(this.parts, 0, parts);
    this.#vargs = [0, 1].map((k) => eg.buffer(96, B.STORAGE | B.INDIRECT | B.COPY_SRC | B.COPY_DST, 'culling', 'vis', 'vis dispatch ' + k));
    this.#xf = eg.buffer(cap * 64, B.STORAGE, 'culling', 'vis', 'vis transforms');
    const cc = (e: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#prog.module, entryPoint: e } }), M = mesh.module;
    const V = this.#prog.module;
    this.ready = Promise.all([cc('args'), cc('setup'), cc('voxels'), cc('bricks'), cc('setupSun'), cc('voxelsSun'), ops.renderAsync({ layout: 'auto', vertex: { module: V, entryPoint: 'vsSun', buffers: [] }, fragment: { module: V, entryPoint: 'fsSun', targets: [] }, primitive: { topology: 'triangle-list' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' } }), ops.renderAsync({ layout: 'auto', vertex: { module: M, entryPoint: 'vsResolve', buffers: [] }, fragment: { module: M, entryPoint: 'fsResolve', targets: o.formats.map((format) => ({ format })) },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: o.samples } })]).then(([args, setup, voxels, bricks, setupSun, voxelsSun, sun, resolve]) => { this.#pipes = { args, setup, voxels, bricks, setupSun, voxelsSun, sun, resolve }; });
  }
  /** the cut's buffers changed (clusters.ts binds again): one set of them a phase of the occlusion culling */
  bind(i: readonly (VisInputs | null)[], light: VisLight, sun: readonly SunInputs[]): void { this.#in = i; this.#light = light; this.#bg = null; this.#sunIn = sun; this.#sunBg = [null, null]; }

  /** a frame begins: nothing is in the buffer */
  begin(size: readonly [number, number]): void {
    this.#wrote.fill(false);
    const [w, h] = size, S = this.o.samples;
    if (this.#vis && this.#size[0] === w && this.#size[1] === h) return;
    if (this.#vis) for (const b of [this.#vis, ...this.#tiles]) this.eg.free(b);
    this.#tiles = [0, 1].map((k) => this.eg.buffer(visTileBytes(w, h), B.STORAGE | B.COPY_DST | B.COPY_SRC, 'targets', 'vis', 'visibility tiles ' + k));
    this.#vis = this.eg.buffer(visBytes(w, h, S, this.o.room ? this.o.sun : 0), B.STORAGE | B.COPY_DST, 'targets', 'vis', 'visibility buffer'); this.#size = [w, h]; this.#bg = null; this.#sunBg = [null, null];
  }
  /** whether the shadow cascades' voxels go through the compute raster: the picture's buffer holds a cascade's map (a small
   *  picture's does not: the hardware draws them) */
  get canSun(): boolean { return this.can && !!this.#vis && this.#vis.size >= this.o.sun ** 2 * 4; }
  /** rasterise the voxels of cascade c into the buffer, before the camera's (which clears it) and before the cascade's pass */
  sun(enc: GPUCommandEncoder, c: 0 | 1): void {
    const P = this.#pipes!, I = this.#sunIn[c]!, va = this.#sunArgs[c]!, bg = (this.#sunBg[c] ??= this.#sunGroups(c));
    enc.clearBuffer(this.#vis!, 0, this.o.sun ** 2 * 4);
    const cp = enc.beginComputePass({ label: 'sun ' + c });
    cp.setPipeline(P.args); cp.setBindGroup(0, bg.args); cp.dispatchWorkgroups(1);
    cp.setPipeline(P.setupSun); cp.setBindGroup(0, bg.setup); cp.dispatchWorkgroupsIndirect(I.disp, 12);
    cp.setPipeline(P.voxelsSun); cp.setBindGroup(0, bg.voxels); cp.dispatchWorkgroupsIndirect(va, 0);
    cp.end();
  }
  /** its map into the cascade's depth: the pass's first draw */
  drawSun(e: GPURenderPassEncoder, c: 0 | 1): void { e.setPipeline(this.#pipes!.sun); e.setBindGroup(0, this.#sunBg[c]!.draw); e.draw(3); }
  #sunGroups(c: 0 | 1): SunGroups {
    const P = this.#pipes!, I = this.#sunIn[c]!, b = (buffer: GPUBuffer) => ({ buffer }), g = this.#prog, va = b(this.#sunArgs[c]!), vis = b(this.#vis!);
    const r: Record<string, GPUBindingResource> = { frame: b(I.frame), vset: b(this.#sunSet[c]!), occ: b(this.#occBuf[2]!), parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), found: b(I.found), list: b(I.list), work: b(I.work), dstart: b(I.dstart), dargs: b(I.dargs),
      vargsOut: va, vargs: va, xfOut: b(this.#xf), xf: b(this.#xf), sunMap: vis, sunDepth: vis };
    return { args: g.group(P.args, ['args'], r), setup: g.group(P.setupSun, ['setupSun'], r), voxels: g.group(P.voxelsSun, ['voxelsSun'], r), draw: g.group(P.sun, ['vsSun', 'fsSun'], r) };
  }
  /** rasterise the camera's cut, after it, into the frame's encoder (phase 1: what the second phase added, on top). `occ`: the
   *  pyramid that hides bricks: the last frame's, then this frame's, which the bricks that waited are tested against */
  record(enc: GPUCommandEncoder, pixelsAtOne: number, phase: 0 | 1, occ: VisOcc): void {
    const P = this.#pipes, I = this.#in[phase], vis = this.#vis; if (!this.on || !P || !I || !this.#light || !vis) return;
    if (phase && !this.#wrote[0]) return;
    this.#set.put('size', [...this.#size, this.o.samples, this.draws]);
    this.#set.put('depth', [...depthOf(), pixelsAtOne, phase]);
    this.eg.raster.queue.writeBuffer(this.#setBuf[phase]!, 0, this.#set.bytes);
    this.#occ.put('vp', occ.vp); this.#occ.put('pyr', [...(occ.size ?? [1, 1]), occ.size ? 1 : 0, 0]);
    this.eg.raster.queue.writeBuffer(this.#occBuf[phase]!, 0, this.#occ.bytes);
    this.#bg ??= this.#in.map((i, k) => i && this.#groups(i, k, vis));
    const bg = this.#bg[phase]!, va = this.#vargs[phase]!;
    if (!phase) enc.clearBuffer(vis);
    enc.clearBuffer(this.#tiles[phase]!);
    if (phase) { enc.copyBufferToBuffer(this.#vargs[0]!, 24, va, 64, 20); enc.copyBufferToBuffer(this.#tiles[0]!, this.#tiles[0]!.size - 4, va, 84, 4); }   // phase 1's runs to look at again
    const cp = enc.beginComputePass({ label: 'vis ' + phase });
    cp.setPipeline(P.args); cp.setBindGroup(0, bg.args); cp.dispatchWorkgroups(1);
    cp.setPipeline(P.setup); cp.setBindGroup(0, bg.setup); cp.dispatchWorkgroupsIndirect(I.disp, 12);
    cp.setPipeline(P.voxels); cp.setBindGroup(0, bg.voxels); cp.dispatchWorkgroupsIndirect(va, 0);
    cp.setPipeline(P.bricks); cp.setBindGroup(0, bg.bricks); cp.dispatchWorkgroupsIndirect(va, 12);
    cp.end();
    this.#wrote[phase] = true;
  }
  #groups(I: VisInputs, k: number, vis: GPUBuffer): Groups {
    const P = this.#pipes!, b = (buffer: GPUBuffer) => ({ buffer }), g = this.#prog, L = this.#light!, va = b(this.#vargs[k]!), set = b(this.#setBuf[k]!);
    const r: Record<string, GPUBindingResource> = { frame: b(I.frame), vset: set, parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), found: b(I.found), list: b(I.list), lists: b(I.list), occ: b(this.#occBuf[k]!), hzb: I.hzb, work: b(I.work), dstart: b(I.dstart), dargs: b(I.dargs),
      vargsOut: va, vargs: va, xfOut: b(this.#xf), xf: b(this.#xf), vis: b(vis), cbox: b(I.cbox), tile: b(this.#tiles[k]!) };
    return { args: g.group(P.args, ['args'], r), setup: g.group(P.setup, ['setup'], r),
      voxels: g.group(P.voxels, ['voxels'], r), bricks: g.group(P.bricks, ['bricks'], r),
      resolve: this.mesh.group(P.resolve, ['vsResolve', 'fsResolve'], { frame: b(I.frame), vset: set, visb: b(vis), tileb: b(this.#tiles[k]!), parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), cfound: b(I.found), ...L }, 'vis resolve') };
  }
  /** whether this frame's voxels are in the buffer (else the hardware draws them) */
  get live(): boolean { return this.#wrote[0]!; }
  /** shade the buffer's samples into the main pass, and write their depth: the pass's first draw (phase 1: the samples that
   *  the second phase wrote) */
  resolve(e: GPURenderPassEncoder, phase: 0 | 1): void {
    if (!this.#wrote[phase]) return;
    e.setPipeline(this.#pipes!.resolve); e.setBindGroup(0, this.#bg![phase]!.resolve); e.drawIndirect(this.#vargs[phase]!, 48);
  }
}
