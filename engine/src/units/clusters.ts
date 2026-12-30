// Stage B3: plants drawn from cluster pages (a cluster hierarchy of each mesh part, Nanite's construction; the store
// is written offline by tools/b3/build.ts, its index `engine-geo/1`, docs/scene.md "Cluster geometry").
// - A page (at most 64 KiB) is the unit of fetch, of GPU residency and of eviction: one manager unit each, one fixed
//   64 KiB slot of a PagePool (gpu/pool.ts) whose one buffer the kernels and the vertex stage read. The file is the
//   GPU data: no decode on the CPU, the bytes go to the slot as they come.
// - A page depends on the pages that hold the products (coarser clusters) of its groups. Its unit's parent is the
//   first of them; it is wanted only when all are usable. A page is usable when it and every page it depends on are
//   resident: only clusters of usable pages are chosen, and a cluster whose children's page is not usable is drawn
//   in their place. So a missing or evicted page falls back to its resident ancestor: never a hole, never a stall.
// - The culling kernel lists the visible plants of each clustered model in the model's one batch (meshes.ts); the cut
//   runs per plant on the GPU (shaders/clusters.shade.ts) for the camera and both shadow cascades, and the clusters it
//   chooses are drawn with the mesh program's vsCluster, one indirect draw per model part and view.
// - The CPU learns which pages are wanted from a read-back of one word per page (the camera's cut: the largest
//   projected error that asks for it), every few frames.
// Pure names: nothing here knows a scene or a store's assets.
import type { EngineGpu } from '../gpu/device.ts';
import { PagePool, PAGE, type PageRange } from '../gpu/pool.ts';
import { BUF, type Binding, type Buf, type Format, type Resource, type Tex } from '../gpu/handles.ts';
import { StructData, type RasterPack } from '../gpu/raster.ts';
import { made as allMade, Shader, viewOf, type Commands, type ComputeWork, type Draw, type DrawDesc, type DrawWork, type Kernel, type Recorded } from '../gpu/work.ts';
import type { Tables } from '../store/catalog.ts';
import { Means } from './means.ts';
import type { MeshRaster } from './meshes.ts';
import { depthOf, VisRaster, type VisOcc } from './vis.ts';
import { DepthPyramid } from './pyramid.ts';
import { clusterBoxes } from '../store/cluster-box.ts';
import { pieceOf, putBlocks, scanPages, type Piece, type TablePage } from './blocks.ts';
import { SlotPlan } from '../resources/slots.ts';
import type { AskSet, TileSet } from './tiles.ts';
import type { Weather } from './weather.ts';
import { GEO_FORMATS, geoAssetList, type GeoAssetRec, type GeoIndexDoc, type InstCell, type PartInstance } from '../store/contract.ts';

type Kernels = Record<'prep' | 'choose' | 'chooseInst' | 'chooseLate' | 'openRuns' | 'runArgs' | 'judge' | 'pick' | 'mean' | 'sums' | 'sort' | 'scatter' | 'trimArgs' | 'trim' | 'trimList', Kernel>;
type Draws = Record<'opaque' | 'double' | 'look' | 'lookDouble' | 'leaf' | 'leafDepth' | 'shadow' | 'voxel' | 'voxelShadow' | 'brick' | 'brickShadow' | 'few' | 'fewShadow', Draw> & Record<'rock' | 'rockDouble' | 'rockDepth' | 'rockDepthDouble', Draw | null>;

/** engine-geo/2: one model's decoded part instances and cells (contract.ts decodeInstances) */
export interface AssemblyData { readonly inst: readonly PartInstance[]; readonly cells: readonly InstCell[] }
/** the key of a model's assembly data: asset id and model name */
export const assemblyKey = (asset: string, model: string): string => `${asset}/${model}`;

/** the scene model part (of `count`) whose material, wind and light asset part P of a model draws with: a library part of an
 *  assembly takes its own `matPart` (a branch's bark beside its leaves), or the assembly's part when it names none */
export const materialPart = (P: Pick<GeoAssetRec['parts'][number], 'part' | 'lib' | 'matPart'>, asm: { readonly part: number } | null, count: number): number =>
  Math.min(P.lib && asm ? P.matPart ?? asm.part : P.part, count - 1);

/** the part-instance buffer (4 vec4 an instance): (p.xyz, scale), q (x, y, z, w), the cell's sphere (model space, or
 *  zeros), (the cell's error or -1 when the instance has no cell, part, 0, 0). `d.inst` in runs of one cell (byCell) */
export function packInstances(d: AssemblyData): Float32Array {
  const f = new Float32Array(d.inst.length * 16);
  d.inst.forEach((x, i) => {
    const c = x.cell !== 0xffffff ? d.cells[x.cell] : undefined, o = i * 16;
    f.set([x.p[0], x.p[1], x.p[2], x.s, x.q[0], x.q[1], x.q[2], x.q[3]], o);
    if (c) f.set(c.sphere, o + 8);
    f[o + 12] = c ? c.err : -1; f[o + 13] = x.part;
  });
  return f;
}
/** the instances ordered by cell, so that a cell's lie next to each other */
export const byCell = (d: AssemblyData): AssemblyData => ({ inst: d.inst.map((x, i) => [x, i] as const).sort((a, b) => a[0].cell - b[0].cell || a[1] - b[1]).map((x) => x[0]), cells: d.cells });
/** the most part instances of a run (the cut takes a run in one workgroup) */
export const RUN = 16;
/** the same for instances without a cell. They are often whole rocks with thousands of clusters, and nothing leaves out a run of them:
 *  many of them in one workgroup keep the whole cut waiting for it */
export const RUN_LOOSE = 4;
/** the runs of a model's instances (d: byCell), 2 vec4 each: the cell's sphere (or zeros), (its error or -1, first instance
 *  counted from `first`, instances, 0). The cut tests a run's cell once for all of it */
export function packRuns(d: AssemblyData, first: number): Float32Array {
  const out: number[] = [];
  for (let i = 0; i < d.inst.length;) {
    const cell = d.inst[i]!.cell, c = cell !== 0xffffff ? d.cells[cell] : undefined; let n = 1;
    while (n < (c ? RUN : RUN_LOOSE) && d.inst[i + n]?.cell === cell) n++;
    out.push(...(c ? c.sphere : [0, 0, 0, 0]), c ? c.err : -1, first + i, n, 0); i += n;
  }
  return Float32Array.from(out);
}

const REC = 16, HEAD = 4;
/** the bytes of a page slot's cluster boxes (128 clusters, 2 vec4 each) */
const BOX = 128 * 32;
/** the depth at w metres: DEPTH_OF[0] + DEPTH_OF[1] / w (units/vis.ts, the camera's near and far) */
const DEPTH_OF = depthOf();
/** pixels a metre at 1 m, 1080 lines high with the frame's field of view (frame/uniforms.ts floorOf) */
const PX1080 = 1080 / (2 * Math.tan(Math.PI / 6));
/** the widest voxel (pixels) drawn as one triangle, and as one square of the compute raster (mesh.shade.ts fewPixels: under
 *  three pixels a voxel is a plain square) */
const FEW_TRIANGLE = 1.5, FEW_SPLAT = 3;   // (a shadow cascade draws every voxel as one triangle: it is a few texels wide)
/** the occlusion culling's 'auto': the share of the camera's clusters that must wait for the test to pay (measured,
 *  PROGRESS.md, the stage of the bricks), what a cluster counts that the test of single triangles alone hides (the stage "rocks, textures"),
 *  the frames of a trial, and the frames from one trial to the next */
const PAYS = 0.04, HIDDEN = 0.25, TRIAL = 12, TRIAL_EVERY = 120;
/** the bytes of `found count` a frame starts from zero (the rest, the factor of the error bound, stays) and all of them (clusters.shade.ts nfound) */
const COUNTS = 40, COUNTS_ALL = (16 + 2 * 128 + 2) * 4;
/** the check of the lists' room (judge, pick and the second cut) is left out while its answer is known: a view that moved by at
 *  most CALM_STEP metres and CALM_TURN (of a unit vector) a frame, with the same pages, for CALM frames, and a read-back out of
 *  those frames that shows under half of the room in use and no raised bound. Any other frame runs it. */
const CALM = 10, CALM_STEP = 0.15, CALM_TURN = 0.01;
/** the kinds of bind group a draw has: its colour, its depth before the colour, and its voxels, bricks and few-voxel clusters */
enum DrawKind { colour, depth, voxel, brick, few }
const DRAW_KINDS = 5, VIEWS = 4;
/** B3b: the cut's modes (`geo=`): auto (mesh clusters near, voxels far), mesh (no voxel drawn), voxel (the finest voxel
 *  level at any distance) */
export const GEO_MODES = { auto: 0, mesh: 1, voxel: 2 } as const;
export type GeoMode = keyof typeof GEO_MODES;

export type GeoAsset = GeoAssetRec;
export type GeoIndex = GeoIndexDoc;
export const geoAssets = geoAssetList;

/** a page's unit id */
export const pageId = (asset: string, k: number): string => `page:${asset}:${k}`;

export interface PageRun { readonly g: number; readonly range: PageRange }

/** a clustered model; `asm` (engine-geo/2): its assembly's scene model part (the library parts that name none take its material), its
 *  first part instance in the part-instance buffer and their count */
interface ModelOf { readonly mi: number; readonly asset: number; readonly parts: readonly number[]; readonly drawBase: number; readonly asm: { readonly part: number; readonly first: number; readonly count: number } | null }

/** the clusters that the lists hold on a desktop in a scene whose small plants stay with the distance (`keep`), a quarter more than in another: the plants past their old end come on
 *  top of a view that fills 98 % of the lists, and without the room every tree would get coarser */
export const KEPT_CLUSTERS = 5 * 2 ** 16;

export class ClusterRaster {
  readonly assets: GeoAsset[];
  /** global page index of page 0 of each asset */
  readonly base: number[] = [];
  readonly G: number;
  readonly pool: PagePool;
  /** per global page: its slot (or -1), its dependencies (global), its clusters' parts */
  readonly slot: Int32Array;
  readonly deps: number[][] = [];
  readonly kept: ({ readonly rec: Uint32Array; readonly box: Float32Array } | null)[];
  readonly usable: Uint32Array;
  readonly models: ModelOf[] = [];
  /** the cluster draws: model, its asset part index, catalog material */
  readonly draws: { mi: number; ap: number; mat: number; alpha: boolean; double: boolean; look: boolean; /** its asset has texture tiles (units/tiles.ts) */ tiles: boolean }[] = [];
  /** stats: `inst` (the camera's cut, engine-geo/2): (plant, part instance) pairs, instances tested, instances past the
   *  cell test (their part's clusters go through the cut), aggregate clusters drawn */
  readonly stats = { pages: 0, clusters: [0, 0, 0], frames: 0, plants0: 0, voxelClusters: 0, bound: 0, debug: [] as number[], /** the camera's list entries asked for, and how many it holds */ listed: [0, 0], /** the camera's cluster triangles and voxel bricks, and the frame of this class's count that drew them */ drawn: [0, 0], drawnFrame: -1, inst: [0, 0, 0, 0], /** occlusion: the camera's clusters that waited for phase 2, those of them that were drawn, and the triangle clusters of which `trim` left no triangle in phase 1 because the rest waited */ occluded: [0, 0, 0], /** per view (the camera, the cascades) when the cut asks for more clusters than its lists hold: the factor of the error bound that fits (1: all fits), the cuts done again for it since the start, the clusters asked for at the last of them, and the clusters (or list entries, when more) that the lists did not hold and the picture lacks */ rise: [1, 1, 1], /** the frame (stats.frames) whose read-back last changed a factor */ riseFrame: 0, redone: [0, 0, 0], overAsked: [0, 0, 0], dropped: [0, 0, 0] };
  /** part instances on the GPU (all assembly models) */
  readonly instances: number = 0;
  #pipes!: Kernels & Draws;
  #live = false;
  readonly ready: Promise<void>;
  #sel: StructData;
  #pv: StructData;
  #stride: number;
  #partBuf: Buf;
  #selBuf: Buf[];
  #sets: { work: Buf; disp: Buf; found: Buf; nfound: Buf; runs: Buf; dcount: Buf; dstart: Buf; dargs: Buf; list: Buf; bg?: Record<string, Binding> }[];
  #late: { dcount: Buf; dstart: Buf; dargs: Buf; bg?: Record<string, Binding> } | null = null;
  #pinst: Buf; #cinst: Buf; #lpart: Buf;
  /** per asset: its first entry in lpart (one entry an asset part) */
  #lbase: number[] = []; #lparts = 0;
  #cmodel: Buf; #cbox: Buf; #ctable: Buf; #ctableN = 0; #usableBuf: Buf; #want: Buf; #wantBack: Buf[]; #wantBusy = [false, false]; #wantAt = 0; #wantPending = -1;
  #tableDirty = true;
  /** which pages to hold when the cut wants more than the pool's slots (resources/slots.ts) */
  readonly plan: SlotPlan;
  /** clusters in the table (of usable pages, all clustered models) */
  tableSize = 0;
  /** library-part clusters in their table (of usable pages) */
  libSize = 0;
  /** the compute raster of the camera's voxels and bricks of a pixel (stage vis); null: the hardware draws them */
  readonly vis: VisRaster | null = null;
  /** the depth pyramid of the occlusion culling (stage vis); null: off, one phase draws every cluster in view */
  readonly pyramid: DepthPyramid | null = null;
  /** the occlusion culling: on, off, or on while it pays ('auto'). The picture is the same: the test costs its passes, and a
   *  view whose clusters hardly hide each other (a crown is a sieve) does not earn them back */
  occlusion: boolean | 'auto' = 'auto';
  /** the draws go through a render bundle; false: into the pass each frame (a browser that refuses the bundles) */
  bundled = true;
  /** false: nothing is cut and nothing is drawn (frame/refused.ts) */
  shown = true;
  /** 'auto': the share of the camera's clusters that last waited is worth the passes; the frame the trial ends */
  #pays = true; #trialEnd = 0; #wantTwo = false;
  #ask(): boolean {
    if (this.occlusion !== 'auto') return this.occlusion;
    const n = this.stats.frames;
    if (!this.#pays && n >= this.#trialEnd + TRIAL_EVERY) this.#trialEnd = n + TRIAL;
    return this.#pays || n < this.#trialEnd;
  }
  /** this frame's cut left clusters for the second phase (its passes must run) */
  #two = false;
  /** the pipelines could not be made (the message) */
  failed: string | null = null;
  #bound = -1;
  #stale = true;
  /** the part instances of all assembly models (packInstances; ModelOf.asm says which are a model's), for the passes that stand them up themselves (units/gi.ts) */
  readonly partInst: { readonly data: Float32Array; readonly buf: Buf };
  readonly #tris: Buf; readonly #trims: boolean;
  /** the camera's triangles one by one (trim), where the tier has the room for it */
  trim = true;
  get #trim(): boolean { return this.trim && this.#trims; }
  /** the camera's cut: per global page the largest projected error that wants it (read back) */
  readonly wanted: Float32Array;
  /** per view set (the camera, the two shadow cascades): the clusters `found` holds and the clusters and bricks `list` holds */
  readonly #cap: readonly number[]; readonly #lcap: readonly number[];

  constructor(readonly eg: EngineGpu<'texprep'>, packs: { clusters: RasterPack; mesh: RasterPack; vis?: RasterPack; hzb?: RasterPack }, index: GeoIndex, readonly man: Tables, readonly mesh: MeshRaster, clustered: ReadonlyMap<number, number>,
    readonly o: { /** the colour targets of the camera's passes (units/post.ts) */ formats: readonly Format[]; samples: number; slots: number; capacity?: number; canGrow?: (bytes: number) => boolean; mode?: GeoMode; /** the texels of a shadow cascade, a side */ sun: number; /** make the visibility buffer large enough for a cascade's voxels, whatever the picture's size */ room?: boolean; /** whether the camera's triangles are tested one by one (4.7 MB) */ trim?: boolean; assemblies?: ReadonlyMap<string, AssemblyData>; /** the texture tiles of the scanned rocks */ tiles?: TileSet | null; /** the rocks are drawn with the scene's weather (`weather`, below) */ aged?: boolean }) {
    if (!GEO_FORMATS.includes(index.format)) throw new Error(`cluster index format ${index.format}, the engine reads ${GEO_FORMATS.join(" or ")}`);
    this.assets = geoAssets(index);
    let g = 0; for (const a of this.assets) { this.base.push(g); g += a.pages.length; }
    this.G = g; this.slot = new Int32Array(g).fill(-1); this.kept = new Array(g).fill(null); this.usable = new Uint32Array(Math.max(g, 1)); this.#slotWords = new Uint32Array(Math.max(g, 1)); this.wanted = new Float32Array(g);
    this.assets.forEach((a, ai) => a.pages.forEach((p) => this.deps.push(p.deps.map((d) => this.base[ai]! + d))));
    // the clustered models (scene model -> asset) and their draws (one per asset part of the model)
    const packed: Float32Array[] = [], runs: Float32Array[] = []; let nInst = 0;
    for (const [mi, ai] of clustered) {
      if (!this.assets[ai]) continue;
      const A = this.assets[ai]!, name = man.models[mi]!.name, parts: number[] = [], drawBase = this.draws.length, mp = man.models[mi]!.parts;
      A.parts.forEach((p, k) => { if (p.model === name) parts.push(k); });
      // engine-geo/2: the model's assembly (its part instances; materialPart: the material its library parts draw with)
      const rec = A.assembly?.models.find((x) => x.model === name), data = rec ? o.assemblies?.get(assemblyKey(A.id, name)) : undefined;
      const asm = rec && data && data.inst.length ? { part: Math.min(rec.part, mp.length - 1), first: nInst, count: data.inst.length } : null;
      if (asm && data) { const d = byCell(data); packed.push(packInstances(d)); runs.push(packRuns(d, nInst)); nInst += d.inst.length; }
      // a part index is the draw's offset: every asset part of the asset gets a draw slot (parts of other models stay empty)
      // the material is the scene model's (the index's `mat` counts the store catalog's materials, not the scene's)
      A.parts.forEach((p, k) => { const lib = !!p.lib && !!asm, sp = mp[materialPart(p, asm, mp.length)]!, mat = p.model === name || lib ? sp.mat : -1, m = man.materials[Math.max(mat, 0)]!; this.draws.push({ mi, ap: k, mat, alpha: !!m.alpha, double: !!m.double || !!p.sheets, look: !!m.look && !m.alpha, tiles: !m.alpha && !!o.tiles?.valuesOf(A.id) }); });
      this.models.push({ mi, asset: ai, parts, drawBase, asm });
    }
    this.instances = nInst; this.#has = new Uint8Array(Math.max(this.draws.length, 1));
    // the roots: the pages without dependencies of the clustered models' assets (the manager's first units)
    this.plan = new SlotPlan({ deps: this.deps, slots: o.slots, roots: [...new Set(this.models.map((M) => M.asset))].flatMap((ai) => this.assets[ai]!.pages.flatMap((p, k) => (p.deps.length ? [] : [this.base[ai]! + k]))) });
    const ND = Math.max(this.draws.length, 1), NC = Math.max(this.models.length, 1);
    this.#taken = new Means(eg, 'clusters', Math.max(man.materials.length, 1));
    const cap0 = o.capacity ?? 1 << 18; this.#cap = [cap0, cap0 >> 1, cap0 >> 1]; this.#lcap = [cap0 * 8 - 8192, cap0 * 2, cap0 * 2];   // (32 KB less: the room of the wind records in cmodel)
    const pageHost = { ledger: eg.ledger, buffer: eg.buffer.bind(eg), range: eg.range.bind(eg), free: eg.free.bind(eg), ...(o.canGrow ? { canGrow: o.canGrow } : {}) };
    this.pool = new PagePool(pageHost, 'pages', o.slots * PAGE, BUF.STORAGE | BUF.COPY_DST, 'geometry', 4, { maxChunks: 1, sub: 0 });
    const cut = new Shader(eg.raster, packs.clusters, 'clusters'), out = mesh.cullOut, look = out.look;
    this.#pv = new StructData(out.partLayout, ND, (this.#stride = Math.ceil(out.partLayout.size / 256) * 256));
    this.draws.forEach((d, i) => {
      const M = this.models.find((x) => x.mi === d.mi)!, A = this.assets[M.asset]!, P = A.parts[d.ap]!;
      const pi = materialPart(P, M.asm, man.models[d.mi]!.parts.length), look = man.materials[Math.max(d.mat, 0)]!.look;
      mesh.partValues(this.#pv, i, { mi: d.mi, pi, mat: Math.max(d.mat, 0), k: 0, b: mesh.modelFirst[d.mi]! });
      this.#pv.put('qmin', [A.lo[0]!, A.lo[1]!, A.lo[2]!, 0], i);
      const qs = new Float32Array(this.#pv.bytes, (i * this.#stride + out.partLayout.fields.find((f) => f.name === 'qstep')!.offset), 4);
      this.#pv.put('qstep', [A.step, A.step, A.step, qs[3]!], i);
      if (P.cut) new Float32Array(this.#pv.bytes, i * this.#stride + out.partLayout.fields.find((f) => f.name === 'dt')!.offset, 4)[3] = P.cut;
      this.#pv.put('uvo', P.uvo, i); this.#pv.put('lod', [...(look?.mean ?? [0.7, 0.8]), ...(look?.leaf ?? [look ? 0.04 : 0, 1])], i); this.#pv.put('clo', [...(look?.wood ?? [0, 0]), look?.wood && !look.leaf ? 1 : 0, 0], i); this.#pv.put('info', [3 * ND + i, 2 * ND + i, ND + i, i], i);
      const rock = d.tiles ? o.tiles!.valuesOf(A.id)! : null; if (rock) { this.#pv.put('csz', rock.csz, i); this.#pv.put('look', rock.look, i); this.#pv.put('axis', rock.axis, i); this.#pv.put('mix0', rock.mean, i); this.#pv.put('mix1', rock.even, i); } else this.#pv.put('csz', [0, 0, 0, 0], i);
    });
    this.#partBuf = eg.buffer(this.#stride * ND, BUF.UNIFORM | BUF.COPY_DST, 'culling', 'clusters', 'cluster parts'); eg.work.write(this.#partBuf, 0, this.#pv.bytes);
    // the part values one after another, for the compute passes (info.y there: 1 for a two-sided part)
    const tight = new StructData(out.partLayout, ND), pn = out.partLayout.size;
    for (let i = 0; i < ND; i++) { new Uint8Array(tight.bytes).set(new Uint8Array(this.#pv.bytes, i * this.#stride, pn), i * pn); tight.put('info', [0, this.draws[i]?.double || this.draws[i]?.alpha ? 1 : 0, 0, 0], i); }
    this.#tight = tight.bytes; if (packs.vis) this.vis = new VisRaster(eg, packs.vis, look, tight.bytes, this.draws.length, this.#cap[0]!, o);
    if (packs.hzb) this.pyramid = new DepthPyramid(eg, packs.hzb, o.samples, o.formats.length > 1);
    this.#sel = cut.values('sel');
    // the camera's, the two cascades', and the camera's second phase
    this.#selBuf = [0, 1, 2, 3].map((s) => eg.buffer(this.#sel.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'culling', 'clusters', 'cut ' + s));
    this.#sets = [0, 1, 2].map((s) => ({
      work: eg.buffer((80 + 2 * NC) * 4, BUF.STORAGE | BUF.COPY_DST | BUF.COPY_SRC, 'culling', 'clusters', 'cut work ' + s),
      disp: eg.buffer(84, BUF.STORAGE | BUF.INDIRECT | BUF.COPY_SRC, 'culling', 'clusters', 'cut dispatch ' + s),
      found: eg.buffer(this.#cap[s]! * 16 * (s === 0 && packs.hzb ? 2 : 1), BUF.STORAGE, 'culling', 'clusters', 'found ' + s),
      runs: eg.buffer(8 + 8 * (nInst ? this.#cap[s]! >> 1 : 1), BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'instance runs ' + s),
      nfound: eg.buffer(COUNTS_ALL, BUF.STORAGE | BUF.COPY_DST | BUF.COPY_SRC, 'culling', 'clusters', 'found count ' + s),
      dcount: eg.buffer(ND * 16, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'draw counts ' + s),
      dstart: eg.buffer(ND * 16, BUF.STORAGE, 'culling', 'clusters', 'draw starts ' + s),
      dargs: eg.buffer(ND * 64, BUF.STORAGE | BUF.INDIRECT | BUF.COPY_SRC, 'culling', 'clusters', 'draw args ' + s),
      list: eg.buffer(this.#lcap[s]! * 4, BUF.STORAGE, 'culling', 'clusters', 'cluster list ' + s) }));
    // the camera's second phase: its own draw records; it goes on in the first's found, list, work and dispatch
    if (packs.hzb) this.#late = { dcount: eg.buffer(ND * 16, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'late draw counts'), dstart: eg.buffer(ND * 16, BUF.STORAGE, 'culling', 'clusters', 'late draw starts'), dargs: eg.buffer(ND * 64, BUF.STORAGE | BUF.INDIRECT, 'culling', 'clusters', 'late draw args') };
    // the triangles of the camera's clusters one by one (trim): room for the clusters of half of found
    const trim = !!o.trim && !!this.vis;
    this.#tris = eg.buffer(trim ? (this.#cap[0]! >> 1) * 36 : 36, BUF.STORAGE, 'culling', 'clusters', 'triangle masks'); this.#trims = trim;
    // engine-geo/2: the part instances (fixed while the scene is open), per clustered model its instances and the first
    // entry of its asset's parts in lpart, and the library parts' cluster table (rebuilt with ctable)
    // (after the instances, each model's runs: runAt)
    const pdata = new Float32Array(Math.max(nInst, 1) * 16 + runs.reduce((s, r) => s + r.length, 0)), runAt: [number, number][] = []; { let at = 0; for (const f of packed) { pdata.set(f, at); at += f.length; } for (const r of runs) { runAt.push([at / 4, r.length / 8]); pdata.set(r, at); at += r.length; } }
    this.#pinst = eg.buffer(pdata.byteLength, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'part instances'); eg.work.write(this.#pinst, 0, pdata); this.partInst = { data: pdata, buf: this.#pinst };
    let lb = 0; for (const a of this.assets) { this.#lbase.push(lb); lb += a.parts.length; }
    this.#lparts = lb;
    const ci = new Uint32Array(NC * 4); { let k = 0; this.models.forEach((M, j) => { if (M.asm) ci.set([...runAt[k++]!, this.#lbase[M.asset]!, 0], j * 4); }); }
    this.#cinst = eg.buffer(NC * 16, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'model instances'); eg.work.write(this.#cinst, 0, ci);
    this.#lpart = eg.buffer(Math.max(lb, 1) * 8, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'library parts');
   
    this.#cmodel = eg.buffer((NC + ND) * 16, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'clustered models');
    { // after the models, the wind of each draw's part
      const w = new Float32Array(ND * 4), of = (n: string, i: number) => new Float32Array(this.#pv.bytes, i * this.#stride + out.partLayout.fields.find((f) => f.name === n)!.offset, 4);
      this.draws.forEach((_, i) => { const sh = of('shape', i); if (sh[2]! > 0.5) w.set([sh[0]! * (sh[2]! > 1.5 ? -1 : 1), sh[1]!, of('mat', i)[2]!, of('qstep', i)[3]!], i * 4); });
      eg.work.write(this.#cmodel, NC * 16, w);
    }
    this.#cbox = eg.buffer(o.slots * BOX, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'cluster boxes');
    if (this.draws.length > 4095) throw new Error(`${this.draws.length} cluster draws, the cut reads at most 4095`);
    this.#ctableN = mesh.o.pools?.clusterTable ?? 4096; this.#ctable = eg.buffer(this.#ctableN * 4, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'cluster table');
    this.#usableBuf = eg.buffer(Math.max(g, 1) * 4, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'usable pages');
    this.#want = eg.buffer(Math.max(g, 1) * 4, BUF.STORAGE | BUF.COPY_DST | BUF.COPY_SRC, 'culling', 'clusters', 'wanted pages');
    this.#wantBack = [0, 1].map((k) => eg.buffer(Math.max(g, 1) * 4 + 16 * 4 + 96 + 72 + 4, BUF.COPY_DST | BUF.MAP_READ, 'readback', 'clusters', 'wanted back ' + k));
    const S = o.samples, all = o.formats.map((format) => ({ format })), none = o.formats.map((format) => ({ format, writeMask: 0 })), cc = (e: string) => cut.kernel(e);
    const solid = (cull: 'none' | 'back', vertex: string, fragment: string, more: Partial<DrawDesc> = {}) => look.draw({ vertex, fragment, targets: all, cull, front: 'ccw', depth: 'less', samples: S, ...more });
    // a cut-out part gives its opacity as a sample mask of the triangle's own (its depth first, then its colour), an opaque one draws with fs
    const main = (cull: 'none' | 'back', fs: 'fsCut' | 'fsCluster' | 'fsClusterLook' | 'fsCutDepth' | 'fsCutLit') => solid(cull, 'vsCluster', fs, fs === 'fsCutDepth' ? { targets: none } : fs === 'fsCutLit' ? { depth: 'equal' } : {});
    const rockOf = (cull: 'none' | 'back') => o.tiles ? solid(cull, this.#rockVs, this.#rockFs) : null;
    // Weathered rock is dear to shade, and the rocks are drawn piece by piece, not from near to far. So their depth goes first. It lies a hair farther away than the
    // colour that follows, which passes and writes the depth it always wrote: no difference between two pipelines can leave a hole
    const rockDepthOf = (cull: 'none' | 'back') => o.tiles && o.aged ? solid(cull, 'vsRock', 'fsRockDepth', { targets: none, bias: [4, 1] }) : null;
    const shadowOf = (vertex: string, fragment?: string) => look.draw({ vertex, ...(fragment ? { fragment } : {}), targets: [], cull: 'none', depth: 'less', bias: [2, 2.5] });
    // B3b part 2: the voxel draws (vsVoxel, one instance a brick; fsVoxel keeps the fragments whose ray meets the voxel's
    // cube; its coverage and random number give the sample mask)
    const voxelOf = (vertex: string) => look.draw({ vertex, fragment: 'fsVoxel', targets: all, cull: 'none', depth: 'less', samples: S });
    // (the browser starts them in this order)
    const P: Kernels & Draws = { prep: cc('prep'), choose: cc('choose'), sort: cc('sort'), scatter: cc('scatter'), opaque: main('back', 'fsCluster'), double: main('none', 'fsCluster'), leaf: main('none', S > 1 ? 'fsCutLit' : 'fsCut'), shadow: shadowOf('vsCluster', 'fsClusterShadow'),
      voxel: voxelOf('vsVoxel'), voxelShadow: shadowOf('vsVoxelSun'), brick: voxelOf('vsBrick'), brickShadow: shadowOf('vsBrickSun'), chooseInst: cc('chooseInst'), few: voxelOf('vsVoxelFew'), fewShadow: shadowOf('vsVoxelFewSun'), chooseLate: cc('chooseLate'), mean: cc('mean'), judge: cc('judge'), pick: cc('pick'),
      openRuns: cc('openRuns'), runArgs: cc('runArgs'), sums: cc('sums'), look: main('back', 'fsClusterLook'), lookDouble: main('none', 'fsClusterLook'), trimArgs: cc('trimArgs'), trim: cc('trim'), trimList: cc('trimList'), leafDepth: main('none', 'fsCutDepth'),
      rock: rockOf('back'), rockDouble: rockOf('none'), rockDepth: rockDepthOf('back'), rockDepthDouble: rockDepthOf('none') };
    this.ready = allMade(...Object.values(P).filter((x) => x !== null)).then(() => {
      this.#pipes = P; this.#live = true;
    }).then(() => this.vis?.ready).then(() => this.pyramid?.ready).then(() => { this.#stale = true; });
    this.ready.catch((e: unknown) => { this.failed = String((e as Error)?.message ?? e); });
  }

  /** a page's bytes (checked: page-codec.ts openPage) into a slot of the pool (the run's handle); a refusal of the pool is PoolFull (the manager evicts) */
  putPage(g: number, bytes: Uint8Array, owner: string): PageRun {
    const ai = this.#assetOf(g), A = this.assets[ai]!;
    const range = this.pool.alloc(bytes.length, owner);
    // B3b part 2: every cluster goes to the table with its part (triangle, card and voxel clusters alike: one cut rule)
    const w = new Uint32Array(bytes.slice().buffer), n = w[1]!, box = clusterBoxes(w, A.lo, A.step);
    // the asset's own factor of the bound: its errors, own and parent's, count that much less
    if (A.tau) { const f = new Float32Array(w.buffer); for (let c = 0; c < n; c++) for (const k of [4, 9]) f[HEAD + c * REC + k]! /= A.tau; }
    for (let c = 0; c < n; c++) { const r = HEAD + c * REC; if ((w[r + 13]! >>> 24) & 1) this.stats.voxelClusters++; }
    this.eg.work.write(range.buffer, range.at, w);
    this.eg.work.write(this.#cbox, range.at / PAGE * BOX, box);
    this.slot[g] = range.at / PAGE; this.kept[g] = { rec: w.slice(HEAD, HEAD + n * REC), box }; this.stats.pages++; this.moves++; this.#tableDirty = true;
    return { g, range };
  }
  dropPage(r: PageRun): void {
    if ((this.slot[r.g] ?? -1) < 0) return;
    this.slot[r.g] = -1; this.kept[r.g] = null; this.pool.free(r.range); this.stats.pages--; this.moves++; this.#tableDirty = true;
  }
  /** the part values of the draws (lib-plant.shade.ts Part), one after another */
  #tight: ArrayBuffer; #partValues: Buf | null = null;
  get partValues(): Buf {
    if (this.vis) return this.vis.parts;
    if (!this.#partValues) { this.#partValues = this.eg.buffer(this.#tight.byteLength, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'part values'); this.eg.work.write(this.#partValues, 0, this.#tight); }
    return this.#partValues;
  }
  /** which pages are usable, now (else `select` finds out) */
  settle(): void { if (this.#live && this.#tableDirty) this.#table(); }
  /** for the light that follows the sun (units/gi-work.ts): the boxes of the clusters, 128 a page slot, and per page its slot + 1 when it is usable, or 0 */
  get boxes(): Buf { return this.#cbox; }
  get slotOf(): Buf { return this.#usableBuf; }
  /** how often a page came or went; how often the table of the usable pages was made, and how often a page had left its slot then */
  moves = 0; left = 0; get made(): number { return this.#tables; }
  /** `usable` and the table hold the pages that are here. Not so while the pipelines are made and pages come already */
  get settled(): boolean { return !this.#tableDirty; }
  #assetOf(g: number): number { let ai = 0; while (ai + 1 < this.base.length && this.base[ai + 1]! <= g) ai++; return ai; }
  /** whether a page is wanted now: all its dependencies usable */
  canWant(g: number): boolean { return this.deps[g]!.every((d) => this.usable[d] === 1); }

  readonly #slotWords: Uint32Array;
  /** per draw: 1 when a usable page has triangle or card clusters of its part, 2 when one has voxel clusters */
  readonly #has: Uint8Array;
  /** by asset: its part of the table, and the slots of the usable pages it was made from */
  readonly #pieces: { sum: Int32Array; kinds: ReadonlyMap<number, number>; models: Map<number, Piece>; libs: Map<number, Piece> }[] = [];
  /** usable pages and the table of their clusters per clustered model */
  #table(): void {
    const G = this.G, u = this.usable;
    // dependencies point to coarser pages; resolve in a fixed point (the chains are short)
    for (let g = 0; g < G; g++) u[g] = this.slot[g]! >= 0 ? 1 : 0;
    for (let changed = true; changed;) { changed = false; for (let g = 0; g < G; g++) if (u[g] && this.deps[g]!.some((d) => !u[d])) { u[g] = 0; changed = true; } }
    // the pieces of an asset stay while its usable pages and their slots do: a page that comes in costs its own asset, not the scene
    this.assets.forEach((A, ai) => {
      const b = this.base[ai]!, n = A.pages.length, was = this.#pieces[ai], sum = new Int32Array(n); let same = !!was, gone = false;
      for (let k = 0; k < n; k++) { sum[k] = u[b + k] && this.kept[b + k] ? this.slot[b + k]! + 1 : 0; if (was && was.sum[k] !== sum[k]) { same = false; if (was.sum[k]) gone = true; } }
      if (same) return; this.#slotWords.set(sum, b); if (gone) this.left++;
      const pages: TablePage[] = []; for (let k = 0; k < n; k++) if (sum[k]) { const pg = this.kept[b + k]!; pages.push({ slot: this.slot[b + k]!, rec: pg.rec, box: pg.box }); }
      const scan = scanPages(pages), child = (page: number) => ({ g: b + page, usable: u[b + page] === 1 }), models = new Map<number, Piece>(), libs = new Map<number, Piece>();
      this.models.forEach((M, j) => { if (M.asset !== ai) return; const want = new Set(M.parts); models.set(j, pieceOf(scan, (p) => want.has(p), child)); });
      // engine-geo/2: the library parts' clusters, per asset part (lpart), for the assets of assembly models
      if (this.models.some((M) => M.asm && M.asset === ai)) A.parts.forEach((P, k) => { if (P.lib) libs.set(k, pieceOf(scan, (p) => p === k, child)); });
      this.#pieces[ai] = { sum, kinds: scan.kinds, models, libs };
    });
    const cm = new Uint32Array(Math.max(this.models.length, 1) * 4), lp = new Uint32Array(Math.max(this.#lparts, 1) * 2); this.tableSize = this.libSize = 0;
    let words = 0; const laid: [number, Piece][] = [], lay = (p: Piece): number => { const at = words; laid.push([at, p]); words += p.words.length; return at; };
    this.models.forEach((M, j) => { const p = this.#pieces[M.asset]!.models.get(j)!; this.tableSize += p.clusters; cm.set([this.mesh.modelFirst[M.mi]!, lay(p), p.blocks, M.drawBase | (this.base[M.asset]! << 12)], j * 4); });
    for (const ai of new Set(this.models.filter((M) => M.asm).map((M) => M.asset))) for (const [k, p] of this.#pieces[ai]!.libs) { lp.set([lay(p), p.blocks], (this.#lbase[ai]! + k) * 2); this.libSize += p.clusters; }
    const table = new Uint32Array(words); for (const [at, p] of laid) putBlocks(table, at, p);
    // what each draw can have: an indirect draw of nothing still costs the CPU and the GPU's front end
    const had = this.#has.slice(); this.#has.fill(0);
    for (const M of this.models) for (const [part, kind] of this.#pieces[M.asset]!.kinds) this.#has[M.drawBase + part]! |= kind;
    if (had.some((x, i) => x !== this.#has[i])) this.#bundles.clear();
    this.eg.work.write(this.#lpart, 0, lp);
    if (table.length > this.#ctableN) { this.eg.free(this.#ctable); this.#ctableN = Math.max(table.length + (table.length >> 1), this.#ctableN * 2); this.#ctable = this.eg.buffer(this.#ctableN * 4, BUF.STORAGE | BUF.COPY_DST, 'culling', 'clusters', 'cluster table'); this.#stale = true; }
    if (table.length) this.eg.work.write(this.#ctable, 0, table);
    this.eg.work.write(this.#cmodel, 0, cm); this.eg.work.write(this.#usableBuf, 0, this.#slotWords);
    this.#tableDirty = false; this.#tables++;
  }

  /** what the kernels are bound with, and the things a draw can read (`#things`). A draw is bound when it is first recorded: most parts of a
   *  scene have no cluster here. So a buffer that is made again costs the draws that show, not the scene's */
  #bind(): void {
    const out = this.mesh.cullOut, sh = this.mesh.o.shared, pool = this.pool.chunks[0]?.buf;
    if (!pool) return;
    // only pictures landed since the last time: the draws of their materials alone are bound again
    const was = this.#texVersion, few = !this.#stale && this.#bound === this.mesh.version && this.#aged === (this.weather?.version ?? -1);
    this.#texVersion = this.mesh.texVersion; let bound = 0, landed = false;
    for (const d of this.draws) { if (this.mesh.tex.has(d.mat)) bound++; if ((this.mesh.texAt.get(d.mat) ?? 0) > was) landed = true; }
    this.stats.bound = bound;
    if (few && !landed) return;
    this.#bundles.clear(); if (few) return;
    const kinds = VIEWS * DRAW_KINDS * this.draws.length; if (this.#madeWith.length !== kinds) { this.#madeWith = new Int32Array(kinds); this.#drawBinds.length = kinds; }
    this.#madeWith.fill(-1); this.#drawBinds.fill(null);
    const views = this.#late ? [0, 1, 2, 3] : [0, 1, 2], hzb = this.pyramid?.view ?? sh.hzb, rocks = this.o.tiles;
    views.forEach((at) => {
      const s = at === 3 ? 0 : at, st = at === 3 ? { ...this.#sets[0]!, ...this.#late! } : this.#sets[s]!, into = at === 3 ? this.#late! : this.#sets[s]!;
      const r: Record<string, Resource> = { sel: { buffer: this.#selBuf[at]! }, hzb, insts: { buffer: out.insts }, counts: { buffer: out.sets[s]!.counts }, visible: { buffer: out.sets[s]!.visible }, batchBase: { buffer: out.batchBase },
        cmodel: { buffer: this.#cmodel }, cbox: { buffer: this.#cbox }, ctable: { buffer: this.#ctable }, usable: { buffer: this.#usableBuf }, pages: { buffer: pool }, work: { buffer: st.work }, disp: { buffer: st.disp }, found: { buffer: st.found }, nfound: { buffer: st.nfound },
        dcount: { buffer: st.dcount }, dstart: { buffer: st.dstart }, dargs: { buffer: st.dargs }, list: { buffer: st.list }, want: { buffer: this.#want },
        runs: { buffer: st.runs }, runsOut: { buffer: st.runs }, pinst: { buffer: this.#pinst }, cinst: { buffer: this.#cinst }, lpart: { buffer: this.#lpart }, tris: { buffer: this.#tris }, ...(this.vis ? { parts: { buffer: this.vis.parts } } : {}) };
      const P = this.#pipes; into.bg = at === 3 ? { chooseLate: P.chooseLate.bind(r), sums: P.sums.bind(r), sort: P.sort.bind(r), scatter: P.scatter.bind(r) } : { prep: P.prep.bind(r), choose: P.choose.bind(r), chooseInst: P.chooseInst.bind(r), openRuns: P.openRuns.bind(r), runArgs: P.runArgs.bind(r), judge: P.judge.bind(r), pick: P.pick.bind(r), sums: P.sums.bind(r), sort: P.sort.bind(r), scatter: P.scatter.bind(r) };
      if (!s && this.#trims) for (const e of ['trimArgs', 'trim', 'trimList'] as const) into.bg![e] = P[e].bind(r);
      this.#things[at] = { ...(this.o.aged && this.weather ? this.weather.views : {}), ...r, frame: { buffer: out.frame[s]! }, clist: { buffer: st.list }, cfound: { buffer: st.found }, cstart: { buffer: st.dstart }, ctris: { buffer: this.#tris }, cards: { buffer: this.mesh.cards },
        smp: sh.smp, smpTile: sh.smpTile, shadowMap: sh.shadow, shadowSmp: sh.shadowSmp, coverTex: sh.cover, ...sh.gi, ...(rocks ? { rockA: viewOf(rocks.a, { dimension: '2d-array' }), rockB: viewOf(rocks.b, { dimension: '2d-array' }), rockTable: { buffer: rocks.table } } : {}) };
    });
    const s0 = this.#sets[0]!;
    this.vis?.bind([s0, this.#late && { ...s0, ...this.#late }].map((x) => x && ({ frame: out.frame[0]!, insts: out.insts, pinst: this.#pinst, pages: pool, found: x.found, list: x.list, work: x.work, dstart: x.dstart, dargs: x.dargs, disp: x.disp, cbox: this.#cbox, hzb })), { smpTile: sh.smpTile, shadowMap: sh.shadow, shadowSmp: sh.shadowSmp, coverTex: sh.cover, ...sh.gi },
      [1, 2].map((s) => { const x = this.#sets[s]!; return { frame: out.frame[s]!, insts: out.insts, pinst: this.#pinst, pages: pool, found: x.found, list: x.list, work: x.work, dstart: x.dstart, dargs: x.dargs, disp: x.disp }; }));
    this.#bound = this.mesh.version; this.#aged = this.weather?.version ?? -1; this.#stale = false;
  }
  /** by view set (3: the camera's second phase): the things its kernels and draws read, by name. A draw puts its own part and pictures in */
  readonly #things: Record<string, Resource>[] = [];
  /** the bind groups of the draws, by view set, kind and draw, each with the version of the pictures it was made with (-1: not made since the last `#bind`) */
  readonly #drawBinds: (Binding | null)[] = []; #madeWith = new Int32Array(0);
  #bindingOf(kind: DrawKind, at: number, i: number): Binding | null {
    const k = (at * DRAW_KINDS + kind) * this.draws.length + i, pictures = kind <= DrawKind.depth ? this.mesh.texAt.get(this.draws[i]!.mat) ?? 0 : 0;
    if (this.#madeWith[k] !== pictures) { this.#drawBinds[k] = this.#bindDraw(kind, at, i); this.#madeWith[k] = pictures; }
    return this.#drawBinds[k]!;
  }
  /** null: it cannot be drawn yet */
  #bindDraw(kind: DrawKind, at: number, i: number): Binding | null {
    const d = this.draws[i]!, P = this.#pipes, r = this.#things[at]!, shadow = at === 1 || at === 2, t = this.mesh.tex.get(d.mat); if (d.mat < 0) return null;
    r['part'] = { buffer: this.#partBuf, offset: i * this.#stride, size: this.#pv.layout.size };
    if (t) { r['colorTex'] = t.color; r['nraTex'] = t.nra; r['roTex'] = t.ro; r['gainTex'] = t.gain; r['tileTex'] = t.tile; }
    switch (kind) {
      case DrawKind.voxel: return shadow ? P.voxelShadow.bind(r, 'voxel shadow ' + i) : P.voxel.bind(r, 'voxel draw ' + i);
      case DrawKind.brick: return shadow ? P.brickShadow.bind(r, 'brick shadow ' + i) : P.brick.bind(r, 'brick draw ' + i);
      case DrawKind.few: return shadow ? P.fewShadow.bind(r, 'few shadow ' + i) : P.few.bind(r, 'few draw ' + i);
      case DrawKind.depth:
        if (shadow) return null;
        if (d.tiles && this.weather) return this.#rockDepthOf(d).bind(r, 'rock depth ' + i);
        return t && d.alpha && this.o.samples > 1 ? P.leafDepth.bind(r, 'cluster depth ' + i) : null;
      case DrawKind.colour:
        if (!t) return null;
        if (shadow) return P.shadow.bind(r, 'cluster shadow ' + i);
        if (!d.tiles || !this.o.tiles) return this.#pipeOf(d).bind(r, 'cluster draw ' + i);
        return this.o.aged && !this.weather ? null : this.#pipeOf(d).bind(r, 'rock draw ' + i);
    }
  }
  #texVersion = -1;
  /** with `aged`: the weather over the rocks, which are not drawn before it is set. The version that is bound */
  weather: Weather | null = null; #aged = -1;
  get #rockVs(): 'vsRock' | 'vsRockAged' { return this.o.aged ? 'vsRockAged' : 'vsRock'; }
  get #rockFs(): 'fsRock' | 'fsRockAged' { return this.o.aged ? 'fsRockAged' : 'fsRock'; }
  /** per view: the share of the lists' room that the last read-back shows in use (over 1: unknown yet); the frame of that cut */
  readonly #use = [2, 2, 2]; #useFrame = -1; #wantFrame = 0;
  /** frames in a row that the view was calm (CALM) */
  #calm = 0; #last: number[] = [];
  /** whether set s may need the check of its room */
  #guard(s: number): boolean { return this.#calm < CALM || this.#useFrame < this.stats.frames - CALM || this.#use[s]! > 0.5 || this.stats.rise[s]! > 1; }
  /** per view: what its last cut saw (the eye, the planes, the version of the table of resident clusters) */
  #saw: number[][] = [[], [], []]; #tables = 0;
  #moved(s: number, now: number[]): boolean { now.push(this.#tables); const was = this.#saw[s]!, same = was.length === now.length && was.every((x, i) => x === now[i]); this.#saw[s] = now; return !same; }
  #warned = false;
  #rockDepthOf(d: { double: boolean }): Draw { return (d.double ? this.#pipes.rockDepthDouble : this.#pipes.rockDepth)!; }
  #pipeOf(d: { alpha: boolean; double: boolean; look: boolean; tiles: boolean }): Draw { return d.tiles ? (d.double ? this.#pipes.rockDouble : this.#pipes.rock)! : d.alpha ? this.#pipes.leaf : d.look ? (d.double ? this.#pipes.lookDouble : this.#pipes.look) : d.double ? this.#pipes.double : this.#pipes.opaque; }

  /** the cut of every view set into the frame's encoder, after the culling kernel (meshes.ts cull) */
  select(encoder: object, f: { planes: readonly (readonly number[])[]; cascades: readonly (readonly (readonly number[])[])[]; eye: readonly number[]; pixelsAtOne: number; tau: readonly number[]; /** by view set: the distance at which the casters' least detail is a pixel at 1080 lines (frameValues().floor), as the mesh LOD path takes it */ floor: readonly number[]; /** the camera's voxels: their error bound over tau */ vtau: number; size: readonly [number, number]; vp: ArrayLike<number>; /** the wind: the frame's time (s) and its strength */ wind: readonly [number, number]; /** the shadows: by cascade the planes of the camera's picture (a little wider, as far as its receivers), the way of the sunlight, the lowest ground */ cam: readonly (readonly (readonly number[])[])[]; sweep: readonly number[] }, redraw: readonly boolean[]): void {
    if (!this.shown) { this.#stale = true; this.#two = false; return; }
    if (!this.#live || !this.models.length) return;
    const work = this.eg.work.of(encoder);
    if (this.#tableDirty) this.#table();
    const py = this.pyramid?.live && this.#ask() ? this.pyramid : null;
    this.#two = false;
    if (py?.fit(f.size)) this.#stale = true;
    if (this.#stale || this.#bound !== this.mesh.version || this.#texVersion !== this.mesh.texVersion || this.#aged !== (this.weather?.version ?? -1)) this.#bind();
    if (this.#stale) return;
    this.#means(work);
    const run = [0, 1, 2].filter((s) => !s || redraw[s - 1]), sel = this.#sel; this.#redraw = redraw;
    { // the eye, the scale and the directions of the view's planes against last frame's
      const now = [...f.eye, f.pixelsAtOne, this.#tables, ...f.planes.flatMap((p) => { const l = Math.hypot(p[0]!, p[1]!, p[2]!) || 1; return [p[0]! / l, p[1]! / l, p[2]! / l]; })], was = this.#last;
      const calm = was.length === now.length && now.every((x, i) => Math.abs(x - was[i]!) <= (i < 3 ? CALM_STEP : i < 5 ? 0 : CALM_TURN));
      this.#calm = calm ? this.#calm + 1 : 0; this.#last = now;
    }
    this.#two = !!py; this.#k = f.pixelsAtOne; this.vis?.begin(f.size);
    // phase 1 against last frame's pyramid (none yet: every cluster in view is drawn), phase 2 against this frame's
    [f.planes, f.cascades[0]!, f.cascades[1]!, ...(py ? [f.planes] : [])].forEach((pl, at) => {
      const s = at === 3 ? 0 : at, vp = at === 3 ? f.vp : py?.vp ?? f.vp; if (!run.includes(s)) return;
      sel.put('prev', vp); sel.put('occ', [py && (at === 3 || (at === 0 && py.vp)) ? 1 : 0, Math.hypot(vp[0]!, vp[4]!, vp[8]!), Math.hypot(vp[1]!, vp[5]!, vp[9]!), at === 3 ? 1 : 0]);
      sel.put('pyr', py ? [py.size[0], py.size[1], ...DEPTH_OF] : [1, 1, 0, 0]); sel.put('reach', this.#reach()); sel.put('wind', [...f.wind, (s ? this.vis?.canSun : this.vis?.can) ? 1 : 0, !s && this.#trim ? 1 : 0]); sel.put('now', f.vp); sel.put('size', [...f.size, this.o.samples, 0]); sel.put('sweep', s ? f.sweep : [0, 0, 0, 0]); (f.cam[s - 1] ?? []).forEach((p, i) => sel.put('cam', p, 0, i)); sel.put('few', [s ? 1e9 : this.vis?.can ? FEW_SPLAT : FEW_TRIANGLE, s === 0 ? 1 / f.vtau : 1, this.#moved(s, [...f.eye, f.pixelsAtOne, ...pl.flat()]) ? 1 : 0, s ? Math.max(f.floor[s]! * f.pixelsAtOne / PX1080 / f.tau[s]!, 1e-4) : 1e-4]);
      pl.forEach((p, i) => sel.put('planes', p, 0, i));
      sel.put('eye', [f.eye[0]!, f.eye[1]!, f.eye[2]!, f.pixelsAtOne / f.tau[s]!]); sel.put('opts', [this.models.length, this.#cap[s]!, this.draws.length, s === 0 ? 1 : 0]); sel.put('mode', [GEO_MODES[this.o.mode ?? 'auto'], this.#lcap[s]!, f.tau[s]!, at === 3 ? 1 : 0]);
      this.eg.work.write(this.#selBuf[at]!, 0, sel.bytes);
    });
    const wk = this.#wantBusy[this.#wantAt] ? -1 : this.#wantAt;
    if (wk >= 0) work.clear(this.#want);
    for (const s of run) { const st = this.#sets[s]!; work.clear(st.nfound, COUNTS); work.clear(st.nfound, 8, COUNTS_ALL - 8); work.clear(st.dcount); }
    if (py) work.clear(this.#late!.dcount);
    const cp = work.compute();
    for (const s of run) {
      const st = this.#sets[s]!, bg = st.bg!, P = this.#pipes;
      cp.use(P.prep).run(bg['prep']!, 1);
      cp.use(P.choose).runBy(bg['choose']!, st.disp, 0);
      // engine-geo/2: the part instances of the visible plants of the assembly models (no pairs: a dispatch of 0 x 1)
      // (`at`: the dispatch over the plants, the first or the redo's: none when the redo does not run, and then no run)
      const inst = (at: number): void => {
        if (!this.instances) return;
        cp.use(P.openRuns).runBy(bg['openRuns']!, st.disp, at);
        cp.use(P.runArgs).run(bg['runArgs']!, 1);
        cp.use(P.chooseInst).runBy(bg['chooseInst']!, st.disp, 24);
      };
      inst(0);
      // more clusters than the lists hold: measure, then the cut again at the bound that fits (else dispatches of none)
      const guard = this.#guard(s);
      if (guard) { cp.use(P.judge).run(bg['judge']!, 1); }
      for (const last of guard ? [false, true] : []) {
        cp.use(P.choose).runBy(bg['choose']!, st.disp, 48); inst(48);
        if (!last) { cp.use(P.pick).run(bg['pick']!, 1); }
      }
      this.#lists(cp, st.disp, bg, !s && this.#trim);
    }
    cp.end();
    this.#occ = { vp: py?.vp ?? f.vp, size: py?.vp ? py.size : null };
    if (wk >= 0 && this.stats.frames % 2 === 0) {
      const G4 = Math.max(this.G, 1) * 4; work.copy(this.#want, 0, this.#wantBack[wk]!, 0, G4);
      for (let s = 0; s < 3; s++) work.copy(this.#sets[s]!.nfound, 0, this.#wantBack[wk]!, G4 + 16 * s, 16);
      for (let s = 0; s < 3; s++) work.copy(this.#sets[s]!.nfound, 32, this.#wantBack[wk]!, G4 + 160 + 24 * s, 24);
      work.copy(this.#sets[0]!.nfound, COUNTS_ALL - 4, this.#wantBack[wk]!, G4 + 232, 4);
      if (!py) work.copy(this.#sets[0]!.nfound, 16, this.#wantBack[wk]!, G4 + 128, 16);
      const m0 = this.models[0]; if (m0) work.copy(this.mesh.cullOut.sets[0]!.counts, this.mesh.modelFirst[m0.mi]! * 4, this.#wantBack[wk]!, G4 + 48, 4);
      work.copy(this.#sets[0]!.disp, 0, this.#wantBack[wk]!, G4 + 64, 32); work.copy(this.#sets[0]!.work, 0, this.#wantBack[wk]!, G4 + 96, 32);
      this.#wantPending = wk; this.#wantFrame = this.stats.frames; this.#wantAt ^= 1; this.#wantTwo = !!py?.vp;
    }
    else this.#wantPending = -1;
    this.stats.frames++;
  }
  /** from the clusters found to the draws' lists (trim: with the camera's triangles one by one) */
  #lists(cp: ComputeWork, disp: Buf, bg: Record<string, Binding>, trim: boolean): void {
    const P = this.#pipes, one = (e: 'trimArgs' | 'sums' | 'sort'): void => { cp.use(P[e]).run(bg[e]!, 1); }, by = (e: 'trim' | 'trimList' | 'scatter', at: number): void => { cp.use(P[e]).runBy(bg[e]!, disp, at); };
    if (trim) { one('trimArgs'); by('trim', 60); }
    one('sums'); one('sort'); by('scatter', 12);
    if (trim) by('trimList', 72);
  }
  #occ: VisOcc | null = null; #redraw: readonly boolean[] = [false, false]; #sunRaster = false;
  /** the voxels of a cascade that this frame's cut has: before the cascade's pass, and before `raster` */
  sun(encoder: object, c: 0 | 1): void { if (!this.#live || this.#stale || !this.#redraw[c]) return; this.#sunRaster = !!this.vis?.canSun; if (this.#sunRaster) this.vis!.sun(encoder, c); }
  /** the camera's voxels into the visibility buffer: after the shadow cascades, before the main pass */
  raster(encoder: object): void { if (this.#live && !this.#stale && this.#occ) this.vis?.record(encoder, this.#k, 0, this.#occ); }
  /** pixels a metre spans at 1 m, of this frame's cut */
  #k = 0;
  /** the mean roughness and occlusion of the materials whose first images came since, into the draws' part values */
  readonly #taken: Means<number>; #meansOf = 0; #mean: Buf | null = null;
  #means(work: Commands): void {
    const again = this.#taken.begin(); if (!again && this.#meansOf === this.mesh.tex.size) return;
    this.#meansOf = this.mesh.tex.size;
    const P = this.#pipes.mean, L = this.mesh.cullOut.partLayout, at = L.fields.find((f) => f.name === 'lod')!.offset;
    this.#mean ??= this.eg.buffer(16, BUF.STORAGE | BUF.COPY_SRC, 'culling', 'clusters', 'material mean');
    for (const [mat, t] of this.mesh.tex) {
      if (!this.#taken.wants(mat)) continue;
      if (this.mesh.man.materials[mat]!.look) { this.#taken.done(mat); continue; }   // the catalog names the means: the images hold no roughness of their own
      const of = this.draws.flatMap((d, i) => d.mat === mat ? [i] : []); if (!of.length) { this.#taken.done(mat); continue; }
      work.compute().use(P).run(P.bind({ colorTex: t.color, nraTex: t.nra, roTex: t.ro, meanOut: { buffer: this.#mean } }), 1).end();
      for (const i of of) { work.copy(this.#mean, 0, this.#partBuf, i * this.#stride + at, 8); if (this.vis) work.copy(this.#mean, 0, this.vis.parts, i * L.size + at, 8); }
      this.#taken.ask(work, mat, this.#mean, 0);
    }
  }
  /** how far the wind moves a point of each clustered model (m), its sway and its flutter (lib-common windOffset) */
  #reach(): Float32Array {
    const r = new Float32Array(64);
    this.models.forEach((M, j) => { const P = this.mesh.scene.modelParams[M.mi]!; const k = Math.min(j, 63); r[k] = Math.max(r[k]!, 1.21 * P.sway + 1.46 * P.flutter); });
    return r;
  }
  /** whether the frame needs the second phase: `late` after the main pass's depth, then the late draws */
  get twoPhase(): boolean { return this.#two; }
  /** phase 2 of the occlusion culling: the depth pyramid of this frame's depth, the clusters that waited against it, and
   *  the compute raster of those that show */
  late(encoder: object, depth: Tex, vp: ArrayLike<number>): void {
    if (!this.#two) return;
    const work = this.eg.work.of(encoder), st = this.#sets[0]!, bg = this.#late!.bg!, P = this.#pipes;
    this.pyramid!.build(encoder, depth, vp);
    const cp = work.compute('late');
    cp.use(P.chooseLate).runBy(bg['chooseLate']!, st.disp, 36);
    this.#lists(cp, st.disp, bg, this.#trim);
    cp.end();
    this.vis?.record(encoder, this.#k, 1, { vp, size: this.pyramid!.size });
    if (this.#wantPending >= 0) work.copy(st.nfound, 16, this.#wantBack[this.#wantPending]!, Math.max(this.G, 1) * 4 + 128, 16);
  }
  /** the mean colour of a draw whose rock has texture tiles, with the scene's tint (linear light), or null */
  rockMean(i: number): readonly number[] | null { const d = this.draws[i]!, M = d.tiles && this.models.find((m) => m.mi === d.mi); return M ? this.o.tiles!.valuesOf(this.assets[M.asset]!.id)!.mean : null; }

  /** the clusters of this frame's cut, for the kernel that asks for texture tiles (units/tiles.ts): null when there was none. With
   *  `trim` once after `late`; without it `found` is the last phase's alone, so after each */
  askSet(): AskSet | null {
    const pages = this.pool.chunks[0]?.buf, st = this.#sets[0]!; if (!this.#live || this.#stale || !pages) return null;
    if (this.#askSet?.pages !== pages || this.#askSet.trim !== this.#trim || this.#askSet.insts !== this.mesh.cullOut.insts) this.#askSet = { insts: this.mesh.cullOut.insts, parts: this.partValues, pages, pinst: this.#pinst, found: st.found, tris: this.#tris, work: st.work, disp: st.disp, trim: this.#trim };
    return this.#askSet;
  }
  #askSet: AskSet | null = null;
  /** the whole picture's depth for the next frame's first phase. `late` made the pyramid before the second phase drew, so it has a hole
   *  at every place that phase filled. A picture that stands still has them where the next one has them; with the temporal
   *  filter's shift the next picture sees through others, and what hides was drawn */
  keep(encoder: object, depth: Tex, vp: ArrayLike<number>, cut: boolean): void { if (this.#two) this.pyramid!.keep(encoder, depth, vp, cut); }
  /** after the frame's submit: read the wanted pages (one buffer in flight at a time each) */
  afterSubmit(): void {
    this.#taken.afterSubmit();
    const k = this.#wantPending; this.#wantPending = -1; if (k < 0) return;
    const b = this.#wantBack[k]!; this.#wantBusy[k] = true; const at0 = this.#wantFrame, t0 = performance.now(), two = this.#wantTwo;
    let raw = new ArrayBuffer(0);
    this.eg.work.read(b, (bytes) => { raw = bytes.slice(0); }).then(() => { const f = new Float32Array(raw), u = new Uint32Array(raw); this.wanted.set(f.subarray(0, this.G)); this.readbackMs = performance.now() - t0;
      for (let g = 0; g < this.G; g++) if (f[g]! > 0 && this.usable[g] !== 1 && this.plan.isNew(g)) { this.fresh = true; break; } const G1 = Math.max(this.G, 1); for (let s = 0; s < 3; s++) this.stats.clusters[s] = u[G1 + 4 * s]!; this.stats.plants0 = u[G1 + 12]!; this.stats.debug = [...u.subarray(G1 + 16, G1 + 32)];
      this.stats.drawn = [u[G1 + 32]!, u[G1 + 33]!]; this.stats.drawnFrame = at0;
      this.stats.occluded = [u[G1 + 34]!, u[G1 + 35]!, u[G1 + 58]!]; this.#useFrame = at0;
      for (let s = 0; s < 3; s++) { const at = G1 + 42 + 6 * s, asked = u[G1 + 4 * s]! + (s ? 0 : u[G1 + 34]!); this.#use[s] = Math.max(asked / this.#cap[s]!, u[at - 2]! / this.#lcap[s]!); const rise = Math.max(f[at]!, 1); if (rise !== this.stats.rise[s]) { this.stats.rise[s] = rise; this.stats.riseFrame = this.stats.frames; } this.stats.redone[s] = u[at + 1]!; this.stats.dropped[s] = u[at + 2]!; this.stats.overAsked[s] = u[at + 3]!; }
      if (!this.#warned && this.stats.dropped.some((x) => x > 0)) { this.#warned = true; console.warn(`cluster cut: ${this.stats.dropped.join(', ')} clusters or list entries (camera, cascades) are not drawn: the lists hold ${this.#cap.join(', ')} clusters and ${this.#lcap.join(', ')} entries`); }
      // (off only in a calm view: while its pages arrive, little hides)
      if (two) { const share = (u[G1 + 34]! + HIDDEN * u[G1 + 58]!) / Math.max(u[G1]!, 1); if (!this.#pays) this.#pays = share > PAYS; else if (share < PAYS * 0.8 && this.#calm >= CALM) { this.#pays = false; this.#trialEnd = this.stats.frames; } }
      this.stats.listed = [u[G1 + 24]!, this.#lcap[0]!];
      this.stats.inst = [u[G1 + 31]!, u[G1 + 1]!, u[G1 + 2]!, u[G1 + 3]!]; this.#wantBusy[k] = false; }, () => { this.#wantBusy[k] = false; });
  }

  /** the visibility buffer's samples into the main pass: its first draw */
  resolve(pass: object, phase: 0 | 1 = 0): void { if (this.#live && !this.#stale) this.vis?.resolve(pass, phase); }

  /** the clusters of view set s (0 camera, 1 and 2 the cascades) into a pass: opaque, or cut-out (alpha-tested) */
  draw(pass: object, s: number, which: 'opaque' | 'cutout' | 'shadow', phase: 0 | 1 = 0): void {
    if (!this.#live || this.#stale) return;
    const into = this.eg.work.within(pass), st = phase ? this.#late! : this.#sets[s]!, at = phase ? 3 : s;
    if (which === 'shadow' && this.#sunRaster) this.vis!.drawSun(pass, s === 1 ? 0 : 1);
    if (!this.bundled) { this.#record(into, st.dargs, at, which); return; }
    // the draws are the same from frame to frame (their counts are on the GPU): recorded once, then run by name
    const key = `${s} ${which} ${phase} ${this.#sunRaster} ${!!this.vis?.live}`; let made = this.#bundles.get(key);
    if (!made) {
      const sun = which === 'shadow';
      this.#bundles.set(key, made = this.eg.work.record('clusters ' + key, { formats: sun ? [] : this.o.formats, samples: sun ? 1 : this.o.samples }, (w) => this.#record(w, st.dargs, at, which)));
    }
    into.replay(made);
  }
  /** the recorded draws, by view set, kind and phase, of the bind groups and of the resident clusters' parts (`has`) of now */
  readonly #bundles = new Map<string, Recorded>();
  #record(w: DrawWork, dargs: Buf, at: number, which: 'opaque' | 'cutout' | 'shadow'): void {
    const draws = this.draws, has = this.#has, ND = draws.length, P = this.#pipes;
    // the depth of the cut-out parts before every colour but the voxels'
    if (which === 'opaque') for (let i = 0; i < ND; i++) {
      const bg = has[i]! & 1 ? this.#bindingOf(DrawKind.depth, at, i) : null; if (!bg) continue;
      w.use(draws[i]!.tiles ? this.#rockDepthOf(draws[i]!) : P.leafDepth).runBy(bg, dargs, i * 16);
    }
    for (let i = 0; i < ND; i++) {
      const d = draws[i]!; if (!(has[i]! & 1) || (which === 'opaque' && d.alpha) || (which === 'cutout' && !d.alpha)) continue;
      const bg = this.#bindingOf(DrawKind.colour, at, i); if (bg) w.use(which === 'shadow' ? P.shadow : this.#pipeOf(d)).runBy(bg, dargs, i * 16);
    }
    // the voxel draws (one indirect draw a part: its bricks), with the cut-out parts and in the shadow maps
    if (which === 'opaque') return;
    if (which !== 'shadow') this.#recordVoxels(w, P.voxel, DrawKind.voxel, dargs, at);   // (a cascade's voxels are all in the draws below)
    if (which === 'cutout' && this.vis?.live) return;   // the bricks and the voxels of a pixel are in the visibility buffer
    this.#recordVoxels(w, which === 'shadow' ? P.brickShadow : P.brick, DrawKind.brick, dargs, at);
    if (which === 'shadow' && this.#sunRaster) return;
    this.#recordVoxels(w, which === 'shadow' ? P.fewShadow : P.few, DrawKind.few, dargs, at);
  }
  /** one indirect draw a part that has voxels here. The draw records of the kinds follow each other in `dargs` */
  #recordVoxels(w: DrawWork, pipe: Draw, kind: DrawKind.voxel | DrawKind.brick | DrawKind.few, dargs: Buf, at: number): void {
    const ND = this.draws.length, first = (kind - DrawKind.voxel + 1) * ND;
    for (let i = 0; i < ND; i++) { const bg = this.#has[i]! & 2 ? this.#bindingOf(kind, at, i) : null; if (bg) w.use(pipe).runBy(bg, dargs, (first + i) * 16); }
  }

  /** the pages to hold (scores > 0). The cut writes a want for each page it uses or misses (the largest projected error
   *  that asks for it). The plan takes them in that order with every page they depend on, as many as the pool has slots
   *  (resources/slots.ts); the rest is not asked of the manager, so nothing is fetched for it. The manager loads a page
   *  after its parent, the first dependency, is resident. */
  needs(out: Map<string, number>, now = performance.now(), inFlight = -1): void {
    this.plan.update(this.wanted, now, (g) => this.slot[g]! >= 0);
    let cut = 0, asked = 0;
    for (let g = 0; g < this.G; g++) if (this.wanted[g]! > 0) cut++;
    this.assets.forEach((A, ai) => {
      for (let k = 0; k < A.pages.length; k++) { const s = this.plan.score[this.base[ai]! + k]!; if (s > 0) { out.set(pageId(A.id, k), Math.min(s, 1e3)); asked++; } }
    });
    this.fresh = false;
    let usable = 0; for (let g = 0; g < this.G; g++) usable += this.usable[g]!;
    if (this.timeline.length < 600) this.timeline.push([Math.round(now), cut, asked, this.stats.pages, usable, Math.round(this.readbackMs), inFlight]);
  }
  /** B3b part 1: a read-back came with a page newly wanted and not usable (the host pumps its needs at once) */
  fresh = false;
  /** the last read-back's latency (ms, the submit to the mapped words) */
  readbackMs = 0;
  /** per pump of the needs: [ms, pages the cut wants, pages asked of the manager, resident, usable, read-back ms, loads in flight] */
  readonly timeline: number[][] = [];
}
