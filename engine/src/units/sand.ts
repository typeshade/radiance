// Bare ground (docs/sand.md; shaders/sand.shade.ts): the surface of a scene with `terrain.sand`, drawn in place of terrain.shade.ts. Its reliefs are
// made on the GPU when the scene opens, so nothing is downloaded for it but the program.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import type { SandDoc } from '../store/contract.ts';

/** what the ground shows: shares, metres and a direction (docs/scene.md terrain.sand) */
export type SandLook = Required<SandDoc>;
export const SAND: SandLook = { ripples: 1, crust: 1, gravel: 1, grain: 1, patches: 0.6, damp: 0.5, glints: 0, seed: 0, wind: [1, 0.35], ripple: 0.075, relief: 1, reach: 14, stone: [0.85, 0.84, 0.86] };
export const lookOf = (d: SandDoc): SandLook => ({ ...SAND, ...d });

/** the reliefs: texels a side, how many, their mip levels */
const SIDE = 1024, LAYERS = 4, LEVELS = 11;
/** GPU bytes of the reliefs */
export const SAND_BYTES = LAYERS * 4 * Array.from({ length: LEVELS }, (_, k) => (SIDE >> k) ** 2).reduce((a, b) => a + b, 0);

/** the shader's `Sand` for a look. metres: what one repeat of the ground's colour texture covers */
export function sandValues(l: SandLook, metres: number): Record<'share' | 'wind' | 'look' | 'more' | 'stone', readonly number[]> {
  const w = Math.hypot(l.wind[0], l.wind[1]) || 1;
  return { share: [l.ripples, l.crust, l.gravel, l.grain], wind: [l.wind[0] / w, l.wind[1] / w, l.relief, l.ripple / 0.1], look: [l.patches, l.damp, l.reach, l.glints], more: [l.seed * 13.7 + 3.7, 0, 0, 0], stone: [...l.stone, metres] };
}

export interface SandShared {
  readonly shadowMap: GPUTextureView; readonly cover: GPUTextureView; readonly gi: Readonly<Record<string, GPUTextureView | GPUSampler>>;
  readonly smp: GPUSampler; readonly smpTile: GPUSampler; readonly shadowSmp: GPUSampler;
}

export class Sand {
  /** the reliefs are made and the pipeline is there */
  readonly ready: Promise<void>;
  on = true;
  look: SandLook;
  #prog: RasterProgram; #frame: StructData; #set: StructData; #frameBuf: GPUBuffer; #setBuf: GPUBuffer; #relief: GPUTexture; #pipe: GPURenderPipeline | null = null; #entry: string; #groups = new WeakMap<GPUTexture, GPUBindGroup>();
  #index: GPUBuffer; #count: number;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, o: { readonly samples: number; readonly formats: readonly GPUTextureFormat[]; readonly moved: boolean; readonly indices: Uint32Array; readonly metres: number; readonly look: SandLook }, readonly shared: SandShared) {
    const ops = eg.raster, prog = this.#prog = new RasterProgram(ops, pack, 'sand'), M = prog.module; this.look = o.look; this.metres = o.metres;
    this.#frame = new StructData(structOf(pack, 'frame')); this.#set = new StructData(structOf(pack, 'sand'));
    const uniform = (s: StructData, label: string) => eg.buffer(s.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'terrain', 'sand', label);
    this.#frameBuf = uniform(this.#frame, 'sand frame'); this.#setBuf = uniform(this.#set, 'sand values');
    this.#count = o.indices.length; this.#index = eg.buffer(o.indices.byteLength, 16 /* INDEX */ | 8 /* COPY_DST */, 'terrain', 'sand', 'ground index list'); ops.queue.writeBuffer(this.#index, 0, o.indices as Uint32Array<ArrayBuffer>);
    this.#relief = eg.rawTexture({ size: [SIDE, SIDE, LAYERS], format: 'rgba8unorm', mipLevelCount: LEVELS, usage: 4 | 8 /* TEXTURE_BINDING, STORAGE_BINDING */, label: 'sand reliefs' }, SAND_BYTES, 'terrain', 'sand');
    this.#entry = o.moved ? 'fsMoved' : 'fs';
    const cc = (entryPoint: string) => ops.computeAsync({ label: 'sand ' + entryPoint, layout: 'auto', compute: { module: M, entryPoint } });
    const level = (k: number) => this.#relief.createView({ dimension: '2d-array', baseMipLevel: k, mipLevelCount: 1 });
    const baked = Promise.all([cc('bake'), cc('mip')]).then(([bake, mip]) => {
      const enc = ops.encoder('sand reliefs');
      for (let k = 0; k < LEVELS; k++) {
        const pipe = k ? mip : bake, e = k ? 'mip' : 'bake', n = Math.ceil((SIDE >> k) / 8), p = enc.beginComputePass({ label: 'sand ' + e });
        p.setPipeline(pipe); p.setBindGroup(0, prog.group(pipe, [e], { bakeW: level(k), ...(k ? { bakeR: level(k - 1) } : {}) }, 'sand ' + e)); p.dispatchWorkgroups(n, n, LAYERS); p.end();
      }
      ops.queue.submit([enc.finish()]);
    });
    const pipe = ops.renderAsync({ label: 'sand', layout: 'auto', vertex: { module: M, entryPoint: 'vs', buffers: [] }, fragment: { module: M, entryPoint: this.#entry, targets: o.formats.map((format) => ({ format })) }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: o.samples } }).then((p) => { this.#pipe = p; });
    this.ready = Promise.all([baked, pipe]).then(() => undefined);
  }
  readonly metres: number;

  /** the ground, in a pass that is open. color: the ground's colour texture as it is now; height: the height samples */
  draw(pass: object, values: Readonly<Record<string, unknown>>, color: GPUTexture, height: GPUTextureView): void {
    const pipe = this.#pipe; if (!pipe) return;
    for (const x of this.#frame.layout.fields) { const v = values[x.name] as ArrayLike<number> | undefined; if (v) this.#frame.put(x.name, v); }
    for (const [k, v] of Object.entries(sandValues(this.look, this.metres))) this.#set.put(k, v);
    const q = this.eg.raster.queue; q.writeBuffer(this.#frameBuf, 0, this.#frame.bytes); q.writeBuffer(this.#setBuf, 0, this.#set.bytes);
    let g = this.#groups.get(color);
    if (!g) {
      const s = this.shared;
      this.#groups.set(color, g = this.#prog.group(pipe, ['vs', this.#entry], { frame: { buffer: this.#frameBuf }, sand: { buffer: this.#setBuf }, relief: this.#relief.createView({ dimension: '2d-array' }), colorTex: color.createView({ dimension: '2d-array' }), smp: s.smp, smpTile: s.smpTile, shadowMap: s.shadowMap, shadowSmp: s.shadowSmp, coverTex: s.cover, heightTex: height, ...s.gi }, 'sand'));
    }
    const e = this.eg.raster.nativePass(pass); e.setPipeline(pipe); e.setBindGroup(0, g); e.setIndexBuffer(this.#index, 'uint32'); e.drawIndexed(this.#count);
  }
}
