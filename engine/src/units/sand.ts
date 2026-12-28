// Bare ground (docs/sand.md; shaders/sand.shade.ts): the surface of a scene with `terrain.sand`, drawn in place of terrain.shade.ts. Its reliefs are
// made on the GPU when the scene opens. The ground's pictures give the colour, or, as scans with a height, the gravel and the fine ground between.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import type { RasterOps } from '../gpu/ext.ts';
import { boxIn, type Plane } from '../scene/math.ts';
import type { SandDoc } from '../store/contract.ts';

/** what the ground shows: shares, metres and a direction (docs/scene.md terrain.sand) */
export type SandLook = Required<SandDoc>;
export const SAND: SandLook = { ripples: 1, crust: 1, gravel: 1, grain: 1, patches: 0.6, damp: 0.5, glints: 0, seed: 0, wind: [1, 0.35], ripple: 0.075, relief: 1, reach: 9, stone: [0.95, 0.95, 0.98] };
export const lookOf = (d: SandDoc): SandLook => ({ ...SAND, ...d });

/** the reliefs: texels a side, how many, their mip levels */
const SIDE = 1024, LAYERS = 4, LEVELS = 11;
/** the texels a side of a part of the bake */
const LOT = 256;
/** GPU bytes of the reliefs */
export const SAND_BYTES = LAYERS * 4 * Array.from({ length: LEVELS }, (_, k) => (SIDE >> k) ** 2).reduce((a, b) => a + b, 0);

/** the ground's tiles: quads a side of each step, and how far from the eye it goes, in sides of a tile. The last step goes on without an end */
export const TILE = { side: 1.2, quads: [32, 16, 8, 4], reach: [6, 14, 34, 1e6], up: 0.1 } as const;
/** the tiles of a square ground: how many a side, and the lowest and the highest ground of each. heightAt: the height of the ground's own grid at x, z */
export function tilesOf(size: number, heightAt: (x: number, z: number) => number): { readonly n: number; readonly side: number; readonly low: Float32Array; readonly high: Float32Array } {
  // (at most 160 a side: a larger ground has larger tiles)
  const n = Math.min(Math.max(Math.round(size / TILE.side), 1), 160), side = size / n, low = new Float32Array(n * n).fill(Infinity), high = new Float32Array(n * n).fill(-Infinity), M = Math.ceil(side / 0.3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) for (let b = 0; b <= M; b++) for (let a = 0; a <= M; a++) {
    const y = heightAt((i + a / M) * side - size / 2, (j + b / M) * side - size / 2), k = j * n + i; low[k] = Math.min(low[k]!, y); high[k] = Math.max(high[k]!, y);
  }
  return { n, side, low, high };
}
/** the step a tile is drawn with, by the distance of its nearest point from the eye (m) */
export const stepOf = (d: number, side: number): number => { let s = 0; while (s < TILE.quads.length - 1 && d >= TILE.reach[s]! * side) s++; return s; };

/** the pictures of the ground: metres of one repeat, and of each that is a scan the metres of its relief */
export interface SandScans { readonly metres: number; readonly tall: readonly number[] }
/** the shader's `Sand` for a look */
export function sandValues(l: SandLook, g: SandScans): Record<'share' | 'wind' | 'look' | 'more' | 'stone', readonly number[]> {
  const w = Math.hypot(l.wind[0], l.wind[1]) || 1;
  return { share: [l.ripples, l.crust, l.gravel, l.grain], wind: [l.wind[0] / w, l.wind[1] / w, l.relief, l.ripple / 0.1], look: [l.patches, l.damp, l.reach, l.glints], more: [l.seed * 13.7 + 3.7, g.tall[0] ?? 0, g.tall[1] ?? 0, g.tall.length], stone: [...l.stone, g.metres] };
}

export interface SandShared {
  readonly shadowMap: GPUTextureView; readonly cover: GPUTextureView; readonly gi: Readonly<Record<string, GPUTextureView | GPUSampler>>;
  readonly smp: GPUSampler; readonly smpTile: GPUSampler; readonly shadowSmp: GPUSampler;
}

/** the pipelines of the bare ground, and the entry that its draw uses */
export interface SandPipelines { readonly program: RasterProgram; readonly entry: string; readonly bake: Promise<GPUComputePipeline>; readonly mip: Promise<GPUComputePipeline>; readonly draw: Promise<GPURenderPipeline> }
/** They need no file, and the first picture waits for them, so the open asks for them before those of the meshes. */
export function sandPipelines(ops: RasterOps, pack: RasterPack, o: { readonly samples: number; readonly formats: readonly GPUTextureFormat[]; readonly moved: boolean }): SandPipelines {
  const program = new RasterProgram(ops, pack, 'sand'), M = program.module, entry = o.moved ? 'fsMoved' : 'fs';
  const cc = (entryPoint: string) => ops.computeAsync({ label: 'sand ' + entryPoint, layout: 'auto', compute: { module: M, entryPoint } });
  const made = { program, entry, bake: cc('bake'), mip: cc('mip'), draw: ops.renderAsync({ label: 'sand', layout: 'auto', vertex: { module: M, entryPoint: 'vs', buffers: [] }, fragment: { module: M, entryPoint: entry, targets: o.formats.map((format) => ({ format })) }, primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: o.samples } }) };
  for (const p of [made.bake, made.mip, made.draw]) p.catch(() => undefined);   // (told by `ready`, which comes later)
  return made;
}

export class Sand {
  /** the reliefs are made and the pipeline is there */
  readonly ready: Promise<void>;
  on = true;
  look: SandLook;
  #prog: RasterProgram; #frame: StructData; #set: StructData; #frameBuf: GPUBuffer; #setBuf: GPUBuffer; #relief: GPUTexture; #pipe: GPURenderPipeline | null = null; #entry: string; #groups = new WeakMap<GPUTexture, GPUBindGroup>();
  /** the index list of each step: its buffer and how many */
  #index: { readonly buffer: GPUBuffer; readonly count: number }[]; #tiles: ReturnType<typeof tilesOf>; #list: Float32Array<ArrayBuffer>; #listBuf: GPUBuffer; #at: readonly [first: number, count: number][] = [];
  /** triangles of the last picture */
  triangles = 0;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, made: SandPipelines, o: { readonly size: number; readonly heightAt: (x: number, z: number) => number; readonly scans: SandScans; readonly look: SandLook }, readonly shared: SandShared) {
    const ops = eg.raster, prog = this.#prog = made.program; this.look = o.look; this.scans = o.scans;
    this.#frame = new StructData(structOf(pack, 'frame')); this.#set = new StructData(structOf(pack, 'sand'));
    const uniform = (s: StructData, label: string) => eg.buffer(s.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'terrain', 'sand', label);
    this.#frameBuf = uniform(this.#frame, 'sand frame'); this.#setBuf = uniform(this.#set, 'sand values');
    this.#index = TILE.quads.map((q) => {
      const l = new Uint16Array(q * q * 6); let k = 0;
      for (let j = 0; j < q; j++) for (let i = 0; i < q; i++) { const a = j * (q + 1) + i, c = a + q + 1; l.set([a, c, a + 1, a + 1, c, c + 1], k); k += 6; }
      const buffer = eg.buffer(l.byteLength, 16 /* INDEX */ | 8 /* COPY_DST */, 'terrain', 'sand', `ground index list ${q}`); ops.queue.writeBuffer(buffer, 0, l); return { buffer, count: l.length };
    });
    this.#size = o.size; this.#heightAt = o.heightAt; this.#tiles = tilesOf(o.size, o.heightAt); this.#list = new Float32Array(this.#tiles.n ** 2 * 4); this.#listBuf = eg.buffer(this.#list.byteLength, 128 /* STORAGE */ | 8 /* COPY_DST */, 'terrain', 'sand', 'ground tiles');
    this.#relief = eg.rawTexture({ size: [SIDE, SIDE, LAYERS], format: 'rgba8unorm', mipLevelCount: LEVELS, usage: 4 | 8 /* TEXTURE_BINDING, STORAGE_BINDING */, label: 'sand reliefs' }, SAND_BYTES, 'terrain', 'sand');
    this.#entry = made.entry;
    const level = (k: number) => this.#relief.createView({ dimension: '2d-array', baseMipLevel: k, mipLevelCount: 1 });
    // in parts, a few on the queue at a time: as one submission the bake is billions of steps, which holds up every frame behind it,
    // and Safari takes the device away when one runs for 3 seconds (gpu/backlog.ts)
    const lots = Array.from({ length: LAYERS * (SIDE / LOT) ** 2 }, (_, i) => { const n = SIDE / LOT, k = i % (n * n); return [(k % n) * LOT, Math.floor(k / n) * LOT, Math.floor(i / (n * n)), 0]; });
    const baked = Promise.all([made.bake, made.mip]).then(async ([bake, mip]) => {
      const at = eg.buffer(lots.length * 256, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'terrain', 'sand', 'sand parts'), words = new Float32Array(lots.length * 64), out = level(0); lots.forEach((l, i) => words.set(l, i * 64)); ops.queue.writeBuffer(at, 0, words);
      for (let i = 0; i < lots.length; i++) {
        const enc = ops.encoder('sand reliefs'), p = enc.beginComputePass({ label: 'sand bake' });
        p.setPipeline(bake); p.setBindGroup(0, prog.group(bake, ['bake'], { bakeW: out, lot: { buffer: at, offset: i * 256, size: 16 } }, 'sand bake')); p.dispatchWorkgroups(LOT / 8, LOT / 8, 1); p.end();
        ops.queue.submit([enc.finish()]); if (i % 2) await ops.queue.onSubmittedWorkDone();
      }
      const enc = ops.encoder('sand reliefs');
      for (let k = 1; k < LEVELS; k++) {
        const n = Math.ceil((SIDE >> k) / 8), p = enc.beginComputePass({ label: 'sand mip' });
        p.setPipeline(mip); p.setBindGroup(0, prog.group(mip, ['mip'], { bakeW: level(k), bakeR: level(k - 1) }, 'sand mip')); p.dispatchWorkgroups(n, n, LAYERS); p.end();
      }
      ops.queue.submit([enc.finish()]); eg.free(at);
    });
    const pipe = made.draw.then((p) => { this.#pipe = p; });
    this.ready = Promise.all([baked, pipe]).then(() => undefined);
  }
  readonly scans: SandScans;
  readonly #size: number; readonly #heightAt: (x: number, z: number) => number;

  /** the tiles of this picture: the ones in view, each with the step its distance asks for. Before the pass */
  plan(eye: readonly number[], planes: readonly Plane[]): void {
    const { n, side, low, high } = this.#tiles, under = this.#heightAt(eye[0]!, eye[2]!), up = eye[1]! - under, by: number[][] = TILE.quads.map(() => []);
    for (let j = 0, k = 0; j < n; j++) for (let i = 0; i < n; i++, k++) {
      const x = i * side - this.#size / 2, z = j * side - this.#size / 2;
      if (!boxIn(planes, [x, low[k]! - TILE.up, z], [x + side, high[k]! + TILE.up, z + side])) continue;
      by[stepOf(Math.hypot(Math.max(x - eye[0]!, 0, eye[0]! - x - side), Math.max(z - eye[2]!, 0, eye[2]! - z - side), up), side)]!.push(x, z);
    }
    let at = 0; this.triangles = 0;
    this.#at = by.map((l, s) => { const first = at; for (let k = 0; k < l.length; k += 2) this.#list.set([l[k]!, l[k + 1]!, TILE.quads[s]!, TILE.reach[s]! * side], 4 * at++); this.triangles += (at - first) * this.#index[s]!.count / 3; return [first, at - first]; });
    if (at) this.eg.raster.queue.writeBuffer(this.#listBuf, 0, this.#list, 0, at * 4);
    this.#set.put('mesh', [side, under, 0, 0]);
  }

  /** the ground, in a pass that is open. ground: the ground's pictures as they are now; height: the height samples */
  draw(pass: object, values: Readonly<Record<string, unknown>>, ground: { readonly color: GPUTexture; readonly nra: GPUTexture; readonly ro: GPUTexture }, height: GPUTextureView): void {
    const pipe = this.#pipe; if (!pipe) return;
    for (const x of this.#frame.layout.fields) { const v = values[x.name] as ArrayLike<number> | undefined; if (v) this.#frame.put(x.name, v); }
    for (const [k, v] of Object.entries(sandValues(this.look, this.scans))) this.#set.put(k, v);
    const q = this.eg.raster.queue; q.writeBuffer(this.#frameBuf, 0, this.#frame.bytes); q.writeBuffer(this.#setBuf, 0, this.#set.bytes);
    let g = this.#groups.get(ground.color);
    if (!g) {
      const s = this.shared, all = (t: GPUTexture) => t.createView({ dimension: '2d-array' });
      this.#groups.set(ground.color, g = this.#prog.group(pipe, ['vs', this.#entry], { frame: { buffer: this.#frameBuf }, sand: { buffer: this.#setBuf }, relief: this.#relief.createView({ dimension: '2d-array' }), colorTex: all(ground.color), nraTex: all(ground.nra), roTex: all(ground.ro), smp: s.smp, smpTile: s.smpTile, shadowMap: s.shadowMap, shadowSmp: s.shadowSmp, coverTex: s.cover, heightTex: height, tiles: { buffer: this.#listBuf }, ...s.gi }, 'sand'));
    }
    const e = this.eg.raster.nativePass(pass); e.setPipeline(pipe); e.setBindGroup(0, g); this.#at.forEach(([first, count], s) => { if (count) { e.setIndexBuffer(this.#index[s]!.buffer, 'uint16'); e.drawIndexed(this.#index[s]!.count, count, 0, 0, first); } });
  }
}
