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
import { indexSum, sumOf } from './checksum.ts';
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
  /** the bodies of thicker air of `sky.air` (lib-air.shade.ts Air) */
  airBodies: 4,
  /** the pools of still water of a scene (pool.shade.ts Pools) */
  pools: 4,
  /** the places of `weather` (lib-weather.shade.ts Weather): each is asked for at every pixel of a rock */
  weatherPlaces: 12,
  /** the places of the shore of `steam.pool`: the shader keeps it at 24 angles from its middle */
  steamShore: 64,
  /** the vents of `steam`: the shader has places for so many */
  steamVents: 3,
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
  /** the 64 KiB slots of the cluster page pool that a scene may ask for (geometry.slots): 256 MiB, one storage buffer */
  pageSlots: 4096,
  /** the slots of the pool of texture tiles that a scene may ask for (textures.slots): 750 MB, the layers of one texture array */
  tileSlots: 1024,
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
    /** bare ground made by the shader in place of the ground's picture, which then gives its mean colour alone (units/sand.ts, docs/sand.md); a scene with it has one ground */
    readonly sand?: SandDoc;
  };
  readonly meshes: readonly MeshUse[];
  readonly instances: readonly InstanceSet[];
  /** the direction toward the sun, and its colour (rgb) and the share of sky light (a) */
  readonly sun: { readonly dir: Vec3; readonly color: readonly [number, number, number, number] };
  /** `fog`: the density of the haze that the draws put on the surfaces (1/m at the lowest ground). `air` (optional): what fills the air, lit by the
   *  sun through its shadow map, so its beams are seen (units/air.ts, docs/air.md); it takes the place of `fog` */
  readonly sky: { readonly fog: number; readonly air?: AirDoc };
  /** how bright the picture is shown (optional; units/post.ts Exposure). `fixed`: this exposure, 1 shows the light as it is. Else the engine
   *  measures the light of the picture: `min` and `max` are the least and the most exposure, `stops` makes it brighter or darker.
   *  `local`: how far the shade and the bright parts of one picture are brought together (units/post.ts LOCAL). */
  readonly exposure?: { readonly fixed?: number; readonly min?: number; readonly max?: number; readonly stops?: number; readonly local?: { readonly contrast?: number; readonly shade?: number; readonly light?: number; readonly detail?: number } };
  readonly views: Readonly<Record<string, ViewRec>>;
  /** the view of the first picture (a hint: the engine fetches for it first) */
  readonly firstView: string;
  /** what each view held at rest (optional; engine/opening.ts, docs/scene.md "Opening list"): its files come while the pipelines compile */
  readonly opening?: { readonly file: FileRec; /** the files that the open reads one after another (the indexes), relative to the document: they are fetched together */ readonly early?: readonly string[] };
  /** B3 (optional): cluster geometry. `index`: the cluster store's index (format engine-geo/1, docs/scene.md "Cluster
   *  geometry"), relative to the document. The models it holds are drawn from its cluster pages in place of their LOD
   *  files. Absent: every model from its LOD files. */
  readonly geometry?: { readonly index: string; /** the 64 KiB slots of the page pool that the scene asks for on a desktop; a laptop takes half of them and a phone a quarter. Absent: the tier's */ readonly slots?: number; /** the cut's error bound in pixels, in place of 1. A scene whose pictures carry the relief (`textures`) may take more */ readonly tau?: number };
  /** the texture tiles of the scanned rocks (optional): the index of a store of tiles (store/tiles.ts, format engine-tiles/1), relative to
   *  the document. The clustered models whose asset it holds are drawn with it in place of their material's images */
  readonly textures?: { readonly index: string; /** the tiles that the pool holds on a desktop (512 x 512 texels, 0.74 MB each). A laptop and a phone take half of them. Absent: 256 */ readonly slots?: number;
    /** by asset: the saturation of its colour and then a gain a channel (store/tiles.ts Tint) */ readonly tint?: Readonly<Record<string, readonly [r: number, g: number, b: number, sat: number, even?: number]>>;
    /** fine rock that repeats, for scans that hold less than a near view shows: a piece of the index with one tile, the metres that it spans, and how
     *  strongly each asset takes it (0..2), or that and the metres that it spans on this asset */ readonly detail?: { readonly piece: string; readonly metres: number; readonly assets: Readonly<Record<string, DetailOf>> } };
  /** what has come over the rocks that have texture tiles (optional): dust, the ground at their feet, streaks, stains and a painting (docs/weather.md) */
  readonly weather?: WeatherDoc;
  /** steam over warm water (optional; units/steam.ts, docs/steam.md) */
  readonly steam?: SteamDoc;
  /** still water (optional, four pools at most): a level rectangle each, cut by the rock and the ground (docs/pool.md) */
  readonly pools?: readonly PoolDoc[];
}

/** One pool of still water (docs/pool.md) */
export interface PoolDoc {
  /** the middle of the surface (m). y is the level of the water */
  readonly at: Vec3;
  /** its sides along x and z (m). The rectangle is larger than the water: the rock and the ground cut it */
  readonly size: readonly [x: number, z: number];
  /** the light that a metre of water takes, and the light that a metre sends back, by colour (1/m). Absent: clear water, and none */
  readonly absorb?: Vec3; readonly scatter?: Vec3;
  /** the standard deviation of the height of the ripples (0: a flat mirror), and the length of the longest one (m) */
  readonly ripple?: { readonly height?: number; readonly length?: number };
}

/** The weather of a scene (docs/weather.md). Every field is optional, and what is absent is not there. Colours are linear light */
export interface WeatherDoc {
  /** dust in the ground's own colour, on what looks up and in hollows. `amount` 0..1; `ragged` 0..2: how far the noise moves its edge (1); `film` 0..1: a thin coat beside the thick dust (0.5); `pale` 0.2..6: how much paler than the ground it is (1) */
  readonly dust?: { readonly amount: number; readonly ragged?: number; readonly film?: number; readonly pale?: number };
  /** the ground stands up the feet of the rocks: how high (m), how ragged its line is, 0..1 (1), and how damp and dark the rock is over that, 0..1 (0) */
  readonly foot?: { readonly height: number; readonly ragged?: number; readonly damp?: number };
  /** dark streaks down steep rock: how many, 0..1, and their colour */
  readonly drips?: { readonly amount: number; readonly color: Vec3 };
  /** stains and damp places, twelve at most: the middle (m), the half sizes (m), the colour of the stained rock, how strong (0..1, 1), how far it runs down in streaks (0..1, 0) and how damp it is (0..1, 0) */
  readonly places?: readonly { readonly at: Vec3; readonly size: Vec3; readonly color: Vec3; readonly strength?: number; readonly streaks?: number; readonly damp?: number }[];
  /** by asset: finer relief for a dripstone whose scan is smooth: flutes that run down it, rings round it and the grain of its drops, each 0..2 */
  readonly relief?: Readonly<Record<string, readonly [flutes: number, rings: number, grain: number]>>;
  /** one painting on the rock: its picture (alpha: how much paint), the middle (m), the yaw of a viewer who looks straight at it, its width and height (m), how deep into the relief it reaches (m), how strong (0..1, 1) and how worn (0..1, 0.5) */
  readonly painting?: { readonly file: FileRec; readonly at: Vec3; readonly yaw: number; readonly size: readonly [number, number]; readonly depth: number; readonly strength?: number; readonly worn?: number };
}

/** how strongly an asset takes the repeating detail of the scene, or that and the metres that a repeat spans on it */
export type DetailOf = number | readonly [strength: number, metres: number];

/** What fills the air of a scene (docs/air.md). Every field is optional */
export interface AirDoc {
  /** the share of the light that a metre of it takes at `base` (1/m); default 0.01 */
  readonly density?: number;
  /** how fast it thins with the height (1/m); default 0.035 */
  readonly falloff?: number;
  /** the height where the density is `density` (m); default: the lowest ground */
  readonly base?: number;
  /** the share of that light that it scatters, by colour, 0..1 */
  readonly color?: Vec3;
  /** how much of the light goes on forward, 0 (every way alike) to 0.95 */
  readonly forward?: number;
  /** how uneven it is, 0..1, and how large its clouds are (m) */
  readonly uneven?: number; readonly size?: number;
  /** how the unevenness moves (m/s) */
  readonly drift?: Vec3;
  /** how far the unevenness is drawn out along the sun's way, 0 (clouds) to 1 (streaks along the beams): a choice of look */
  readonly streaks?: number;
  /** how much of the light from around the air shows, 0..1; 1 is what it scatters, less is a choice of look that keeps the contrast of the shade */
  readonly around?: number;
  /** bodies of thicker air, four at most: the middle (m), how far from it a third is left along each axis (m), what the middle adds to the density (1/m) */
  readonly bodies?: readonly { readonly at: Vec3; readonly size: Vec3; readonly density: number }[];
  /** how far from the eye the beams are followed (m, along the view); past it the haze goes on in closed form */
  readonly reach?: number;
  /** the motes of dust near the eye, 0 (none) to 1 */
  readonly motes?: number;
}

/** Steam over warm water (docs/steam.md): what a person can measure at the spring. Only `pool` is needed */
export interface SteamDoc {
  /** the shore of the water as places (x, z) in metres, one after another round it, 3 to 64, and the height of the water (m) */
  readonly pool: { readonly outline: readonly (readonly [x: number, z: number])[]; readonly height: number };
  /** the water and the air round it (C), and the share of the vapour that this air could hold, 0..1. Defaults: 42, 5 and 0.75 */
  readonly water?: number; readonly air?: number; readonly humidity?: number;
  /** the mean wind over the water (m/s); default [0.35, 0, -0.2] */
  readonly wind?: Vec3;
  /** the places where steam of boiling water blows out of the ground, at most three: the middle (x, z), the radius (m) and the mean speed (m/s). Default: none */
  readonly vents?: readonly { readonly at: readonly [x: number, z: number]; readonly radius: number; readonly speed: number }[];
  /** churn: how strongly the lift of hot steam breaks the air up below the size of a few cells, over the lift (0 to 10, 0). thin: how fast a draught high over the water takes the steam away (1/s, 0 to 5, 0) */
  readonly churn?: number; readonly thin?: number;
  /** the air outside (C, 0; and its humidity, 0.8), which falls through a level hole in the roof where there is one: its middle and its radii along x and z (m) */
  readonly outside?: { readonly air?: number; readonly humidity?: number; readonly hole?: { readonly at: Vec3; readonly size: readonly [number, number] } };
}

/** Bare ground: crust, gravel, wind ripples and grain (docs/sand.md). Every field is optional */
export interface SandDoc {
  /** how strong each part is: 0 none, 1 as it is, up to 2 */
  readonly ripples?: number; readonly crust?: number; readonly gravel?: number; readonly grain?: number;
  /** how far the colour goes from place to place, and how dark the damp places are, 0..1 */
  readonly patches?: number; readonly damp?: number;
  /** single grains that throw the sun back, near the eye, 0..1 */
  readonly glints?: number;
  /** the way the wind goes, x and z; the ripples lie across it */
  readonly wind?: readonly [number, number];
  /** from crest to crest of the ripples (m) */
  readonly ripple?: number;
  /** another number lays the patches of the ripples at other places */
  readonly seed?: number;
  /** how much of the relief is seen as depth, 0 (shading alone) to 1, and how far from the eye (m) */
  readonly relief?: number; readonly reach?: number;
  /** the colour of the gravel over the sand's, by colour, 0..2 */
  readonly stone?: Vec3;
}

export class SceneError extends Error {}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(isNum);
const isFile = (v: unknown): v is FileRec => !!v && typeof v === 'object' && typeof (v as FileRec).p === 'string' && isNum((v as FileRec).n) && (v as FileRec).n >= 0;
const PARAMS = ['smin', 'smax', 'lean', 'sink', 'far', 'shadow', 'thin', 'sway', 'flutter', 'through'] as const;

/** the least and the most of the numbers of `sky.air` */
const AIR_LIMITS: Readonly<Record<string, readonly [least: number, most: number]>> = { density: [0, 1], falloff: [0, 10], base: [-Infinity, Infinity], forward: [0, 0.95], uneven: [0, 1], size: [0.1, 1000], streaks: [0, 1], around: [0, 1], reach: [1, 1000], motes: [0, 1] };
function checkAir(a: AirDoc): string[] {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return ['sky.air: an object'];
  const bad: string[] = [];
  for (const [k, v] of Object.entries(a) as [string, unknown][]) {
    const l = AIR_LIMITS[k];
    if (l) { if (!isNum(v) || v < l[0] || v > l[1]) bad.push(`sky.air.${k}: ${l[0] === -Infinity ? 'a height in metres' : `${l[0]} to ${l[1]}`}, not ${JSON.stringify(v)}`); }
    else if (k === 'color') { if (!isVec(v, 3) || (v as number[]).some((x) => x < 0 || x > 1)) bad.push('sky.air.color: [r, g, b], each 0..1'); }
    else if (k === 'drift') { if (!isVec(v, 3)) bad.push('sky.air.drift: [x, y, z] in metres a second'); }
    else if (k === 'bodies') {
      if (!Array.isArray(v) || v.length > LIMITS.airBodies || v.some((b: { at?: unknown; size?: unknown; density?: unknown } | null) => !b || !isVec(b.at, 3) || !isVec(b.size, 3) || (b.size as number[]).some((x) => x < 0.1) || !isNum(b.density) || b.density < 0 || b.density > 1)) bad.push(`sky.air.bodies: at most ${LIMITS.airBodies} of { at: [x, y, z], size: [x, y, z] from 0.1 m, density: 0..1 }`);
    }
    else bad.push(`sky.air.${k}: not a field of the air (${[...Object.keys(AIR_LIMITS), 'color', 'drift', 'bodies'].join(', ')})`);
  }
  return bad;
}

/** the middle of a closed line by its area, and the area (m2) */
export function middleOf(outline: readonly (readonly [number, number])[]): { at: readonly [number, number]; area: number } {
  let a = 0, x = 0, z = 0; const [x0, z0] = outline[0]!;   // (from its first place: the numbers stay small far from the origin)
  outline.forEach(([px, pz], i) => { const n = outline[(i + 1) % outline.length]!, ax = px - x0, az = pz - z0, bx = n[0] - x0, bz = n[1] - z0, c = ax * bz - bx * az; a += c; x += (ax + bx) * c; z += (az + bz) * c; });
  return { at: a ? [x0 + x / (3 * a), z0 + z / (3 * a)] : [x0, z0], area: Math.abs(a) / 2 };
}
/** how far the line goes from a place on the way (dx, dz), 1 m long: its farthest crossing, 0 where there is none */
export function reachOf(outline: readonly (readonly [number, number])[], [x, z]: readonly [number, number], dx: number, dz: number): number {
  let far = 0;
  outline.forEach(([px, pz], i) => {
    const [qx, qz] = outline[(i + 1) % outline.length]!, ex = qx - px, ez = qz - pz, d = dx * ez - dz * ex; if (Math.abs(d) < 1e-12) return;
    const t = ((px - x) * ez - (pz - z) * ex) / d, u = ((px - x) * dz - (pz - z) * dx) / d; if (u >= -1e-9 && u <= 1 + 1e-9) far = Math.max(far, t);
  });
  return far;
}
/** the least and the most of the numbers of `steam` and of `steam.outside` */
const STEAM_LIMITS: Readonly<Record<string, readonly [least: number, most: number, unit: string]>> = { water: [0, 100, ' C'], air: [-40, 50, ' C'], humidity: [0, 1, ''], churn: [0, 10, ''], thin: [0, 5, ' a second'] };
const POOL = { least: 1, side: 60 } as const;
function checkSteam(s: SteamDoc, half: number): string[] {
  const thing = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!thing(s)) return ['steam: an object'];
  const bad: string[] = [], number = (at: string, k: string, v: unknown): void => { const l = STEAM_LIMITS[k]!; if (!isNum(v) || v < l[0] || v > l[1]) bad.push(`${at}.${k}: ${l[0]} to ${l[1]}${l[2]}, not ${JSON.stringify(v)}`); };
  const pool = s.pool as unknown, line = thing(pool) ? pool['outline'] : undefined;
  if (!thing(pool) || !isNum(pool['height']) || !Array.isArray(line) || line.length < 3 || line.length > LIMITS.steamShore || !line.every((p) => isVec(p, 2)) || Object.keys(pool).length !== 2) bad.push(`steam.pool: { outline: 3 to ${LIMITS.steamShore} places [x, z] in metres round the water, height: the height of the water in metres }`);
  else {
    const l = line as [number, number][], m = middleOf(l), wide = [0, 1].map((k) => Math.max(...l.map((p) => p[k]!)) - Math.min(...l.map((p) => p[k]!)));
    if (l.some((p) => Math.abs(p[0]) > half || Math.abs(p[1]) > half)) bad.push(`steam.pool.outline: reaches off the terrain (|x|, |z| <= ${half} m)`);
    if (m.area < POOL.least || Math.max(...wide) > POOL.side) bad.push(`steam.pool.outline: a surface from ${POOL.least} m2, at most ${POOL.side} m long, not ${m.area.toFixed(2)} m2 and ${Math.max(...wide).toFixed(1)} m`);
    else for (let i = 0; i < 24; i++) if (!(reachOf(l, m.at, Math.cos(i * Math.PI / 12), Math.sin(i * Math.PI / 12)) > 0)) { bad.push(`steam.pool.outline: its middle (${m.at.map((v) => v.toFixed(1)).join(', ')}) has to lie in the water`); break; }
  }
  for (const [k, v] of Object.entries(s) as [string, unknown][]) {
    if (k === 'pool') continue;
    if (k in STEAM_LIMITS) number('steam', k, v);
    else if (k === 'wind') { if (!isVec(v, 3) || Math.hypot(...(v as number[])) > 10) bad.push('steam.wind: [x, y, z] in metres a second, at most 10'); }
    else if (k === 'vents') {
      if (!Array.isArray(v) || v.length > LIMITS.steamVents) { bad.push(`steam.vents: a list of at most ${LIMITS.steamVents}`); continue; }
      const l = thing(pool) && Array.isArray(line) && line.every((p) => isVec(p, 2)) ? line as [number, number][] : [];
      v.forEach((x: unknown, i) => {
        if (!thing(x) || !isVec(x['at'], 2) || !isNum(x['radius']) || !isNum(x['speed']) || x['radius'] < 0.1 || x['radius'] > 2 || x['speed'] < 0 || x['speed'] > 5 || Object.keys(x).length !== 3) bad.push(`steam.vents[${i}]: { at: [x, z], radius: 0.1 to 2 m, speed: 0 to 5 m/s }`);
        else if (l.length && !l.some((p) => Math.hypot(p[0] - (x['at'] as number[])[0]!, p[1] - (x['at'] as number[])[1]!) <= 10)) bad.push(`steam.vents[${i}]: at most 10 m from a place of the shore`);
      });
    }
    else if (k === 'outside') {
      if (!thing(v)) { bad.push('steam.outside: an object'); continue; }
      for (const [j, x] of Object.entries(v)) {
        if (j === 'air' || j === 'humidity') number('steam.outside', j, x);
        else if (j === 'hole') { if (!thing(x) || !isVec(x['at'], 3) || !isVec(x['size'], 2) || (x['size'] as number[]).some((r) => r < 0.1 || r > 50) || (thing(pool) && isNum(pool['height']) && (x['at'] as number[])[1]! < pool['height'] + 1)) bad.push('steam.outside.hole: { at: [x, y, z] from 1 m over the water, size: its radii [x, z], 0.1 to 50 m }'); }
        else bad.push(`steam.outside.${j}: not a field of the air outside (air, humidity, hole)`);
      }
    }
    else bad.push(`steam.${k}: not a field of the steam (pool, water, air, humidity, wind, vents, churn, thin, outside)`);
  }
  return bad;
}

function checkPools(l: unknown): string[] {
  if (!Array.isArray(l) || l.length > LIMITS.pools) return [`pools: a list of at most ${LIMITS.pools} pools`];
  const bad: string[] = [], FIELDS = ['at', 'size', 'absorb', 'scatter', 'ripple'], share = (v: unknown): boolean => isVec(v, 3) && (v as number[]).every((x) => x >= 0);
  l.forEach((p: Record<string, unknown> | null, i) => {
    const at = `pools[${i}]`; if (!p || typeof p !== 'object' || Array.isArray(p)) { bad.push(`${at}: an object`); return; }
    if (!isVec(p['at'], 3)) bad.push(`${at}.at: [x, y, z] in metres, the middle of the surface`);
    if (!isVec(p['size'], 2) || (p['size'] as number[]).some((x) => x <= 0)) bad.push(`${at}.size: [x, z] in metres, each over 0`);
    for (const k of ['absorb', 'scatter']) if (p[k] !== undefined && !share(p[k])) bad.push(`${at}.${k}: [r, g, b] a metre, each 0 or more`);
    const r = p['ripple'] as Record<string, unknown> | undefined;
    if (r !== undefined) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) bad.push(`${at}.ripple: { height, length } in metres`);
      else for (const [k, v] of Object.entries(r)) {
        if (k === 'height') { if (!isNum(v) || v < 0) bad.push(`${at}.ripple.height: metres, 0 or more, not ${JSON.stringify(v)}`); }
        else if (k === 'length') { if (!isNum(v) || v <= 0) bad.push(`${at}.ripple.length: metres, over 0, not ${JSON.stringify(v)}`); }
        else bad.push(`${at}.ripple.${k}: not a field of it (height, length)`);
      }
    }
    for (const k of Object.keys(p)) if (!FIELDS.includes(k)) bad.push(`${at}.${k}: not a field of a pool (${FIELDS.join(', ')})`);
  });
  return bad;
}

/** the least and the most of the numbers of `terrain.sand` */
const SAND_LIMITS: Readonly<Record<string, readonly [least: number, most: number]>> = { ripples: [0, 2], crust: [0, 2], gravel: [0, 2], grain: [0, 2], patches: [0, 1], damp: [0, 1], glints: [0, 1], ripple: [0.03, 1], relief: [0, 1], reach: [1, 100], seed: [0, 1000] };
function checkSand(a: SandDoc): string[] {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return ['terrain.sand: an object'];
  const bad: string[] = [];
  for (const [k, v] of Object.entries(a) as [string, unknown][]) {
    const l = SAND_LIMITS[k];
    if (l) { if (!isNum(v) || v < l[0] || v > l[1]) bad.push(`terrain.sand.${k}: ${l[0]} to ${l[1]}, not ${JSON.stringify(v)}`); }
    else if (k === 'wind') { if (!isVec(v, 2) || Math.hypot(...(v as [number, number])) < 1e-3) bad.push('terrain.sand.wind: [x, z], the way the wind goes, not [0, 0]'); }
    else if (k === 'stone') { if (!isVec(v, 3) || (v as number[]).some((x) => x < 0 || x > 2)) bad.push('terrain.sand.stone: [r, g, b], each 0..2'); }
    else bad.push(`terrain.sand.${k}: not a field of the sand (${[...Object.keys(SAND_LIMITS), 'wind', 'stone'].join(', ')})`);
  }
  return bad;
}
/** the least and the most of the numbers of `weather`, by part */
const WEATHER_LIMITS: Readonly<Record<string, Readonly<Record<string, readonly [least: number, most: number]>>>> = { dust: { amount: [0, 1], ragged: [0, 2], film: [0, 1], pale: [0.2, 6] }, foot: { height: [0, 2], ragged: [0, 1], damp: [0, 1] }, drips: { amount: [0, 1] }, place: { strength: [0, 1], streaks: [0, 1], damp: [0, 1] }, painting: { yaw: [-10, 10], depth: [0.05, 50], strength: [0, 1], worn: [0, 1] } };
function checkWeather(w: WeatherDoc): string[] {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return ['weather: an object'];
  const bad: string[] = [], hue = (v: unknown) => isVec(v, 3) && (v as number[]).every((x) => x >= 0 && x <= 2);
  const part = (at: string, v: unknown, kind: string, must: readonly string[], own: Readonly<Record<string, readonly [string, (v: unknown) => boolean]>> = {}): void => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) { bad.push(`${at}: an object`); return; }
    const L = WEATHER_LIMITS[kind]!, o = v as Record<string, unknown>;
    for (const k of must) if (o[k] === undefined) bad.push(`${at}.${k}: missing`);
    for (const [k, x] of Object.entries(o)) {
      const l = L[k], f = own[k];
      if (l) { if (!isNum(x) || x < l[0] || x > l[1]) bad.push(`${at}.${k}: ${l[0]} to ${l[1]}, not ${JSON.stringify(x)}`); }
      else if (f) { if (!f[1](x)) bad.push(`${at}.${k}: ${f[0]}`); } else bad.push(`${at}.${k}: not a field of it (${[...Object.keys(L), ...Object.keys(own)].join(', ')})`);
    }
  };
  const color = ['[r, g, b], linear light, each 0..2', hue] as const, at = ['[x, y, z] in metres', (v: unknown) => isVec(v, 3)] as const;
  for (const [k, v] of Object.entries(w) as [string, unknown][]) {
    if (k === 'dust') part('weather.dust', v, 'dust', ['amount']);
    else if (k === 'foot') part('weather.foot', v, 'foot', ['height']);
    else if (k === 'drips') part('weather.drips', v, 'drips', ['amount', 'color'], { color });
    else if (k === 'places') { if (!Array.isArray(v) || v.length > LIMITS.weatherPlaces) bad.push(`weather.places: a list of at most ${LIMITS.weatherPlaces}`); else v.forEach((p, i) => part(`weather.places[${i}]`, p, 'place', ['at', 'size', 'color'], { at, color, size: ['half sizes in metres, each from 0.05', (x) => isVec(x, 3) && (x as number[]).every((y) => y >= 0.05)] })); }
    else if (k === 'painting') part('weather.painting', v, 'painting', ['file', 'at', 'yaw', 'size', 'depth'], { at, file: ['{ p, n }', isFile], size: ['[width, height] in metres, each from 0.05', (x) => isVec(x, 2) && (x as number[]).every((y) => y >= 0.05)] });
    else if (k === 'relief') { if (!v || typeof v !== 'object' || Array.isArray(v)) bad.push('weather.relief: an object by asset'); else for (const [id, x] of Object.entries(v)) if (!isVec(x, 3) || (x as number[]).some((y) => y < 0 || y > 2)) bad.push(`weather.relief.${id}: [flutes, rings, grain], each 0..2`); }
    else bad.push(`weather.${k}: not a field of the weather (dust, foot, drips, places, relief, painting)`);
  }
  return bad;
}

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
  if (t?.sand !== undefined) { bad.push(...checkSand(t.sand)); if (NG > 2 || t.mix !== undefined) bad.push('terrain.sand: a scene with it has one or two grounds (gravel, fine ground) and no terrain.mix'); }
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
  else if (o.sky.air !== undefined) bad.push(...checkAir(o.sky.air));
  if (o.weather !== undefined) bad.push(...checkWeather(o.weather));
  if (o.steam !== undefined) bad.push(...checkSteam(o.steam, half));
  if (o.pools !== undefined) bad.push(...checkPools(o.pools));
  if (o.opening !== undefined && (!isFile(o.opening?.file) || !(o.opening.early === undefined || (Array.isArray(o.opening.early) && o.opening.early.every((x: unknown) => typeof x === 'string'))))) bad.push('opening: { file: { p, n }, early: file names }');
  if (o.exposure !== undefined) {
    const x = o.exposure, pos = (v: unknown) => v === undefined || (isNum(v) && v > 0);
    if (!x || typeof x !== 'object' || !pos(x.fixed) || !pos(x.min) || !pos(x.max) || !(x.stops === undefined || isNum(x.stops)) || (x.min ?? 0) > (x.max ?? Infinity)) bad.push('exposure: { fixed, min, max } over 0, min <= max, stops a number');
    const l = x?.local as Record<string, unknown> | undefined, most: Record<string, number> = { contrast: 1, shade: 0.95, light: 0.95, detail: 2 };
    if (l !== undefined && (!l || typeof l !== 'object' || Object.entries(l).some(([k, v]) => !(k in most) || !isNum(v) || v < 0 || v > most[k]!))) bad.push('exposure.local: { contrast 0..1, shade 0..0.95, light 0..0.95, detail 0..2 }');
  }
  if (o.geometry?.slots !== undefined && (!Number.isInteger(o.geometry.slots) || o.geometry.slots < 1 || o.geometry.slots > LIMITS.pageSlots)) bad.push(`geometry.slots: a whole number 1..${LIMITS.pageSlots}`);
  if (o.geometry?.tau !== undefined && !(isNum(o.geometry.tau) && o.geometry.tau >= 0.25 && o.geometry.tau <= 4)) bad.push('geometry.tau: the error bound in pixels, 0.25..4');
  if (o.textures !== undefined && (typeof o.textures?.index !== 'string' || (o.textures.slots !== undefined && (!Number.isInteger(o.textures.slots) || o.textures.slots < 1 || o.textures.slots > LIMITS.tileSlots)))) bad.push(`textures: { index: the index of a store of tiles, slots: a whole number 1..${LIMITS.tileSlots} }`);
  if (o.textures?.tint !== undefined) for (const [id, t] of Object.entries(o.textures.tint ?? {})) if (!(isVec(t, 4) || isVec(t, 5)) || t.some((v, i) => v !== undefined && (i < 3 ? v < 0.05 || v > 20 : v < 0 || v > (i < 4 ? 2 : 1)))) bad.push(`textures.tint.${id}: [red, green, blue, saturation, even], the gains 0.05..20, the saturation 0..2 and even 0..1 (or absent)`);
  if (o.textures?.detail !== undefined) { const d = o.textures.detail; if (typeof d?.piece !== 'string' || !isNum(d.metres) || d.metres < 0.05 || d.metres > 50 || !d.assets || typeof d.assets !== 'object' || Object.values(d.assets).some((v) => { const [k, m] = Array.isArray(v) && v.length === 2 ? v as unknown[] : [v, 1]; return !isNum(k) || k < 0 || k > 2 || !isNum(m) || m < 0.05 || m > 50; })) bad.push('textures.detail: { piece: a piece of the index with one tile, metres: 0.05..50, assets: { "<asset>": 0..2 or [0..2, metres] } }'); }
  if (!o.views || typeof o.views !== 'object' || !Object.keys(o.views).length) bad.push('views: at least one');
  else for (const [k, v] of Object.entries(o.views)) if (!v || !isVec(v.pos, 3) || !isNum(v.yaw) || !isNum(v.pitch) || (v.fov !== undefined && !(isNum(v.fov) && v.fov > 0.05 && v.fov < 3))) bad.push(`views.${k}: { pos, yaw, pitch, fov? }`);
  if (typeof o.firstView !== 'string' || !o.views || typeof o.views !== 'object' || !(o.firstView in o.views)) bad.push(`firstView: ${JSON.stringify(o.firstView)} is not the name of a view${o.views && typeof o.views === 'object' ? ` (${Object.keys(o.views).slice(0, 8).join(', ')})` : ''}`);
  return bad;
}

/** the parts of a store catalog the store check reads (store/types.ts Catalog has them all) */
export interface CatalogView {
  readonly format: number;
  readonly assets: Record<string, {
    readonly kind: string;
    readonly files?: readonly { readonly p: string }[];
    readonly materials?: readonly { readonly name?: string; readonly size: number; readonly look?: unknown }[];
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
 *  each image's side (LIMITS.imageSide) for `tier`, or for every tier when none is given. The images of a material
 *  with a look are made smaller at their load where a tier takes less (units/catalog.ts side). A message names the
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
      const mat = A.materials?.[p.mat]; if (mat && !(mat.look && mat.size <= LIMITS.imageSide.desktop) && !imgs.some((x) => x.name === a + '/' + (mat.name ?? p.mat))) imgs.push({ at: `meshes[${i}] (${m.id})`, side: mat.size, name: a + '/' + (mat.name ?? p.mat) });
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
/** the largest length a cluster index or a page may name (m): positions, radii, errors, the box of an assembly */
export const GEO_METRES = 10000;
/** the most bytes of a file on the host (Cloudflare Workers static assets: 25 MiB) */
export const PACK_BYTES = 25 * 1024 * 1024;
/** the parent error of a root cluster is over this (the builders write the largest f32) */
const ROOT_ERR = 1e37;
/** The bytes of a stored file are not the ones its index stands for. The resource manager (`damaged`) fetches the file once
 *  more past the caches, then gives the unit up. */
export class DamagedFile extends Error { readonly damaged = true; }
/** the bytes of a record in the file that holds it: a packed file's slice at `at`, or the whole file */
export const sliceOf = (b: Uint8Array, rec: { readonly at?: number; readonly n: number }): Uint8Array => (rec.at === undefined ? b : b.subarray(rec.at, rec.at + rec.n));
/** a stored file's length and checksum against its record (no checksum in the record: the length alone) */
export function checkStored(b: Uint8Array, rec: { readonly p: string; readonly n: number; readonly h?: string }): void {
  if (b.length !== rec.n) throw new DamagedFile(`${rec.p}: the file holds ${b.length} B, the index names ${rec.n} B`);
  if (rec.h !== undefined) { const h = sumOf(b); if (h !== rec.h) throw new DamagedFile(`${rec.p}: the file's checksum is ${h}, the index names ${rec.h}`); }
}
/** a sphere x, y, z, r and an error (m) as the cut may read them; what is wrong, or null */
function boundFault(what: string, x: number, y: number, z: number, r: number, e: number, root = false): string | null {
  const v = [x, y, z, r]; for (let k = 0; k < 4; k++) if (!(Math.abs(v[k]!) <= GEO_METRES) || (k === 3 && v[k]! < 0)) return `${what} sphere ${'xyzr'[k]} is ${v[k]} m (${k === 3 ? '0' : -GEO_METRES} to ${GEO_METRES})`;
  if (!(e >= 0) || (e > GEO_METRES && !(root && e > ROOT_ERR && e < Infinity))) return `${what} error is ${e} m (0 to ${GEO_METRES})`;
  return null;
}
/** a part of an asset. `lib` (engine-geo/2): a library part, drawn only through an assembly's part instances; its
 *  `model` is empty, and the draw takes the material of the model's part `matPart`, or without it of the assembly's `part`. */
export interface GeoPartRec { readonly model: string; readonly part: number; readonly mat: number; readonly alpha?: boolean; readonly uvo: readonly number[]; readonly lib?: number; /** a cut-out part: the coarsest texture level (texels a side) that still holds the opacity of its surface */ readonly cut?: number; /** a library part: the model part whose material it takes (a branch's bark beside its leaves), in every model of the assembly */ readonly matPart?: number; /** 1: the part holds open sheets (thin twigs far off), so its draw shows both sides */ readonly sheets?: number }
/** a page: the file `p` that holds it, its place `at` in a packed file (absent: the file is the page) and its stored bytes `n`; `z` 1: stored in the order of src/store/page-codec.ts and deflated (raw), `raw` its bytes inflated */
export interface GeoPageRec { readonly p: string; readonly at?: number; readonly n: number; readonly z?: number; readonly raw?: number; /** the checksum of the stored file (checksum.ts, 8 hex digits) */ readonly h?: string; readonly clusters: number; readonly levels?: readonly number[]; readonly deps: readonly number[] }
/** engine-geo/2: one model's part instances. `part`: the model's part (scene model part index) whose material the
 *  library parts take; `inst`: the instance file (relative to the index), its bytes, instance and cell counts. */
export interface GeoAssemblyModelRec { readonly model: string; readonly part: number; readonly inst: { readonly p: string; readonly at?: number; readonly n: number; /** 1: stored in the order of page-codec.ts and deflated (raw) */ readonly z?: number; readonly h?: string; readonly count: number; readonly cells: number; readonly lo: readonly number[]; readonly size: readonly number[] } }
export interface GeoAssetRec { readonly id: string; /** the asset's own factor of the cut's error bound `tau` (absent: 1). A scan with thin folds, whose largest errors stand for a few small places, may take 2 */ readonly tau?: number; readonly step: number; readonly lo: readonly number[]; readonly parts: readonly GeoPartRec[]; readonly pages: readonly GeoPageRec[]; readonly root?: number; readonly assembly?: { readonly models: readonly GeoAssemblyModelRec[] } }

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
/** scale code: 16 bits over log2 scale in (-4, 4). The two end codes (1/16 and 16) are no scale: an encoder that clamps
 *  writes them, so a file with one is refused */
export const scaleDecode = (c: number): number => 2 ** ((c / 65535) * 8 - 4);
export const scaleEncode = (s: number): number => { const c = Math.round((Math.log2(s) + 4) / 8 * 65535); if (!(c > 0 && c < 65535)) throw new Error(`instance scale ${s}: over 1/16 and under 16`); return c; };

/** The part-instance file (engine-geo/2): 16 B header (u32 magic "HIN1", count, cells, 0), then `count` records of 16 B
 *  (w0 qx | qy << 16, w1 qz | scale << 16, w2 quaternion, w3 cell | part << 24; position = lo + q / 65535 * size, cell
 *  0xFFFFFF: none), then `cells` records of 32 B (f32 x, y, z, r, err, 0, 0, 0). `parts`: the asset's; an instance names a
 *  library part. `z` on the record: the file is deflated in the order of page-codec.ts, and `open` gives these bytes back.
 *  Throws with the fault. */
export function decodeInstances(b: Uint8Array, rec: GeoAssemblyModelRec['inst'], parts: readonly Pick<GeoPartRec, 'lib' | 'model'>[], open?: (b: Uint8Array) => Uint8Array): { inst: PartInstance[]; cells: InstCell[] } {
  const name = rec.p, want = 16 + rec.count * 16 + rec.cells * 32, no = (t: string): never => { throw new DamagedFile(`${name}: ${t}`); };
  if (b.length !== rec.n || (!rec.z && b.length !== want)) no(`the file holds ${b.length} B, the index names ${rec.n} B, its counts ${want} B`);
  checkStored(b, rec);
  if (rec.z) {
    if (!open) no('a deflated table, and no way to open it was given');
    try { b = open!(b); } catch (e) { no(`the stored table does not open (${(e as Error).message})`); }
    if (b.length !== want) no(`the table opens to ${b.length} B, its counts are ${want} B`);
  }
  const box = boxFault(rec); if (box) no(box);
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  if (dv.getUint32(0, true) !== INST_MAGIC || dv.getUint32(4, true) !== rec.count || dv.getUint32(8, true) !== rec.cells) no("no instance magic, or counts other than the index's");
  const inst: PartInstance[] = [], cells: InstCell[] = [];
  for (let i = 0; i < rec.count; i++) {
    const o = 16 + i * 16, w0 = dv.getUint32(o, true), w1 = dv.getUint32(o + 4, true), w2 = dv.getUint32(o + 8, true), w3 = dv.getUint32(o + 12, true);
    const q = [w0 & 0xffff, w0 >>> 16, w1 & 0xffff], cell = w3 & 0xffffff, part = w3 >>> 24;
    if (part >= parts.length) no(`instance ${i} names part ${part}, the asset has ${parts.length}`);
    if (!parts[part]!.lib) no(`instance ${i} names part ${part}, which is no library part but one of model ${parts[part]!.model}`);
    if (cell !== 0xffffff && cell >= rec.cells) no(`instance ${i} names cell ${cell}, the file has ${rec.cells}`);
    const sc = w1 >>> 16; if (sc === 0 || sc === 65535) no(`instance ${i} has the scale ${scaleDecode(sc)}, the end of its range (over 1/16 and under 16)`);
    inst.push({ p: [0, 1, 2].map((a) => rec.lo[a]! + q[a]! / 65535 * rec.size[a]!) as [number, number, number], s: scaleDecode(w1 >>> 16), q: quatDecode(w2), part, cell });
  }
  for (let c = 0; c < rec.cells; c++) { const o = 16 + rec.count * 16 + c * 32, f = (k: number) => dv.getFloat32(o + k * 4, true); const bad = boundFault(`cell ${c}:`, f(0), f(1), f(2), f(3), f(4)); if (bad) no(bad); cells.push({ sphere: [f(0), f(1), f(2), f(3)], err: f(4) }); }
  return { inst, cells };
}
/** the box an instance file's positions are quantised over: a corner and a size, in metres */
function boxFault(rec: GeoAssemblyModelRec['inst']): string | null {
  for (const [k, low] of [['lo', -GEO_METRES], ['size', 0]] as const) { const v = rec[k]; if (!Array.isArray(v) || v.length !== 3 || v.some((x) => typeof x !== 'number' || !(x >= low && x <= GEO_METRES))) return `the index names ${k} ${JSON.stringify(v)} (three numbers of ${low} to ${GEO_METRES} m)`; }
  return null;
}
/** `sum`: the index's own checksum (checksum.ts indexSum). An index with it names one for each file; an index without
 *  checksums (before 2026-12-23) is read as before */
export interface GeoIndexDoc { readonly format: string; readonly sum?: string; readonly assets: readonly GeoAssetRec[] | Readonly<Record<string, GeoAssetRec>>; readonly first?: GeoFirstRec }
/** The first images of the materials in one file, for a view that draws no mesh LOD (the store keeps them beside the coarsest
 *  LOD and the leaf cards). `images`: by asset, for each material of the catalog in order [colour at, bytes, normal at, bytes]. */
export interface GeoFirstRec { readonly p: string; readonly n: number; readonly h?: string; readonly images: Readonly<Record<string, readonly (readonly [number, number, number, number] | null)[]>> }
/** the assets of an index as a list (the index may hold them as a list or by id) */
export const geoAssetList = (g: GeoIndexDoc): GeoAssetRec[] => Array.isArray(g.assets) ? [...g.assets] : Object.entries(g.assets as Record<string, GeoAssetRec>).map(([id, a]) => ({ ...a, id: a.id ?? id }));

/** the bits set in a 32-bit word */
const ones = (x: number): number => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
/** The faults of a cluster page's bytes against its index record: length, magic, cluster count, each record's
 *  spheres and errors (numbers the cut may compare, the parent's error not under its own), its vertices, triangles,
 *  bricks and voxels inside the page, each triangle's indices inside the cluster's vertices, its child page and its part
 *  inside the asset's lists. null: none. */
export function pageFaults(name: string, b: Uint8Array, want: GeoPageRec, pages = Infinity, parts = 256): string | null {
  const size = want.z ? want.raw ?? 0 : want.n;
  if (b.length !== size) return `${name}: the page holds ${b.length} B, the index names ${size} B`;
  if (b.length > PAGE_BYTES || b.length < 16 || b.length % 4) return `${name}: a page is 16 to ${PAGE_BYTES} B in whole words, this one ${b.length} B`;
  const raw = b.buffer.slice(b.byteOffset, b.byteOffset + b.length), w = new Uint32Array(raw), fl = new Float32Array(raw);
  if (w[0] !== PAGE_MAGIC) return `${name}: no page magic (0x${(w[0] ?? 0).toString(16)})`;
  const n = w[1]!; if (n !== want.clusters || n > 255) return `${name}: ${n} clusters, the index names ${want.clusters} (at most 255)`;
  if ((4 + n * 16) * 4 > b.length) return `${name}: ${n} cluster records pass the page's ${b.length} B`;
  for (let c = 0; c < n; c++) {
    const r = 4 + c * 16, nv = w[r + 13]! & 255, nt = (w[r + 13]! >> 8) & 255, part = (w[r + 13]! >> 16) & 255, child = w[r + 10]!, from = (4 + n * 16) * 4;
    const bad = boundFault('own', fl[r]!, fl[r + 1]!, fl[r + 2]!, fl[r + 3]!, fl[r + 4]!) ?? boundFault('parent', fl[r + 5]!, fl[r + 6]!, fl[r + 7]!, fl[r + 8]!, fl[r + 9]!, true) ?? (fl[r + 9]! < fl[r + 4]! ? `parent error ${fl[r + 9]} m is under its own ${fl[r + 4]} m` : null);
    if (bad) return `${name}: cluster ${c}: ${bad}`;
    if (w[r + 11]! < from) return `${name}: cluster ${c}'s data start at byte ${w[r + 11]}, inside the records (${from} B)`;
    if (w[r + 13]! >>> 24 & 8) {
      // a card cluster (B3b): nv cards of 24 B
      if (nv > 64 || w[r + 11]! + nv * 24 > b.length) return `${name}: card cluster ${c}'s cards pass the page (or more than 64)`;
      if (!(fl[r + 12]! > 0 && fl[r + 12]! <= GEO_METRES)) return `${name}: card cluster ${c}'s largest half size is ${fl[r + 12]} m`;
    } else if (w[r + 13]! >>> 24 & 1) {
      // a voxel cluster: nv bricks of 16 B, then its voxels (4 B each) up to the triangle offset's block
      if (w[r + 11]! + nv * 16 > b.length || w[r + 12]! > b.length || w[r + 12]! < w[r + 11]! + nv * 16) return `${name}: voxel cluster ${c}'s bricks or voxels pass the page`;
      for (let k = 0; k < nv; k++) {
        const o = (w[r + 11]! >> 2) + k * 4, first = w[o + 1]! >>> 16, count = ones(w[o + 2]!) + ones(w[o + 3]!);
        if (w[r + 12]! + (first + count) * 4 > b.length) return `${name}: voxel cluster ${c}: brick ${k} names voxels ${first} to ${first + count}, past the page`;
      }
    } else {
      if (nt > 128) return `${name}: cluster ${c} has ${nt} triangles (at most 128)`;
      if (w[r + 11]! + nv * 12 > b.length || w[r + 12]! + nt * 3 > b.length) return `${name}: cluster ${c}'s vertices or triangles pass the page`;
      for (let k = w[r + 12]!, end = k + nt * 3; k < end; k++) if (b[k]! >= nv) return `${name}: cluster ${c}: triangle ${Math.floor((k - w[r + 12]!) / 3)} names vertex ${b[k]}, the cluster has ${nv}`;
    }
    if (child !== 0xffffffff && child >= pages) return `${name}: cluster ${c} names child page ${child}, the asset has ${pages}`;
    if (part >= parts) return `${name}: cluster ${c} names part ${part}, the asset has ${parts}`;
  }
  return null;
}

/** The faults of a cluster index by itself, without its files: the format, each asset's grid and parts, each page's figures
 *  and dependencies (other pages of the asset, in no cycle; page 0 has none), each assembly's box and part, and that
 *  the checksums are all there or none is. The engine stops on any. */
export function geoIndexFaults(g: GeoIndexDoc): string[] {
  const bad: string[] = [], int = (x: unknown, lo: number, hi: number): boolean => Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi;
  if (!GEO_FORMATS.includes(g?.format)) return [`format: ${JSON.stringify(g?.format)}, not one of ${GEO_FORMATS.join(', ')}`];
  if (!g.assets || typeof g.assets !== 'object') return ['assets: missing'];
  const list = geoAssetList(g), sums = list.flatMap((a) => [...(a.pages ?? []), ...(a.assembly?.models ?? []).map((m) => m.inst)].map((r) => r?.h));
  const summed = g.sum !== undefined || sums.some((h) => h !== undefined);
  if (summed && g.sum === undefined) bad.push('sum: the index names checksums of its files and none of its own');
  const hash = (at: string, h: string | undefined) => { if (summed && !/^[0-9a-f]{8}$/.test(h ?? '')) bad.push(`${at}: h ${JSON.stringify(h)} is no checksum of 8 hex digits`); };
  if (g.first) {
    const f = g.first; if (typeof f.p !== 'string' || !int(f.n, 1, PACK_BYTES) || !f.images || typeof f.images !== 'object') bad.push(`first: a file p, n ${f.n} B and images by asset`);
    else for (const [id, l] of Object.entries(f.images)) if (!Array.isArray(l) || l.some((r) => r !== null && (!Array.isArray(r) || r.length !== 4 || !r.every((x) => int(x, 0, f.n)) || r[0] + r[1] > f.n || r[2] + r[3] > f.n))) bad.push(`first: the images of ${id} are not places in a file of ${f.n} B`);
    hash(`first: ${f.p}`, f.h);
  }
  for (const a of list) {
    if (!(a.step > 0 && a.step <= GEO_METRES) || a.lo?.length !== 3 || a.lo.some((x) => !(Math.abs(x) <= GEO_METRES))) bad.push(`${a.id}: a grid step > 0 and a corner lo [x, y, z], not step ${a.step}, lo ${JSON.stringify(a.lo)}`);
    if (!a.parts?.length) { bad.push(`${a.id}: no parts`); continue; }
    if (!Array.isArray(a.pages)) { bad.push(`${a.id}: no pages`); continue; }
    if (a.tau !== undefined && !(typeof a.tau === 'number' && a.tau >= 1 / 16 && a.tau <= 16)) bad.push(`${a.id}: tau ${JSON.stringify(a.tau)} is no factor of the error bound (1/16 to 16)`);
    if ((a.assembly || a.parts.some((p) => p.lib)) && g.format !== 'engine-geo/2') bad.push(`${a.id}: an assembly or a library part needs engine-geo/2`);
    a.parts.forEach((p, k) => {
      if (p.matPart === undefined) return;
      if (!p.lib) { bad.push(`${a.id} part ${k}: matPart ${p.matPart} on a part of model ${p.model} (only a library part takes another part's material)`); return; }
      for (const m of a.assembly?.models ?? []) { const own = a.parts.filter((x) => !x.lib && x.model === m.model).map((x) => x.part); if (own.length && !own.includes(p.matPart)) bad.push(`${a.id} part ${k}: matPart ${p.matPart} is no part of model ${m.model} (${own.join(', ')})`); }
    });
    for (const m of a.assembly?.models ?? []) {
      const at = `${a.id} assembly ${m.model}`, own = a.parts.filter((p) => p.model === m.model);
      if (!own.length) bad.push(`${at}: no part of that model`);
      else if (!own.some((p) => p.part === m.part)) bad.push(`${at}: part ${m.part} is no part of the model (${own.map((p) => p.part).join(', ')})`);
      if (!a.parts.some((p) => p.lib)) bad.push(`${at}: the asset has no library part`);
      if (!m.inst || typeof m.inst.p !== 'string') { bad.push(`${at}: no instance file`); continue; }
      if (!int(m.inst.count, 0, 0xffffff) || !int(m.inst.cells, 0, 0xffffff) || (m.inst.z ? !int(m.inst.n, 1, 2 * (16 + m.inst.count * 16 + m.inst.cells * 32)) : m.inst.n !== 16 + m.inst.count * 16 + m.inst.cells * 32)) bad.push(`${at}: ${m.inst.p}: ${m.inst.count} instances and ${m.inst.cells} cells are not a file of ${m.inst.n} B`);
      const box = boxFault(m.inst); if (box) bad.push(`${at}: ${m.inst.p}: ${box}`);
      if (m.inst.at !== undefined && !int(m.inst.at, 0, PACK_BYTES)) bad.push(`${at}: ${m.inst.p}: at ${m.inst.at}, a place in a packed file is 0 to ${PACK_BYTES}`);
      hash(`${at}: ${m.inst.p}`, m.inst.h);
    }
    let sound = true;
    a.pages.forEach((p, k) => {
      const at = `${a.id} page ${k}`, size = p.z ? p.raw : p.n;
      if (typeof p.p !== 'string' || !int(p.n, 1, 2 * PAGE_BYTES) || !int(size, 16, PAGE_BYTES) || size! % 4 || !int(p.clusters, 0, 255)) bad.push(`${at}: a file p, n ${p.n} B${p.z ? ` and raw ${p.raw} B` : ''} (a page is 16 to ${PAGE_BYTES} B in whole words), clusters ${p.clusters} (at most 255)`);
      if (p.at !== undefined && !int(p.at, 0, PACK_BYTES)) bad.push(`${at}: at ${p.at}, a place in a packed file is 0 to ${PACK_BYTES}`);
      if (!Array.isArray(p.deps)) { bad.push(`${at}: no dependency list`); sound = false; return; }
      if (k === 0 && p.deps.length) bad.push(`${at}: the root page depends on nothing`);
      for (const d of p.deps) if (!int(d, 0, a.pages.length - 1) || d === k) { bad.push(`${at}: dependency ${d} is not another page of the asset`); sound = false; }
      hash(`${at}: ${p.p}`, p.h);
    });
    // a cycle: pages no order can put after their dependencies
    if (sound) {
      const left = a.pages.map((p) => p.deps.length), on: number[][] = a.pages.map(() => []), go: number[] = []; let done = 0;
      a.pages.forEach((p, k) => { for (const d of p.deps) on[d]!.push(k); if (!p.deps.length) go.push(k); });
      for (; go.length; done++) for (const k of on[go.pop()!]!) if (--left[k]! === 0) go.push(k);
      if (done < a.pages.length) bad.push(`${a.id}: pages ${left.flatMap((n, k) => (n > 0 ? [k] : [])).slice(0, 8).join(', ')} depend on each other in a cycle`);
    }
  }
  return bad;
}

/** A cluster index from its file: its own checksum, its text, then `geoIndexFaults`. Throws DamagedFile with every fault. */
export function readGeoIndex(b: Uint8Array, name: string): GeoIndexDoc {
  const s = indexSum(b); if (s && s.is !== s.named) throw new DamagedFile(`cluster index ${name}: its checksum is ${s.is}, it names ${s.named}`);
  let g: GeoIndexDoc; try { g = JSON.parse(new TextDecoder().decode(b)) as GeoIndexDoc; } catch (e) { throw new DamagedFile(`cluster index ${name}: ${b.length} B that are no JSON document (${(e as Error).message})`); }
  const bad = geoIndexFaults(g); if (g?.sum !== undefined && !s) bad.push('sum: not eight hex digits after the format');
  if (bad.length) throw new DamagedFile(`cluster index ${name}: ${bad.slice(0, 8).join('; ')}${bad.length > 8 ? `; and ${bad.length - 8} more` : ''}`);
  return g;
}

/** The faults of a cluster index (`geoIndexFaults`) and of each file it names: its checksum, then its bytes (`pageFaults`,
 *  `decodeInstances`). read: a file's bytes by its path relative to the index, or null when it is missing; open: a
 *  deflated page's or table's own bytes from its stored ones. */
export function checkGeoIndex(g: GeoIndexDoc, read: (p: string) => Uint8Array | null, open?: (b: Uint8Array) => Uint8Array): string[] {
  const bad = geoIndexFaults(g); if (!GEO_FORMATS.includes(g?.format) || !g.assets) return bad;
  if (g.first && typeof g.first.p === 'string') { const f = read(g.first.p); if (!f) bad.push(`first: ${g.first.p} missing`); else try { checkStored(f, g.first); } catch (e) { bad.push((e as Error).message); } }
  for (const a of geoAssetList(g)) {
    if (!a.parts?.length || !Array.isArray(a.pages)) continue;
    for (const m of a.assembly?.models ?? []) {
      if (!m.inst) continue;
      const f = read(m.inst.p); if (!f) { bad.push(`${a.id} assembly ${m.model}: ${m.inst.p} missing`); continue; }
      const b = sliceOf(f, m.inst);
      try { decodeInstances(b, m.inst, a.parts, open); } catch (e) { bad.push(`${a.id} assembly ${m.model}: ${(e as Error).message}`); }
    }
    a.pages.forEach((p, k) => {
      const file = read(p.p); if (!file) { bad.push(`${a.id} page ${k}: ${p.p} missing`); return; }
      const s = sliceOf(file, p);
      if (p.z || p.h !== undefined) try { checkStored(s, p); } catch (e) { bad.push((e as Error).message); return; }
      if (p.z && !open) { bad.push(`${p.p}: a deflated page, and no way to open it was given`); return; }
      let b = s; if (p.z) try { b = open!(s); } catch (e) { bad.push(`${p.p}: ${(e as Error).message}`); return; }
      const f = pageFaults(p.p, b, p, a.pages.length, a.parts.length); if (f) bad.push(f);
    });
  }
  return bad;
}
