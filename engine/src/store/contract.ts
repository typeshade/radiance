// The scene contract, version 1: what a host gives the engine ("scene description in, picture out").
// The one place its types live; docs/scene.schema.json is the same contract as a JSON schema (kept by
// hand; `tools/check_scene.ts` checks a document against both: the schema's shape, then `checkScene`).
// docs/scene.md describes it.
//
// A scene names assets of a store and says where they stand. It holds no asset payload: the store's
// catalog (format 2, store.js FORMAT) lists every asset with its files, their stored bytes, the LOD
// ladder of each mesh and the image steps of each material; the scene's own files (height samples,
// packed placement) are listed here with their stored bytes. `toInternal` turns a document into the
// tables the engine's layers read (store/types.ts `Scene`), and the inline placements into words.
import type { FileRec, ModelParams, PlantFileRec, Scene, ViewRec } from './types.ts';

export const SCENE_FORMAT = 'engine-scene/1';
export const STORE_FORMAT = 2;

export type Vec3 = readonly [number, number, number];

/** A mesh asset of the store in this scene, and how its instances stand and when they are drawn. */
export interface MeshUse {
  /** `asset/model` in the store's catalog */
  readonly id: string;
  /** smallest and largest scale; lean with the ground (0..1); sink into the ground (m at scale 1); draw
   *  distance; shadow distance; thinning start (share of the draw distance); wind sway and flutter (m);
   *  light through leaves (0..1); cls: a free label the engine does not read; cover (optional, 0..1): how much
   *  of the sky a mesh's crown hides from the ground under it (the shade cover map; absent or 0: none). */
  readonly params: ModelParams;
}

/** Placement data or a placement rule. Every instance names a mesh by its index in `meshes`. */
export type InstanceSet =
  /** The store's packed placement files: a far layer (always resident) and tiles x tiles squares
   *  (streamed by the view), two 32-bit words a plant after decoding (store/plants.ts decodePlants). */
  | { readonly kind: 'packed'; readonly tiles: number; readonly near: number; readonly files: readonly (PlantFileRec | null)[]; readonly perMesh: readonly number[] }
  /** Instances written out: [mesh, x, z, turn 0..1, size 0..1, tint 0..1] (x, z in metres). */
  | { readonly kind: 'list'; readonly items: readonly (readonly [number, number, number, number, number, number])[] }
  /** A rule: `count` instances of the meshes, spread at random (seeded) over the rectangle [x0, z0, x1, z1]. */
  | { readonly kind: 'scatter'; readonly meshes: readonly number[]; readonly count: number; readonly seed: number; readonly area: readonly [number, number, number, number] };

/** The coverage of one ground layer, 0..1, at a point: the largest of its terms. Layer k is laid over the layers
 *  before it: their weights are multiplied by 1 - coverage and layer k gets the coverage (layer 0's own terms are
 *  not read: it lies under everything). */
export interface GroundRule {
  /** value noise: smoothstep(lo, hi, noise(x * scale + offset, z * scale + offset)), noise in 0..1 */
  readonly noise?: readonly [number, number, number, number];
  /** slope: 1 - smoothstep(lo, hi, the ground normal's up component) (steep ground: 1) */
  readonly slope?: readonly [number, number];
  /** a channel (0..channels-1) of the weight map */
  readonly map?: number;
}
export interface GroundMix {
  /** one rule per ground (the same order as `grounds`) */
  readonly layers: readonly GroundRule[];
  /** a weight map: n x n texels of `channels` bytes (0..255 = coverage 0..1), row by row from the corner at
   *  (-size/2, -size/2) along +x, rows along +z, the texels at the samples' places (as the height map) */
  readonly map?: { readonly file: FileRec; readonly n: number; readonly channels: number };
  /** moss: value noise [scale, offset, lo, hi] and the share of it each layer shows (one number per ground) */
  readonly moss?: { readonly noise: readonly [number, number, number, number]; readonly on: readonly number[] };
}

/** Limits the engine checks (checkScene), each with its reason. */
export const LIMITS = {
  /** the terrain's layers are one array texture and one vec4 of weights */
  grounds: 4,
  /** the placement word holds the mesh index in 10 bits (place.shade.ts, cull.shade.ts) */
  meshes: 1024,
  /** instances written out or given by rules: resident from the start, 56 GPU bytes each (56 MiB at the limit) */
  inline: 1 << 20,
  /** height samples a side: a texture of n x n (maxTextureDimension2D is at least 8192) */
  heightN: 8192,
  /** weight map texels a side */
  mapN: 8192,
  /** GPU bytes of one mesh LOD file: the vertices (12 B) and indices (4 B) of every LOD the file holds for the
   *  scene's models, as the mesh pools hold them (units/meshes.ts). One file is one streamed unit, and the largest
   *  unit is the budget bound's slack. The store's largest is 1,207,224 B (p99 1,196,688 B, median 147,792 B). */
  meshFileBytes: 2 << 20,
  /** texels a side of one image (a material's full image, colour and normal) by tier. The store's images are 1024
   *  (39 materials), 512 (11) and 256 (27): max, p99 and median 1024. An image of side S holds 2 x S^2 x 4/3 texels
   *  on the GPU (4 B a texel, or 1 B with block compression) and its load holds ground.ts loadScratch(S) for a while */
  imageSide: { desktop: 2048, laptop: 1024, phone: 1024 },
} as const;

/** the device tiers the limits name (frame/graph.ts TIERS) */
export type TierName = keyof typeof LIMITS.imageSide;
export const TIER_NAMES: readonly TierName[] = ['desktop', 'laptop', 'phone'];

export interface SceneDoc {
  readonly format: typeof SCENE_FORMAT;
  readonly name: string;
  /** the store's folder (holds catalog.json), relative to the scene document */
  readonly store: string;
  readonly terrain: {
    /** metres across; the terrain is square and centred on the origin */
    readonly size: number;
    /** n x n height samples of 16 bits (store/plants.ts decodeHeight), the file relative to the document */
    readonly height: { readonly file: FileRec; readonly n: number; readonly min: number; readonly max: number };
    /** one to four ground assets of the store (kind 'ground'), the layers of the terrain's mix */
    readonly grounds: readonly string[];
    /** where each ground lies (absent: the first ground everywhere); see GroundMix */
    readonly mix?: GroundMix;
  };
  readonly meshes: readonly MeshUse[];
  readonly instances: readonly InstanceSet[];
  /** the direction toward the sun, and its colour (rgb) and the share of sky light (a) */
  readonly sun: { readonly dir: Vec3; readonly color: readonly [number, number, number, number] };
  readonly sky: { readonly fog: number };
  readonly views: Readonly<Record<string, ViewRec>>;
  /** the view of the first picture (a hint: the engine fetches for it first) */
  readonly firstView: string;
  /** B3 (optional): cluster geometry. `index`: the cluster store's index (format engine-geo/1, docs/scene.md "Cluster
   *  geometry"), relative to the document. The models it holds are drawn from its cluster pages in place of their LOD
   *  files. Absent: every model from its LOD files. */
  readonly geometry?: { readonly index: string };
}

export class SceneError extends Error {}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(isNum);
const isFile = (v: unknown): v is FileRec => !!v && typeof v === 'object' && typeof (v as FileRec).p === 'string' && isNum((v as FileRec).n) && (v as FileRec).n >= 0;
const PARAMS = ['smin', 'smax', 'lean', 'sink', 'far', 'shadow', 'thin', 'sway', 'flutter', 'through'] as const;

/** Every rule of the contract the schema cannot say: returns the list of faults (empty: the document holds). */
export function checkScene(d: unknown): string[] {
  const bad: string[] = [], o = d as SceneDoc;
  if (!o || typeof o !== 'object') return ['the document is not an object'];
  if (o.format !== SCENE_FORMAT) bad.push(`format is ${String(o.format)}; this engine reads ${SCENE_FORMAT}`);
  if (typeof o.name !== 'string' || !o.name) bad.push('name: a non-empty string');
  if (typeof o.store !== 'string') bad.push('store: the store folder, a string');
  const t = o.terrain;
  if (!t || !isNum(t.size) || t.size <= 0) bad.push('terrain.size: metres, > 0');
  if (!t || !t.height || !isFile(t.height.file) || !isNum(t.height.n) || !Number.isInteger(t.height.n) || t.height.n < 2 || t.height.n > LIMITS.heightN || !isNum(t.height.min) || !isNum(t.height.max) || t.height.max < t.height.min) bad.push(`terrain.height: { file, n: a whole number 2..${LIMITS.heightN}, min <= max }`);
  else { const want = 2 * t.height.n * t.height.n, has = t.height.file.z ?? t.height.file.n; if (has !== want) bad.push(`terrain.height.file: ${has} B${t.height.file.z !== undefined ? ' inflated' : ''}; ${t.height.n} x ${t.height.n} heights of 16 bits are ${want} B`); }
  const NG = t && Array.isArray(t.grounds) ? t.grounds.length : 0;
  if (!t || !Array.isArray(t.grounds) || NG < 1 || NG > LIMITS.grounds) bad.push(`terrain.grounds: 1 to ${LIMITS.grounds} ground asset ids (has ${NG})`);
  else t.grounds.forEach((g, k) => { if (typeof g !== 'string') bad.push(`terrain.grounds[${k}]: a ground asset id (a string), not ${JSON.stringify(g)}`); });
  if (t && t.mix !== undefined) {
    const x = t.mix, chans = x?.map ? x.map.channels : 0;
    if (!x || !Array.isArray(x.layers) || x.layers.length !== NG) bad.push(`terrain.mix.layers: one rule per ground (${NG})`);
    else x.layers.forEach((r: GroundRule, k: number) => {
      if (!r || typeof r !== 'object') { bad.push(`terrain.mix.layers[${k}]: an object`); return; }
      if (r.noise !== undefined && (!isVec(r.noise, 4) || r.noise[3] <= r.noise[2])) bad.push(`terrain.mix.layers[${k}].noise: [scale, offset, lo, hi], lo < hi`);
      if (r.slope !== undefined && (!isVec(r.slope, 2) || r.slope[1] <= r.slope[0])) bad.push(`terrain.mix.layers[${k}].slope: [lo, hi], lo < hi`);
      if (r.map !== undefined && (!Number.isInteger(r.map) || r.map < 0 || r.map >= chans)) bad.push(`terrain.mix.layers[${k}].map: a channel of the weight map (it has ${chans})`);
    });
    if (x?.map !== undefined) {
      const m = x.map;
      if (!m || !isFile(m.file) || !Number.isInteger(m.n) || m.n < 2 || m.n > LIMITS.mapN || !Number.isInteger(m.channels) || m.channels < 1 || m.channels > 4) bad.push(`terrain.mix.map: { file, n: 2..${LIMITS.mapN}, channels: 1..4 }`);
      else { const want = m.n * m.n * m.channels, has = m.file.z ?? m.file.n; if (has !== want) bad.push(`terrain.mix.map.file: ${has} B; ${m.n} x ${m.n} texels of ${m.channels} B are ${want} B`); }
    }
    if (x?.moss !== undefined && (!x.moss || !isVec(x.moss.noise, 4) || !Array.isArray(x.moss.on) || x.moss.on.length !== NG || !x.moss.on.every(isNum))) bad.push(`terrain.mix.moss: { noise: [scale, offset, lo, hi], on: one share per ground }`);
  }
  if (!Array.isArray(o.meshes) || !o.meshes.length) bad.push('meshes: at least one');
  else if (o.meshes.length > LIMITS.meshes) bad.push(`meshes: ${o.meshes.length}; at most ${LIMITS.meshes} (an instance names its mesh in 10 bits)`);
  else o.meshes.forEach((m, i) => {
    if (typeof m?.id !== 'string' || m.id.split('/').length !== 2) bad.push(`meshes[${i}].id: "asset/model"`);
    const P = m?.params;
    if (!P || typeof P !== 'object') { bad.push(`meshes[${i}].params: missing`); return; }
    const miss: string[] = PARAMS.filter((k) => !isNum(P[k]));
    if (typeof P.cls !== 'string') miss.unshift('cls');
    if (miss.length) bad.push(`meshes[${i}].params: ${miss.join(', ')} missing or not a number${typeof P.cls !== 'string' ? ' (cls: a string)' : ''}`);
    else if (P.smin <= 0 || P.smax < P.smin) bad.push(`meshes[${i}].params: 0 < smin <= smax`);
    if (P.cover !== undefined && (!isNum(P.cover) || P.cover < 0 || P.cover > 1)) bad.push(`meshes[${i}].params.cover: 0..1`);
  });
  const half = t && isNum(t.size) ? t.size / 2 : Infinity;
  let inlineCount = 0;
  const NM = Array.isArray(o.meshes) ? o.meshes.length : 0;
  if (!Array.isArray(o.instances) || !o.instances.length) bad.push('instances: at least one set');
  else {
    if (o.instances.filter((s) => s?.kind === 'packed').length > 1) bad.push('instances: at most one packed set (the store keeps one map of squares)');
    o.instances.forEach((s0: InstanceSet, i: number) => {
      const s = s0 as InstanceSet | undefined;
      if (s?.kind === 'packed') {
        const T = s.tiles;
        if (!isNum(T) || T < 1 || (T & (T - 1)) !== 0 || T > 16384) bad.push(`instances[${i}].tiles: a power of two`);
        else if (!Array.isArray(s.files) || s.files.length !== 1 + T * T) bad.push(`instances[${i}].files: the far layer and tiles x tiles squares (${1 + T * T})`);
        else s.files.forEach((f: PlantFileRec | null, k: number) => { if (f !== null && (!isFile(f) || !isNum((f as PlantFileRec).count) || (f as PlantFileRec).count < 0)) bad.push(`instances[${i}].files[${k}]: a file with a count, or null`); });
        if (!isNum(s.near) || s.near < 0) bad.push(`instances[${i}].near: metres`);
        if (!Array.isArray(s.perMesh) || s.perMesh.length !== NM || !s.perMesh.every((n: number) => isNum(n) && n >= 0)) bad.push(`instances[${i}].perMesh: one count per mesh`);
        else if (Array.isArray(s.files) && s.perMesh.reduce((a: number, b: number) => a + b, 0) !== s.files.reduce((a: number, f: PlantFileRec | null) => a + (f ? f.count : 0), 0)) bad.push(`instances[${i}]: perMesh does not add up to the files' counts`);
      } else if (s?.kind === 'list') {
        if (!Array.isArray(s.items)) bad.push(`instances[${i}].items: a list`);
        else {
          inlineCount += s.items.length;
          let shown = 0; const fault = (m: string) => { if (shown++ < 8) bad.push(m); };
          s.items.forEach((it: readonly number[], k: number) => {
            const at = `instances[${i}].items[${k}]`;
            if (!isVec(it, 6)) { fault(`${at}: [mesh, x, z, turn, size, tint], six numbers`); return; }
            if (!Number.isInteger(it[0]) || it[0]! < 0 || it[0]! >= NM) fault(`${at}: mesh ${it[0]} is not one of the scene's ${NM} meshes (0..${NM - 1})`);
            if (Math.abs(it[1]!) > half || Math.abs(it[2]!) > half) fault(`${at}: (x ${it[1]}, z ${it[2]}) lies off the terrain (|x|, |z| <= ${half} m)`);
            if ([3, 4, 5].some((j) => it[j]! < 0 || it[j]! > 1)) fault(`${at}: turn, size and tint in 0..1`);
          });
          if (shown > 8) bad.push(`instances[${i}].items: ${shown - 8} more faults`);
        }
      } else if (s?.kind === 'scatter') {
        if (!Array.isArray(s.meshes) || !s.meshes.length || !s.meshes.every((m: number) => Number.isInteger(m) && m >= 0 && m < NM)) bad.push(`instances[${i}].meshes: mesh indices`);
        if (!isNum(s.count) || s.count < 0 || !Number.isInteger(s.count)) bad.push(`instances[${i}].count: a whole number`);
        else if (s.count > LIMITS.inline) bad.push(`instances[${i}].count: ${s.count}; at most ${LIMITS.inline} instances written out or by rules in a scene`);
        else inlineCount += s.count;
        if (!isNum(s.seed)) bad.push(`instances[${i}].seed: a number`);
        if (!isVec(s.area, 4) || s.area[2] <= s.area[0] || s.area[3] <= s.area[1]) bad.push(`instances[${i}].area: [x0, z0, x1, z1], x0 < x1, z0 < z1`);
        else if (s.area.some((v: number) => Math.abs(v) > half)) bad.push(`instances[${i}].area: [${s.area.join(', ')}] reaches off the terrain (|x|, |z| <= ${half} m)`);
      } else bad.push(`instances[${i}].kind: packed, list or scatter`);
    });
    if (inlineCount > LIMITS.inline) bad.push(`instances: ${inlineCount} written out or by rules; at most ${LIMITS.inline}`);
  }
  if (!o.sun || !isVec(o.sun.dir, 3) || Math.hypot(...o.sun.dir) < 1e-6 || !isVec(o.sun.color, 4)) bad.push('sun: { dir: [x, y, z] not zero, color: [r, g, b, sky] }');
  if (!o.sky || !isNum(o.sky.fog) || o.sky.fog < 0) bad.push('sky.fog: >= 0');
  if (!o.views || typeof o.views !== 'object' || !Object.keys(o.views).length) bad.push('views: at least one');
  else for (const [k, v] of Object.entries(o.views)) if (!v || !isVec(v.pos, 3) || !isNum(v.yaw) || !isNum(v.pitch)) bad.push(`views.${k}: { pos, yaw, pitch }`);
  if (typeof o.firstView !== 'string' || !o.views || typeof o.views !== 'object' || !(o.firstView in o.views)) bad.push(`firstView: ${JSON.stringify(o.firstView)} is not the name of a view${o.views && typeof o.views === 'object' ? ` (${Object.keys(o.views).slice(0, 8).join(', ')})` : ''}`);
  return bad;
}

/** the parts of a store catalog the store check reads (store/types.ts Catalog has them all) */
export interface CatalogView {
  readonly format: number;
  readonly assets: Record<string, {
    readonly kind: string;
    readonly files?: readonly { readonly p: string }[];
    readonly materials?: readonly { readonly name?: string; readonly size: number }[];
    readonly models?: readonly { readonly name: string; readonly parts?: readonly { readonly mat: number; readonly lods: readonly ({ readonly nv: number; readonly ni: number; readonly f: number } | null)[] }[] }[];
  }>;
}

/** Faults of a scene against its store: the assets and models it names must be there, and no unit may pass the
 *  size limits (LIMITS.meshFileBytes, LIMITS.imageSide of `tier`; no tier: every tier, so the scene opens on all). */
export function checkAgainstStore(d: SceneDoc, cat: CatalogView, tier?: TierName): string[] {
  const bad: string[] = [];
  if (cat.format !== STORE_FORMAT) bad.push(`the store is of format ${cat.format}; this engine reads ${STORE_FORMAT}`);
  d.terrain.grounds.forEach((g) => { if (cat.assets[g]?.kind !== 'ground') bad.push(`terrain.grounds: the store has no ground ${g}`); });
  // the grounds are the layers of one array texture: one size, one first-image size, the same steps
  const gs = d.terrain.grounds.map((g) => (cat.assets[g] as { materials?: readonly { size: number; first: { size: number }; steps?: readonly { div: number }[] }[] } | undefined)?.materials?.[0]).filter((m) => !!m);
  const sig = (m: NonNullable<(typeof gs)[number]>) => `${m.size}/${m.first.size}/${(m.steps ?? []).map((s) => s.div).sort((a, b) => a - b).join(',')}`;
  if (gs.length > 1 && gs.some((m) => sig(m!) !== sig(gs[0]!))) bad.push(`terrain.grounds: the grounds' images differ in size or steps (${gs.map((m) => sig(m!)).join(' | ')}); a terrain's grounds share one size`);
  d.meshes.forEach((m, i) => { const [a, n] = m.id.split('/'); const found = cat.assets[a!]?.models?.filter((x) => x.name === n).length ?? 0; if (found !== 1) bad.push(`meshes[${i}]: the store has ${found ? 'more than one' : 'no'} model ${m.id}`); });
  bad.push(...checkUnitSizes(d, cat, tier));
  return bad;
}

/** GPU bytes of a mesh LOD file for the scene's models (units/catalog.ts pieceBytes: vertices 12 B, indices 4 B) */
export const lodFileBytes = (nv: number, ni: number): number => nv * 12 + ni * 4;

/** Faults of the scene's units against the size limits: each mesh LOD file's GPU bytes (LIMITS.meshFileBytes) and
 *  each image's side (LIMITS.imageSide) for `tier`, or for every tier when none is given. A message names the
 *  unit, its figure, the limit and the tiers. */
export function checkUnitSizes(d: SceneDoc, cat: CatalogView, tier?: TierName): string[] {
  const bad: string[] = [], tiers = tier ? [tier] : TIER_NAMES, fmt = (v: number) => v.toLocaleString('en-US');
  // mesh LOD files: the LODs of every model of the scene, summed per file of an asset (a file can serve several)
  const perFile = new Map<string, { bytes: number; mesh: number; asset: string; f: number }>(), seen = new Set<string>();
  const imgs: { at: string; side: number; name: string }[] = [];
  d.meshes.forEach((m, i) => {
    if (seen.has(m.id)) return; seen.add(m.id);
    const [a, n] = m.id.split('/'), A = cat.assets[a!], model = A?.models?.filter((x) => x.name === n);
    if (!A || model?.length !== 1) return;
    for (const p of model[0]!.parts ?? []) {
      for (const l of p.lods) if (l) { const key = a + '#' + l.f, e = perFile.get(key) ?? { bytes: 0, mesh: i, asset: a!, f: l.f }; e.bytes += lodFileBytes(l.nv, l.ni); perFile.set(key, e); }
      const mat = A.materials?.[p.mat]; if (mat && !imgs.some((x) => x.name === a + '/' + (mat.name ?? p.mat))) imgs.push({ at: `meshes[${i}] (${m.id})`, side: mat.size, name: a + '/' + (mat.name ?? p.mat) });
    }
  });
  for (const e of perFile.values()) if (e.bytes > LIMITS.meshFileBytes)
    bad.push(`meshes[${e.mesh}] (${d.meshes[e.mesh]!.id}): the LOD file ${cat.assets[e.asset]!.files?.[e.f]?.p ?? e.asset + ' file ' + e.f} holds ${fmt(e.bytes)} GPU bytes (vertices 12 B, indices 4 B); a mesh LOD file holds at most ${fmt(LIMITS.meshFileBytes)} B`);
  d.terrain.grounds.forEach((g, k) => { const mat = cat.assets[g]?.materials?.[0]; if (mat) imgs.push({ at: `terrain.grounds[${k}] (${g})`, side: mat.size, name: g + '/' + (mat.name ?? 0) }); });
  for (const x of imgs) {
    const over = tiers.filter((t) => x.side > LIMITS.imageSide[t]);
    if (over.length) bad.push(`${x.at}: the image ${x.name} is ${fmt(x.side)} texels a side; ${over.map((t) => `${t} takes at most ${fmt(LIMITS.imageSide[t])}`).join(', ')}`);
  }
  return bad;
}

/** The bounds of a decoded height field that is ground, not noise (checkHeightField). Measured (2026-12-16): the
 *  large scene's field (513 x 513, 420 m, range 12.7 m) has a mean step of 0.32 % of its range and a second-difference
 *  ratio of 0.13; the third scene's (64 x 64, 256 m, range 12 m) 1.0 % and 0.11; the third scene's plain
 *  little-endian file, decoded as the contract says, 33.5 % and 1.75 (a field of independent random values: 33 % and
 *  about 1.7). A rough natural surface (fractional Brownian, Hurst exponent 0.8) has a ratio of about 1.0. */
export const HEIGHT_FIELD = {
  /** fields smaller than this a side are not judged (too few steps to tell) */
  minN: 8,
  /** the mean neighbour step, as a share of max - min, above which the steps span the whole range too fast */
  stepShare: 0.05,
  /** the mean |second difference| over the mean |step|, above which the steps do not follow each other */
  roughness: 1.2,
} as const;

/** Faults of a decoded height field (store/plants.ts decodeHeight; n x n values, the terrain's size and min/max): a
 *  field of random jumps is refused. That is what a file in another encoding decodes to (docs/scene.md "Terrain
 *  data"): a plain little-endian array of heights. Pure: tools/check_scene.ts and open() call it on the file's
 *  bytes, decoded. A fault needs both figures past their bounds (HEIGHT_FIELD). */
export function checkHeightField(h: Uint16Array, n: number, size: number, min: number, max: number, file = 'terrain.height.file'): string[] {
  if (h.length !== n * n) return [`${file}: ${h.length} heights decoded; n = ${n} needs ${n * n}`];
  const range = max - min;
  if (n < HEIGHT_FIELD.minN || !(range > 0)) return [];
  const k = range / 65535, spacing = size / (n - 1);
  let s1 = 0, c1 = 0, s2 = 0, c2 = 0, worst = 0;
  for (let j = 0; j < n; j++) for (let i = 1; i < n; i++) {
    const a = Math.abs(h[j * n + i]! - h[j * n + i - 1]!), b = Math.abs(h[i * n + j]! - h[(i - 1) * n + j]!);
    s1 += a + b; c1 += 2; worst = Math.max(worst, a, b);
    if (i < n - 1) { s2 += Math.abs(h[j * n + i - 1]! - 2 * h[j * n + i]! + h[j * n + i + 1]!) + Math.abs(h[(i - 1) * n + j]! - 2 * h[i * n + j]! + h[(i + 1) * n + j]!); c2 += 2; }
  }
  const m1 = (s1 / c1) * k, m2 = (s2 / Math.max(c2, 1)) * k, share = m1 / range, ratio = m1 > 0 ? m2 / m1 : 0;
  if (share <= HEIGHT_FIELD.stepShare || ratio <= HEIGHT_FIELD.roughness) return [];
  const f = (v: number, d = 2) => v.toFixed(d);
  return [`${file}: decoded as docs/scene.md "Terrain data" says, the heights are random jumps, not ground: the mean step between neighbours is ${f(m1)} m, ${f(100 * share, 1)} % of the range ${f(range)} m (at most ${100 * HEIGHT_FIELD.stepShare} %), the mean second difference is ${f(ratio)} x the mean step (at most ${HEIGHT_FIELD.roughness}), the largest step ${f(worst * k)} m over ${f(spacing)} m; the file is not in the contract's encoding (a plain little-endian array of heights decodes to this)`];
}

// ---- placement words (place.shade.ts reads them): a: x 14 bits, z 14 bits, tint 4 bits; b: mesh 10 bits, turn 8, size 7, random 7
const q = (v: number, bits: number) => Math.min(Math.max(Math.round(v * (2 ** bits - 1)), 0), 2 ** bits - 1);
export function wordsOf(items: readonly (readonly [number, number, number, number, number, number])[], size: number, rnd: () => number): Uint32Array {
  const w = new Uint32Array(items.length * 2);
  items.forEach(([m, x, z, turn, s, tint], i) => {
    const u = q(x / size + 0.5, 14), v = q(z / size + 0.5, 14);
    w[2 * i] = (u | (v << 14) | (q(tint, 4) << 28)) >>> 0;
    w[2 * i + 1] = (m | (Math.min(Math.floor(turn * 256), 255) << 10) | (q(s, 7) << 18) | (q(rnd(), 7) << 25)) >>> 0;
  });
  return w;
}
/** a small seeded generator (mulberry32): the same rule gives the same instances everywhere */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function expandSet(s: InstanceSet, size: number): readonly (readonly [number, number, number, number, number, number])[] {
  if (s.kind === 'list') return s.items;
  if (s.kind === 'packed') return [];
  const r = seeded(s.seed), out: [number, number, number, number, number, number][] = [];
  for (let i = 0; i < s.count; i++) out.push([s.meshes[Math.floor(r() * s.meshes.length)]!, s.area[0] + r() * (s.area[2] - s.area[0]), s.area[1] + r() * (s.area[3] - s.area[1]), r(), r(), r()]);
  void size; return out;
}

/** The engine's tables of a scene document, and the words of its inline instances (resident from the start). */
export function toInternal(d: SceneDoc): { scene: Scene; inline: Uint32Array; inlinePerMesh: number[] } {
  const bad = checkScene(d); if (bad.length) throw new SceneError(`the scene does not hold to ${SCENE_FORMAT}: ${bad.join('; ')}`);
  const NM = d.meshes.length, packed = d.instances.find((s): s is Extract<InstanceSet, { kind: 'packed' }> => s.kind === 'packed');
  const items = d.instances.flatMap((s) => expandSet(s, d.terrain.size)), inlinePerMesh = new Array<number>(NM).fill(0);
  for (const it of items) inlinePerMesh[it[0]]!++;
  const inline = wordsOf(items, d.terrain.size, seeded(items.length * 7919 + NM));
  const perModel = d.meshes.map((_, i) => (packed?.perMesh[i] ?? 0) + inlinePerMesh[i]!);
  const scene: Scene = {
    format: STORE_FORMAT, size: d.terrain.size, count: perModel.reduce((a, b) => a + b, 0), inline: items.length,
    models: d.meshes.map((m) => m.id), perModel, modelParams: d.meshes.map((m) => m.params), ground: [...d.terrain.grounds],
    plants: packed ? { tiles: packed.tiles, near: packed.near, files: packed.files } : { tiles: 1, near: 0, files: [null, null] },
    height: { n: d.terrain.height.n, min: d.terrain.height.min, max: d.terrain.height.max, file: d.terrain.height.file },
    ...(d.terrain.mix ? { mix: d.terrain.mix } : {}),
    views: d.views,
  };
  return { scene, inline, inlinePerMesh };
}

// ---- B3: cluster geometry (docs/scene.md "Cluster geometry")
/** engine-geo/2 (hero step) adds assemblies: library parts drawn through a table of part instances, and aggregate voxel
 *  levels over the instances. An engine-geo/1 index is an engine-geo/2 index without them. */
export const GEO_FORMAT = 'engine-geo/2';
export const GEO_FORMATS: readonly string[] = ['engine-geo/1', 'engine-geo/2'];
/** "B3P1": the first word of a cluster page; a page is at most 65,536 bytes (one PagePool slot) */
export const PAGE_MAGIC = 0x31503342;
export const PAGE_BYTES = 65536;
/** "HIN1": the first word of a part-instance file (engine-geo/2) */
export const INST_MAGIC = 0x314e4948;
/** cluster flag (record word 13, bits 24..31) of a voxel cluster whose children are part instances (an aggregate's first
 *  level): its children are always usable and it asks for no page */
export const FLAG_INST_KIDS = 16;
/** cluster flag of a voxel cluster whose error is one voxel edge (the hero builder), not four (the B3 builder: a brick);
 *  the cut's brick-splat test uses the brick's projected size, so it multiplies the projected error by 4 */
export const FLAG_EDGE_ERR = 32;
/** a part of an asset. `lib` (engine-geo/2): a library part, drawn only through an assembly's part instances; its
 *  `model` is empty, and the draw takes the material of the assembly's `part` of each model. */
export interface GeoPartRec { readonly model: string; readonly part: number; readonly mat: number; readonly alpha?: boolean; readonly uvo: readonly number[]; readonly lib?: number; /** a cut-out part: the coarsest texture level (texels a side) that still holds the opacity of its surface */ readonly cut?: number }
/** a page file: its stored bytes `n`; `z` 1: stored in the order of src/store/page-codec.ts and deflated (raw), `raw` its bytes inflated */
export interface GeoPageRec { readonly p: string; readonly n: number; readonly z?: number; readonly raw?: number; readonly clusters: number; readonly levels?: readonly number[]; readonly deps: readonly number[] }
/** engine-geo/2: one model's part instances. `part`: the model's part (scene model part index) whose material the
 *  library parts take; `inst`: the instance file (relative to the index), its bytes, instance and cell counts. */
export interface GeoAssemblyModelRec { readonly model: string; readonly part: number; readonly inst: { readonly p: string; readonly n: number; readonly count: number; readonly cells: number; readonly lo: readonly number[]; readonly size: readonly number[] } }
export interface GeoAssetRec { readonly id: string; readonly step: number; readonly lo: readonly number[]; readonly parts: readonly GeoPartRec[]; readonly pages: readonly GeoPageRec[]; readonly root?: number; readonly assembly?: { readonly models: readonly GeoAssemblyModelRec[] } }

/** one part instance, decoded (model space): position, uniform scale, rotation (x, y, z, w), asset part, its cell */
export interface PartInstance { p: [number, number, number]; s: number; q: [number, number, number, number]; part: number; cell: number }
/** one cell of an assembly: the sphere and error of the aggregate group that stands for its instances (model space) */
export interface InstCell { sphere: [number, number, number, number]; err: number }

/** smallest-three quaternion, 32 bits: largest component's index << 30, three 10-bit components (x / 1023 - 0.5) * sqrt 2 */
export function quatDecode(w: number): [number, number, number, number] {
  const v = [w & 1023, (w >>> 10) & 1023, (w >>> 20) & 1023].map((x) => (x / 1023 - 0.5) * Math.SQRT2), big = Math.sqrt(Math.max(1 - v[0]! ** 2 - v[1]! ** 2 - v[2]! ** 2, 0)), i = (w >>> 30) & 3;
  return i === 0 ? [big, v[0]!, v[1]!, v[2]!] : i === 1 ? [v[0]!, big, v[1]!, v[2]!] : i === 2 ? [v[0]!, v[1]!, big, v[2]!] : [v[0]!, v[1]!, v[2]!, big];
}
export function quatEncode(q: readonly number[]): number {
  let i = 0; for (let k = 1; k < 4; k++) if (Math.abs(q[k]!) > Math.abs(q[i]!)) i = k;
  const sg = q[i]! < 0 ? -1 : 1, rest = [0, 1, 2, 3].filter((k) => k !== i).map((k) => Math.min(1023, Math.max(0, Math.round((sg * q[k]! / Math.SQRT2 + 0.5) * 1023))));
  return ((i << 30) | rest[0]! | (rest[1]! << 10) | (rest[2]! << 20)) >>> 0;
}
/** scale code: 16 bits over log2 scale in [-4, 4] */
export const scaleDecode = (c: number): number => 2 ** ((c / 65535) * 8 - 4);
export const scaleEncode = (s: number): number => Math.min(65535, Math.max(0, Math.round((Math.log2(s) + 4) / 8 * 65535)));

/** The part-instance file (engine-geo/2): 16 B header (u32 magic "HIN1", count, cells, 0), then `count` records of 16 B
 *  (w0 qx | qy << 16, w1 qz | scale << 16, w2 quaternion, w3 cell | part << 24; position = lo + q / 65535 * size, cell
 *  0xFFFFFF: none), then `cells` records of 32 B (f32 x, y, z, r, err, 0, 0, 0). Throws with the fault. */
export function decodeInstances(b: Uint8Array, rec: GeoAssemblyModelRec['inst'], parts: number): { inst: PartInstance[]; cells: InstCell[] } {
  const name = rec.p, want = 16 + rec.count * 16 + rec.cells * 32;
  if (b.length !== rec.n || b.length !== want) throw new Error(`${name}: the file holds ${b.length} B, the index names ${rec.n} B, its counts ${want} B`);
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  if (dv.getUint32(0, true) !== INST_MAGIC || dv.getUint32(4, true) !== rec.count || dv.getUint32(8, true) !== rec.cells) throw new Error(`${name}: no instance magic, or counts other than the index's`);
  const inst: PartInstance[] = [], cells: InstCell[] = [];
  for (let i = 0; i < rec.count; i++) {
    const o = 16 + i * 16, w0 = dv.getUint32(o, true), w1 = dv.getUint32(o + 4, true), w2 = dv.getUint32(o + 8, true), w3 = dv.getUint32(o + 12, true);
    const q = [w0 & 0xffff, w0 >>> 16, w1 & 0xffff], cell = w3 & 0xffffff, part = w3 >>> 24;
    if (part >= parts) throw new Error(`${name}: instance ${i} names part ${part}, the asset has ${parts}`);
    if (cell !== 0xffffff && cell >= rec.cells) throw new Error(`${name}: instance ${i} names cell ${cell}, the file has ${rec.cells}`);
    inst.push({ p: [0, 1, 2].map((a) => rec.lo[a]! + q[a]! / 65535 * rec.size[a]!) as [number, number, number], s: scaleDecode(w1 >>> 16), q: quatDecode(w2), part, cell });
  }
  for (let c = 0; c < rec.cells; c++) { const o = 16 + rec.count * 16 + c * 32, f = (k: number) => dv.getFloat32(o + k * 4, true); cells.push({ sphere: [f(0), f(1), f(2), f(3)], err: f(4) }); }
  return { inst, cells };
}
export interface GeoIndexDoc { readonly format: string; readonly assets: readonly GeoAssetRec[] | Readonly<Record<string, GeoAssetRec>> }
/** the assets of an index as a list (the index may hold them as a list or by id) */
export const geoAssetList = (g: GeoIndexDoc): GeoAssetRec[] => Array.isArray(g.assets) ? [...g.assets] : Object.entries(g.assets as Record<string, GeoAssetRec>).map(([id, a]) => ({ ...a, id: a.id ?? id }));

/** The faults of a cluster page's bytes against its index record: length, magic, cluster count, each record's
 *  vertices and triangles inside the page, its child page and its part inside the asset's lists. null: none. */
export function pageFaults(name: string, b: Uint8Array, want: GeoPageRec, pages = Infinity, parts = 256): string | null {
  const size = want.z ? want.raw ?? 0 : want.n;
  if (b.length !== size) return `${name}: the page holds ${b.length} B, the index names ${size} B`;
  if (b.length > PAGE_BYTES || b.length < 16 || b.length % 4) return `${name}: a page is 16 to ${PAGE_BYTES} B in whole words, this one ${b.length} B`;
  const w = new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  if (w[0] !== PAGE_MAGIC) return `${name}: no page magic (0x${(w[0] ?? 0).toString(16)})`;
  const n = w[1]!; if (n !== want.clusters || n > 255) return `${name}: ${n} clusters, the index names ${want.clusters} (at most 255)`;
  if ((4 + n * 16) * 4 > b.length) return `${name}: ${n} cluster records pass the page's ${b.length} B`;
  for (let c = 0; c < n; c++) {
    const r = 4 + c * 16, nv = w[r + 13]! & 255, nt = (w[r + 13]! >> 8) & 255, part = (w[r + 13]! >> 16) & 255, child = w[r + 10]!;
    if (w[r + 13]! >>> 24 & 8) {
      // a card cluster (B3b): nv cards of 24 B
      if (nv > 64 || w[r + 11]! + nv * 24 > b.length) return `${name}: card cluster ${c}'s cards pass the page (or more than 64)`;
    } else if (w[r + 13]! >>> 24 & 1) {
      // a voxel cluster: nv bricks of 16 B, then its voxels (4 B each) up to the triangle offset's block
      if (w[r + 11]! + nv * 16 > b.length || w[r + 12]! > b.length || w[r + 12]! < w[r + 11]! + nv * 16) return `${name}: voxel cluster ${c}'s bricks or voxels pass the page`;
    } else {
      if (nt > 128) return `${name}: cluster ${c} has ${nt} triangles (at most 128)`;
      if (w[r + 11]! + nv * 12 > b.length || w[r + 12]! + nt * 3 > b.length) return `${name}: cluster ${c}'s vertices or triangles pass the page`;
    }
    if (child !== 0xffffffff && child >= pages) return `${name}: cluster ${c} names child page ${child}, the asset has ${pages}`;
    if (part >= parts) return `${name}: cluster ${c} names part ${part}, the asset has ${parts}`;
  }
  return null;
}

/** The faults of a cluster index and its pages (open: a deflated page's own bytes from its stored ones; read: a page file's bytes by its path relative to the index, or null
 *  when it is missing): the format, each asset's grid and parts, each page's dependencies (earlier pages of the asset
 *  are not required, but none may be the page itself or past the list, and page 0 has none) and its bytes. */
export function checkGeoIndex(g: GeoIndexDoc, read: (p: string) => Uint8Array | null, open?: (b: Uint8Array) => Uint8Array): string[] {
  const bad: string[] = [];
  if (!GEO_FORMATS.includes(g.format)) return [`format: ${JSON.stringify(g.format)}, not one of ${GEO_FORMATS.join(', ')}`];
  for (const a of geoAssetList(g)) {
    if (!(a.step > 0) || a.lo?.length !== 3) bad.push(`${a.id}: a grid step > 0 and a corner lo [x, y, z]`);
    if (!a.parts?.length) bad.push(`${a.id}: no parts`);
    if ((a.assembly || a.parts?.some((p) => p.lib)) && g.format !== 'engine-geo/2') bad.push(`${a.id}: an assembly or a library part needs engine-geo/2`);
    for (const m of a.assembly?.models ?? []) {
      if (!a.parts.some((p) => p.model === m.model)) bad.push(`${a.id} assembly ${m.model}: no part of that model`);
      if (!a.parts.some((p) => p.lib)) bad.push(`${a.id} assembly ${m.model}: the asset has no library part`);
      const b = read(m.inst.p); if (!b) { bad.push(`${a.id} assembly ${m.model}: ${m.inst.p} missing`); continue; }
      try { decodeInstances(b, m.inst, a.parts.length); } catch (e) { bad.push(`${a.id} assembly ${m.model}: ${(e as Error).message}`); }
    }
    a.pages.forEach((p, k) => {
      if (k === 0 && p.deps.length) bad.push(`${a.id} page 0: the root page depends on nothing`);
      for (const d of p.deps) if (!(d >= 0 && d < a.pages.length) || d === k) bad.push(`${a.id} page ${k}: dependency ${d} is not another page of the asset`);
      const s = read(p.p); if (!s) { bad.push(`${a.id} page ${k}: ${p.p} missing`); return; }
      if (p.z && s.length !== p.n) { bad.push(`${p.p}: the file holds ${s.length} B, the index names ${p.n} B`); return; }
      if (p.z && !open) { bad.push(`${p.p}: a deflated page, and no way to open it was given`); return; }
      let b = s; if (p.z) try { b = open!(s); } catch (e) { bad.push(`${p.p}: ${(e as Error).message}`); return; }
      const f = pageFaults(p.p, b, p, a.pages.length, a.parts.length); if (f) bad.push(f);
    });
  }
  return bad;
}
