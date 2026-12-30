// The units of a scene: what the resource manager fetches, holds and may evict, one entry per unit,
// built from the store's tables (the jobs of main.js, stream, as units with ids). Each unit says its
// files, the GPU bytes it fills, and (for the need rules) what it is for.
import type { Material, Tables } from '../store/catalog.ts';
import type { Scene } from '../store/types.ts';
import { plantFiles, type PlantFile } from '../store/plants.ts';
import type { UnitSpec } from '../resources/types.ts';

export const FIRST = 8;   // a material's first image is FIRST times smaller each way (tools/pack.py)

export interface TexPair { readonly key: string; readonly mat: number; readonly models: ReadonlySet<number>; readonly cards: boolean }

export interface SceneUnits {
  readonly specs: readonly UnitSpec[];
  /** the files of the first picture (store file indices) */
  readonly firstFiles: ReadonlySet<number>;
  readonly far: readonly PlantFile[];
  readonly near: readonly PlantFile[];
  readonly pairs: readonly TexPair[];
  /** what each streamed unit is for */
  readonly lod: ReadonlyMap<string, { readonly f: number; readonly uses: readonly (readonly [number, number])[] }>;
  /** size: texels a side on the GPU (the image's, or `side` where that is less) */
  readonly images: ReadonlyMap<string, { readonly pair: TexPair; readonly div: number; readonly size: number }>;
  readonly ground: ReadonlyMap<string, { readonly div: number }>;
  readonly detail: ReadonlyMap<string, { readonly f: number; readonly users: readonly number[] }>;
  readonly tiles: ReadonlyMap<string, PlantFile>;
}

const url = (base: string, p: string) => new URL(p, base).href;
/** the GPU bytes of a detail tile (rgba8 with its mips) and its strength image (rgba8, 128 x 128) */
export const tileBytes = (size: number): number => Math.round(size * size * 4 * 4 / 3) + 128 * 128 * 4;
const texBytesAt = (bpt: number) => (S: number, layers = 1) => Math.round(S * S * bpt * layers * 4 / 3);

/** texel: GPU bytes a texel of an image takes (4: rgba8 as the live page; 1: a compressed variant, BC7/ASTC 4x4 at 8 bits a texel); side: the largest image the tier takes; tiled: the models whose opaque parts show texture tiles (units/tiles.ts) */
export function sceneUnits(man: Tables, scene: Scene, storeUrl: string, sceneUrl: string, o: { texel?: number; scratch?: (size: number, alpha: boolean) => number; clustered?: ReadonlySet<number>; tiled?: ReadonlySet<number>; side?: number } = {}): SceneUnits {
  const texBytes = texBytesAt(o.texel ?? 4);
  // B3: a model drawn from cluster pages (units/clusters.ts) has no LOD file units; its images are as before
  const specs: UnitSpec[] = [], used = (mi: number) => (scene.perModel[mi] ?? 0) > 0 && !o.clustered?.has(mi);
  const sf = (f: number) => ({ url: url(storeUrl, man.files[f]!.p), n: man.files[f]!.n });
  const pieceBytes = (f: number) => man.pieces[f]!.reduce((s, pc) => s + ('lod' in pc ? pc.lod.nv * 12 + pc.lod.ni * 4 : 'pal' in pc ? pc.pal.npal * 16 : pc.tier.n * 16), 0);
  // first picture: every material's first image, every used model's coarsest LOD, the height map, the far plants
  const firstFiles = new Set<number>(man.materials.map((m) => m.first.f));
  man.models.forEach((m, mi) => { if (used(mi)) for (const f of m.need[m.nlod - 1]!) firstFiles.add(f); });
  for (const f of firstFiles) specs.push({ id: 'first:' + man.files[f]!.p, kind: man.pieces[f]!.length ? 'mesh' : 'images', files: [sf(f)], gpuBytes: pieceBytes(f), first: true });
  const pf = plantFiles(scene), far = pf.filter((p) => !p.lo), near = pf.filter((p) => p.lo);
  // the height samples become an r32float texture (n x n x 4 B); the weight map an r8/rg8/rgba8 texture
  specs.push({ id: 'first:height', kind: 'terrain', files: [{ url: url(sceneUrl, scene.height.file.p), n: scene.height.file.n }], gpuBytes: scene.height.n * scene.height.n * 4, first: true });
  const mix = scene.mix?.map;
  if (mix) specs.push({ id: 'first:mix', kind: 'terrain', files: [{ url: url(sceneUrl, mix.file.p), n: mix.file.n }], gpuBytes: mix.n * mix.n * (mix.channels === 1 ? 1 : mix.channels === 2 ? 2 : 4), first: true });
  for (const p of far) specs.push({ id: 'first:' + p.file.p, kind: 'instances', files: [{ url: url(sceneUrl, p.file.p), n: p.file.n }], gpuBytes: p.count * 56, first: true });
  // texture pairs: materials with the same two images share one pair
  const pairsBy = new Map<string, { key: string; mat: number; models: Set<number>; cards: boolean }>();
  man.models.forEach((m, mi) => {
    if (!((scene.perModel[mi] ?? 0) > 0)) return;
    for (const p of m.parts) {
      const mat = man.materials[p.mat]!, key = mat.tex + '|' + (mat.again ?? []).join(',');
      const t = pairsBy.get(key) ?? { key, mat: p.mat, models: new Set<number>(), cards: false }; pairsBy.set(key, t);
      t.models.add(mi); if (p.cards) t.cards = true;
    }
  });
  const pairs = [...pairsBy.values()];
  // near plants of each square
  const tiles = new Map<string, PlantFile>();
  for (const p of near) { const id = 'near:' + p.file.p; tiles.set(id, p); specs.push({ id, kind: 'instances', files: [{ url: url(sceneUrl, p.file.p), n: p.file.n }], gpuBytes: p.count * 56 }); }
  // LOD files not among the first
  const uses = man.files.map(() => [] as [number, number][]);
  man.models.forEach((m, mi) => { if (!used(mi)) return; const top = new Map<number, number>(); m.need.forEach((fs, k) => fs.forEach((f) => top.set(f, k))); for (const [f, k] of top) uses[f]!.push([mi, k]); });
  const lod = new Map<string, { f: number; uses: [number, number][] }>();
  // the LOD ladder of a mesh asset: a file's parent is a file of the next coarser LOD of a model it serves (not a
  // first file: those are resident from the start), so a finer LOD loads only over the coarser one and the coarser
  // one stays while the finer is here (main.js haveOf: a LOD is drawn only when every coarser one is here)
  const level = (f: number) => Math.min(...uses[f]!.map(([, k]) => k));
  const parentOf = (f: number): string | undefined => {
    for (const [mi, k] of uses[f]!) { const m = man.models[mi]!; for (let kk = k + 1; kk < m.nlod; kk++) for (const f2 of m.need[kk]!) if (f2 !== f && !firstFiles.has(f2) && uses[f2]!.length && level(f2) > level(f)) return 'lod:' + man.files[f2]!.p; }
    return undefined;
  };
  // parents first: the coarser LOD files are registered before the finer ones
  const lodFiles = man.files.map((_, f) => f).filter((f) => !firstFiles.has(f) && uses[f]!.length).sort((a, b) => level(b) - level(a) || a - b);
  for (const f of lodFiles) { const id = 'lod:' + man.files[f]!.p, parent = parentOf(f); lod.set(id, { f, uses: uses[f]! }); specs.push({ id, kind: 'mesh', files: [sf(f)], gpuBytes: pieceBytes(f), ...(parent ? { parent } : {}) }); }
  // images: each step and the full images of each pair, a group with the first image (div FIRST). Where all that shows a pair takes
  // its picture from texture tiles, nothing reads more of it than the first image, so there is no unit for more
  const read = pairs.filter((t) => man.materials[t.mat]!.alpha || [...t.models].some((mi) => !o.tiled?.has(mi)));
  const images = new Map<string, { pair: TexPair; div: number; size: number }>();
  const divsOf = (m: Material) => [...m.steps.map((t) => t.div), 1];
  const stepOf = (m: Material, div: number) => (div === 1 ? { c: m.c, n: m.n } : m.steps.find((t) => t.div === div)!);
  for (const t of read) {
    const m = man.materials[t.mat]!;
    for (const div of divsOf(m)) {
      const st = stepOf(m, div), id = `img:${t.key}:${div}`, size = Math.min(m.size / div, o.side ?? Infinity); images.set(id, { pair: t, div, size });
      // the detail tile comes with the full image: it holds what that image leaves out
      const tile = div === 1 ? m.tile : undefined;
      specs.push({ id, kind: 'images', files: [sf(st.c), sf(st.n), ...(tile ? [sf(tile.f)] : [])], gpuBytes: 2 * texBytes(size) + (tile ? tileBytes(tile.size) : 0), ...(o.scratch ? { transient: o.scratch(size, t.cards) } : {}), group: 'tex:' + t.key, div });
    }
  }
  // the ground's four pairs in one piece, at the steps all four have. B3 item 0a: its load encodes the layers one at a
  // time, so it holds one layer's encode scratch (`transient`, reserved with the unit; before B3 it declared none
  // and held two)
  const gm = man.ground.map((g) => man.materials[g.mat]!), ground = new Map<string, { div: number }>();
  for (const div of gm.map(divsOf).reduce((a, d) => a.filter((v) => d.includes(v)))) {
    const id = 'ground:' + div; ground.set(id, { div });
    specs.push({ id, kind: 'terrain', files: gm.flatMap((m) => { const st = stepOf(m, div); return [sf(st.c), sf(st.n)]; }), gpuBytes: 2 * texBytes(gm[0]!.size / div, 4), ...(o.scratch ? { transient: o.scratch(gm[0]!.size / div, gm.some((m) => !!m.alpha)) } : {}), group: 'ground', div });
  }
  // detail records, one unit per file: those of the grounds and of the pairs above
  const detail = new Map<string, { f: number; users: number[] }>(), byFile = new Map<number, number[]>();
  man.detail.files.forEach((f, l) => { byFile.set(f, [...(byFile.get(f) ?? []), l]); });
  const users = new Set([...man.ground.map((g) => g.mat), ...read.map((t) => t.mat)].map((i) => man.materials[i]!.d)), idle = new Set(pairs.map((t) => man.materials[t.mat]!.d).filter((d) => !users.has(d)));
  for (const [f, layers] of byFile) {
    if (idle.has(f)) continue;
    const id = 'det:' + man.files[f]!.p; detail.set(id, { f, users: man.materials.map((_, i) => i).filter((i) => man.materials[i]!.d === f) });
    specs.push({ id, kind: 'images', files: [sf(f)], gpuBytes: layers.length * 128 * 128 * 7 });
  }
  return { specs, firstFiles, far, near, pairs, lod, images, ground, detail, tiles };
}
