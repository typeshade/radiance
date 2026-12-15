// The asset store and the scene as files (written by out/lane_mob/tools/pack.py and build_scene.ts).
// A file of the store never changes: its name carries a hash of its content.

/** A file record: p the path (from the catalog's folder, or from the scene file's), n the bytes
 *  stored, z the bytes after inflating when the file is deflated. */
export interface FileRec {
  readonly p: string;
  readonly n: number;
  readonly z?: number;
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
  readonly steps?: readonly { readonly div: number; readonly c: number; readonly n: number }[];
}

export interface AssetRec {
  readonly kind: 'plant' | 'ground' | string;
  readonly files: readonly FileRec[];
  readonly materials: readonly MaterialRec[];
  readonly models?: readonly ModelRec[];
  readonly metres?: number;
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
}

export interface PlantFileRec extends FileRec {
  readonly count: number;
}

export interface ViewRec {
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
