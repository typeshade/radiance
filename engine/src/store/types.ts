// The asset store and the scene as files (written by out/lane_mob/tools/pack.py and build_scene.ts).
// A file of the store never changes: its name carries a hash of its content.

/** A file record: p the path (from the catalog's folder, or from the scene file's), n the bytes
 *  stored, z the bytes after inflating when the file is deflated. */
export interface FileRec {
  readonly p: string;
  readonly n: number;
  readonly z?: number;
  /** the checksum of the stored file (checksum.ts, 8 hex digits); a file without one is taken as it comes */
  readonly h?: string;
}

export type Range = readonly [offset: number, length: number];

export interface LodRec {
  readonly nv: number;
  readonly ni: number;
  readonly f: number;
  readonly v: Range;
  readonly i: Range;
}

export interface CardTierRec {
  readonly f: number;
  readonly at: number;
  readonly n: number;
  readonly o: Range;
}

export interface CardsRec {
  readonly npal: number;
  readonly n: number;
  readonly counts: readonly number[];
  readonly lo: readonly number[];
  readonly size: readonly number[];
  readonly maxhalf: number;
  readonly src: number;
  readonly pal: { readonly f: number; readonly o: Range };
  readonly tiers: readonly CardTierRec[];
}

export interface PartRec {
  readonly mat: number;
  readonly uvo: readonly number[];
  readonly umax: number;
  readonly sway: number;
  readonly lods: readonly (LodRec | null)[];
  readonly cards?: CardsRec;
}

export interface ModelRec {
  readonly name: string;
  readonly kind: string;
  readonly lo: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  readonly sphere: readonly [number, number, number, number];
  readonly height: number;
  readonly radius: number;
  readonly pmax: number;
  readonly nlod: number;
  readonly parts: readonly PartRec[];
}

export interface DetailRec {
  readonly gain: readonly [number, number];
  readonly mix: readonly (readonly number[])[];
  readonly seed: number;
  readonly tile: number;
  readonly cell: number;
  readonly span: number;
}

/** The look of a material as numbers beside its images (docs/scene.md, "The look of a material"): colours are factors in
 *  linear light. A material without it is drawn as before. */
export interface LookRec {
  /** factor on the image's colour */
  readonly tint: readonly number[];
  /** saturation, after the factor (absent: 1) */
  readonly sat?: number;
  /** factor on the slope of the normal image */
  readonly normal: number;
  /** roughness = r[0] + r[1] * the colour's grey value (gamma encoded), held between r[2] and r[3] */
  readonly rough: readonly number[];
  /** a thin leaf: the colour of the light that passes through it, beside the leaf's own colour. The fourth plane of its
   *  images is then the translucency (mean 0.5), not the occlusion */
  readonly thin?: readonly number[];
  /** the mean roughness and occlusion, for its voxels */
  readonly mean: readonly [number, number];
  /** a thin leaf's own light: its reflectance straight on (F0), and the share of the light around that comes through its
   *  crown. Absent: the light of a material without a look */
  readonly leaf?: readonly [number, number];
  /** the share of the light around that reaches the tree's wood: at the foot, and what is added to it at the top. For the
   *  wood's own material and, with `voxels`, for the voxels of the tree */
  readonly wood?: readonly [number, number];
  /** the voxels of its asset: the two flat colours (sRGB, 0 to 255) the store's builder gave them, and the two colours
   *  (linear light) in their place */
  readonly voxels?: { readonly from: readonly (readonly number[])[]; readonly to: readonly (readonly number[])[] };
}
/** The detail tile of a material: one patch of what the source holds over the stored image, as two images in one file: `t` (red:
 *  light, green and blue: the two slopes) and `g` (red, green: the strength of the two over the whole image). */
export interface TileRec {
  readonly f: number;
  readonly size: number;
  readonly t: Range;
  readonly g: Range;
  /** repeats of the tile in one repeat of the image */
  readonly per: number;
  /** what the full value of the tile times the full value of the strength stands for: light, slope */
  readonly gain: readonly [number, number];
  /** the colour the light channel moves along */
  readonly axis: readonly number[];
}

export interface MaterialRec {
  readonly name: string;
  readonly size: number;
  readonly alpha: boolean;
  readonly double: boolean;
  readonly texel_mm: number;
  readonly cutoff: number;
  readonly again?: readonly number[];
  readonly first: { readonly f: number; readonly size: number; readonly c: Range; readonly n: Range };
  readonly c: number;
  readonly n: number;
  readonly d: number;
  readonly det?: DetailRec;
  readonly look?: LookRec;
  readonly tile?: TileRec;
  /** how much finer than a pixel's width the images are asked for (a surface seen at a slant); absent: ANISO (units/need.ts) */
  readonly aniso?: number;
  /** a trunk: its texels (mm) and its radius (m) round the plant's axis; `texel_mm` then holds for the rest of the plant */
  readonly trunk?: { readonly texel_mm: number; readonly r: number };
  readonly steps?: readonly { readonly div: number; readonly c: number; readonly n: number }[];
}

export interface AssetRec {
  readonly kind: 'plant' | 'ground' | string;
  readonly files: readonly FileRec[];
  readonly materials: readonly MaterialRec[];
  readonly models?: readonly ModelRec[];
  readonly metres?: number;
  /** a ground that is a scan (tools/ground_scan.py): the metres from the lowest to the highest point. Its fourth plane is then the height, not the occlusion */
  readonly tall?: number;
}

export interface Catalog {
  readonly format: number;
  readonly assets: Readonly<Record<string, AssetRec>>;
}

export interface ModelParams {
  readonly cls: string;
  readonly smin: number;
  readonly smax: number;
  readonly lean: number;
  readonly sink: number;
  readonly far: number;
  readonly shadow: number;
  readonly thin: number;
  readonly sway: number;
  readonly flutter: number;
  readonly through: number;
  /** how much of the sky the crown hides from the ground under it, 0..1 (absent: 0) */
  readonly cover?: number;
  /** the plants thin out with the distance and those that stay grow, in place of all of them ending at `far` (shaders/algorithm/thinning.shade.ts):
   *  start: metres to where every one stands in its own size (absent: far x thin), most: how many times its size one grows to at most, end: metres where the last one goes */
  readonly keep?: { readonly start?: number; readonly most: number; readonly end: number };
}
/** the distance past which no plant of a model is drawn */
export const drawnTo = (P: ModelParams): number => P.keep ? P.keep.end : P.far;
/** the distance from which a model with `keep` thins out */
export const thinsFrom = (P: ModelParams): number => P.keep?.start ?? P.far * P.thin;

export interface PlantFileRec extends FileRec {
  readonly count: number;
}

export interface ViewRec {
  /** the height of the view, radians (absent: the host's) */
  readonly fov?: number;
  readonly pos: readonly [number, number, number];
  readonly yaw: number;
  readonly pitch: number;
}

export interface Scene {
  readonly format: number;
  readonly size: number;
  readonly count: number;
  /** instances the scene document writes out or gives by a rule (store/contract.ts): resident from the start, not in plant files */
  readonly inline?: number;
  readonly models: readonly string[];
  readonly perModel: readonly number[];
  readonly modelParams: readonly ModelParams[];
  readonly ground: readonly string[];
  readonly plants: { readonly tiles: number; readonly near: number; readonly files: readonly (PlantFileRec | null)[] };
  readonly height: { readonly n: number; readonly min: number; readonly max: number; readonly file: FileRec };
  /** where each ground lies (store/contract.ts GroundMix) */
  readonly mix?: import('./contract.ts').GroundMix;
  readonly views: Readonly<Record<string, ViewRec>>;
}
