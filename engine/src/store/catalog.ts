// The tables the page draws from, for the models and the ground of one scene (port of
// out/lane_mob/src/app/store.js, tables()). Every file the scene needs appears once in `files`;
// the GPU buffers are laid out here: vb, ib the first vertex and index of a LOD, base the first
// 16-byte row of a part's leaf cards (its texture rectangles, then its cards).
import type { Catalog, CardsRec, CardTierRec, DetailRec, FileRec, LodRec, MaterialRec, ModelRec, PartRec, Range, Scene } from './types.ts';

export const FORMAT = 2;

export interface Material extends Omit<MaterialRec, 'c' | 'n' | 'first' | 'steps' | 'd'> {
  readonly asset: string;
  readonly c: number;
  readonly n: number;
  readonly d: number;
  detail: number;
  readonly first: { readonly f: number; readonly size: number; readonly c: Range; readonly n: Range };
  readonly steps: readonly { readonly div: number; readonly c: number; readonly n: number }[];
  readonly tex: string;
  readonly det?: DetailRec;
}

export interface Lod extends LodRec { readonly vb: number; readonly ib: number }
export interface Tier extends CardTierRec {}
export interface Cards extends Omit<CardsRec, 'tiers' | 'pal'> {
  readonly base: number;
  pal: { readonly f: number; readonly o: Range };
  tiers: readonly Tier[];
}
export interface Part extends Omit<PartRec, 'lods' | 'cards' | 'mat'> {
  readonly mat: number;
  readonly lods: readonly (Lod | null)[];
  readonly cards?: Cards;
}
export interface Model extends Omit<ModelRec, 'parts'> {
  readonly asset: string;
  readonly parts: readonly Part[];
  /** need[k]: the files LOD k is drawn from */
  readonly need: readonly (readonly number[])[];
}

export type Piece = { readonly lod: Lod } | { readonly pal: Cards } | { readonly cards: Cards; readonly tier: Tier };

export interface Tables {
  readonly files: readonly FileRec[];
  readonly pieces: readonly (readonly Piece[])[];
  readonly materials: readonly Material[];
  readonly models: readonly Model[];
  readonly ground: readonly { readonly mat: number; readonly metres: number; readonly tall?: number }[];
  readonly detail: { readonly layers: number; readonly files: readonly number[]; readonly layer_bytes: number };
  readonly geo: { readonly vertices: number; readonly indices: number };
  readonly cards: { readonly rows: number; readonly most: number };
}

export class StoreError extends Error {}

export function tables(cat: Catalog, scene: Scene): Tables {
  for (const [what, o] of [['store', cat], ['scene', scene]] as const)
    if (o.format !== FORMAT) throw new StoreError(`the ${what} is of format ${o.format}; this page reads format ${FORMAT}`);
  if (scene.ground.length < 1 || scene.ground.length > 4) throw new StoreError(`a scene has 1 to 4 grounds (the terrain mixes up to four layers); this one has ${scene.ground.length}`);
  const files: FileRec[] = [], fileAt = new Map<string, number>(), materials: Material[] = [], matAt = new Map<string, number>(), detail: number[] = [], pieces: Piece[][] = [];
  const asset = (id: string) => { const A = cat.assets[id]; if (!A) throw new StoreError(`the store has no asset ${id}`); return A; };
  const file = (A: { files: readonly FileRec[] }, i: number): number => {
    const f = A.files[i]; if (!f) throw new StoreError(`a file index ${i} out of range`);
    if (!fileAt.has(f.p)) { fileAt.set(f.p, files.length); files.push(f); pieces.push([]); }
    return fileAt.get(f.p)!;
  };
  // own: a ground. Its detail record gets a layer of its own (the terrain names each ground's layer).
  const material = (id: string, i: number, own: boolean): number => {
    const key = id + '/' + i; if (!own && matAt.has(key)) return matAt.get(key)!;
    const A = asset(id), m = A.materials[i]; if (!m) throw new StoreError(`${id} has no material ${i}`);
    // the order of the file() calls is the live page's: it fixes the order of `files`
    const c = file(A, m.c), n = file(A, m.n), first = { ...m.first, f: file(A, m.first.f) };
    const steps = (m.steps ?? []).map((t) => ({ div: t.div, c: file(A, t.c), n: file(A, t.n) })).sort((x, y) => y.div - x.div);
    let d = -1, layer = -1;
    if (m.d >= 0) { d = file(A, m.d); layer = own || !detail.includes(d) ? detail.push(d) - 1 : detail.indexOf(d); }
    const tile = m.tile ? { tile: { ...m.tile, f: file(A, m.tile.f) } } : {};
    const g: Material = { ...m, ...tile, asset: id, c, n, d, detail: layer, first, steps, tex: files[c]!.p + '|' + files[n]!.p };
    if (!own) matAt.set(key, materials.length);
    materials.push(g); return materials.length - 1;
  };
  const ground = scene.ground.map((id) => {
    const A = cat.assets[id]; if (!A || A.kind !== 'ground') throw new StoreError(`the store has no ground ${id}`);
    return { mat: material(id, 0, true), metres: A.metres ?? 1, ...(A.tall ? { tall: A.tall } : {}) };
  });
  let vb = 0, ib = 0, rows = 0, most = 0;
  const models = scene.models.map((name, mi): Model => {
    const [id = '', mn] = name.split('/'), A = cat.assets[id], found = A?.models ? A.models.filter((x) => x.name === mn) : [];
    if (found.length !== 1 || !A) throw new StoreError(found.length ? `the store has more than one model ${name}` : `the store has no model ${name}`);
    const m = found[0]!, on = (scene.perModel[mi] ?? 0) > 0;
    const need = Array.from({ length: m.nlod }, () => new Set<number>());
    const piece = (t: { f: number }, from: number, to: number): number => {
      if (!on) return -1;
      const f = file(A, t.f); for (let k = from; k <= to; k++) need[k]!.add(f); return f;
    };
    const put = (f: number, what: Piece) => { if (f >= 0) pieces[f]!.push(what); };
    const parts = m.parts.map((p): Part => {
      const mat = on ? material(id, p.mat, false) : -1;   // before the LODs: the order of the materials is the live page's
      const lods = p.lods.map((l, k) => {
        if (!l) return null;
        const o: Lod = { ...l, vb, ib, f: piece(l, k, k) }; vb += l.nv; ib += l.ni;
        put(o.f, { lod: o }); return o;
      });
      let cards: Cards | undefined;
      if (p.cards) {
        const c: Cards = { ...p.cards, base: rows, pal: p.cards.pal, tiers: [] }; rows += c.npal + c.n; most = Math.max(most, c.counts[0] ?? 0);
        c.pal = { ...p.cards.pal, f: piece(p.cards.pal, 0, m.nlod - 1) }; put(c.pal.f, { pal: c });
        // LOD k draws the first counts[k] cards: every piece that starts before that
        c.tiers = p.cards.tiers.map((t) => {
          let to = -1; for (let k = 0; k < m.nlod; k++) if (t.at < (c.counts[k] ?? 0)) to = k;
          const o: Tier = { ...t, f: piece(t, 0, to) }; put(o.f, { cards: c, tier: o }); return o;
        });
        cards = c;
      }
      return { uvo: p.uvo, umax: p.umax, sway: p.sway, mat, lods, ...(cards ? { cards } : {}) };
    });
    return { ...m, asset: id, parts, need: need.map((s) => [...s]) };
  });
  return { files, pieces, materials, models, ground, detail: { layers: detail.length, files: detail, layer_bytes: 128 * 128 * 6 }, geo: { vertices: vb, indices: ib }, cards: { rows, most } };
}

/** Every file a catalog names (for the stale check: a newer catalog no longer names a file). */
export const catalogFiles = (cat: Catalog): FileRec[] => Object.values(cat.assets).flatMap((A) => [...A.files]);
export const sceneFiles = (scene: Scene): FileRec[] => [scene.height.file, ...scene.plants.files.filter((f): f is NonNullable<typeof f> => !!f)];
