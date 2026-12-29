// The engine's public entry: a scene description in, a picture out. `open(canvas, { scene, store?, budget?,
// tier? })` loads a scene document of the contract (store/contract.ts, docs/scene.md) and draws it into the
// canvas every animation frame; the host owns the camera, the input and the time (`setCamera`, `setTime`,
// `setSun`, `resize`) and reads `stats()`. Nothing here knows a particular scene: meshes, materials, grounds
// and placements come from the document and the store's catalog; the unit kinds are generic (terrain, mesh,
// instances, images, sky).
//
// Every file goes through the one resource manager (fetch only what the view needs, GPU budget, eviction),
// every GPU allocation through the one allocator (the ledger the budget reads), the frame through the pass graph.
import type { Pack } from 'typeshade/runtime';
import type { Texture } from 'typeshade/runtime';
import { tables } from '../store/catalog.ts';
import { decodeHeight, decodePlants, groundAt } from '../store/plants.ts';
import { groundCells } from '../store/ground.ts';
import type { Catalog, FileRec, ViewRec } from '../store/types.ts';
import { Ahead, inTime, openingWants, readOpening } from './opening.ts';
import { checkAgainstStore, checkHeightField, checkStored, DamagedFile, LIMITS, readGeoIndex, sliceOf, toInternal, TIER_NAMES, type GeoPageRec, type SceneDoc } from '../store/contract.ts';
import { ResourceManager } from '../resources/manager.ts';
import { browserClock, browserFetch, inflate } from '../resources/fetch.ts';
import type { LoadLog, RowName } from './loading.ts';
import { openInstances, openPage } from '../store/page-codec.ts';
import { slotCount, slotsOf } from '../resources/slots.ts';
import type { ManagerStats, UnitSpec } from '../resources/types.ts';
import { sceneUnits, FIRST } from '../units/catalog.ts';
import { bitmapOf, blocksOf, loadScratch, prepPipelines, TexturePair, type EncodeStats } from '../units/ground.ts';
import type { PagePoolStats } from '../gpu/pool.ts';
import { MeshRaster, POOL_SIZES, type MeshRun, type InstanceRun } from '../units/meshes.ts';
import { Weather } from '../units/weather.ts';
import { TileSet, tileId, tileList, tileSlotBytes, tileSlots, type TileRef, type TileRun } from '../units/tiles.ts';
import { readTileIndex } from '../store/tiles.ts';
import { assemblyKey, ClusterRaster, geoAssets, pageId, type AssemblyData, type GeoAsset, type GeoIndex, type PageRun } from '../units/clusters.ts';

/** megabytes of packed files (several cluster pages each) kept in the CPU's memory by tier (resources/packs.ts) */
/** a texture tile that does not come: three fetches of at most 8 s, then a rest of 2 minutes (a file that is not there: for good). After 2 s the others go on without it (a tile has 35 KB) */
const SPARE = { tries: 3, slowMs: 2000, timeoutMs: 8000, restMs: 120000 } as const;
const PACK_HELD_MB: Readonly<Record<string, number>> = { desktop: 32, laptop: 16, phone: 8 };
import { PackCache } from '../resources/packs.ts';
import { visBytes, visTileBytes } from '../units/vis.ts';
import { giTextures } from '../units/gi-cells.ts';
import { GiLight } from '../units/gi.ts';
import { lookedAt } from '../units/gi-focus.ts';
import { Contact } from '../units/contact.ts';
import { lookOf, Sand, type SandLook, sandPipelines } from '../units/sand.ts';
import { Air, airBytes, GRID as AIR_GRID, mediumOf, type Grid, type Medium } from '../units/air.ts';
import { rayBytes, Steam } from '../units/steam.ts';
import { Pool, poolBytes } from '../features/pool/pool.ts';
import { clipOf, lightFormat, PostChain, postBytes, sceneFormats, SMOOTH, type Exposure, type Smooth } from '../units/post.ts';
import { pyramidBytes, pyramidSize } from '../units/pyramid.ts';
import { modelInfo } from '../scene/models.ts';
import { addCells, kernelNeeds, needs, needPlanes, OG, tileBoxes, type Camera, type NeedContext } from '../units/need.ts';
import { makeCover, CN } from '../scene/cover.ts';
import { basis, planesOf } from '../scene/math.ts';
import { CascadeTurns, PHONE_TURNS, TURNS } from '../frame/cascades.ts';
import { NEAR_LAYERS, NearMaps, fourMaps } from '../frame/near-maps.ts';
import { openGpu, closeGpu, canvasView, arrayView, counted, depthLayer, done, pipelinesOf, readCanvasInto, watch, type Gpu } from '../gpu/ext.ts';
import { Pace } from '../gpu/backlog.ts';
import { Refusals, wordsOf } from '../frame/refused.ts';
import { openEngineGpu, OutOfMemory } from '../gpu/device.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { deviceBuffer, deviceOwn, texOf, viewOf } from '../gpu/work.ts';
import type { ProgramBindings } from '../gpu/program-types.ts';
import { Governor } from '../frame/ceiling.ts';
import { Adapt, farHalf, frameValues, FRAME_DEFAULTS, ZD } from '../frame/uniforms.ts';
import { LOW, runFrame, targetSize, tierOf, TargetPool, voxelBound, type PassDecl, type TargetDesc } from '../frame/graph.ts';
import { Settle, CaughtUp, Window } from '../metrics/metrics.ts';
import type { Category } from '../gpu/ledger.ts';

export interface Pose { readonly pos: readonly [number, number, number]; readonly yaw: number; readonly pitch: number; readonly fov?: number }
export interface OpenOptions {
  /** the scene document's URL (or the document itself, with `base` the URL its paths are relative to) */
  readonly scene: string | { readonly doc: SceneDoc; readonly base: string };
  /** the store's folder, in place of the document's `store` */
  readonly store?: string;
  /** GPU megabytes for everything the ledger counts (default: the tier's) */
  readonly budget?: number;
  /** the device tier: desktop, laptop or phone ('' or absent: detected) */
  readonly tier?: string;
  /** a phone after its browser took the GPU device away: open with half of the tier's memory and frame (frame/graph.ts LOW), whatever the switches ask for */
  readonly low?: boolean;
  /** programs.json (the shader manifests), relative to the page */
  readonly programs?: string;
  readonly par?: number;
  readonly par0?: number;
  /** a fixed picture size (otherwise the canvas's client size times the device pixel ratio, capped by the tier) */
  readonly size?: readonly [number, number];
  /** the most pixels to draw, in place of the tier's (frame/graph.ts TIERS); the browser enlarges the canvas to the page */
  readonly maxPixels?: number;
  /** the view the host opens in (absent: the document's first): the files of its opening list come first */
  readonly view?: string;
  /** render switches: ground detail tiles, the eye's adaptation (-1: on when meshes cast shade), shadows, a debug view (terrain.shade.ts opts.y) */
  readonly render?: { readonly detail?: number; readonly adapt?: number; readonly shadows?: number; readonly debug?: number;
    /** the near shadow: 'soft' (as wide as the sun makes it), 'narrow' (one narrow filter, fewer reads); default: the tier's */
    readonly shadowEdge?: 'soft' | 'narrow';
    /** setShadowEdge may ask for the soft shadow later (the test hooks): the shadow texture then has the layers for it, also with a narrow one (default: no) */
    readonly shadowSwitch?: boolean;
    /** the picture's edges: 'taa' (one sample a pixel, gathered over the frames), 'msaa' (four samples), 'none' (one sample); default: the tier's */
    readonly smooth?: Smooth;
    /** 'taa' only: the side of the picture that is drawn over the side of the picture on the screen (1; 0.67 and 0.75 are of use) */
    readonly scale?: number;
    /** how bright the picture is shown, in place of the scene's own `exposure` */
    readonly exposure?: Exposure;
    /** the share of the bloom in the picture (0: none) */
    readonly bloom?: number;
    /** 1: indirect light that follows the sun (units/gi.ts, docs/gi.md), in place of the ambient light by rule; 0 (the default): not */
    readonly gi?: number;
    /** metres a voxel of its fine volume (128 x 64 x 128 round the eye), and how many times larger the coarse one's are */
    readonly giVoxel?: number; readonly giRatio?: number;
    /** the light in the air (units/air.ts, docs/air.md): 1 on, 0 off; default: on where the scene has a `sky.air`. On in a scene without one it lights the plain `sky.fog` */
    readonly air?: number;
    /** the steam of a scene with `steam` (units/steam.ts, docs/steam.md): 0 off; steamCell: metres a cell of its air, in place of its own choice (a test) */
    readonly steam?: number; readonly steamCell?: number;
    /** the bare ground of a scene with `terrain.sand` (units/sand.ts, docs/sand.md): 0 draws the ground's picture in its place */
    readonly sand?: number;
    /** 0: without the scene's `weather` (units/weather.ts, docs/weather.md) */
    readonly weather?: number };
  /** images: block-compress on load when the adapter can (`bc`, default on), and measure each image's error (`check`, a test) */
  readonly textures?: { readonly bc?: boolean; readonly check?: boolean };
  /** device features not to ask for, by their names in gpu/ext.ts Caps (a test of a device that lacks them) */
  readonly without?: readonly string[];
  /** keep the canvas readable (a picture test) */
  readonly readable?: boolean;
  /** what the open is busy with, for a page that shows it (loading.ts) */
  readonly loading?: LoadLog;
  /** B3: cluster geometry. `index`: the cluster store's index (engine-geo/1), relative to the page, in place of the
   *  document's `geometry.index`; `mode` 'lod' draws every model from its LOD files (the old path, for A/B), 'auto'
   *  (default) draws the models the index holds from cluster pages (mesh clusters near, voxels far), 'mesh' the same
   *  with no voxel drawn, 'voxel' the finest voxel level at any distance (B3b); `tau`: the cut's error bound in pixels;
   *  `cards`: models with leaf cards from cluster pages too (B3b); always so with `render.gi` */
  readonly geometry?: { readonly index?: string; readonly mode?: 'lod' | 'auto' | 'mesh' | 'voxel'; readonly tau?: number; /** the camera's voxels take this many times `tau`, in place of the tier's (frame/graph.ts TIERS) */ readonly vtau?: number; readonly cards?: boolean;
    /** the page pool's slots, in place of the scene document's or the tier's (at least the scene's root pages, at most its pages) */
    readonly slots?: number;
    /** false: the scanned rocks without their texture tiles; `tileIndex`: the index of the tiles, relative to the page, in place of the document's `textures.index`; `tileSlots`: the tiles the pool holds, in place of the document's or the tier's */
    readonly tiles?: boolean; readonly tileIndex?: string; readonly tileSlots?: number;
    /** stage vis: who rasterises the camera's voxels and bricks of about a pixel: 'compute' (the default: a visibility
     *  buffer, where the device has 64-bit atomics) or 'hw' (a triangle each) */
    readonly raster?: 'hw' | 'compute';
    /** stage vis: leave out the clusters that the frame's own depth hides (two phases: no hole, no lag); default 'auto': where
     *  enough of them hide to pay for the test */
    readonly occlusion?: boolean | 'auto';
    /** test the camera's triangles one by one before they are drawn (default: on, the phone tier off: 4.7 MB) */
    readonly trim?: boolean };
}
export interface EngineStats {
  /** a tier with a frame ceiling: the GPU work that runs now, and the one that ran the longest (gpu/backlog.ts) */
  readonly work: { readonly running: { readonly name: string; readonly ms: number } | null; readonly longest: { readonly name: string; readonly ms: number }; readonly most: { readonly behind: number; readonly jobs: number } } | null;
  /** the browser took the GPU device away: nothing is drawn any more (`error` says how) */
  readonly lost: boolean;
  readonly ready: boolean;
  readonly settled: boolean;
  readonly settledAt: { readonly ms: number; readonly requests: number; readonly bytes: number } | null;
  /** B2: the defined settle of a moving camera (metrics.ts CaughtUp): nothing owed for the camera of this moment and
   *  nothing in flight, ranked after the last change of the stream; caughtUpAt is the first time */
  readonly caughtUp: boolean;
  readonly caughtUpAt: { readonly ms: number; readonly requests: number; readonly bytes: number } | null;
  readonly firstMs: number | null;
  readonly network: { readonly requests: number; readonly bytes: number; readonly firstRequests: number; readonly firstBytes: number; readonly byKind: Readonly<Record<string, number>> };
  readonly gpu: { readonly total: number; readonly peak: number; readonly byCategory: Readonly<Record<Category, number>>; readonly refusals: number };
  readonly manager: ManagerStats;
  readonly owed: number;
  /** medians: ms from one frame's start to the next, cpuMs the page's own work to record and submit one, gpuMs the GPU's timer */
  readonly frame: { readonly ms: number; readonly cpuMs: number; readonly gpuMs: number | null };
  /** triangles drawn (camera, cascade 0, cascade 1; the terrain in the camera's), instances drawn, draws with instances */
  readonly triangles: readonly number[];
  readonly instances: readonly number[];
  readonly draws: readonly number[];
  readonly tier: { readonly name: string; readonly samples: number };
  /** the budget (B2: a hard bound): the ceiling, the fixed bytes at open (everything held before streaming, the
   *  targets and the canvas at the opening size), and the smallest budget open() accepts (fixed + one chunk of
   *  each pool + the largest streamed unit), upload (the largest streamed unit: the bound passes the ceiling by at most this) */
  readonly budget: { readonly ceiling: number; readonly fixed: number; readonly smallest: number; readonly upload: number };
  /** the mesh pools (B2): chunks made and let go, bytes, slack; the instance slot pool's slots and resizes */
  readonly pools: { readonly vertices: Readonly<PagePoolStats>; readonly indices: Readonly<PagePoolStats>; readonly instances: { readonly slots: number; readonly high: number; readonly bytes: number; readonly grown: number; readonly shrunk: number; readonly refusals: number } };
  readonly gpuErrors: readonly string[];
  /** the parts that this browser refused in the first frames, with its words ('': none) */
  readonly refused: string;
  /** the images' GPU format and the load-time encoder's numbers (null: rgba8, no encoder) */
  readonly textures: { readonly bc: boolean; /** the formats of the images and tiles on the GPU */ readonly format: 'bc' | 'etc2' | 'rgba8'; readonly encoder: EncodeStats | null };
  readonly passes: readonly string[];
  /** the indirect light that follows the sun (units/gi.ts): its blocks filled and traced since the start and still to do, its rounds, GPU bytes and ms (null: not opened with it) */
  readonly gi: (GiLight['stats'] & { /** GPU ms of the frames that did each kind of work (gpu/clock.ts) */ readonly ms: Readonly<Record<string, number[]>>; readonly atRest: boolean }) | null;
  /** the light in the air (units/air.ts): whether it is on, the GPU bytes of its volumes and the GPU ms of each of its passes (null: not opened with it) */
  /** the weather over the rocks (units/weather.ts): the bytes of its textures, and whether its painting has come */
  readonly weather: { readonly bytes: number; readonly painted: boolean } | null;
  readonly air: { readonly on: boolean; readonly bytes: number; readonly ms: Readonly<Record<string, number[]>> } | null;
  /** the steam over warm water (units/steam.ts), null: the scene has none */
  readonly steam: ReturnType<Steam['stats']> | null;
  /** the still water (features/pool): whether it is on, whether a pool was in the last frame's view, and the GPU ms of its passes (null: the scene has none) */
  readonly pool: Pool['stats'] | null;
  readonly error: string | null;
  /** B2.1: ms from open() to each step of the opening (gpu, files, programs, device, raster, firstUnits, pipes, frame1, frame3) */
  readonly marks: Readonly<Record<string, number>>;
  /** B3: the cluster pages (null: no cluster geometry): models drawn from them, pages in the index, resident, usable */
  readonly clusters: { /** who rasterises the voxels of about a pixel now */ readonly raster: 'hw' | 'compute'; /** the camera's voxels take this many times the cut's bound */ readonly vtau: number; /** the tier's ceiling (frame/ceiling.ts): the factor on the cut's bound now, and the largest share of a ceiling in use */ readonly coarser: number; readonly load: number; /** the camera's clusters that lay behind last frame's picture, those of them the second phase drew, and the clusters hidden triangle by triangle */ readonly occluded: readonly number[]; readonly models: number; readonly pages: number; readonly resident: number; readonly usable: number; readonly poolBytes: number; /** the page pool: its slots, the wanted pages left out, and the largest projected error they leave in the picture, in units of tau (1: none left out) */ readonly slots: number; readonly leftOut: number; readonly threshold: number; readonly found: readonly number[]; readonly wanted: number; readonly ctable: number; readonly failed: string | null; readonly plants: number; readonly debug: readonly number[]; readonly draws: number; readonly bound: number; readonly voxelClusters: number; readonly timeline: readonly (readonly number[])[]; readonly inFlight: number;
    /** engine-geo/2: part instances on the GPU, library clusters in their table, and the camera's cut: [(plant, instance)
     *  pairs, instances tested, instances past the cell test, aggregate clusters drawn] */
    readonly instances: number; readonly libTable: number; readonly inst: readonly number[] } | null;
  /** the texture tiles of the scanned rocks (null: none): the pool's slots and bytes, the tiles in it, those the picture asks for and those of them that are to come, the levels every wish moved up to fit */
  readonly tiles: (TileSet['stats'] & { readonly slots: number; readonly bytes: number }) | null;
}
export interface Engine {
  readonly name: string;
  readonly views: Readonly<Record<string, ViewRec>>;
  readonly firstView: string;
  /** the ground's height at (x, z), from the scene's height samples */
  groundAt(x: number, z: number): number;
  /** the side of the scene's ground in metres, centred on the origin */
  readonly size: number;
  setCamera(p: Pose): void;
  /** the clock of the wind, seconds; null: real time */
  setTime(t: number | null): void;
  setSun(dir: readonly [number, number, number], color?: readonly [number, number, number, number]): void;
  resize(width: number, height: number): void;
  /** who rasterises the voxels of about a pixel, in an engine opened with `raster` 'compute' (an A/B in one page) */
  setRaster(kind: 'hw' | 'compute'): void;
  /** the culling of hidden clusters on or off, in an engine opened with it (an A/B in one page) */
  setOcclusion(on: boolean | 'auto'): void;
  /** the shadow maps drawn in turn (the default), or both in every frame (an A/B) */
  setShadowTurns(on: boolean): void;
  /** the near shadow as render.shadowEdge has it (an A/B in one page, with render.shadowSwitch) */
  setShadowEdge(edge: 'soft' | 'narrow'): void;
  /** the indirect light that follows the sun on or off, in an engine opened with it, and its numbers (units/gi.ts GiLight tune, units/contact.ts Contact tune) */
  setGi(on: boolean, tune?: Partial<GiLight['tune'] & Contact['tune']>): void;
  /** the light in the air on or off, in an engine opened with it, and its medium. The rest is for measurements: the shape of its volumes, `numbers` 1 (its light
   *  written as numbers), `steps` above 0 (the reference: so many steps a pixel; ready when the promise ends) */
  setAir(on: boolean, p?: { readonly medium?: Partial<Medium>; readonly grid?: Grid; readonly numbers?: number; readonly parts?: number; readonly steps?: number }): Promise<void> | undefined;
  /** the bare ground on or off, in an engine whose scene has a `terrain.sand`, and its look */
  setSand(on: boolean, look?: Partial<SandLook>): void;
  /** another debug view (render.debug), 0: the picture */
  setDebug(view: number): void;
  /** the still water, for a test. bare: 1 shows the mirrored light alone, 2 a black surface. calm: no ripples */
  setPool(p: Partial<Pool['tune']>): void;
  /** the test of single triangles (an A/B) */
  setTrim(on: boolean): void;
  /** the picture chain's numbers, in place of its own (an A/B in one page), and its tests (units/post.ts PostChain) */
  setPost(p: { readonly test?: PostChain['test']; readonly tune?: Partial<PostChain['tune']> }): void;
  /** the exposure of the last frame and the light it was set for (the metered mean, log2 of the luminance), read back from the
   *  GPU: what to write into a scene document that fixes it */
  exposure(): Promise<{ exposure: number; light: number }>;
  stats(): EngineStats;
  /** the canvas read back (a picture test; needs `readable`) */
  read(): Promise<{ w: number; h: number; data: Uint8Array }>;
  /** the units that the view asks for now, each with its score: at rest, what an opening list holds (tools/opening.cjs) */
  wanted(): [unit: string, score: number][];
  /** the files that this open read one after another before the first unit (`opening.early` of the document) */
  readonly early: readonly string[];
  /** n frames back to back, each waited for on the GPU: wall ms each, and the GPU ms the timestamps measured */
  bench(n: number): Promise<{ wall: number[]; gpu: number[] }>;
  /** the end: the frame loop stops, every fetch is aborted, every GPU allocation is freed, the Device is disposed
   *  and the WebGPU device destroyed; `stats().gpu.total` is then 0. A second call does nothing. */
  close(): Promise<void>;
}

const json = <T>(b: Uint8Array): T => JSON.parse(new TextDecoder().decode(b)) as T;
/** a page's depth in its asset's dependency graph (the root page 0): parents are registered before children */
/** B3: a model the cluster pages draw: it has no leaf cards (not in cluster pages yet) and each of its mesh parts is in
 *  the index */
// B3b part 2: models with leaf cards only when the host asks (`cards`): their cards are card clusters and their far
// levels voxels, but the cards have no level between the source cards and the voxels, so a wide view wants every crown
// within about 75 m at full card detail (deep: 922 pages wanted, the 512-slot pool full; PROGRESS B3b part 2)
// engine-geo/2: a model with an assembly in the index is drawn from cluster pages without the `cards` switch (its
// assembly's part instances and aggregate voxels replace the store's leaf cards). Library parts are not the model's parts.
const clusterable = (m: { name: string; parts: readonly { cards?: unknown; lods: readonly unknown[] }[] }, A: GeoAsset, cards: boolean): boolean => {
  const asm = !!A.assembly?.models.some((x) => x.model === m.name);
  return m.parts.every((p, k) => (cards || asm || !p.cards) && A.parts.some((g) => !g.lib && g.model === m.name && g.part === k));
};
// B3b part 1: memoised. Without the memo the walk visits every path of the DAG (385 of 615 pages have 2 or more
// dependencies) and the sort below calls it O(n log n) times: 13.4-14.5 s of main thread before the programs mark.
const depthsOf = (A: GeoAsset): Int32Array => {
  const d = new Int32Array(A.pages.length).fill(-1);
  const at = (k: number, seen: number): number => { if (d[k]! >= 0) return d[k]!; const p = A.pages[k]!.deps; const v = p.length && seen < 64 ? 1 + Math.max(...p.map((x) => at(x, seen + 1))) : 0; d[k] = v; return v; };
  for (let k = 0; k < A.pages.length; k++) at(k, 0);
  return d;
};

/** what a unit's kind is called in the loading log */
const ROW_OF: Readonly<Record<string, RowName>> = { terrain: 'terrain', images: 'textures', tile: 'textures', mesh: 'geometry', instances: 'instances' };

export async function open(canvas: HTMLCanvasElement, o: OpenOptions): Promise<Engine> {
  try { return await openEngine(canvas, o); } catch (e) { o.loading?.fail(String((e as Error)?.message ?? e)); throw e; }
}
async function openEngine(canvas: HTMLCanvasElement, o: OpenOptions): Promise<Engine> {
  const t0 = performance.now(), marks: Record<string, number> = {}, stamp = (k: string) => { marks[k] = Math.round(performance.now() - t0); };
  // B3 item 0c: the device opens while the page's first files (programs, scene, catalog) come
  const log = o.loading, rowAt = new Map<string, readonly [row: RowName, n: number]>(); log?.begin('gpu');
  const gpuP = openGpu(canvas, { copySrc: !!o.readable, ...(o.without ? { without: o.without } : {}) }).then((g) => {
    stamp('gpu'); if (log) { log.pipelines = () => pipelinesOf(g); log.about = () => [g.info.vendor, g.info.architecture].filter(Boolean).join(' '); } return g;
  });
  gpuP.catch((e: unknown) => { log?.fail(String((e as Error)?.message ?? e), 'gpu'); });
  /** the engine's error, and the loading log's */
  const broke = (why: unknown, row?: RowName): void => { error = String((why as Error)?.message ?? why); log?.fail(error, row); };
  // the browser's fetch, and the log told of it while a page shows it
  const net: typeof browserFetch = async (url, fo) => {
    if (!log || log.closed) return browserFetch(url, fo);
    const [row, n] = rowAt.get(url) ?? ['scene', null], f = log.file(url, row, n);
    try { const b = await browserFetch(url, { ...fo, progress: (x, all) => { f.got(x, all); fo.progress?.(x, all); } }); f.end(b.length); return b; } catch (e) { f.end(null, !fo.signal.aborted); throw e; }
  };
  let pageReq = 0, pageBytes = 0, error: string | null = null;
  const never = new AbortController().signal;
  // the files the open reads one after another; with an opening list they are on their way together (`soon`)
  const read1: string[] = [], soon = new Map<string, Promise<Uint8Array>>(), fetch1 = (u: string, reload = false) => net(u, { timeoutMs: 30000, reload, signal: never });
  const get = async (u: string, reload = false): Promise<Uint8Array> => { const p = reload ? undefined : soon.get(u); soon.delete(u); if (!reload) read1.push(u); const b = await (p ? p.catch(() => fetch1(u)) : fetch1(u, reload)); pageReq++; pageBytes += b.length; return b; };
  // the instance tables of several assets may lie in one packed file: fetched once
  const once = new Map<string, Promise<Uint8Array>>(), getOnce = (u: string): Promise<Uint8Array> => { let p = once.get(u); if (!p) once.set(u, p = get(u)); return p; };
  /** a file of the cluster store the scene cannot do without: damaged, it is fetched once more past the caches, then the open stops */
  const getSound = async <T>(u: string, read: (b: Uint8Array) => T | Promise<T>, at = ''): Promise<T> => {
    try { try { return await read(await getOnce(u)); } catch (e) { if (!(e instanceof DamagedFile)) throw e; return await read(await get(u, true)); } } catch (e) { closeGpu(gpu); throw new Error(at + (e as Error).message); }
  };
  const sceneUrl = typeof o.scene === 'string' ? new URL(o.scene, location.href).href : new URL(o.scene.base, location.href).href;
  const [packsAll, doc] = await Promise.all([get(new URL(o.programs ?? 'programs.json', location.href).href).then((b) => json<Record<string, unknown>>(b)), typeof o.scene === 'string' ? get(sceneUrl).then((b) => json<SceneDoc>(b)) : Promise.resolve(o.scene.doc)]);
  for (const p of doc.opening ? [doc.opening.file.p, ...doc.opening.early ?? []] : []) { const u = new URL(p, sceneUrl).href; if (!soon.has(u)) { const f = fetch1(u); f.catch(() => undefined); soon.set(u, f); } }
  // the catalog and the indexes that the document names are on their way with it too: none of them has to wait for the one before it
  for (const [p, base] of [['catalog.json', new URL((o.store ?? doc.store).replace(/\/?$/, '/'), sceneUrl).href], ...(o.geometry?.mode === 'lod' ? [] : [[o.geometry?.index ?? doc.geometry?.index, o.geometry?.index ? location.href : sceneUrl], ...(o.geometry?.tiles === false ? [] : [[o.geometry?.tileIndex ?? doc.textures?.index, o.geometry?.tileIndex ? location.href : sceneUrl]])])] as [string | undefined, string][]) { const u = p ? new URL(p, base).href : ''; if (u && !soon.has(u)) { const f = fetch1(u); f.catch(() => undefined); soon.set(u, f); } }
  // (a hint: a list that does not come or is damaged is no list)
  const openingP = doc.opening ? get(new URL(doc.opening.file.p, sceneUrl).href).then((b) => { checkStored(b, doc.opening!.file); return readOpening(json<unknown>(b)); }).catch((e: unknown) => { console.warn(`opening list, left out: ${String((e as Error)?.message ?? e)}`); return null; }) : Promise.resolve(null);
  const storeUrl = new URL((o.store ?? doc.store).replace(/\/?$/, '/'), sceneUrl).href;
  const cat = json<Catalog>(await get(new URL('catalog.json', storeUrl).href)); stamp('files');
  const gpu: Gpu = await gpuP;
  const nav = navigator as Navigator & { userAgentData?: { mobile?: boolean }; deviceMemory?: number };
  const found = tierOf({ userAgent: nav.userAgent, mobile: nav.userAgentData?.mobile ?? false, adapterMaxBuffer: gpu.limits.maxBufferSize, fallback: gpu.info.fallback, ...(nav.deviceMemory ? { deviceMemoryGB: nav.deviceMemory } : {}), override: o.tier ?? '' }), low = !!o.low && found.name === 'phone', tier = low ? LOW : found, maxPixels = low ? Math.min(o.maxPixels || Infinity, LOW.maxPixels) : o.maxPixels;
  // the store check with the device's tier: the contract's size limits of a mesh file and an image (B2.1 item 5)
  const storeBad = checkAgainstStore(doc, cat as unknown as Parameters<typeof checkAgainstStore>[1], TIER_NAMES.find((t) => t === tier.name)); if (storeBad.length) { closeGpu(gpu); throw new Error(storeBad.join('; ')); }
  const { scene, inline } = toInternal(doc), backlog = tier.frame ? watch(gpu) : null;
  // a tier with a frame ceiling: the loads and the frames wait while the GPU is behind (gpu/backlog.ts)
  const pace = backlog ? new Pace(backlog, () => done(gpu), (ms) => new Promise((ok) => setTimeout(ok, ms))) : null;
  // B3: the cluster store's index, when the document or the host names one and the mode is not 'lod'
  const geoAt = o.geometry?.index ? new URL(o.geometry.index, location.href).href : doc.geometry?.index ? new URL(doc.geometry.index, sceneUrl).href : null;
  const geo = geoAt && o.geometry?.mode !== 'lod' ? await getSound(geoAt, (b) => readGeoIndex(b, geoAt) as GeoIndex) : null;
  // B2: with block compression the images of a material hold at most 3 B a texel together, 1.5 B an image (B2.1:
  // colour BC1 0.5 or BC3 1, the planes two BC5 2), and its load holds the encode scratch for a while (ground.ts
  // loadScratch): both go into the unit's figures
  const blocks = blocksOf(gpu.caps, o.textures?.bc !== false), inBlocks = !!blocks;
  // the index of the scanned rocks' texture tiles, when the document or the host names one
  const texAt = o.geometry?.tiles === false || !geo ? null : o.geometry?.tileIndex ? new URL(o.geometry.tileIndex, location.href).href : doc.textures ? new URL(doc.textures.index, sceneUrl).href : null;
  const tex = texAt ? await getSound(texAt, (b) => readTileIndex(b, texAt)) : null;
  let man = tables(cat, scene);
  // B3: the scene's models the cluster store holds (asset id and model name), each with its asset's place in the index
  const clustered = new Map<number, number>(), geoList = geo ? geoAssets(geo) : [];
  // (the light of the volumes knows only what is in cluster pages: without the leaves the ground under trees is as bright as a field)
  const cardsToo = !!o.geometry?.cards || (o.render?.gi ?? 0) > 0;
  if (geo) man.models.forEach((m, mi) => { if (!((scene.perModel[mi] ?? 0) > 0)) return; const ai = geoList.findIndex((a) => a.id === m.asset); if (ai >= 0 && clusterable(m, geoList[ai]!, cardsToo)) clustered.set(mi, ai); });
  // the first images of the clustered assets and of the grounds come from the index's one file, when it has one: their files in
  // the store also hold the coarsest LOD and the cards, which are then not drawn. The models keep their order
  const firstFile = geo?.first && geoAt ? { p: new URL(geo.first.p, new URL('./', geoAt)).href, n: geo.first.n, ...(geo.first.h !== undefined ? { h: geo.first.h } : {}) } : null;
  if (geo?.first && firstFile) {
    const lod = new Set(man.models.filter((_, mi) => (scene.perModel[mi] ?? 0) > 0 && !clustered.has(mi)).map((m) => m.asset)), assets = { ...cat.assets };
    for (const [id, im] of Object.entries(geo.first.images)) {
      const A = assets[id]; if (!A || lod.has(id) || im.length !== A.materials.length) continue;
      assets[id] = { ...A, files: [...A.files, firstFile], materials: A.materials.map((m, k) => { const r = im[k]; return r ? { ...m, first: { ...m.first, f: A.files.length, c: [r[0], r[1]], n: [r[2], r[3]] } } : m; }) };
    }
    man = tables({ ...cat, assets }, scene);
  }
  // engine-geo/2: the part-instance files of the clustered models' assemblies (small: fetched with the index, decoded here)
  const assemblies = new Map<string, AssemblyData>();
  if (geoAt) await Promise.all([...clustered].map(async ([mi, ai]) => {
    const A = geoList[ai]!, name = man.models[mi]!.name, rec = A.assembly?.models.find((x) => x.model === name); if (!rec) return;
    assemblies.set(assemblyKey(A.id, name), await getSound(new URL(rec.inst.p, new URL('./', geoAt).href).href, (b) => openInstances(sliceOf(b, rec.inst), rec.inst, A.parts, inflate), `cluster index ${geoAt}, asset ${A.id}: `));
  }));
  const units = sceneUnits(man, scene, storeUrl, sceneUrl, { ...(inBlocks ? { texel: 1.5, scratch: (S: number, alpha: boolean) => loadScratch(S, alpha ? 'bc3-rgba-unorm' : 'bc1-rgba-unorm') } : { scratch: (S: number) => loadScratch(S, 'rgba8unorm') }), clustered: new Set(clustered.keys()), side: LIMITS.imageSide[TIER_NAMES.find((t) => t === tier.name) ?? 'desktop'] }), info = modelInfo(man, scene, { imp: false });
  // the cluster pages of the clustered models' assets: one unit each, registered parents first (a page's parent is the
  // first page it depends on; the root page of an asset is a first unit)
  const geoBase = geoAt ? new URL('./', geoAt).href : '', pageUnits = new Map<string, number>(), pageRecs = new Map<string, readonly [GeoPageRec, GeoAsset]>();
  // a packed file's bytes: up to the end of the last page in it
  const packBytes = new Map<string, number>(); for (const A of geoList) for (const P of A.pages) packBytes.set(P.p, Math.max(packBytes.get(P.p) ?? 0, (P.at ?? 0) + P.n));
  { const usedAssets = new Set(clustered.values()); let g = 0;
    geoList.forEach((A, ai) => {
      const k0 = g; g += A.pages.length; if (!usedAssets.has(ai)) return;
      const dep = depthsOf(A), order = A.pages.map((_, k) => k).sort((a, b) => dep[a]! - dep[b]! || a - b);
      for (const k of order) { const P = A.pages[k]!, id = pageId(A.id, k); pageUnits.set(id, k0 + k); pageRecs.set(id, [P, A]); (units.specs as UnitSpec[]).push({ id, kind: 'mesh', files: [{ url: new URL(P.p, geoBase).href, n: packBytes.get(P.p)! }], gpuBytes: 65536, pool: 'pages', ...(P.deps.length ? { parent: pageId(A.id, P.deps[0]!), needs: P.deps.map((d) => pageId(A.id, d)) } : { first: true }) }); }
    }); }
  const pageList = [...new Set(clustered.values())].flatMap((ai) => geoList[ai]!.pages), pageSlots = slotCount(low ? slotsOf(tier.name, doc.geometry?.slots ?? 512) : o.geometry?.slots || slotsOf(tier.name, doc.geometry?.slots), pageList.filter((p) => !p.deps.length).length, pageList.length);
  // the texture tiles: one unit each, the coarsest of a piece a first unit and the parent of the rest. The levels between are not
  // asked for on the way: what the picture wants comes at once, over the coarsest
  // (the scene's repeating detail is the first piece: the shader finds its tile in the first word of the table)
  const rockIds = tex ? [...new Set(clustered.values())].map((ai) => geoList[ai]!.id).filter((id) => tex.assets[id]) : [], grain = rockIds.length ? doc.textures?.detail : undefined;
  if (grain && tex!.assets[grain.piece]?.size !== tex!.tile) throw new Error(`textures.detail: ${grain.piece} is no piece of one tile in ${doc.textures!.index}`);
  const rocks = tex ? tileList(tex, [...(grain ? [grain.piece] : []), ...rockIds]) : null, tileUnits = new Map<string, TileRef>();
  const nTiles = rocks?.pieces.length ? tileSlots(tier.name, inBlocks, low ? (doc.textures?.slots ?? 256) / 2 : o.geometry?.tileSlots || doc.textures?.slots, rocks.pieces.length, rocks.total, gpu.limits.maxTextureArrayLayers) : 0;
  if (rocks && nTiles) {
    const base = new URL('./', texAt!).href, bytes = tileSlotBytes(tex!.tile + 2 * tex!.edge, inBlocks), root = new Map<string, string>();
    for (const t of [...rocks.tiles].sort((a, b) => b.l - a.l)) {
      const id = tileId(t.asset, t.l, t.y, t.x), up = root.get(t.asset); if (up === undefined) root.set(t.asset, id);
      tileUnits.set(id, t); (units.specs as UnitSpec[]).push({ id, kind: 'tile', files: [{ url: base + t.path, n: t.file ?? t.n }], gpuBytes: bytes, pool: 'tiles', ...(up === undefined ? { first: true } : { parent: up, spare: SPARE }) });
    }
  }
  let tiles: TileSet | null = null;
  // B2.1 item 2: the manager starts before the device's programs and the plant raster are made, so the first
  // picture's files come (and their images decode) meanwhile; a load waits for that setup (`setup`)
  let setupDone: () => void = () => {}; const setup = new Promise<void>((ok) => { setupDone = ok; });
  let ledgerNow = (): number => 0, bytesNow = (_id: string): number => 0;   // (the manager asks before the device is open)
  const gm = man.ground.map((g) => man.materials[g.mat]!);
  const firstOfGround = new Map<number, number[]>(); gm.forEach((m, i) => firstOfGround.set(m.first.f, [...(firstOfGround.get(m.first.f) ?? []), i]));
  const pairsOfFirst = new Map<number, string[]>(); for (const t of units.pairs) { const f = man.materials[t.mat]!.first.f; pairsOfFirst.set(f, [...(pairsOfFirst.get(f) ?? []), t.key]); }
  type H = TexturePair | MeshRun | InstanceRun | PageRun | TileRun | null;
  const records = [...man.files, scene.height.file, scene.mix?.map?.file ?? null, ...scene.plants.files.filter(Boolean)];
  // keyed by the path without its leading ./ and ../ steps: a file's URL ends with that (a scene's own files may sit
  // beside another folder, `../site/scenes/...`)
  const recOf = new Map<string, { z?: number }>(); for (const r of records) if (r) recOf.set(r.p.replace(/^(\.\.?\/)+/, ''), r);
  const fileIx = new Map<string, number>(); man.files.forEach((r, i) => fileIx.set('first:' + r.p, i));
  // close(): every load, frame, read and bench in progress is held in `work`; close() waits for all of them before
  // it closes the device, and each of them stops at its next step once `closed` is set (B2.1 item 1)
  // B2.1 item 2: the images are decoded as soon as their files come (createImageBitmap works off the page's
  // thread), not when their load gets its turn: the fetcher starts the decodes, the load takes them
  const cutsOf = new Map<string, (readonly [number, number])[]>();
  const whole = [[0, -1] as const];
  // the images a tier takes at less than their size: what their decode makes of them
  const fitOf = new Map<string, readonly [number, number]>();
  for (const sp of units.specs) { const I = units.images.get(sp.id); if (I && I.size * I.div < man.materials[I.pair.mat]!.size) { fitOf.set(sp.files[0]!.url, [I.size, I.size]); fitOf.set(sp.files[1]!.url, [2 * I.size, 1.5 * I.size]); } }
  // the image files whose record names a checksum: checked before their pictures are drawn with
  const sumOfUrl = new Map<string, FileRec>(); for (const r of man.files) if (r.h !== undefined) sumOfUrl.set(new URL(r.p, storeUrl).href, r);
  for (const sp of units.specs) {
    if (units.images.has(sp.id) || units.ground.has(sp.id)) for (const f of sp.files) cutsOf.set(f.url, whole);
    // the detail tile's file holds two images
    const im = units.images.get(sp.id), tl = im && im.div === 1 ? man.materials[im.pair.mat]!.tile : undefined; if (tl) cutsOf.set(sp.files[2]!.url, [tl.t, tl.g]);
    const f = fileIx.get(sp.id); if (f === undefined) continue;
    const ms = [...(firstOfGround.get(f) ?? []).map((i) => gm[i]!), ...(pairsOfFirst.get(f) ?? []).map((key) => man.materials[units.pairs.find((t) => t.key === key)!.mat]!)];
    if (ms.length) cutsOf.set(sp.files[0]!.url, ms.flatMap((m) => [m.first.c, m.first.n]));
  }
  const deflated = (url: string) => [...recOf.entries()].some(([k, r]) => !!r.z && url.endsWith('/' + k));
  const decoded = new WeakMap<Uint8Array, Map<number, Promise<ImageBitmap>>>();
  // the packed files of cluster pages: held a while for the pages a moving camera asks for next
  const packUrls = new Set([...packBytes].filter(([p, n]) => geoList.some((A) => A.pages.some((P) => P.p === p && P.at !== undefined && P.n < n))).map(([p]) => new URL(p, geoBase).href));
  const heldPacks = new PackCache((PACK_HELD_MB[tier.name] ?? 32) * 1e6, (url) => packUrls.has(url)), fetchPacked = heldPacks.wrap(net);
  let ahead: Ahead | null = null;
  const fetchAhead: typeof browserFetch = async (url, fo) => {
    const early = fo.reload ? null : ahead?.take(url, fo.signal), b = await (early ? early.catch((e: unknown) => { if (fo.signal.aborted) throw e; return fetchPacked(url, fo); }) : fetchPacked(url, fo)), rs = cutsOf.get(url);
    if (rs && !closed && !deflated(url)) {
      const m = new Map<number, Promise<ImageBitmap>>();
      for (const r of rs) { const p = bitmapOf(r[1] < 0 ? b : b.subarray(r[0], r[0] + r[1]), fitOf.get(url)); p.catch(() => undefined); m.set(r[0], p); }
      decoded.set(b, m);
    }
    return b;
  };
  /** the decode of a file (or of a range of it) the fetcher started, or a decode now. A decode is taken once: a load
   *  closes its bitmaps, and a file two units share comes to both (the second decodes again) */
  const bitmap = (b: Uint8Array, r?: readonly [number, number], fit?: readonly [number, number]): Promise<ImageBitmap> => {
    const m = decoded.get(b), k = r ? r[0] : 0, p = m?.get(k);
    if (p) { m!.delete(k); return p; }
    return bitmapOf(r ? b.subarray(r[0], r[0] + r[1]) : b, fit);
  };
  let closed = false;
  const work = new Set<Promise<unknown>>();
  const held = <T>(p: Promise<T>): Promise<T> => { work.add(p); const end = () => { work.delete(p); }; p.then(end, end); return p; };
  const alive = () => { if (closed) throw new Error('the engine is closed'); if (lost) throw new Error(error!); };
  // the browser took the device away: no frame can come. The loss is the engine's error, the frame loop and the fetches stop
  let lost = false;
  void gpu.lost.then((why) => { if (closed) return; lost = true; broke(`the GPU device is lost (${why})${backlog ? `, ${backlog.report()}` : ''}`, 'gpu'); gpu.errors.push(error!); rm.close(); });
  const ceilingMB = low ? tier.budget / 1e6 : o.budget || tier.budget / 1e6;
  const rm = new ResourceManager<H>({ fetch: fetchAhead, clock: browserClock, par: o.par ?? 32, par0: o.par0 ?? 48, uploads: 12, uploadBytes: true, budget: { high: ceilingMB * 1e6, low: ceilingMB * 0.9e6 }, pools: { pages: { slots: pageSlots }, ...(nTiles ? { tiles: { slots: nTiles } } : {}) }, ledgerTotal: () => ledgerNow(), load: (u, b) => setup.then(() => pace ? pace.run(() => load(u, b)) : load(u, b)), landed: (u, h) => landed(u, h), unload: (u, h) => unload(u, h), bytesOf: (u) => bytesNow(u.id), freeRun: (u) => eg.freeOwner(u.id), without: (u, _, rest) => { const t = tileUnits.get(u.id); if (t) tiles?.without(t, rest); }, damaged: (u, e) => { const g = pageUnits.get(u.id); if (g !== undefined) clusters?.plan.lose(g); console.warn(`damaged file, left out: ${e}`); }, fatal: (u, e) => { broke(`${u.id}: ${e.message}`, ROW_OF[u.kind]); } });
  const ix = new Map<string, number>(); for (const s of units.specs) ix.set(s.id, rm.register(s));
  if (log) {
    for (const s of units.specs) for (const f of s.files) if (!rowAt.has(f.url)) rowAt.set(f.url, [ROW_OF[s.kind] ?? 'scene', f.n]);
    log.coming = function* () { for (const s of rm.coming()) yield { row: ROW_OF[s.kind] ?? 'scene', files: s.files }; };
  }
  // the opening view's units, asked for from the start: their files come at once, whatever waits for whatever, after those of the first picture
  const early = read1.slice(typeof o.scene === 'string' ? 2 : 1);
  const openingView = o.view !== undefined && Object.hasOwn(doc.views, o.view) ? o.view : doc.firstView, lists = await inTime(openingP), sizeNow = () => o.size ?? targetSize([canvas.clientWidth, canvas.clientHeight], devicePixelRatio, tier, gpu.limits.maxTextureDimension2D, maxPixels);
  let openedAt = doc.views[openingView]!.pos;
  const listOf = (view: string) => openingWants(lists, view, sizeNow()).filter(([id]) => ix.has(id)), opening = listOf(openingView), openingUntil = { at: opening.length ? Infinity : 0 };
  if (opening.length) { rm.applyNeeds(opening.map(([id]) => ix.get(id)!), opening.map(([, s]) => s)); const filesOf = new Map(units.specs.map((s) => [s.id, s.files])); ahead = new Ahead([...units.specs.filter((s) => s.first).map((s) => s.id), ...opening.map(([id]) => id)].flatMap((id) => filesOf.get(id)!.map((f) => f.url)), 32, (url, signal) => fetchPacked(url, { timeoutMs: 30000, reload: false, signal })); }
  rm.pump();
  // the painting of the rocks' weather: its file is asked for behind the others, and waits for no pipeline
  const aged = !!geo && clustered.size > 0 && !!rocks && nTiles > 0 && !!doc.weather && o.render?.weather !== 0, art = aged ? doc.weather!.painting?.file : undefined, artP = art ? get(new URL(art.p, sceneUrl).href) : null; artP?.catch(() => undefined);
  // the JSON boundary: programs.json is the manifest tools/gen_program_types.ts typed (src/gpu/program-types.ts)
  const packs = packsAll as { readonly [K in keyof ProgramBindings]: Pack<ProgramBindings[K]> };
  const raw = packsAll as unknown as Record<'mesh' | 'cull' | 'place' | 'bcenc' | 'etcenc' | 'clusters' | 'vis' | 'hzb' | 'post' | 'gi' | 'giplan' | 'contact' | 'tiles' | 'air' | 'sand' | 'weather' | 'steamair' | 'steam' | 'pool', RasterPack>;
  const eg = await openEngineGpu(gpu, { sky: packs.sky, terrain: packs.terrain, texprep: packs.texprep }); stamp('programs'); log?.end('gpu');
  if (log) log.memory = () => ({ total: eg.ledger.total, peak: eg.ledger.peak, ceiling: ceilingMB * 1e6, parts: Object.entries(eg.ledger.byCategory()).filter(([, b]) => b > 0).sort((a, b) => b[1] - a[1]) });
  const prep = prepPipelines(eg, { pack: blocks === 'etc2' ? raw.etcenc : raw.bcenc, kind: blocks, measure: !!o.textures?.check }); stamp('device');
  ledgerNow = () => eg.ledger.total; bytesNow = (id) => eg.alloc.bytesOf(id);
  let sun = { dir: doc.sun.dir as readonly number[], color: doc.sun.color as readonly number[] };

  // ---- the terrain's textures, the detail records, the shadow map, the shade cover
  const GS = gm[0]!.size;
  const groundPairs = new Map<number, TexturePair>();
  const shownGround = () => groundPairs.get(Math.min(...groundPairs.keys()))!;
  // B3 item 0c: the ground's first pair is rgba8 (no block encode before the first picture: the encoder's pipelines and
  // four encodes were on its path); its finer steps are block-encoded as before
  groundPairs.set(FIRST, new TexturePair(eg, GS / FIRST, gm.length, FIRST, 'first:ground', undefined, gm.some((m) => m.alpha)));
  const DL = Math.max(man.detail.layers, 1);
  const gainTex = eg.layered({ size: [128, 128, DL], format: 'rg8unorm', mipLevelCount: 1 }, 'images', 'detail'), tileTex = eg.layered({ size: [128, 128, DL], format: 'rgba8unorm', mipLevelCount: 2 }, 'images', 'detail');
  const SHN = tier.shadow, nearMaps = new NearMaps(fourMaps(tier, o.render?.shadowEdge, o.render?.shadowSwitch), SHN), shadowTex = eg.layered({ size: [SHN, SHN, nearMaps.many ? NEAR_LAYERS : 2], format: 'depth32float', mipLevelCount: 1 }, 'shadow', 'shadow');
  const coverTex = eg.texture({ size: [CN, CN], format: 'r8unorm' }, 'terrain', 'cover');
  const hzbDummy = eg.rawTexture({ size: [1, 1], format: 'r32float', usage: 4 /* TEXTURE_BINDING */, label: 'no pyramid' }, 4, 'culling', 'meshes');
  const smp = eg.aniso(8), smpTile = eg.sampler({ filter: 'linear', mipmapFilter: 'linear', address: 'repeat' }), shadowSmp = eg.sampler({ compare: 'less-equal', filter: 'linear' });
  const putDetail = (l: number, det: Uint8Array) => {
    const tile = det.subarray(32768, 98304), half = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) for (let c = 0; c < 4; c++) { const i = (y * 2 * 128 + x * 2) * 4 + c; half[(y * 64 + x) * 4 + c] = (tile[i]! + tile[i + 4]! + tile[i + 512]! + tile[i + 516]! + 2) >> 2; }
    gainTex.write(det.subarray(0, 32768), { layer: l }); tileTex.write(tile, { layer: l }); tileTex.write(half, { layer: l, mipLevel: 1 });
  };
  const gainsAt = (m: { again?: readonly number[] }, div: number) => m.again?.map((_, i) => m.again![Math.min(i + Math.log2(div), m.again!.length - 1)]!);

  // ---- the picture chain: the scene's passes draw light, one sample a pixel for the temporal filter or without it, else four
  const smooth: Smooth = SMOOTH.find((s) => s === o.render?.smooth) ?? (tier.samples > 1 ? 'msaa' : 'none'), S = smooth === 'msaa' ? 4 : 1, formats = sceneFormats(smooth, gpu.caps);
  const drawnPart = smooth === 'taa' ? Math.min(Math.max(o.render?.scale || 1, 0.5), 1) : 1;
  const DEPTH = 'depth32float', drawFs = smooth === 'taa' ? 'fsMoved' : 'fs';
  // the pipelines that the first picture waits for, asked for before those of the meshes: the browser makes them in the order they come
  // (a scene with bare ground draws that: the other pipeline is made when it is asked for)
  const sandOn = !!doc.terrain.sand && (o.render?.sand ?? -1) !== 0, terrainPipe = () => counted(gpu, eg.programs.terrain.render({ vertex: 'vs', fragment: drawFs, targets: [...formats], depth: { format: DEPTH, compare: 'less', write: true }, primitive: { cullMode: 'none' }, multisample: { count: S } })), pTerrainP = sandOn ? null : terrainPipe();
  const pSkyP = counted(gpu, eg.programs.sky.render({ vertex: 'vs', fragment: drawFs, targets: [...formats], depth: { format: DEPTH, compare: 'less-equal', write: false }, multisample: { count: S } }));
  pTerrainP?.catch(() => undefined); pSkyP.catch(() => undefined);
  const sandPipes = sandOn ? sandPipelines(eg.raster, raw.sand, { samples: S, formats, moved: smooth === 'taa' }) : null;
  const post = new PostChain(eg, raw.post, { smooth, canvas: gpu.format, ...((o.render?.exposure ?? doc.exposure) ? { exposure: o.render?.exposure ?? doc.exposure! } : {}), ...(o.render?.bloom !== undefined ? { bloom: o.render.bloom } : {}) }); post.ready.catch((e: unknown) => { broke(e, 'shaders'); });

  // ---- meshes and instances (units/meshes.ts)
  // pools grow by fixed chunks while the ledger stays under the ceiling (a refusal is PoolFull: the manager evicts)
  const giOn = !low && (o.render?.gi ?? 0) > 0, giTex = giTextures(eg, giOn);
  const { giAt: _, ...giSeen } = giTex.views, ownGi = { ...deviceOwn(giSeen), giAt: deviceBuffer(giTex.at) };
  const mesh = new MeshRaster(eg, gpu, raw, man, scene, info, { formats, samples: S, view: { shadows: 1, occ: 0, socc: 1, sshift: 0 },
    pools: POOL_SIZES[tier.name] ?? POOL_SIZES['desktop']!, canGrow: (bytes) => eg.ledger.total + bytes <= ceilingMB * 1e6,
    shared: { gain: arrayView(gainTex.texture), tile: arrayView(tileTex.texture), shadow: arrayView(shadowTex.texture), cover: viewOf(texOf(coverTex)), smp, smpTile: eg.nativeSampler('tile'), shadowSmp: eg.nativeSampler('shadow'), hzb: viewOf(hzbDummy), gi: giTex.views }, clustered: new Set(clustered.keys()) });
  tiles = rocks && nTiles ? new TileSet(eg, raw.tiles, tex!, rocks, nTiles, prep.enc, doc.textures?.tint, grain ?? null, o.render?.weather !== 0 ? doc.weather?.relief : undefined) : null; tiles?.ready.catch((e: unknown) => { broke(e, 'shaders'); });
  // B3: the cluster raster (page pool of fixed 64 KiB slots, the cut on the GPU, the clusters drawn by vsCluster)
  // stage vis: the compute raster where the device has the 64-bit atomics (its module does not compile without them)
  const visOn = gpu.caps.atomicVec2u && o.geometry?.raster !== 'hw';
  const clusters = geo && clustered.size ? new ClusterRaster(eg, { clusters: raw.clusters, mesh: raw.mesh, ...(visOn ? { vis: raw.vis } : {}), ...(o.geometry?.occlusion !== false ? { hzb: raw.hzb } : {}) }, geo, man, mesh, clustered, { formats, samples: S, sun: SHN, room: tier.name !== 'phone', trim: tier.name !== 'phone' && o.geometry?.trim !== false, slots: pageSlots, canGrow: (bytes) => eg.ledger.total + bytes <= ceilingMB * 1e6, mode: o.geometry?.mode === 'mesh' || o.geometry?.mode === 'voxel' ? o.geometry.mode : 'auto', assemblies, tiles, aged }) : null;
  if (clusters && o.geometry?.occlusion !== undefined) clusters.occlusion = o.geometry.occlusion;
  mesh.ready.catch(() => undefined); stamp('raster');
  // the image sets of the meshes' materials: a pair of textures per set of materials with the same images, a ladder of steps
  const matsOf = new Map<string, number[]>();
  for (const t of units.pairs) matsOf.set(t.key, man.materials.map((_m, i) => i).filter((i) => { const m = man.materials[i]!; return m.tex + '|' + (m.again ?? []).join(',') === t.key && m.first.size * FIRST === m.size; }));
  const pairSteps = new Map<string, Map<number, TexturePair>>();
  const noTile = eg.layered({ size: [1, 1, 1], format: 'rgba8unorm', mipLevelCount: 1 }, 'images', 'detail', 'no tile'); noTile.write(new Uint8Array(4), { layer: 0 });
  const showPair = (key: string) => {
    const steps = pairSteps.get(key); if (!steps || !steps.size) return;
    const t = steps.get(Math.min(...steps.keys()))!, [color, nra, ro] = t.views();
    for (const mi of matsOf.get(key) ?? []) {
      if (!man.materials[mi]!.tile) { mesh.setTexture(mi, color, nra, ro); continue; }
      // the detail tile is over the full image alone: a coarser step is drawn with a tile of no strength
      const g = t.tile; mesh.setTexture(mi, color, nra, ro, arrayView((g ? g.gain : noTile).texture), arrayView((g ? g.tile : noTile).texture));
    }
  };
  const firstPair = new Map<string, TexturePair>();
  for (const t of units.pairs) { const m = man.materials[t.mat]!; const p = new TexturePair(eg, m.first.size, 1, FIRST, 'first:tex:' + t.key, prep, !!m.alpha); firstPair.set(t.key, p); pairSteps.set(t.key, new Map([[FIRST, p]])); }
  // the scene's height samples on the GPU (metres, r32float: the terrain grid and the placement kernel read them,
  // lib-common terrainHeight) and its weight map (the ground mix; 1 x 1 when the scene has none)
  let heights: Uint16Array | null = null, heightTex: Texture | null = null, mixTex: Texture | null = null;
  let heightLanded: () => void = () => {}; const heightReady = new Promise<void>((ok) => { heightLanded = ok; });
  // B3 item 0c: the first frame waits only for the terrain's first units (height, weight map, the ground's first images)
  let mixLanded: () => void = () => {}; const mixReady = new Promise<void>((ok) => { mixLanded = ok; });
  let groundLanded: () => void = () => {}; const groundReady = new Promise<void>((ok) => { groundLanded = ok; });
  let groundLayers = 0;
  const MIX = scene.mix?.map, MIXC = MIX ? (MIX.channels === 1 ? 1 : MIX.channels === 2 ? 2 : 4) : 1;
  const mixFormat = MIXC === 1 ? 'r8unorm' : MIXC === 2 ? 'rg8unorm' : 'rgba8unorm';
  if (!MIX) { mixTex = eg.texture({ size: [1, 1], format: 'r8unorm' }, 'terrain', 'terrain'); mixTex.write(new Uint8Array([0])); mixLanded(); }
  const cellSets = man.models.map(() => new Set<number>()), farWords: Uint32Array[] = [];
  let farDirty = false;

  // ---- the one resource manager: every unit of the scene. A load is one run and returns its handle.
  const load = (u: UnitSpec, rawBytes: readonly Uint8Array[]): Promise<H> => held(loadUnit(u, rawBytes));
  const loadUnit = async (u: UnitSpec, rawBytes: readonly Uint8Array[]): Promise<H> => {
    alive();
    const bytes = await Promise.all(rawBytes.map((b, i) => { const p = u.files[i]!.url, rec = [...recOf.entries()].find(([k]) => p.endsWith('/' + k))?.[1]; return rec?.z ? inflate(b) : Promise.resolve(b); }));
    alive();
    if (u.id === 'first:height') {
      const n = scene.height.n, h = decodeHeight(bytes[0]!, n);
      // a height file in another encoding decodes to random jumps: the scene is refused with the figures (B2.1 item 6)
      const bad = checkHeightField(h, n, scene.size, scene.height.min, scene.height.max, 'terrain.height.file ' + scene.height.file.p); if (bad.length) { error = bad.join('; '); throw new Error(error); }
      const k = (scene.height.max - scene.height.min) / 65535, m = new Float32Array(n * n);
      for (let i = 0; i < n * n; i++) m[i] = h[i]! * k + scene.height.min;
      const t = eg.texture({ size: [n, n], format: 'r32float' }, 'terrain', u.id); t.write(new Uint8Array(m.buffer));
      heights = h; heightTex = t; mesh.heightView = viewOf(texOf(t)); heightLanded(); return null;
    }
    if (u.id === 'first:mix' && MIX) {
      const n = MIX.n, c = MIX.channels, src = bytes[0]!, px = new Uint8Array(n * n * MIXC);
      for (let i = 0; i < n * n; i++) for (let j = 0; j < c; j++) px[i * MIXC + j] = src[i * c + j]!;
      const t = eg.texture({ size: [n, n], format: mixFormat }, 'terrain', u.id); t.write(px); mixTex = t; mixLanded(); return null;
    }
    const pg = pageUnits.get(u.id);
    if (pg !== undefined) { if (!clusters) return null; const [P, A] = pageRecs.get(u.id)!, r = clusters.putPage(pg, await openPage(sliceOf(bytes[0]!, P), P, A.pages.length, A.parts.length, inflate), u.id); await eg.check(); return r; }
    const tr = tileUnits.get(u.id);
    if (tr) { if (!tiles) return null; const r = await tiles.load(tr, bytes[0]!); try { await eg.check(); } catch (e) { tiles.drop(r); throw e; } return r; }
    const far = units.far.find((p) => u.id === 'first:' + p.file.p);
    if (far || units.tiles.has(u.id)) await heightReady;
    alive();
    if (far) { const d = decodePlants(bytes[0]!, far.from, far.span, far.file.p); farWords.push(d.words); addCells(cellSets, d.words); farDirty = true; return mesh.putInstances(d.words, d.runs, u.id, far.file.p); }
    const tile = units.tiles.get(u.id);
    if (tile) { const d = decodePlants(bytes[0]!, tile.from, tile.span, tile.file.p); return mesh.putInstances(d.words, d.runs, u.id, tile.file.p); }
    if (u.first) {
      const f = fileIx.get(u.id)!; if (firstFile && u.files[0]!.url === firstFile.p) checkStored(bytes[0]!, firstFile); else { const r = sumOfUrl.get(u.files[0]!.url); if (r) checkStored(bytes[0]!, r); }
      if (man.pieces[f]!.length) mesh.putMeshFile(f, bytes[0]!, u.id);
      const two = (m: { first: { c: readonly [number, number]; n: readonly [number, number] } }) => Promise.all([bitmap(bytes[0]!, m.first.c), bitmap(bytes[0]!, m.first.n)]);
      const puts: Promise<void>[] = [];
      for (const gi of firstOfGround.get(f) ?? []) { const m = gm[gi]!; puts.push(two(m).then((b) => groundPairs.get(FIRST)!.put(prep, m, gi, b, gainsAt(m, FIRST))).then(() => { if (++groundLayers === gm.length) groundLanded(); })); }
      for (const key of pairsOfFirst.get(f) ?? []) { const m = man.materials[units.pairs.find((t) => t.key === key)!.mat]!; puts.push(two(m).then((b) => firstPair.get(key)!.put(prep, m, 0, b, gainsAt(m, FIRST))).then(() => showPair(key))); }
      await Promise.all(puts); await eg.check(); return null;
    }
    const L = units.lod.get(u.id);
    if (L) { const r = mesh.putMeshFile(L.f, bytes[0]!, u.id); await eg.check(); return r; }
    if (units.detail.has(u.id)) { const D = units.detail.get(u.id)!; man.detail.files.forEach((f, l) => { if (f === D.f) putDetail(l, bytes[0]!); }); return null; }
    const I = units.images.get(u.id);
    if (I) {
      const m = man.materials[I.pair.mat]!, pair = new TexturePair(eg, I.size, 1, I.div, u.id, prep, !!m.alpha), fit = (k: number) => fitOf.get(u.files[k]!.url);
      try {
        u.files.forEach((f, i) => { const r = sumOfUrl.get(f.url); if (r) checkStored(bytes[i]!, r); });
        await pair.put(prep, m, 0, await Promise.all([bitmap(bytes[0]!, undefined, fit(0)), bitmap(bytes[1]!, undefined, fit(1))]), gainsAt(m, I.div));
        if (I.div === 1 && m.tile) await pair.putTile(prep, m, m.tile, await Promise.all([bitmap(bytes[2]!, m.tile.t), bitmap(bytes[2]!, m.tile.g)]));
        await eg.check();
      } catch (e) { pair.free(); throw e; }
      return pair;
    }
    if (units.ground.has(u.id)) {
      const div = units.ground.get(u.id)!.div, pair = new TexturePair(eg, GS / div, gm.length, div, u.id, prep, gm.some((m) => m.alpha));
      try {
        // B3 item 0a: one layer at a time, so the load holds one layer's encode scratch (the unit's `transient`)
        for (let i = 0; i < gm.length; i++) { const g = gm[i]!; await pair.put(prep, g, i, await Promise.all([bitmap(bytes[2 * i]!), bitmap(bytes[2 * i + 1]!)]), gainsAt(g, div)); alive(); }
        await eg.check();
      } catch (e) { pair.free(); throw e; }
      return pair;
    }
    return null;
  };
  const isPair = (h: H): h is TexturePair => h instanceof TexturePair;
  const landed = (u: UnitSpec, h: H) => {
    if (!isPair(h)) return;
    if (units.ground.has(u.id)) groundPairs.set(h.div, h);
    const I = units.images.get(u.id); if (I) { pairSteps.get(I.pair.key)!.set(h.div, h); showPair(I.pair.key); }
  };
  const unload = (u: UnitSpec, h: H) => {
    if (isPair(h)) {
      if (units.ground.has(u.id) && groundPairs.get(h.div) === h) groundPairs.delete(h.div);
      const I = units.images.get(u.id); if (I && pairSteps.get(I.pair.key)!.get(h.div) === h) { pairSteps.get(I.pair.key)!.delete(h.div); showPair(I.pair.key); }
      h.free();
    } else if (h && 'slot' in h) tiles?.drop(h);
    else if (h && 'lods' in h) mesh.dropMeshFile(h);
    else if (h && 'g' in h) clusters?.dropPage(h);
    else if (h && 'range' in h) mesh.dropInstances(h);
    eg.freeOwner(u.id);
  };
  setupDone();
  const terrainFirst = Promise.all([heightReady, mixReady, groundReady]); let terrainIn = false; void terrainFirst.then(() => { terrainIn = true; });
  await new Promise<void>((ok, bad) => { rm.pump(); const wait = () => { if (error) bad(new Error(error)); else if (terrainIn) ok(); else setTimeout(wait, 10); }; wait(); });
  // the instances the document writes out or gives by a rule: resident from the start (placed on the height samples, here now)
  if (inline.length) { const runs: [number, number][] = []; for (let i = 0; i < inline.length; i += 2) { const m = inline[i + 1]! & 1023, last = runs[runs.length - 1]; if (last && last[0] === m) last[1]++; else runs.push([m, 1]); } mesh.putInstances(inline, runs, 'scene:inline', 'the scene document'); farWords.push(inline); addCells(cellSets, inline); }
  stamp('terrain');
  // the rest of the first units land while frames are drawn: the first frame shows what is here (B3 item 0c); when the
  // last first unit lands, the manager leaves its first-picture mode (firstUnits, below)
  let firstNet = { requests: 0, bytes: 0 }, firstAll = false;
  const firstCheck = () => {
    if (firstAll || rm.firstLeft()) return;
    firstAll = true; stamp('firstUnits'); firstNet = { requests: rm.stats().requests + pageReq, bytes: rm.stats().wireBytes + pageBytes }; rm.firstPictureDone();
  };
  const farAll = () => { const a = new Uint32Array(farWords.reduce((s, w) => s + w.length, 0)); let k = 0; for (const w of farWords) { a.set(w, k); k += w.length; } return a; };
  let allFar = farAll(), cover = makeCover(man, scene, allFar, allFar.length / 2); coverTex.write(cover.texels); farDirty = false;
  const H0 = heights as Uint16Array | null, HT = heightTex as Texture | null, MT = mixTex as Texture | null; if (!H0 || !HT || !MT) throw new Error('no height samples or weight map');
  const HM: Uint16Array = H0;
  const groundC = groundCells(HM, scene, OG), tileBox = tileBoxes(man, scene, info, HM, units.near);
  let ctx: NeedContext = { man, scene, units, info, cells: cellSets.map((s) => [...s]), ground: groundC, tileBox };
  // a far placement unit that lands after the first frame: the shade cover and the need context take its plants
  const farLanded = () => {
    if (!farDirty) return; farDirty = false;
    allFar = farAll(); cover = makeCover(man, scene, allFar, allFar.length / 2); coverTex.write(cover.texels);
    ctx = { man, scene, units, info, cells: cellSets.map((s) => [...s]), ground: groundC, tileBox };
  };

  let weatherIn = false, artIn = false;
  // ---- the indirect light
  const SKY = [0.42, 0.56, 0.78], groundView = () => ({ view: arrayView(groundPairs.get(FIRST)!.color.texture), n: gm.length });
  const gi = giOn ? new GiLight(eg, raw.gi, mesh, clusters, giTex, { scene, height: viewOf(texOf(HT)), ground: groundView, shadow: arrayView(shadowTex.texture), shadowSmp: eg.nativeSampler('shadow'), smp: eg.nativeSampler('tile'), voxel: o.render?.giVoxel || 0.25, ratio: o.render?.giRatio || 4, texel: 2 * farHalf(FRAME_DEFAULTS, scene.size).half / SHN, work: raw.giplan }) : null;
  const contact = giOn ? new Contact(eg, raw.contact, S, giTex.near) : null;
  // ---- the light in the air: over the drawn scene, before the picture chain
  const airOn = (o.render?.air ?? -1) === 1 || ((o.render?.air ?? -1) < 0 && !!doc.sky.air), medium = mediumOf(doc.sky, scene.height.min);
  const air = airOn ? new Air(eg, raw.air, S, formats[0]!, { shadow: arrayView(shadowTex.texture), cover: viewOf(texOf(coverTex)), height: viewOf(texOf(HT)), gi: { giAt: giTex.views.giAt, giA: giTex.views.giA, giR: giTex.views.giR }, giSmp: giTex.views.giSmp, lin: eg.nativeSampler('screen') }, medium) : null;
  air?.ready.catch((e: unknown) => { broke(e, 'shaders'); });
  gi?.ready.catch((e: unknown) => { broke(e, 'shaders'); });
  // ---- still water: a scene without a pool has nothing of it. SEEN: the depth of the picture with the water in it, for what draws after the water. The culling and `contact` keep `depth`
  const water = doc.pools?.length ? new Pool({ eg, pack: raw.pool, samples: S, formats, tier: tier.name, haze: airOn ? [medium.density, medium.falloff, medium.base] : [0, 0, 0], shared: { shadow: arrayView(shadowTex.texture), shadowSmp: eg.nativeSampler('shadow'), cover: viewOf(texOf(coverTex)), lin: eg.nativeSampler('screen'), gi: { ...giTex.views } } }, doc.pools) : null, SEEN = water ? 'surface' : 'depth';
  water?.ready.catch((e: unknown) => { broke(e, 'shaders'); });
  // ---- the steam over warm water: over the light in the air
  const steam = doc.steam && o.render?.steam !== 0 ? new Steam(doc.steam, { eg, packs: raw, samples: S, format: formats[0]!, tier: tier.name, shadow: arrayView(shadowTex.texture), gi: { giAt: giTex.views.giAt, giA: giTex.views.giA, giR: giTex.views.giR }, giSmp: giTex.views.giSmp, medium, depth: SEEN, plain: () => !air?.lit, ...(o.render?.steamCell ? { cell: o.render.steamCell } : {}) }) : null;
  steam?.ready.catch((e: unknown) => { broke(e, 'shaders'); });
  if (log && gi) log.light = () => { const s = gi.stats, d = s.fills + s.traces; return [d, d + s.left[0]! + s.left[1]!]; };
  contact?.ready.catch((e: unknown) => { broke(e, 'shaders'); });

  // ---- the weather over the rocks; its painting comes when it comes
  const weather = clusters?.o.aged ? new Weather(eg, raw.weather, raw.mesh, doc.weather!, man.ground[0]!.metres, scene.size, { bare: sandOn ? man.ground.filter((g) => g.tall).length > 1 ? 2 : 1 : 0, land: viewOf(texOf(HT)), sand: () => texOf(shownGround().color) }) : null;
  if (weather) {
    clusters!.weather = weather; weather.ready.then(() => { weatherIn = true; }, (e: unknown) => { broke(e, 'shaders'); });
    if (art) void held(artP!.then(async (b) => { checkStored(b, art); const m = await bitmapOf(b); await weather.ready; if (closed) m.close(); else await weather.paint(m); }).catch((e: unknown) => { console.warn(`weather.painting: ${String((e as Error)?.message ?? e)}`); }).finally(() => { artIn = true; }));
    else artIn = true;
  } else weatherIn = artIn = true;

  // ---- terrain and sky
  // B3 item 0c: the first frames do not wait for the plant pipelines (they draw the terrain and the sky until then)
  let pTerrain = await pTerrainP; const pSky = await pSkyP; stamp('pipes'); const TAU = o.geometry?.tau || (doc.geometry?.tau ?? 1), VTAU = voxelBound(tier, o.geometry?.vtau); void mesh.ready.then(() => stamp('meshPipes'));
  // the terrain grid: a vertex at each height sample and k - 1 more between two samples, k the least that gives the grid
  // 257 vertices a side, so the grid's flat triangles follow the bilinear ground of groundAt and the placement kernel
  // (a rough 64 x 64 map drawn one vertex a sample was 0.26 m off groundAt at the median, 2.6 m at p99; the error falls
  // as 1 / k^2). A map of 257 to 1025 samples gets one vertex a sample; a finer one 1025 vertices, sampled bilinearly.
  const HN = Math.max(scene.height.n, 2), GRID = HN > 1025 ? 1025 : (HN - 1) * Math.max(1, Math.ceil(256 / (HN - 1))) + 1, gidx: number[] = new Array((GRID - 1) * (GRID - 1) * 6);
  for (let j = 0, k = 0; j < GRID - 1; j++) for (let i = 0; i < GRID - 1; i++) { const a = j * GRID + i, b = a + 1, c = a + GRID, d = c + 1; gidx[k++] = a; gidx[k++] = c; gidx[k++] = b; gidx[k++] = b; gidx[k++] = c; gidx[k++] = d; }
  let gridBuf: ReturnType<typeof eg.array> | null = null; const gridOf = () => (gridBuf ??= eg.array(gidx, 'terrain', 'grid', 'ground index list')); if (!sandOn) gridOf();
  const sand = sandPipes ? new Sand(eg, sandPipes, { size: scene.size, heightAt: (x, z) => groundAt(HM, scene, x, z), scans: { metres: man.ground[0]!.metres, tall: man.ground.flatMap((g) => g.tall ? [g.tall] : []) }, look: lookOf(doc.terrain.sand!) }, { shadowMap: arrayView(shadowTex.texture), cover: viewOf(texOf(coverTex)), gi: { ...giTex.views }, smp, smpTile: eg.nativeSampler('tile'), shadowSmp: eg.nativeSampler('shadow') }) : null, heightView = sand && viewOf(texOf(HT));
  if (sand) await sand.ready;
  // the ground uniform (terrain.shade.ts Ground): up to four layers, each with its detail record (or none) and its rule
  const four = <T>(f: (i: number) => T, none: T): T[] => [0, 1, 2, 3].map((i) => (i < gm.length ? f(i) : none));
  const D0 = gm.find((m) => m.det)?.det, rules = scene.mix?.layers ?? [];
  const groundU = { scale: four((i) => man.ground[i]!.metres, 1), det0: four((i) => gm[i]!.det?.gain[0] ?? 0, 0), det1: four((i) => gm[i]!.det?.gain[1] ?? 0, 0), seed: four((i) => gm[i]!.det?.seed ?? 0, 0),
    mixes: [0, 1, 2, 3].flatMap((i) => [0, 1, 2, 3, 4].map((r) => [...(gm[i]?.det?.mix[r] ?? [0, 0, 0, 0])])), dt: [D0?.tile ?? 128, D0?.cell ?? 32, D0?.span ?? 62, GS], count: [gm.length, MIX ? 1 : 0, 0, 0],
    noise: four((i) => [...(rules[i]?.noise ?? [0, 0, 0, 1])], [0, 0, 0, 1]), slope: four((i) => { const r = rules[i]; return [r?.slope?.[0] ?? 0, r?.slope?.[1] ?? 1, r?.slope ? 1 : 0, r?.map !== undefined ? r.map + 1 : 0]; }, [0, 1, 0, 0]),
    moss: [...(scene.mix?.moss?.noise ?? [0, 0, 0, 1])], mossOn: four((i) => scene.mix?.moss?.on[i] ?? 0, 0), dl: four((i) => (gm[i]!.det ? gm[i]!.detail : -1), -1) };

  // ---- camera, time, sun: the host's
  const v0 = doc.views[doc.firstView]!;
  const cam = { pos: [...v0.pos] as [number, number, number], yaw: v0.yaw, pitch: v0.pitch, fov: Math.PI / 3, eye: v0.pos[1] - groundAt(HM, scene, v0.pos[0], v0.pos[2]), /** what the volumes of the indirect light lie round */ looked: new Float64Array(v0.pos) };
  const groundOf = (x: number, z: number): number => groundAt(HM, scene, x, z), look = (): void => lookedAt(cam.looked, cam.pos, cam.eye, cam.yaw, cam.pitch, groundOf); look();
  let heldTime: number | null = null, fixed: readonly [number, number] | null = o.size ?? null;
  const pool = new TargetPool((d: TargetDesc) => eg.texture({ size: d.size, format: d.format, sampleCount: d.samples }, 'targets', 'frame:' + d.format), (t) => eg.free(t));
  const size = (): [number, number] => fixed ? [fixed[0], fixed[1]] : targetSize([canvas.clientWidth, canvas.clientHeight], devicePixelRatio, tier, gpu.limits.maxTextureDimension2D, maxPixels);
  type Ctx = { redraw: readonly boolean[]; frame: ReturnType<typeof eg.frame>; values: Record<string, unknown>; vp: Float32Array; size: readonly [number, number]; look: { exposure: number; toe: number; debug: boolean; now: number } };
  const sceneColor = (t: (name: string) => Texture, load: boolean) => [{ target: t('light'), ...(load ? { load: 'load' as const } : { clear: [0, 0, 0, 1] as const }), store: 'store' as const }, ...(smooth === 'taa' ? [{ target: t('moved'), ...(load ? { load: 'load' as const } : { clear: [0, 0, 0, 0] as const }), store: 'store' as const }] : [])];
  const SCENE = smooth === 'taa' ? ['light', 'moved'] : ['light'];
  const askTiles = (enc: object, vp: Float32Array, px: readonly [number, number], texel: number, early = false) => { const s = clusters?.askSet(); if (s && !(early && s.trim)) tiles?.ask(enc, s, vp, px, texel); };
  const PASSES: PassDecl<Ctx, Texture>[] = [
    { name: 'post', kind: 'render', reads: [...SCENE, 'depth', SEEN, 'steamed', ...(smooth === 'taa' ? [SEEN + '@prev'] : [])], writes: ['canvas'], record: (c, t) => { if (smooth === 'taa' && clusters?.twoPhase) clusters.keep(c.frame.encoder, texOf(t('depth')), c.vp, post.cut); post.end(c.frame.encoder, { light: texOf(t('light')), depth: smooth === 'taa' ? texOf(t(SEEN)) : null, depthWas: smooth === 'taa' ? texOf(t(SEEN + '@prev')) : null, moved: smooth === 'taa' ? texOf(t('moved')) : null }, canvasView(gpu), c.look); } },
    { name: 'shadow', kind: 'render', reads: ['visible'], writes: ['shadowMap'], record: (c) => { for (const l of [0, 1] as const) { if (!c.redraw[l]) continue; clusters?.sun(c.frame.encoder, l); c.frame.pass({ depth: { target: depthLayer(shadowTex.texture, l || nearMaps.layer), clear: 1 } }, (p) => { if (R.shadows) { mesh.drawShadow(p.raw, l); clusters?.draw(p.raw, l + 1, 'shadow'); } }); } } },
    { name: 'gi', kind: 'compute', reads: ['shadowMap'], writes: ['gi'], optional: true, record: (c) => { gi?.record(c.frame.encoder, { vp: c.values['shadow1'] as number[], on: R.shadows > 0, bias: 0.1 / (2 * ZD) }); } },
    { name: 'main', kind: 'render', reads: ['visible', 'ground', 'detail', 'shadowMap', 'cover', ...(giOn ? ['gi'] : [])], writes: [...SCENE, 'depth'], record: (c, t) => {
      const ground = shownGround();
      clusters?.raster(c.frame.encoder);
      c.frame.pass({ color: sceneColor(t, false), depth: { target: t('depth'), clear: 1, store: clusters?.twoPhase || smooth === 'taa' || giOn || airOn || steam || water ? 'store' : 'discard' } }, (p) => {
        clusters?.resolve(p.raw);
        mesh.drawMain(p.raw, 'opaque'); clusters?.draw(p.raw, 0, 'opaque');
        if (sand?.on) sand.draw(p.raw, c.values, { color: texOf(ground.color), nra: texOf(ground.nra), ro: texOf(ground.ro) }, heightView!);
        else if (pTerrain) p.draw(pTerrain, { frame: c.values, ground: groundU, colorTex: arrayView(ground.color.texture), nraTex: arrayView(ground.nra.texture), roTex: arrayView(ground.ro.texture), smp, gainTex: arrayView(gainTex.texture), tileTex: arrayView(tileTex.texture), smpTile, shadowMap: arrayView(shadowTex.texture), shadowSmp, coverTex, heightTex: HT, mixTex: MT, ...ownGi }, { count: gidx.length, indices: gridOf() });
        mesh.drawMain(p.raw, 'cutout'); clusters?.draw(p.raw, 0, 'cutout');
        p.draw(pSky, { frame: c.values }, { count: 3 });
      });
    } },
    // stage vis: the second phase of the occlusion culling: the clusters that lay behind last frame's picture and are not
    // behind this one's, drawn on top of it
    { name: 'late', kind: 'render', reads: ['depth'], writes: SCENE, optional: true, record: (c, t) => {
      if (!clusters?.twoPhase) return;
      askTiles(c.frame.encoder, c.vp, c.size, (c.values['jit'] as number[])[3]!, true);   // (the first phase's clusters, where no triangle is tested alone)
      clusters.late(c.frame.encoder, texOf(t('depth')), c.vp);
      c.frame.pass({ color: sceneColor(t, true), depth: { target: t('depth'), load: 'load', store: smooth === 'taa' || giOn || airOn || steam || water ? 'store' : 'discard' } }, (p) => { clusters.resolve(p.raw, 1); clusters.draw(p.raw, 0, 'opaque', 1); clusters.draw(p.raw, 0, 'cutout', 1); });
    } },
    ...(water ? water.passes.slice(0, 1) : []),
    { name: 'air', kind: 'render', reads: ['light', SEEN, 'shadowMap', 'cover', ...(giOn ? ['gi'] : [])], writes: ['light'], optional: true, record: (c, t) => { air?.record(c.frame.encoder, { values: c.values, size: c.size, time: (c.values['eye'] as number[])[3]!, depth: texOf(t(SEEN)), light: texOf(t('light')) }); } },
    ...(water ? water.passes.slice(1) : []),
    ...(steam ? steam.passes : []),
    // what stands close by each point of this picture, for the draws of the next one
    { name: 'contact', kind: 'compute', reads: [...SCENE, 'depth'], writes: ['contact'], optional: true, record: (c, t) => { if (gi?.on) contact?.record(c.frame.encoder, texOf(t('depth')), { vp: c.vp, size: c.size, fov: cam.fov, near: 0.15, far: 3000 }); } },
  ];
  const off = new Set([...(clusters?.pyramid ? [] : ['late']), ...(giOn ? [] : ['gi', 'contact']), ...(air ? [] : ['air'])]);
  const turns = new CascadeTurns(tier.name === 'phone' ? PHONE_TURNS : TURNS);
  /** the picture the far cascade's casters are chosen for when the light of the volumes asks its map too: all there is */
  const EVERYWHERE = new Float32Array([1e-5, 0, 0, 0, 0, 1e-5, 0, 0, 0, 0, 1e-6, 0, 0, 0, 0.5, 1]);
  const NO_NEAR = { nearProj: new Array<number>(16).fill(0), near: [0, 0, 0, 0] };
  const R = { detail: o.render?.detail ?? 1, adapt: o.render?.adapt ?? -1, shadows: o.render?.shadows ?? 1, debug: o.render?.debug ?? 0 };
  const opts = { ...FRAME_DEFAULTS, shadowMap: SHN, soft: o.render?.shadowEdge ? Number(o.render.shadowEdge === 'soft') : tier.soft, detail: R.detail, debug: R.debug, shadows: R.shadows, adapt: R.adapt >= 0 ? R.adapt : 1 };
  const adapt = new Adapt(), frameMs = new Window(60), recordMs = new Window(60), settle = new Settle(), catchUp = new CaughtUp();
  let frameNo = 0, startedAt = 0, rankedFrame = -1, touched = 0, lastPump = 0, lastRise = 0, readFrame = -1, changeFrame = 0, lastMark = '', passOrder: string[] = [], firstMs: number | null = null, ready = false, settled = false, settledAt: EngineStats['settledAt'] = null, streamFrame = 0, caughtUp = false, caughtUpAt: EngineStats['caughtUpAt'] = null;
  const ceiling = new Governor(tier.frame), lead = { metres: 0, angle: 0, moves: [] as [number, number, number][], last: null as null | { t: number; p: number[]; f: readonly number[] } };
  const track = (now: number) => {
    const f = basis(cam.yaw, cam.pitch).f, L = lead.last;
    if (L) {
      const dt = (now - L.t) / 1000, step = Math.hypot(cam.pos[0] - L.p[0]!, cam.pos[1] - L.p[1]!, cam.pos[2] - L.p[2]!), turn = Math.acos(Math.min(1, f[0]! * L.f[0]! + f[1]! * L.f[1]! + f[2]! * L.f[2]!));
      if (step > 1e-5 || turn > 1e-6) changeFrame = frameNo;
      if (dt > 0 && step < 5 && turn < 0.5) lead.moves.push([now, step / dt, turn / dt]);
    }
    lead.last = { t: now, p: [...cam.pos], f };
    while (lead.moves.length && lead.moves[0]![0] < now - 500) lead.moves.shift();
    let v = 0, w = 0; for (const [, a, b] of lead.moves) { v = Math.max(v, a); w = Math.max(w, b); }
    lead.metres = v > 0.05 ? Math.min(v * 1.5, 40) : 0; lead.angle = w > 0.01 ? Math.min(w * 1.5, 0.6) : 0;
  };
  // the needs, as changes: the scores sent last, and the ones of now (CPU rules for the terrain and the
  // instance squares, the culling kernel's word for meshes, images and their detail records)
  const sent = new Map<string, number>(opening);
  // a jump to a view that the opening list knows (a button, a key): its units are asked for at once, not level by level
  let listed = opening, lastEye: readonly number[] = cam.pos.slice();
  const jumped = () => {
    const was = lastEye; lastEye = [...cam.pos]; if (Math.hypot(...cam.pos.map((v, a) => v - was[a]!)) < 3) return;
    const at = Object.entries(doc.views).find(([, v]) => Math.hypot(...v.pos.map((x, a) => x - cam.pos[a]!)) < 0.01 && Math.abs(v.yaw - cam.yaw) + Math.abs(v.pitch - cam.pitch) < 0.01); const l = at ? listOf(at[0]) : [];
    if (l.length) { listed = l; openedAt = at![1].pos; openingUntil.at = performance.now() + 3000; }
  };
  const leftOpening = () => Math.hypot(cam.pos[0] - openedAt[0], cam.pos[1] - openedAt[1], cam.pos[2] - openedAt[2]) > 3;
  const pumpNeeds = () => {
    const c: Camera = { ...cam, aspect: canvas.width / canvas.height, height: canvas.height };
    const now = needs(ctx, c, lead, mesh.needs.frame >= 0);
    if (mesh.needs.frame >= 0) kernelNeeds(ctx, mesh.needs, now, [2 * FRAME_DEFAULTS.split * 1.06 / SHN, 2 * farHalf(FRAME_DEFAULTS, scene.size).half / SHN]);
    clusters?.needs(now, performance.now(), rm.stats().inFlight); tiles?.needs(now, clusters?.stats.pages);
    jumped();
    // the opening list stands until the cut has had its say about what came by it, or the eye has left
    if (openingUntil.at) {
      if (openingUntil.at === Infinity && mesh.needs.frame >= 0 && !rm.stats().inFlight) openingUntil.at = performance.now() + 1500;
      if (performance.now() > openingUntil.at || leftOpening()) { openingUntil.at = 0; ahead?.close(500); }   // (the cut's own wants may still take some of them)
      else for (const [id, s] of listed) if (!((now.get(id) ?? 0) >= s)) now.set(id, s);
    }
    const ids: number[] = [], scores: number[] = [];
    for (const [id, s] of now) if (sent.get(id) !== s) { const i = ix.get(id); if (i !== undefined) { ids.push(i); scores.push(s); sent.set(id, s); } }
    for (const [id] of sent) if (!now.has(id)) { ids.push(ix.get(id)!); scores.push(0); sent.delete(id); }
    rm.applyNeeds(ids, scores); rm.pump(); rankedFrame = mesh.needs.frame >= 0 ? Math.min(frameNo, mesh.needs.frame + 1) : frameNo;
  };
  const t1 = performance.now();
  const fitCanvas = () => { const r = size(); if (canvas.width !== r[0] || canvas.height !== r[1]) { canvas.width = r[0]; canvas.height = r[1]; } };
  /** record a frame and submit it; the promise ends when the GPU is done with it */
  const render = async (grab?: (e: object) => void, read = false): Promise<void> => {
    fitCanvas();
    const W = Math.max(1, Math.round(canvas.width * drawnPart)), Hh = Math.max(1, Math.round(canvas.height * drawnPart)), now = performance.now(), time = heldTime ?? (now - t1) / 1000;
    const camera: Camera = { ...cam, aspect: canvas.width / canvas.height, height: Hh }, way = basis(cam.yaw, cam.pitch);
    const shift = post.begin([W, Hh], [canvas.width, canvas.height], { clip: clipOf(way.r, way.u, way.f, cam.pos, cam.fov, camera.aspect), eye: [...cam.pos], dir: way.f, fov: cam.fov, time, sun: sun.dir, still: settled && frameNo - touched > 1 });
    const A = adapt.step(cover.near(cam.pos[0], cam.pos[2]), camera, now, heldTime !== null);
    nearMaps.begin(opts.soft > 0 && R.shadows > 0); opts.near = nearMaps.layer; opts.step = nearMaps.step;
    const fv = frameValues(camera, W, Hh, time, A, opts, { size: scene.size, heightMin: scene.height.min, grid: GRID, groundDetail: S === 1 ? 1 : 0, sun: sun.dir, sunColor: sun.color }, shift);
    const turn = turns.step(camera, [fv.sets[0]!['shadow0'] as Float32Array, fv.sets[0]!['shadow1'] as Float32Array], fv.sets[0]!['sun']!.slice(0, 3) as number[]), redraw = R.shadows ? turn.redraw : [false, false], wide = CascadeTurns.reach(opts, fv.far).map((r, k) => (k && gi?.on ? EVERYWHERE : CascadeTurns.wide(camera, r)));
    [fv.sets[0]!['shadow0'], fv.sets[0]!['shadow1']] = turn.maps as [Float32Array, Float32Array]; nearMaps.drawn(turn.maps[0]!, camera, way.f, way.u, fv.sets[0]!['sun']!, time);
    clusters?.settle(); if (gi) { gi.frame({ eye: cam.looked, sun: Array.from(fv.sets[0]!['sun']!).slice(0, 3), sunCol: [...sun.color], sky: SKY.map((x) => x * sun.color[3]!) }); }
    const near = contact?.values ?? NO_NEAR;
    const fog = [air?.lit ? 0 : doc.sky.fog, 0.035, scene.height.min, 0.06 / (2 * ZD)];   // (the air's own passes put it on)
    const s0 = fv.sets[0]!, values = { ...s0, ...near, viewProj: Array.from(s0['viewProj']!), prevProj: Array.from(s0['prevProj']!), shadow0: Array.from(s0['shadow0']!), shadow1: Array.from(s0['shadow1']!), fog, ...nearMaps.values };
    const sets = fv.sets.map((s) => ({ ...s, ...near, fog, ...nearMaps.values }));
    const viewPl = planesOf(fv.still);
    const np = lead.metres > 0 || lead.angle > 0 ? needPlanes(camera, lead) : viewPl;
    const frame = eg.frame();
    mesh.cull(frame.encoder, { sets, vp: fv.vp, planes: viewPl, needPlanes: np, cascades: fv.cascades, floor: fv.floor, eye: cam.pos, redraw, wide, wider: Math.max(fv.far.half / opts.shadowFar, 1), lodScale: fv.lodScale, lead: lead.metres, sunDir: sun.dir }, { shadows: R.shadows, occ: 0, socc: 1, sshift: 0 });
    tiles?.begin(); if (sand?.on) sand.plan(cam.pos, viewPl); weather?.begin();
    // B3: the cut of the clustered plants (camera: tau pixels; the cascades coarser)
    clusters?.select(frame.encoder, { planes: viewPl, cascades: fv.cascades, eye: cam.pos, pixelsAtOne: Hh / (2 * Math.tan(cam.fov / 2)), tau: [TAU * ceiling.factor, TAU * 4 * ceiling.factor, TAU * 8 * ceiling.factor], floor: fv.floor, vtau: VTAU, size: [W, Hh], vp: fv.vp, wind: [time, opts.wind], cam: wide.map(planesOf), sweep: [-sun.dir[0]!, -sun.dir[1]!, -sun.dir[2]!, scene.height.min] }, redraw);
    const px = [W, Hh] as const, depth: TargetDesc = { size: px, format: DEPTH, samples: S }, light: TargetDesc = { size: px, format: lightFormat(gpu.caps), samples: S };
    const transients: Record<string, TargetDesc> = { depth, light, ...(smooth === 'taa' ? { moved: { size: px, format: 'rg16float', samples: 1 } } : {}), ...water?.targets(depth, light) };
    passOrder = runFrame(PASSES, { redraw, frame, values, vp: fv.vp, size: px, look: { exposure: s0['expo']![0]!, toe: s0['expo']![3]!, debug: R.debug > 0, now } }, transients, pool, off);
    if (tiles) { askTiles(frame.encoder, fv.vp, px, s0['jit']![3]!); tiles.collect(frame.encoder); }
    mesh.endFrame(frame.encoder);
    if (grab) grab(frame.encoder);
    const drawn = frame.submit();   // (submitted when it returns: the reads below are of this frame)
    mesh.afterSubmit(frameNo, read); clusters?.afterSubmit(); tiles?.afterSubmit(); gi?.read(); contact?.clock.read(); air?.clock.read(); water?.clock.read(); steam?.after();
    eg.sync();
    await drawn;
  };
  /** The frames submitted and not done. The next frame is recorded while the GPU draws the last one: with one frame at a time
   *  the GPU stands still while the page waits for its answer, for the next animation frame and for the browser to take the
   *  commands. Two and no more: a frame shows the camera of at most one frame earlier. */
  const FLIGHT = 2, flying: Promise<void>[] = [];
  // a browser that refuses the first frames: the parts that are not in every scene are left out in turn (frame/refused.ts)
  const refusals = new Refusals([
    ...(clusters ? [['bundles', () => { clusters.bundled = false; }], ['occlusion', () => { clusters.occlusion = false; }]] as const : []),
    ...(steam ? [['steam', () => { steam.on = false; off.add('steam'); }]] as const : []),
    ...(air ? [['air', () => { air.on = false; off.add('air'); }]] as const : []),
    ...(water ? [['pool', () => { water.on = false; }]] as const : []),
    ...(clusters ? [['clusters', () => { clusters.shown = false; }]] as const : []),
  ]);
  let drawnAt = -1;
  const loop = async () => {
    if (closed || lost) return;
    const t = performance.now(); track(t);
    firstCheck(); farLanded();
    // streamed needs go out once every first unit is in (as before B3: the first units have the fetch slots to themselves)
    if (firstAll && (t - lastPump > 250 || ((clusters?.fresh || tiles?.fresh) && t - lastPump > 30))) {
      lastPump = t; pumpNeeds();
      const ms = rm.stats(); if (ms.highBytes < Infinity) eg.ledger.raise(ms.highBytes + ms.externalBytes);
    }
    const drawn = render(undefined, frameNo % 15 === 0); drawn.catch(() => {}); flying.push(drawn);   // (its failure is thrown below, a frame later)
    recordMs.push(performance.now() - t); if (startedAt) frameMs.push(t - startedAt); startedAt = t;
    try {
      while (flying.length >= FLIGHT) { await flying.shift(); drawnAt = frameNo; }
      if (pace?.late) await Promise.all(flying.splice(0));   // the next frame waits for this one
    } catch (e) {
      if (closed || lost) return;
      const more = gpu.errors.splice(0, 3); await Promise.allSettled(flying.splice(0));
      if (!refusals.next(e, frameNo, more)) { broke(refusals.notes.length ? refusals.line(false) : wordsOf(e)); return; }
      drawnAt = -1; touched = frameNo; nextFrame(); return;
    }
    frameNo++; if (frameNo === 1) stamp('frame1');
    try { await eg.check(); } catch (e) { if (e instanceof OutOfMemory) rm.refused(); else throw e; }
    if (frameNo === 3) { ready = true; firstMs = performance.now() - t0; stamp('frame3'); }
    const st = rm.stats(), mark = `${st.requests}:${st.gpuBytes}`; if (mark !== lastMark) { lastMark = mark; changeFrame = frameNo; streamFrame = frameNo; }
    if (clusters && clusters.stats.riseFrame !== lastRise) { lastRise = clusters.stats.riseFrame; changeFrame = frameNo; }   // the cut's error bound still moves
    if (clusters && clusters.stats.drawnFrame !== readFrame) { readFrame = clusters.stats.drawnFrame; const [tr, vx] = clusters.stats.drawn; if (ceiling.read({ triangles: tr!, voxels: vx!, pages: clusters.plan.inView, leftOut: clusters.plan.leftOut, slots: pageSlots, ms: frameMs.median }, readFrame, clusters.stats.frames)) changeFrame = frameNo; }
    const was = settled; settled = settle.frame({ owed: rm.owed() + rm.toCome() + (tiles && !tiles.atRest ? 1 : 0) + (weatherIn && artIn ? 0 : 1) + (steam && !steam.atRest ? 1 : 0), pending: st.inFlight - st.slow, rankedFrame, changeFrame });
    if (settled && !was) settledAt = { ms: performance.now() - t0, requests: st.requests + pageReq, bytes: st.wireBytes + pageBytes };
    caughtUp = catchUp.frame({ owed: rm.owed(), pending: st.inFlight, rankedFrame, streamFrame });
    if (caughtUp && !caughtUpAt) caughtUpAt = { ms: performance.now() - t0, requests: st.requests + pageReq, bytes: st.wireBytes + pageBytes };
    if (!benching) nextFrame();
    else loopParked = true;
  };
  // the frame loop: each turn is held in `work` (close() waits for it); a turn that comes after close() does nothing
  const nextFrame = () => requestAnimationFrame(() => { if (!closed && !lost) void held(loop()).catch((e) => { if (!closed && !lost) error = wordsOf(e); }); });
  let benching = false, loopParked = false;
  // B2: the smallest workable budget. Below it the first picture and one streamed unit do not fit together; open()
  // refuses it with the figures rather than thrash or pass the ceiling.
  // the end: every load, frame turn, read and bench in progress ends (each stops at its next step); a load the manager
  // starts meanwhile throws at once. Then the queue's work, then the allocations, the Device and the device.
  let ending: Promise<void> | null = null;
  const shutdown = (): Promise<void> => (ending ??= (async () => {
    closed = true; ahead?.close(); rm.close();
    while (work.size) { await Promise.allSettled([...work]); await new Promise((ok) => setTimeout(ok, 0)); }
    await done(gpu).catch(() => {});
    pool.trim(new Set()); await eg.dispose();
  })());
  const budgetInfo = (() => {
    const [Wc, Hc] = size(), W0 = Math.round(Wc * drawnPart), H0 = Math.round(Hc * drawnPart), px = W0 * H0, colour = lightFormat(gpu.caps) === 'rgba16float' ? 8 : 4;
    const targets = px * 4 * S + px * colour * S + (smooth === 'taa' ? px * 8 : 0) + postBytes(Wc, Hc, smooth) + (clusters?.vis ? visBytes(W0, H0, S, tier.name === 'phone' ? 0 : SHN) + visTileBytes(W0, H0) * 2 : 0) + (clusters?.pyramid ? pyramidBytes(...pyramidSize(W0, H0), smooth === 'taa') : 0) + (air ? airBytes(AIR_GRID, [W0, H0]) : 0) + (steam ? rayBytes(W0, H0) : 0) + (water ? poolBytes(px, S, colour, smooth === 'taa') : 0), canvasB = Wc * Hc * 4 * 3;   // depth32 x S, the light x S, the motion and the last frame's depth, the picture chain's results, the visibility buffer and its tiles, the depth pyramid; the canvas's 3 swap images (eg.sync's estimate)
    const ps = POOL_SIZES[tier.name] ?? POOL_SIZES['desktop']!, poolMin = mesh.vpool.chunkBytes + mesh.ipool.chunkBytes + ps.instanceStep * 56;
    let big = 0; for (const u of units.specs) if (!u.first) big = Math.max(big, u.gpuBytes + (u.transient ?? 0));
    const fixedB = eg.ledger.total + targets + canvasB + (clusters && !clusters.pool.bytes ? pageSlots * 65536 : 0);   // the page pool, when its first page is not here yet
    return { ceiling: ceilingMB * 1e6, fixed: fixedB, smallest: fixedB + poolMin + big, upload: big, size: [Wc, Hc] as const };
  })();
  if (log) { const gpuName = log.about(); log.about = () => `${gpuName} ${size().join('x')} ${tier.name}`.trim(); }
  if (budgetInfo.ceiling < budgetInfo.smallest) {
    const f = (b: number) => (b / 1e6).toFixed(1);
    const why = new Error(`budget ${f(budgetInfo.ceiling)} MB is below the smallest workable budget ${f(budgetInfo.smallest)} MB for scene "${doc.name}" at ${budgetInfo.size[0]}x${budgetInfo.size[1]} on tier ${tier.name}: fixed ${f(budgetInfo.fixed)} MB (targets, shadow map, culling, terrain, first units, canvas) + one chunk of each pool + the largest streamed unit`);
    log?.fail(why.message, 'gpu'); await shutdown();
    throw why;
  }
  if (log) { log.frames = () => frameNo; log.opened = true; }
  void done(gpu);
  nextFrame();

  const engine: Engine = {
    name: doc.name, views: doc.views, firstView: doc.firstView,
    groundAt: (x, z) => groundAt(HM, scene, x, z), size: scene.size,
    setCamera(p) { cam.pos = [p.pos[0], p.pos[1], p.pos[2]]; cam.yaw = p.yaw; cam.pitch = p.pitch; if (p.fov) cam.fov = p.fov; cam.eye = p.pos[1] - groundAt(HM, scene, p.pos[0], p.pos[2]); look(); if (leftOpening()) ahead?.close(500); },   // (also before the first needs go out)
    setTime(t) { heldTime = t; },
    setSun(dir, color) { sun = { dir, color: color ?? sun.color }; },
    resize(w, h) { fixed = [Math.max(1, Math.round(w)), Math.max(1, Math.round(h))]; },
    setRaster(kind) { if (clusters?.vis) clusters.vis.on = kind !== 'hw'; },
    setPost(p) { touched = frameNo; if (p.test !== undefined) post.test = p.test; Object.assign(post.tune, p.tune ?? {}); },
    setDebug(view) { touched = frameNo; R.debug = opts.debug = view; },
    setGi(on, tune) { touched = frameNo; if (gi) { gi.on = on; for (const [k, v] of Object.entries(tune ?? {})) Object.assign(k in gi.tune ? gi.tune : contact!.tune, { [k]: v }); } },
    setSand(on, look) { touched = frameNo; if (!sand) return; if (look) sand.look = { ...sand.look, ...look }; if (on || pTerrain) sand.on = on; else void terrainPipe().then((p) => { pTerrain = p; sand.on = false; }); },
    setAir(on, p) {
      touched = frameNo; if (!air) return; air.on = on; if (p?.medium) air.medium = { ...air.medium, ...p.medium }; if (p?.grid) air.grid = p.grid;
      if (p?.numbers !== undefined) air.tune.numbers = p.numbers; if (p?.parts) air.tune.parts = p.parts; if (p?.steps !== undefined) { air.tune.steps = p.steps; if (p.steps > 0) return air.walkable(); }
    },
    setPool(p) { touched = frameNo; if (water) Object.assign(water.tune, p); },
    setTrim(on) { touched = frameNo; if (clusters) clusters.trim = on; },
    setShadowTurns(on) { turns.every = !on; },
    setShadowEdge(edge) { touched = frameNo; opts.soft = Number(edge === 'soft'); },
    setOcclusion(on) { touched = frameNo; if (clusters) clusters.occlusion = on; },
    stats() {
      const st = rm.stats(), g = mesh.gpuMs, gpuMs = g.length ? [...g].sort((a, b) => a - b)[g.length >> 1]! : null, ms = mesh.stats;
      return { ready, lost, settled, settledAt, caughtUp, caughtUpAt, firstMs, network: { requests: st.requests + pageReq - heldPacks.stats.hits, bytes: st.wireBytes + pageBytes - heldPacks.stats.hitBytes, firstRequests: firstNet.requests, firstBytes: firstNet.bytes, byKind: st.byKind },
        gpu: { total: eg.ledger.total, peak: eg.ledger.peak, byCategory: eg.ledger.byCategory(), refusals: eg.ledger.refusals }, manager: st, owed: rm.owed(),
        work: backlog ? { running: backlog.running(), longest: backlog.longest, most: backlog.most } : null, frame: { ms: frameMs.median, cpuMs: recordMs.median, gpuMs }, triangles: [ms.tris[0]! + (sand?.on ? sand.triangles : gidx.length / 3), ms.tris[1]!, ms.tris[2]!], instances: ms.instances, draws: ms.draws,
        tier: { name: tier.name, samples: S }, budget: { ceiling: budgetInfo.ceiling, fixed: budgetInfo.fixed, smallest: budgetInfo.smallest, upload: budgetInfo.upload },
        pools: { vertices: { ...mesh.vpool.stats }, indices: { ...mesh.ipool.stats }, instances: { slots: mesh.inst.pool.slots, high: mesh.inst.pool.high, bytes: mesh.inst.pool.bytes, ...mesh.inst.pool.stats } }, gpuErrors: gpu.errors, refused: refusals.line(drawnAt >= 0), passes: passOrder, error, marks, textures: { bc: blocks === 'bc', format: blocks ?? 'rgba8', encoder: prep.enc?.stats ?? null }, gi: gi ? { ...gi.stats, ms: { ...gi.clock.ms, contact: contact!.clock.ms['frame']! }, atRest: gi.atRest } : null, weather: weather ? { bytes: weather.bytes, painted: !!doc.weather!.painting && artIn } : null, air: air ? { on: air.on, bytes: air.bytes, ms: air.clock.ms } : null, steam: steam?.stats() ?? null, pool: water?.stats ?? null,
        clusters: clusters ? { raster: clusters.vis?.live ? 'compute' : 'hw', vtau: VTAU, coarser: ceiling.factor, load: ceiling.load, occluded: [...clusters.stats.occluded], models: clusters.models.length, pages: pageUnits.size, resident: clusters.stats.pages, usable: clusters.usable.reduce((a, b) => a + b, 0), poolBytes: clusters.pool.bytes, slots: pageSlots, leftOut: clusters.plan.leftOut, threshold: clusters.plan.threshold, found: [...clusters.stats.clusters], wanted: [...clusters.wanted].filter((w) => w > 0).length, ctable: clusters.tableSize, failed: clusters.failed, plants: clusters.stats.plants0, debug: clusters.stats.debug, draws: clusters.draws.length, bound: clusters.stats.bound, voxelClusters: clusters.stats.voxelClusters, timeline: clusters.timeline.slice(), inFlight: rm.stats().inFlight, rise: [...clusters.stats.rise], redone: [...clusters.stats.redone], overAsked: [...clusters.stats.overAsked], dropped: [...clusters.stats.dropped], listed: [...clusters.stats.listed], drawn: [...clusters.stats.drawn], instances: clusters.instances, libTable: clusters.libSize, inst: [...clusters.stats.inst] } : null, tiles: tiles ? { ...tiles.stats, slots: nTiles, bytes: nTiles * tileSlotBytes(tex!.tile + 2 * tex!.edge, inBlocks) } : null };
    },
    wanted() { return [...sent]; }, early,
    read() { alive(); return held(readOnce()); },
    bench(n) { alive(); return held(benchRun(n)); },
    exposure() { alive(); return held(readExposure()); },
    close: () => shutdown(),
  };
  async function readOnce(): Promise<{ w: number; h: number; data: Uint8Array }> {
    fitCanvas();   // (a new size takes the canvas's texture away)
    const row = Math.ceil(canvas.width * 4 / 256) * 256, b = eg.readback(row * canvas.height, 'shot');
    try { return await readCanvasInto(gpu, b, row, async (copy) => { await render(copy); }); } finally { eg.free(b); }
  }
  async function readExposure(): Promise<{ exposure: number; light: number }> {
    const b = eg.readback(16, 'exposure');
    try {
      eg.work.now('exposure', (c) => c.copy(post.eye, 0, b, 0, 16)); let f = new Float32Array(4);
      await eg.work.read(b, (x) => { f = new Float32Array(x.slice(0)); }); return { exposure: f[0]!, light: f[2]! };
    } finally { eg.free(b); }
  }
  async function benchRun(n: number): Promise<{ wall: number[]; gpu: number[] }> {
    benching = true; loopParked = false;
    // the loop parks at the end of its turn; a closed engine's loop has no next turn
    while (!loopParked && !closed && !lost) await new Promise((r) => setTimeout(r, 5));
    const wall: number[] = [], gpuTimes: number[] = [];
    try {
      await done(gpu);
      for (let i = 0; i < n && !closed && !lost; i++) { const g0 = mesh.gpuCount, t = performance.now(); await render(); await done(gpu); wall.push(performance.now() - t); await new Promise((r) => setTimeout(r, 0)); if (mesh.gpuCount > g0) gpuTimes.push(mesh.gpuMs[mesh.gpuMs.length - 1]!); }
    } finally { benching = false; nextFrame(); }
    return { wall, gpu: gpuTimes };
  }
  return engine;
}
