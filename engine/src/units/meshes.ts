// Mesh assets and instance sets on the GPU (stage B1, port of main.js: tables of draws, placement, geometry,
// leaf cards, the three culled views, indirect draws, shadow casters, the kernel's word on what the view
// needs). What differs from the live page, on purpose:
// - Geometry and instances live in pools (gpu/pool.ts), sub-allocated in ranges when a unit loads (`putMeshFile`,
//   `putInstances` return the handle of the run's ranges) and freed when it unloads; every range is entered in
//   the ledger under its unit. Stage B2: vertices and indices are chunk pools (fixed-size chunks made on demand,
//   let go when empty, first fit inside each; a draw binds its LOD's chunks); the instances are a slot pool (one buffer
//   the kernels index, grown and shrunk in steps). B1 sized all three to the whole scene; the live page keeps
//   every LOD and every plant at a fixed place in buffers made for the whole scene.
// - The plant raster records native commands through ext.ts (gap G12: alpha-to-coverage, typeshade #632).
//   Every pipeline that writes only depth has a fragment stage with no colour target (WebKit refuses a
//   depth-only pipeline without one in a render bundle, found on an iPhone).
// - Far pictures of the trees are not ported (stage B2): a model's batch of far pictures is none (info.z 0),
//   so a tree is drawn with its meshes up to its draw distance.
// Pure names: nothing here knows a scene; models, materials and files come from the store's tables.
import type { GiViews } from './gi.ts';
import type { EngineGpu } from '../gpu/device.ts';
import type { Gpu } from '../gpu/ext.ts';
import { PAGE, ChunkPool, SlotPool, type PageRange, type SlotRange } from '../gpu/pool.ts';
import { RasterProgram, StructData, structOf, type RasterPack, type StructLayout } from '../gpu/raster.ts';
import type { Tables, Lod, Cards, Material } from '../store/catalog.ts';
import type { Scene } from '../store/types.ts';
import { LIMITS } from '../store/contract.ts';
import type { ModelInfo } from '../scene/models.ts';
import { MeshoptDecoder } from '../../lib/meshopt_decoder.mjs';

/** B3 item 0b: the faults of a fetched mesh file against the limits, read from the file itself at load (the store
 *  check reads only the catalog's declared counts): its byte length against the catalog's record, each piece's
 *  range inside it, and the GPU bytes its LODs decode to against LIMITS.meshFileBytes. null: none. */
export function meshFileFaults(man: Pick<Tables, 'files' | 'pieces'>, f: number, data: Uint8Array): string | null {
  const rec = man.files[f]!, want = rec.z ?? rec.n, fmt = (v: number) => v.toLocaleString('en-US');
  if (data.length !== want) return `${rec.p}: the file holds ${fmt(data.length)} B, the catalog names ${fmt(want)} B`;
  let gpu = 0;
  for (const pc of man.pieces[f]!) {
    const ranges = 'lod' in pc ? [pc.lod.v, pc.lod.i] : 'pal' in pc ? [pc.pal.pal.o] : [pc.tier.o];
    for (const r of ranges) if (r[0] < 0 || r[1] < 0 || r[0] + r[1] > data.length) return `${rec.p}: a piece's range ${r[0]}+${r[1]} passes the file's ${fmt(data.length)} B`;
    if ('lod' in pc) gpu += pc.lod.nv * 12 + pc.lod.ni * 4;
  }
  if (gpu > LIMITS.meshFileBytes) return `${rec.p}: the file decodes to ${fmt(gpu)} GPU bytes (vertices 12 B, indices 4 B); a mesh LOD file holds at most ${fmt(LIMITS.meshFileBytes)} B`;
  return null;
}

const B = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 } as const;
/** the catalog's look of a material and its detail tile (store/types.ts LookRec, TileRec) as the part record has them */
export function lookValues(pv: StructData, i: number, m: Material): void {
  const L = m.look, T = m.tile, V = L?.voxels, u = (c: readonly number[]) => c.map((v) => v / 255);
  pv.put('look', L ? [...L.tint, L.thin ? 2 : 1] : [1, 1, 1, 0], i); pv.put('rough', L ? L.rough : [0, 0, 0, 1], i); pv.put('thru', [...(L?.thin ?? [0, 0, 0]), L?.normal ?? 1], i);
  pv.put('tile', T ? [T.per, T.gain[0], T.gain[1], 1] : [1, 0, 0, 0], i); pv.put('axis', [...(T?.axis ?? [0, 0, 0]), L?.sat ?? 1], i);
  const a = u(V?.from[0] ?? [0, 0, 0]), d = u(V?.from[1] ?? [0, 0, 0]).map((v, k) => v - a[k]!), dd = d.reduce((s, v) => s + v * v, 0);
  pv.put('voxA', [...a, V ? 1 / Math.max(dd, 1e-6) : 0], i); pv.put('voxD', [...d, 0], i); pv.put('voxP', [...(V?.to[0] ?? [0, 0, 0]), 0], i); pv.put('voxQ', [...(V?.to[1] ?? [0, 0, 0]), 0], i);
}
export const NW = 6;   // words a model has in the kernel's list of what the view needs (cull.shade.ts, needs)
const INST = 48, WORDS = 8;

export interface Draw { readonly mi: number; readonly k: number; readonly pi: number; readonly b: number; readonly lod?: Lod; readonly card?: Cards; readonly mat: number; first: boolean }
/** what the culling kernel said of a frame, per model (main.js ns) */
export interface KernelNeeds { frame: number; readonly lod: [Int8Array, Int8Array]; readonly dn: [Float32Array, Float32Array]; readonly x: Float32Array; readonly drawn: Int8Array; readonly xd: Float32Array; readonly cas: Int8Array; /** as x, to the plants' axes: how near the nearest trunk is */ readonly axis: Float32Array }
export interface MeshRun { readonly f: number; readonly ranges: PageRange[]; readonly lods: Lod[] }
export interface InstanceRun { readonly first: number; readonly count: number; readonly range: SlotRange; readonly perModel: Map<number, number>; /** the packed words, two a plant */ readonly words: Uint32Array }
/** pool sizes (B2, by tier): vertex and index chunks in bytes (whole 64 KiB pages), instance slots a step */
export interface PoolSizes { readonly vertexChunk: number; readonly indexChunk: number; readonly instanceStep: number }
export const POOL_SIZES: Record<string, PoolSizes> = {
  desktop: { vertexChunk: 4 << 20, indexChunk: 4 << 20, instanceStep: 32768 },
  laptop: { vertexChunk: 2 << 20, indexChunk: 2 << 20, instanceStep: 16384 },
  phone: { vertexChunk: 1 << 20, indexChunk: 1 << 20, instanceStep: 8192 },
};
export interface ViewOpts { readonly shadows: number; readonly occ: number; readonly socc: number; readonly sshift: number }
export interface FrameIn {
  /** Frame values of the camera and the two cascades (frame/uniforms.ts frameValues().sets) */
  readonly sets: readonly Record<string, ArrayLike<number>>[];
  readonly vp: Float32Array;
  readonly planes: readonly (readonly number[])[];
  readonly needPlanes: readonly (readonly number[])[];
  readonly cascades: readonly (readonly (readonly number[])[])[];
  readonly floor: readonly number[];
  readonly eye: readonly number[];
  /** by cascade: whether it is drawn this frame, and world -> clip of the picture its casters are chosen for (frame/cascades.ts) */
  readonly redraw: readonly boolean[]; readonly wide: readonly Float32Array[]; /** the factor on the shadow distances for the far one (uniforms.ts farMap) */ readonly wider: number;
  readonly lodScale: number;
  readonly lead: number;
  readonly sunDir: readonly number[];
}

export class MeshRaster {
  readonly NM: number;
  readonly draws: Draw[] = [];
  readonly batchBase: number[] = [];
  readonly modelFirst: number[] = [];
  readonly slots: number;
  /** the finest LOD of each model whose files (and all coarser ones) are here (nlod: none) */
  readonly have: number[];
  readonly fileHere: Uint8Array;
  readonly needs: KernelNeeds;
  readonly placed: number[];
  readonly vpool: ChunkPool;
  readonly ipool: ChunkPool;
  readonly inst: { pool: SlotPool; insts: GPUBuffer; packed: GPUBuffer };
  readonly stats = { tris: [0, 0, 0], draws: [0, 0, 0], instances: [0, 0, 0], frame: -1 };
  /** GPU time of each frame from the culling's start to the end of the frame (timestamp-query), last 300; empty without the feature */
  readonly gpuMs: number[] = [];
  /** timestamp read-backs so far (gpuMs keeps the last 300) */
  gpuCount = 0;
  #qbuf: GPUBuffer | null = null;
  #tback: GPUBuffer[] = [];
  #tbusy = [false, false];
  #tat = 0;
  #tpending = -1;
  #stride: number;
  #mv: StructData;
  #pv: StructData;
  #fv: StructData;
  #vv: StructData;
  #modelsBuf: GPUBuffer;
  #partBuf: GPUBuffer;
  #cards: GPUBuffer;
  #quad: GPUBuffer;
  #frame: GPUBuffer[];
  #view: GPUBuffer[];
  #sets: { needs: GPUBuffer; counts: GPUBuffer; visible: GPUBuffer; args: GPUBuffer; bg?: GPUBindGroup; bgF?: GPUBindGroup }[];
  #needBack: GPUBuffer[];
  #needBusy = [false, false];
  #needAt = 0;
  #back: GPUBuffer;
  #reading = false;
  #args0: Uint32Array;
  #batchBaseBuf!: GPUBuffer;
  #partBatchBuf!: GPUBuffer;
  #mesh: RasterProgram;
  #cull: RasterProgram;
  #place: RasterProgram;
  /** the sets of instances that are here (units/gi.ts reads their places), and a count of their changes */
  readonly placedRuns = new Set<InstanceRun>();
  placedVersion = 0;
  /** the scene's height samples (the placement kernel stands instances on them); set before the first putInstances */
  heightView: GPUTextureView | null = null;
  #p!: Record<'opaque' | 'double' | 'leaf' | 'card' | 'shadow' | 'shadowLeaf' | 'shadowCard', GPURenderPipeline>;
  #cullPipe!: GPUComputePipeline;
  #finishPipe!: GPUComputePipeline;
  /** B2.1: the culling and draw pipelines compile asynchronously (Dawn compiles them in parallel, off the queue that
   *  carries the first units' uploads). Settles when all nine are made; no frame is drawn before (open.ts awaits it). */
  readonly ready: Promise<void>;
  /** the pipelines are made (B3 item 0c: frames before that draw the terrain and the sky only) */
  #live = false;
  #placePipe: GPUComputePipeline;
  /** B3: the LODs of the models drawn from cluster pages (their pieces in a shared file are not put in the pools) */
  readonly #clusteredLods = new Set<Lod>();
  /** B3: bumped when the culling's buffers change (the cluster raster binds them too) */
  version = 0;
  #bgMain: (GPUBindGroup | null)[] = [];
  #bgShadow: (GPUBindGroup | null)[][] = [[], []];
  #stale = true;
  #modelsDirty = true;
  #frameNo = 0;
  /** per material: the colour, nra and ro views the draws sample (the pair shown now: units/ground.ts TexturePair) */
  readonly tex = new Map<number, { color: GPUTextureView; nra: GPUTextureView; ro: GPUTextureView; gain: GPUTextureView; tile: GPUTextureView }>();

  constructor(readonly eg: EngineGpu<'texprep'>, readonly gpu: Gpu, packs: { mesh: RasterPack; cull: RasterPack; place: RasterPack }, readonly man: Tables, readonly scene: Scene, readonly info: readonly ModelInfo[],
    readonly o: { /** the colour targets of the camera's passes (units/post.ts) */ formats: readonly GPUTextureFormat[]; samples: number; shared: { gain: GPUTextureView; tile: GPUTextureView; shadow: GPUTextureView; cover: GPUTextureView; smp: GPUSampler; smpTile: GPUSampler; shadowSmp: GPUSampler; hzb: GPUTextureView; /** the volumes of the indirect light (units/gi.ts) */ gi: GiViews }; view: ViewOpts; pools?: PoolSizes; canGrow?: (bytes: number) => boolean; lodQ?: number; clustered?: ReadonlySet<number> }) {
    const ops = eg.raster, models = man.models; this.NM = models.length;
    for (const mi of o.clustered ?? []) for (const p of models[mi]!.parts) for (const l of p.lods) if (l) this.#clusteredLods.add(l);
    // ---- tables: batches (model x LOD) and draws (model x LOD x part: a mesh, leaf cards or both)
    let slots = 0;
    models.forEach((m, mi) => {
      this.modelFirst.push(this.batchBase.length);
      for (let k = 0; k < m.nlod; k++) {
        const b = this.batchBase.length; this.batchBase.push(slots); slots += scene.perModel[mi] ?? 0;
        if ((scene.perModel[mi] ?? 0) > 0) m.parts.forEach((p, pi) => {
          if (p.lods[k]) this.draws.push({ mi, k, pi, b, lod: p.lods[k]!, mat: p.mat, first: false });
          // a clustered model's crown is in its cluster pages (card clusters or an assembly): the store's cards are not drawn too
          if (p.cards && !o.clustered?.has(mi)) this.draws.push({ mi, k, pi, b, card: p.cards, mat: p.mat, first: false });
        });
      }
    });
    this.slots = slots;
    const matOf = (d: Draw) => man.materials[d.mat]!;
    this.draws.sort((a, b) => (Number(matOf(a).alpha) - Number(matOf(b).alpha)) || ((a.card ? 1 : 0) - (b.card ? 1 : 0)) || (a.k - b.k) || (a.mat - b.mat));
    { const seen = new Set<number>(); for (const d of this.draws) { d.first = !seen.has(d.b); seen.add(d.b); } }
    const ND = this.draws.length;
    this.have = models.map((m) => m.nlod); this.fileHere = new Uint8Array(man.files.length); this.placed = new Array<number>(this.NM).fill(0);
    this.needs = { frame: -1, lod: [new Int8Array(this.NM).fill(99), new Int8Array(this.NM).fill(99)], dn: [new Float32Array(this.NM).fill(Infinity), new Float32Array(this.NM).fill(Infinity)], x: new Float32Array(this.NM).fill(Infinity), drawn: new Int8Array(this.NM).fill(99), xd: new Float32Array(this.NM).fill(Infinity), cas: new Int8Array(this.NM), axis: new Float32Array(this.NM).fill(Infinity) };

    // ---- programs and pipelines
    this.#mesh = new RasterProgram(ops, packs.mesh, 'mesh'); this.#cull = new RasterProgram(ops, packs.cull, 'cull'); this.#place = new RasterProgram(ops, packs.place, 'place');
    this.#placePipe = this.#place.compute('place');   // synchronous: the first units' instances are placed before the first frame
    const vlayout: GPUVertexBufferLayout[] = [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'uint16x4' }, { shaderLocation: 1, offset: 8, format: 'unorm16x2' }] }];
    const M = this.#mesh.module, S = o.samples;
    const main = (cull: GPUCullMode, cover: boolean, card: boolean) => ops.renderAsync({ layout: 'auto', vertex: { module: M, entryPoint: card ? 'vsCard' : 'vs', buffers: card ? [] : vlayout }, fragment: { module: M, entryPoint: cover && S > 1 ? 'fsCover' : 'fs', targets: o.formats.map((format) => ({ format })) },
      primitive: { topology: 'triangle-list', cullMode: cull, frontFace: 'ccw' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }, multisample: { count: S } });
    // shadow casters: depth only, but with a fragment stage and no colour target (WebKit; see the top)
    const shadow = (card: boolean) => ops.renderAsync({ layout: 'auto', vertex: { module: M, entryPoint: card ? 'vsCard' : 'vs', buffers: card ? [] : vlayout }, fragment: { module: M, entryPoint: 'fsShadow', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2.5 } });
    const cc = (e: string) => ops.computeAsync({ layout: 'auto', compute: { module: this.#cull.module, entryPoint: e } });
    const all = [main('back', false, false), main('none', false, false), main('none', true, false), main('none', true, true), shadow(false), shadow(false), shadow(true)] as const;
    this.ready = Promise.all([Promise.all(all), cc('cull'), cc('finish')]).then(([[opaque, double, leaf, card, sh, shLeaf, shCard], cull, finish]) => {
      this.#p = { opaque, double, leaf, card, shadow: sh, shadowLeaf: shLeaf, shadowCard: shCard }; this.#cullPipe = cull; this.#finishPipe = finish;
      this.#bindSets(); this.#stale = true; this.#live = true;
    });

    // ---- buffers: the model table, parts, frames, views, cards, the quad list
    const elem = (pack: RasterPack, name: string) => (pack.bindings.find((b) => b.name === name)!.layout as unknown as { element: StructLayout }).element;
    const Lm = elem(packs.cull, 'models'); this.#mv = new StructData(Lm, this.NM);
    this.#modelsBuf = eg.buffer(Lm.size * this.NM, B.STORAGE | B.COPY_DST, 'culling', 'meshes', 'models');
    const Lp = structOf(packs.mesh, 'part'); this.#stride = Math.ceil(Lp.size / 256) * 256; this.#pv = new StructData(Lp, Math.max(ND, 1), this.#stride);
    this.#fillParts(); this.#partBuf = eg.buffer(this.#stride * Math.max(ND, 1), B.UNIFORM | B.COPY_DST, 'culling', 'meshes', 'parts'); ops.queue.writeBuffer(this.#partBuf, 0, this.#pv.bytes);
    this.#fv = new StructData(structOf(packs.mesh, 'frame')); this.#vv = new StructData(structOf(packs.cull, 'view'));
    this.#frame = [0, 1, 2].map((s) => eg.buffer(this.#fv.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'meshes', 'frame ' + s));
    this.#view = [0, 1, 2].map((s) => eg.buffer(this.#vv.layout.size, B.UNIFORM | B.COPY_DST, 'culling', 'meshes', 'view ' + s));
    this.#cards = eg.buffer(Math.max(man.cards.rows, 1) * 16, B.STORAGE | B.COPY_DST, 'geometry', 'meshes', 'leaf cards');
    const quad = new Uint32Array(Math.max(man.cards.most, 1) * 6); for (let i = 0; i < quad.length / 6; i++) quad.set([4 * i, 4 * i + 1, 4 * i + 2, 4 * i, 4 * i + 2, 4 * i + 3], 6 * i);
    this.#quad = eg.buffer(quad.byteLength, B.INDEX | B.COPY_DST, 'geometry', 'meshes', 'card quads'); ops.queue.writeBuffer(this.#quad, 0, quad);
    // ---- pools: geometry (vertices 12 B, indices 4 B) in page pools, instances (48 B placed, 8 B packed a slot) in a slot pool.
    // A chunk is at least the largest LOD of the store (a range never spans chunks).
    const ps = o.pools ?? POOL_SIZES['desktop']!, grow = o.canGrow;
    let bigV = 0, bigI = 0; for (const pcs of man.pieces) for (const pc of pcs) if ('lod' in pc) { bigV = Math.max(bigV, pc.lod.nv * 12); bigI = Math.max(bigI, pc.lod.ni * 4); }
    const chunk = (want: number, big: number) => Math.max(want, Math.ceil((big + 16) / PAGE) * PAGE);
    const pageHost = { ledger: eg.ledger, buffer: eg.buffer.bind(eg), range: eg.range.bind(eg), free: eg.free.bind(eg), ...(grow ? { canGrow: grow } : {}) };
    this.vpool = new ChunkPool(pageHost, 'vertices', chunk(ps.vertexChunk, bigV), B.VERTEX | B.COPY_DST, 'geometry', 12);
    this.ipool = new ChunkPool(pageHost, 'indices', chunk(ps.indexChunk, bigI), B.INDEX | B.COPY_DST, 'geometry', 4);
    const instBuf = (slots: number, which: 'instances' | 'packed') => eg.buffer(Math.max(slots, 1) * (which === 'instances' ? INST : WORDS), B.STORAGE | B.COPY_DST | B.COPY_SRC, 'instances', 'pool:instances', which, 0);
    this.inst = { pool: undefined as unknown as SlotPool, insts: instBuf(0, 'instances'), packed: instBuf(0, 'packed') };
    this.inst.pool = new SlotPool({ ledger: eg.ledger, range: eg.range.bind(eg), free: eg.free.bind(eg), ...(grow ? { canGrow: grow } : {}),
      resize: (slots, keep) => {
        const ops = eg.raster, a = instBuf(slots, 'instances'), b = instBuf(slots, 'packed');
        if (keep > 0) { const enc = ops.encoder('resize instances'); enc.copyBufferToBuffer(this.inst.insts, 0, a, 0, keep * INST); enc.copyBufferToBuffer(this.inst.packed, 0, b, 0, keep * WORDS); ops.queue.submit([enc.finish()]); }
        eg.free(this.inst.insts); eg.free(this.inst.packed);   // submitted: the old buffers go when the GPU is done with them
        this.inst.insts = a; this.inst.packed = b; this.#bindSets(); this.#stale = true;
      } }, 'instances', ps.instanceStep, INST + WORDS, 'instances');
    // ---- the three culled views (camera, two cascades): counts, visible lists, draw records, needs
    this.#args0 = new Uint32Array(Math.max(ND, 1) * 5); this.draws.forEach((d, i) => { if (d.card) this.#args0[i * 5] = 6 * (d.card.counts[d.k] ?? 0); });
    const nb = this.batchBase.length;
    this.#sets = [0, 1, 2].map((s) => {
      const args = eg.buffer(this.#args0.byteLength, B.STORAGE | B.INDIRECT | B.COPY_DST | B.COPY_SRC, 'culling', 'meshes', 'args ' + s); ops.queue.writeBuffer(args, 0, this.#args0);
      return { needs: eg.buffer(this.NM * NW * 4, B.STORAGE | B.COPY_DST | B.COPY_SRC, 'culling', 'meshes', 'needs ' + s), counts: eg.buffer((nb + 1) * 4, B.STORAGE | B.COPY_DST | B.COPY_SRC, 'culling', 'meshes', 'counts ' + s), visible: eg.buffer(Math.max(slots, 1) * 4, B.STORAGE, 'culling', 'meshes', 'visible ' + s), args };
    });
    this.#partBatchBuf = eg.buffer(Math.max(ND, 1) * 4, B.STORAGE | B.COPY_DST, 'culling', 'meshes', 'part batch'); ops.queue.writeBuffer(this.#partBatchBuf, 0, new Uint32Array(this.draws.length ? this.draws.map((d) => d.b) : [0]));
    this.#batchBaseBuf = eg.buffer(Math.max(nb, 1) * 4, B.STORAGE | B.COPY_DST, 'culling', 'meshes', 'batch base'); ops.queue.writeBuffer(this.#batchBaseBuf, 0, new Uint32Array(this.batchBase.length ? this.batchBase : [0]));
    this.#needBack = [0, 1].map((k) => eg.buffer(3 * this.NM * NW * 4, B.COPY_DST | B.MAP_READ, 'readback', 'meshes', 'needs back ' + k));
    this.#back = eg.buffer(this.#args0.byteLength * 3 + 16, B.COPY_DST | B.MAP_READ, 'readback', 'meshes', 'counts back');
    this.#bindSets();
    if (ops.timestamps) { this.#qbuf = eg.buffer(16, 0x200 | B.COPY_SRC, 'readback', 'meshes', 'timestamps'); this.#tback = [0, 1].map((k) => eg.buffer(16, B.COPY_DST | B.MAP_READ, 'readback', 'meshes', 'timestamps back ' + k)); }
    this.#fillModels();
  }

  /** the end of the frame's GPU work: an empty pass that writes the second timestamp, and its copy for reading */
  endFrame(encoder: object): void {
    const ops = this.eg.raster, ts = ops.timestamps; this.#tpending = -1; if (!ts || !this.#qbuf) return;
    const enc = ops.nativeEncoder(encoder), p = enc.beginComputePass({ timestampWrites: { querySet: ts, endOfPassWriteIndex: 1 } }); p.end();
    const k = this.#tat; if (this.#tbusy[k]) return;
    enc.resolveQuerySet(ts, 0, 2, this.#qbuf, 0); enc.copyBufferToBuffer(this.#qbuf, 0, this.#tback[k]!, 0, 16); this.#tpending = k; this.#tat ^= 1;
  }

  /** the culling's bind groups (again when the instance buffer is resized); each 'auto' layout is its own */
  #bindSets(): void {
    this.version++;   // (who else binds the instance buffer binds again, whether or not the pipelines are here)
    if (!this.#sets || !this.#cullPipe) return;   // before `ready`: bound when the pipelines come
    this.#sets.forEach((st, s) => {
      const r: Record<string, GPUBindingResource> = { view: { buffer: this.#view[s]! }, insts: { buffer: this.inst.insts }, models: { buffer: this.#modelsBuf }, batchBase: { buffer: this.#batchBaseBuf }, counts: { buffer: st.counts }, visible: { buffer: st.visible }, partBatch: { buffer: this.#partBatchBuf }, args: { buffer: st.args }, hzb: this.o.shared.hzb, needs: { buffer: st.needs } };
      st.bg = this.#cull.group(this.#cullPipe, ['cull'], r, 'cull ' + s); st.bgF = this.#cull.group(this.#finishPipe, ['finish'], r, 'finish ' + s);
    });
  }

  // ---- the model table (cull.shade.ts Model): LOD distances, draw distance, the finest LOD here
  #fillModels(): void {
    const mv = this.#mv;
    this.man.models.forEach((m, mi) => {
      const P = this.scene.modelParams[mi]!, I = this.info[mi]!, d = I.lodDist;
      mv.put('sphere', I.sphere, mi); mv.put('lodA', d.slice(0, 4), mi); mv.put('lodB', [d[4]!, P.far, P.shadow, P.thin], mi);
      mv.put('info', [this.modelFirst[mi]!, m.nlod, 0, 0], mi);   // no far picture (stage B2)
      mv.put('place', [P.smin, P.smax, P.lean, P.sink], mi); mv.put('cyl', [I.cyl[0], I.cyl[1], I.cyl[2], 0], mi);
      mv.put('boxC', [m.lo[0] + m.size[0] / 2, m.lo[1] + m.size[1] / 2, m.lo[2] + m.size[2] / 2, I.reach], mi); mv.put('boxH', [m.size[0] / 2, m.size[1] / 2, m.size[2] / 2, this.have[mi]!], mi);
      // B3: a clustered model has one batch (its LOD 0's): the culling kernel lists its visible plants there and the
      // cluster cut (units/clusters.ts) chooses the detail; its LOD draws have no data and draw nothing
      if (this.o.clustered?.has(mi)) { mv.put('lodA', [1e9, 1e9, 1e9, 1e9], mi); mv.put('lodB', [1e9, P.far, P.shadow, P.thin], mi); mv.put('info', [this.modelFirst[mi]!, 1, 0, 0], mi); mv.put('boxH', [m.size[0] / 2, m.size[1] / 2, m.size[2] / 2, 0], mi); }
    });
    this.eg.raster.queue.writeBuffer(this.#modelsBuf, 0, mv.bytes); this.#modelsDirty = false;
  }

  // ---- parts (mesh.shade.ts Part), main.js fillParts without far pictures
  #fillParts(): void { this.draws.forEach((d, i) => this.partValues(this.#pv, i, d)); }
  /** the part record (mesh.shade.ts Part) of a draw into record i of pv (B3: the cluster draws start from it) */
  partValues(pv: StructData, i: number, d: Pick<Draw, 'mi' | 'pi' | 'mat' | 'k' | 'card' | 'b'>): void {
    const man = this.man;
    {
      const m = man.models[d.mi]!, P = this.scene.modelParams[d.mi]!, I = this.info[d.mi]!, p = m.parts[d.pi]!, mat = man.materials[d.mat]!, dt = mat.det, c = d.card;
      pv.put('qmin', [m.lo[0], m.lo[1], m.lo[2], 0], i); pv.put('qstep', [m.size[0] / m.pmax, m.size[1] / m.pmax, m.size[2] / m.pmax, P.flutter], i);
      pv.put('uvo', c ? [p.uvo[0]!, p.uvo[1]!, p.uvo[2]! / 65520, p.uvo[3]! / 65520] : [p.uvo[0]!, p.uvo[1]!, p.uvo[2]! * 65535 / p.umax, p.uvo[3]! * 65535 / p.umax], i);
      if (c) {
        const k = d.k, next = Math.min(k + 1, c.counts.length - 1), dist = I.lodDist, d0 = k ? dist[k - 1]! : 0, d1 = next > k ? dist[k]! : d0 + 1;
        pv.put('clo', [c.lo[0]!, c.lo[1]!, c.lo[2]!, c.maxhalf], i);
        pv.put('csz', [c.size[0]! / 65535, c.size[1]! / 65535, c.size[2]! / 65535, c.src / c.counts[k]!], i);
        pv.put('lod', [d0, 1 / Math.max(d1 - d0, 1e-3), c.counts[next]!, c.src / c.counts[next]!], i);
      }
      pv.put('cyl', [I.cyl[0], I.cyl[1], I.cyl[2], 0], i); pv.put('mat', [mat.alpha ? 0.5 : 0, mat.alpha || mat.look?.thin ? P.through : 0, P.sway, mat.size], i);
      lookValues(pv, i, mat);
      pv.put('det', dt ? [dt.gain[0], dt.gain[1], mat.detail, dt.seed] : [0, 0, -1, 0], i);
      if (dt) for (let r = 0; r < 5; r++) pv.put('mix' + r, dt.mix[r]!, i);
      pv.put('dt', dt ? [dt.tile, dt.cell, dt.span, 0] : [128, 32, 62, 0], i);
      pv.put('shape', [1 / Math.max(m.height, 1e-3), 1 / Math.max(m.radius, 1e-3), p.sway, c ? I.cardCap : 0], i);
      pv.put('info', [this.batchBase[d.b]!, c ? c.base + c.npal : 0, c ? c.base : 0, 0], i);
    }
  }
  /** B3: what the cluster raster binds of the culling: per view set its plant counts and lists, the batches' first
   *  slots, the instances, the frame uniforms, the mesh program, and each model's batch */
  get cullOut(): { sets: readonly { counts: GPUBuffer; visible: GPUBuffer }[]; batchBase: GPUBuffer; insts: GPUBuffer; frame: readonly GPUBuffer[]; program: RasterProgram; partLayout: StructLayout } {
    return { sets: this.#sets, batchBase: this.#batchBaseBuf, insts: this.inst.insts, frame: this.#frame, program: this.#mesh, partLayout: this.#pv.layout };
  }

  /** the finest LOD of a model whose files and every coarser LOD's are here */
  #haveOf(mi: number): number { const m = this.man.models[mi]!; let k = m.nlod; while (k > 0 && m.need[k - 1]!.every((f) => this.fileHere[f])) k--; return k; }
  #landed(): void {
    let changed = false;
    this.man.models.forEach((_m, mi) => { const k = this.#haveOf(mi); if (k !== this.have[mi]) { this.have[mi] = k; changed = true; } });
    if (changed) this.#modelsDirty = true;
  }

  /** decode the pieces of a store file (meshes, card rectangles, card records) into pool ranges and the cards buffer; the run's handle */
  putMeshFile(f: number, data: Uint8Array, owner: string): MeshRun {
    const bad = meshFileFaults(this.man, f, data); if (bad) throw new Error(bad);
    const q = this.eg.raster.queue, run: MeshRun = { f, ranges: [], lods: [] }, cut = (o: readonly [number, number]) => data.subarray(o[0], o[0] + o[1]);
    try {
      for (const pc of this.man.pieces[f]!) {
        if ('lod' in pc) {
          if (this.#clusteredLods.has(pc.lod)) continue;   // B3: a clustered model draws from its cluster pages
          const l = pc.lod, v = this.vpool.alloc(l.nv * 12, owner); run.ranges.push(v);
          const ix = this.ipool.alloc(l.ni * 4, owner); run.ranges.push(ix);
          const vb = new Uint8Array(l.nv * 12), ib = new Uint8Array(l.ni * 4);
          try {
            if (l.nv) MeshoptDecoder.decodeVertexBuffer(vb, l.nv, 12, cut(l.v));
            if (l.ni) MeshoptDecoder.decodeIndexBuffer(ib, l.ni, 4, cut(l.i));
          } catch (e) { throw new Error(`${this.man.files[f]!.p}: a LOD's streams (${l.v[1]} B vertices, ${l.i[1]} B indices) do not decode to the ${l.nv} vertices and ${l.ni} indices the catalog names: ${(e as Error).message}`); }
          q.writeBuffer(v.buffer, v.at, vb); q.writeBuffer(ix.buffer, ix.at, ib);
          this.#lodAt.set(l, [ix.at / 4, v.at / 12, v.buffer, ix.buffer]); run.lods.push(l);
        } else if ('pal' in pc) {
          const c = pc.pal, pal = new Uint16Array(c.npal * 4); MeshoptDecoder.decodeVertexBuffer(new Uint8Array(pal.buffer), c.npal, 8, cut(c.pal.o));
          q.writeBuffer(this.#cards, c.base * 16, new Uint32Array(pal));
        } else {
          const c = pc.cards, t = pc.tier, rows = new Uint8Array(t.n * 16); MeshoptDecoder.decodeVertexBuffer(rows, t.n, 16, cut(t.o));
          q.writeBuffer(this.#cards, (c.base + c.npal + t.at) * 16, rows);
        }
      }
    } catch (e) { for (const r of run.ranges) this.vpool.has(r) ? this.vpool.free(r) : this.ipool.free(r); throw e; }
    // the draw records of these LODs: count, first index and base vertex in the pools
    for (const l of run.lods) this.#writeArgs(l);
    this.fileHere[f] = 1; this.#landed();
    return run;
  }
  /** a LOD here: its first index and base vertex inside its chunks, and the chunks' buffers */
  #lodAt = new Map<Lod, [number, number, GPUBuffer, GPUBuffer]>();
  /** per draw: the vertex and index chunk its LOD is in (null: not here, its count is 0) */
  #drawBufs: ([GPUBuffer, GPUBuffer] | null)[] = [];
  #writeArgs(l: Lod): void {
    const at = this.#lodAt.get(l), q = this.eg.raster.queue;
    this.draws.forEach((d, i) => { if (d.lod !== l) return; this.#drawBufs[i] = at ? [at[2], at[3]] : null; const w = new Uint32Array([at ? l.ni : 0, 0, at ? at[0] : 0, at ? at[1] : 0]); for (const s of this.#sets) q.writeBuffer(s.args, i * 20 + 0, w.subarray(0, 1)), q.writeBuffer(s.args, i * 20 + 8, w.subarray(2, 4)); });
  }
  dropMeshFile(run: MeshRun): void {
    this.fileHere[run.f] = 0;
    for (const l of run.lods) { this.#lodAt.delete(l); this.#writeArgs(l); }
    for (const r of run.ranges) { if (this.vpool.has(r)) this.vpool.free(r); else this.ipool.free(r); }
    this.#landed();
  }

  /** a set of instances (decoded words, two a plant) into a range of the instance pool, stood on the ground by the placement kernel */
  putInstances(words: Uint32Array, runs: readonly (readonly [number, number])[], owner: string, name: string): InstanceRun {
    const n = words.length / 2, adds = new Map<number, number>();
    for (const [m, c] of runs) adds.set(m, (adds.get(m) ?? 0) + c);
    for (const [m, c] of adds) {
      if (m >= this.NM) throw new Error(`${name} has instances of mesh ${m}, the scene has ${this.NM}`);
      if (this.placed[m]! + c > (this.scene.perModel[m] ?? 0)) throw new Error(`${name} brings ${this.placed[m]! + c - (this.scene.perModel[m] ?? 0)} more instances of mesh ${m} than the scene's ${this.scene.perModel[m]}`);
    }
    // a full pool throws PoolFull (not out-of-memory): the manager evicts by its normal rule and the unit tries again
    const range = this.inst.pool.alloc(n, owner), at = range.at;
    for (const [m, c] of adds) this.placed[m]! += c;
    const ops = this.eg.raster, q = ops.queue;
    q.writeBuffer(this.inst.packed, at * WORDS, words);
    const placing = new Float32Array([this.scene.size, n, at, 0]), pb = this.eg.buffer(16, B.UNIFORM | B.COPY_DST, 'work', owner + ':placing', 'placing');
    q.writeBuffer(pb, 0, placing);
    const enc = ops.encoder('place'), p = enc.beginComputePass(); p.setPipeline(this.#placePipe);
    p.setBindGroup(0, this.#place.group(this.#placePipe, ['place'], { placing: { buffer: pb }, packed: { buffer: this.inst.packed }, models: { buffer: this.#modelsBuf }, insts: { buffer: this.inst.insts }, heightTex: this.heightView! }, 'place'));
    p.dispatchWorkgroups(Math.ceil(n / 64)); p.end(); q.submit([enc.finish()]);
    this.eg.free(pb);   // the work is submitted: the buffer goes when the GPU is done with it
    const run: InstanceRun = { first: at, count: n, range, perModel: adds, words }; this.placedRuns.add(run); this.placedVersion++;
    return run;
  }
  /** let go of a set of instances: its slots are cleared (no size: the culling kernel passes them by) and the range returns to the pool */
  dropInstances(r: InstanceRun): void {
    this.placedRuns.delete(r); this.placedVersion++;
    const ops = this.eg.raster, enc = ops.encoder('clear instances');
    enc.clearBuffer(this.inst.insts, r.first * INST, r.count * INST); ops.queue.submit([enc.finish()]);
    for (const [m, c] of r.perModel) this.placed[m]! -= c;
    this.inst.pool.free(r.range);
  }

  /** the textures a material is drawn with changed (a step of its images landed or went): its draws' bind groups are made again */
  setTexture(mat: number, color: GPUTextureView, nra: GPUTextureView, ro: GPUTextureView, gain = this.o.shared.gain, tile = this.o.shared.tile): void { this.tex.set(mat, { color, nra, ro, gain, tile }); this.#retex.add(mat); this.texAt.set(mat, ++this.texVersion); }
  /** per material: the texVersion its textures came with. A picture that lands binds the draws of its own material again, not the scene's */
  readonly texAt = new Map<number, number>(); readonly #retex = new Set<number>();
  /** B3: bumped when a material's textures change (the cluster raster's bind groups follow) */
  texVersion = 0;
  get cards(): GPUBuffer { return this.#cards; }

  #bind(): void {
    const sh = this.o.shared, man = this.man, all = this.#stale;
    this.draws.forEach((d, i) => {
      if (!all && !this.#retex.has(d.mat)) return;
      const t = this.tex.get(d.mat); if (!t) { this.#bgMain[i] = null; this.#bgShadow[0]![i] = null; this.#bgShadow[1]![i] = null; return; }
      const m = man.materials[d.mat]!, pipe = this.#pipeOf(d), sp = d.card ? this.#p.shadowCard : m.alpha ? this.#p.shadowLeaf : this.#p.shadow;
      const part = { buffer: this.#partBuf, offset: i * this.#stride, size: this.#pv.layout.size };
      const vsE = d.card ? 'vsCard' : 'vs';
      this.#bgMain[i] = this.#mesh.group(pipe, [vsE, 'fs'], { frame: { buffer: this.#frame[0]! }, part, insts: { buffer: this.inst.insts }, visible: { buffer: this.#sets[0]!.visible }, colorTex: t.color, nraTex: t.nra, roTex: t.ro, smp: sh.smp, gainTex: t.gain, tileTex: t.tile, smpTile: sh.smpTile, shadowMap: sh.shadow, shadowSmp: sh.shadowSmp, cards: { buffer: this.#cards }, coverTex: sh.cover, ...sh.gi }, 'draw ' + i);
      for (const c of [0, 1]) this.#bgShadow[c]![i] = this.#mesh.group(sp, [vsE, 'fsShadow'], { frame: { buffer: this.#frame[c + 1]! }, part, insts: { buffer: this.inst.insts }, visible: { buffer: this.#sets[c + 1]!.visible }, colorTex: t.color, smp: sh.smp, cards: { buffer: this.#cards } }, `shadow ${c} draw ${i}`);
    });
    this.#stale = false; this.#retex.clear();
  }
  #pipeOf(d: Draw): GPURenderPipeline { const m = this.man.materials[d.mat]!; return d.card ? this.#p.card : m.alpha ? this.#p.leaf : m.double ? this.#p.double : this.#p.opaque; }

  /** the culling of the three views, before the passes: uniforms, the kernel, and the copy of what the view needs */
  cull(encoder: object, f: FrameIn, view: ViewOpts): void {
    if (!this.#live) return;
    const ops = this.eg.raster, q = ops.queue, enc = ops.nativeEncoder(encoder);
    if (this.#modelsDirty) this.#fillModels();
    if (this.#stale || this.#retex.size) this.#bind();
    const fv = this.#fv, vv = this.#vv;
    f.sets.forEach((set, s) => { for (const [k, v] of Object.entries(set)) fv.put(k, v); q.writeBuffer(this.#frame[s]!, 0, fv.bytes); });
    const N = this.inst.pool.high;
    [f.planes, f.cascades[0]!, f.cascades[1]!].forEach((pl, s) => {
      pl.forEach((p, i) => vv.put('planes', p, 0, i)); (s ? pl : f.needPlanes).forEach((p, i) => vv.put('need', p, 0, i));
      vv.put('lead', [f.lead * f.lodScale, 0, 0, 0]); vv.put('eye', [f.eye[0]!, f.eye[1]!, f.eye[2]!, f.lodScale]); vv.put('opts', [s ? (s > 1 ? f.wider : 1) : 0, N, s ? view.sshift : 0, f.floor[s]!]);
      vv.put('prev', f.vp); vv.put('cam', s ? f.wide[s - 1]! : f.vp); vv.put('sweep', [-f.sunDir[0]!, -f.sunDir[1]!, -f.sunDir[2]!, this.scene.height.min]);
      vv.put('occ', s ? [view.socc > 0 ? 1 : 0, 0, 0, 5 * (f.sets[s]!['camUp']![3] ?? 0)] : [0, 0, 0, 0]);
      q.writeBuffer(this.#view[s]!, 0, vv.bytes);
    });
    // a cascade that is not drawn this frame keeps its counts and its needs
    const run = [0, 1, 2].filter((s) => !s || f.redraw[s - 1]), nsets = view.shadows ? 3 : 1, ND = this.draws.length;
    for (const s of view.shadows ? run : [0, 1, 2]) { const st = this.#sets[s]!; enc.clearBuffer(st.counts); enc.clearBuffer(st.needs); }
    const ts = ops.timestamps, cp = enc.beginComputePass(ts ? { timestampWrites: { querySet: ts, beginningOfPassWriteIndex: 0 } } : {});
    if (N > 0) for (const s of run) { cp.setBindGroup(0, this.#sets[s]!.bg!); cp.setPipeline(this.#cullPipe); cp.dispatchWorkgroups(Math.ceil(N / 64)); cp.setBindGroup(0, this.#sets[s]!.bgF!); cp.setPipeline(this.#finishPipe); cp.dispatchWorkgroups(Math.max(Math.ceil(ND / 64), 1)); }
    else for (const s of run) { cp.setBindGroup(0, this.#sets[s]!.bgF!); cp.setPipeline(this.#finishPipe); cp.dispatchWorkgroups(Math.max(Math.ceil(ND / 64), 1)); }
    cp.end();
    const nk = this.#needBusy[this.#needAt] ? -1 : this.#needAt, NB = this.NM * NW * 4;
    if (nk >= 0) { for (let s = 0; s < 3; s++) { if (s < nsets) enc.copyBufferToBuffer(this.#sets[s]!.needs, 0, this.#needBack[nk]!, s * NB, NB); } if (nsets < 3) enc.clearBuffer(this.#needBack[nk]!, nsets * NB); this.#needAt ^= 1; this.#pendingNeed = nk; }
    else this.#pendingNeed = -1;
  }
  #pendingNeed = -1;

  /** the shadow casters of cascade c, into a depth pass (RenderPass.raw) */
  drawShadow(pass: object, c: 0 | 1): void {
    if (!this.#live) return;
    const e = this.eg.raster.nativePass(pass), args = this.#sets[c + 1]!.args;
    const run = this.#runner(e, args, (i) => this.#bgShadow[c]![i]);
    const m = (d: Draw) => this.man.materials[d.mat]!;
    run(this.#p.shadow, (d) => !d.card && !m(d).alpha); run(this.#p.shadowLeaf, (d) => !d.card && m(d).alpha);
    run(this.#p.shadowCard, (d) => !!d.card);
  }
  /** the indirect draws of a pipeline: a mesh draw binds its LOD's vertex and index chunks (skipped while its LOD
   *  is not here: its count is 0), a card draw the quad list; buffers are set only when they change */
  #runner(e: GPURenderPassEncoder, args: GPUBuffer, bgOf: (i: number) => GPUBindGroup | null | undefined): (pipe: GPURenderPipeline, test: (d: Draw) => boolean) => void {
    let vb: GPUBuffer | null = null, ib: GPUBuffer | null = null;
    return (pipe, test) => {
      e.setPipeline(pipe);
      this.draws.forEach((d, i) => {
        const bg = bgOf(i); if (!bg || !test(d)) return;
        if (d.card) { if (ib !== this.#quad) { e.setIndexBuffer(this.#quad, 'uint32'); ib = this.#quad; } }
        else { const bb = this.#drawBufs[i]; if (!bb) return; if (vb !== bb[0]) { e.setVertexBuffer(0, bb[0]); vb = bb[0]; } if (ib !== bb[1]) { e.setIndexBuffer(bb[1], 'uint32'); ib = bb[1]; } }
        e.setBindGroup(0, bg); e.drawIndexedIndirect(args, i * 20);
      });
    };
  }
  /** the camera's draws: `which` 'opaque' (opaque and double-sided meshes) before the terrain, 'cutout' (leaves, leaf cards) after it */
  drawMain(pass: object, which: 'opaque' | 'cutout'): void {
    if (!this.#live) return;
    const e = this.eg.raster.nativePass(pass), args = this.#sets[0]!.args, m = (d: Draw) => this.man.materials[d.mat]!;
    const run = this.#runner(e, args, (i) => this.#bgMain[i]);
    if (which === 'opaque') { run(this.#p.opaque, (d) => !d.card && !m(d).alpha && !m(d).double); run(this.#p.double, (d) => !d.card && !m(d).alpha && m(d).double); return; }
    run(this.#p.leaf, (d) => !d.card && m(d).alpha);
    run(this.#p.card, (d) => !!d.card);
  }
  /** after the frame's submit: copies for the GPU time and the counts, then the reads */
  afterSubmit(frame: number, read: boolean): void {
    const nk = this.#pendingNeed;
    if (nk >= 0) this.#readNeeds(nk, frame);
    const tk = this.#tpending; this.#tpending = -1;
    if (tk >= 0) { this.#tbusy[tk] = true; const b = this.#tback[tk]!; b.mapAsync(1).then(() => { const v = new BigUint64Array(b.getMappedRange()); const ms = Number(v[1]! - v[0]!) / 1e6; b.unmap(); this.#tbusy[tk] = false; if (ms > 0 && ms < 1000) { this.gpuCount++; this.gpuMs.push(ms); if (this.gpuMs.length > 300) this.gpuMs.shift(); } }, () => { this.#tbusy[tk] = false; }); }
    this.#frameNo = frame;
    if (read && !this.#reading) {
      const ops = this.eg.raster, enc = ops.encoder('read counts'), ab = this.#args0.byteLength;
      if (ops.timestamps) { /* resolved by the frame (gpuTime) */ }
      for (let s = 0; s < 3; s++) enc.copyBufferToBuffer(this.#sets[s]!.args, 0, this.#back, s * ab, ab);
      ops.queue.submit([enc.finish()]); this.#reading = true;
      this.#back.mapAsync(1).then(() => {
        const a = new Uint32Array(this.#back.getMappedRange(0, ab * 3)), st = { tris: [0, 0, 0], draws: [0, 0, 0], instances: [0, 0, 0], frame };
        for (let s = 0; s < 3; s++) for (let i = 0; i < this.draws.length; i++) { const n = a[(s * this.draws.length + i) * 5 + 1]!; if (n) { st.tris[s]! += n * a[(s * this.draws.length + i) * 5]! / 3; st.draws[s]!++; if (this.draws[i]!.first) st.instances[s]! += n; } }
        Object.assign(this.stats, st); this.#back.unmap(); this.#reading = false;
      }, () => { this.#reading = false; });
    }
  }
  #readNeeds(k: number, frame: number): void {
    this.#needBusy[k] = true; const b = this.#needBack[k]!, ns = this.needs, NM = this.NM;
    const bitsF = new Float32Array(1), bitsU = new Uint32Array(bitsF.buffer), distOf = (w: number) => { if (!w) return Infinity; bitsU[0] = ~w >>> 0; return bitsF[0]!; };
    b.mapAsync(1).then(() => {
      const w = new Uint32Array(b.getMappedRange());
      for (let mi = 0; mi < NM; mi++) {
        const o = mi * NW, l0 = w[o]!;
        ns.lod[0][mi] = l0 ? 8 - l0 : 99; ns.dn[0][mi] = distOf(w[o + 1]!); ns.x[mi] = distOf(w[o + 2]!);
        ns.drawn[mi] = w[o + 3] ? 8 - w[o + 3]! : 99; ns.xd[mi] = distOf(w[o + 4]!); ns.axis[mi] = distOf(w[o + 5]!);
        let ls = 99, ds = Infinity, cs = 0;
        for (let s = 1; s < 3; s++) { const q = s * NM * NW + o; if (w[q]) { ls = Math.min(ls, 8 - w[q]!); if (!cs) cs = s; } ds = Math.min(ds, distOf(w[q + 1]!)); }
        ns.lod[1][mi] = ls; ns.dn[1][mi] = ds; ns.cas[mi] = cs;
      }
      b.unmap(); this.#needBusy[k] = false; ns.frame = frame;
    }, () => { this.#needBusy[k] = false; });
  }
  /** triangles of the frame's draws (camera, cascade 0, cascade 1), as last read back */
  get frameNo(): number { return this.#frameNo; }
}
