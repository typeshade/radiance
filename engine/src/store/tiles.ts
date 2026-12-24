// The texture tiles of the scanned rocks (docs/convert.md "The textures of the rocks"): the index of a store of tiles, a tile's
// file, and the numbers of the tile table that the shaders read (shaders/mesh.shade.ts fsRock, shaders/tiles.shade.ts).
// A piece has one square picture of `size` texels. Level l of it is size >> l texels a side, cut into tiles of `tile` texels; the
// level of one tile is the root. A tile's file holds its colour and its normal as AV1 pictures without their AVIF container, which
// is the same for every picture of a kind and stands in the index.
import { xxh32 } from './checksum.ts';
import { DamagedFile, type DetailOf } from './contract.ts';

export const TILE_FORMAT = 'engine-tiles/1';
/** the first word of a tile's file */
export const TILE_MAGIC = 0x31544b52;
/** the most levels of a piece: the table counts tiles in 16 bits of a level (32,768 texels a side) */
const LEVELS = 7;

export interface TileHead { /** the container, base64 */ readonly b: string; /** where the length of the picture's data stands in it (big-endian), and where that length and the 8 bytes of its box */ readonly at: readonly [number, number] }
export interface TileAsset {
  readonly size: number;
  /** metres that the whole picture spans on the rock */
  readonly metres: number;
  readonly rough: number;
  /** the mean colour of the pictures in linear light */
  readonly mean: readonly number[];
  /** the mean occlusion of the charts: what is under it counts as occlusion, for the shape of the whole piece is in the indirect light (absent: 1) */
  readonly open?: number;
  /** by level, row by row: the bytes of each tile's file */
  readonly bytes: readonly (readonly number[])[];
}
export interface TileIndex {
  readonly format: string;
  readonly tile: number;
  /** the texels of the neighbours round a tile, on each side */
  readonly edge: number;
  /** the containers of the kinds of picture: colour, normal, normal at half the size */
  readonly heads: readonly TileHead[];
  readonly assets: Readonly<Record<string, TileAsset>>;
  /** one file with the roots of all pieces, and the place of each in it. Absent: a file each */
  readonly roots?: { readonly p: string; readonly n: number; readonly at: Readonly<Record<string, number>> };
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** the index of a store of tiles; one that does not hold is refused with every fault */
export function readTileIndex(b: Uint8Array, name: string): TileIndex {
  let d: TileIndex; try { d = JSON.parse(new TextDecoder().decode(b)) as TileIndex; } catch { throw new Error(`tile index ${name}: not JSON`); }
  if (d?.format !== TILE_FORMAT) throw new Error(`tile index ${name}: format ${String(d?.format)}, the engine reads ${TILE_FORMAT}`);
  const bad: string[] = [];
  if (!num(d.tile) || d.tile < 64 || (d.tile & (d.tile - 1)) !== 0 || !num(d.edge) || d.edge < 0 || (d.tile + 2 * d.edge) % 16 !== 0) bad.push('tile: a power of two from 64, and tile + 2 edge a multiple of 16');
  if (!Array.isArray(d.heads) || d.heads.length !== 3 || d.heads.some((h) => typeof h?.b !== 'string' || !Array.isArray(h.at) || h.at.length !== 2)) bad.push('heads: three containers { b, at }');
  if (!d.assets || typeof d.assets !== 'object') bad.push('assets: missing');
  else for (const [id, a] of Object.entries(d.assets)) {
    const N = a.size / d.tile, L = Math.log2(N);
    if (!Number.isInteger(L) || L < 0 || L >= LEVELS) { bad.push(`assets.${id}.size: ${a.size}; ${d.tile} times a power of two, at most ${LEVELS} levels`); continue; }
    if (!Array.isArray(a.bytes) || a.bytes.length !== L + 1 || a.bytes.some((l, k) => !Array.isArray(l) || l.length !== (N >> k) ** 2 || !l.every((n) => num(n) && n > 16))) bad.push(`assets.${id}.bytes: the bytes of every tile of ${L + 1} levels`);
    if (!num(a.rough) || !Array.isArray(a.mean) || a.mean.length !== 3 || !a.mean.every(num)) bad.push(`assets.${id}: rough and mean`);
  }
  if (d.roots !== undefined && !bad.length) { const r = d.roots; if (typeof r?.p !== 'string' || !num(r.n) || !r.at || Object.entries(d.assets).some(([id, a]) => !num(r.at[id]) || r.at[id]! < 0 || r.at[id]! + a.bytes.at(-1)![0]! > r.n)) bad.push('roots: { p, n, at: the place of the root of every piece in it }'); }
  if (bad.length) throw new Error(`tile index ${name}: ${bad.slice(0, 8).join('; ')}`);
  return d;
}

/** what a scene does to the colour of a piece: a saturation (1: as it is), then a gain for red, green and blue that keeps black and white (linear light; 1: as it is).
 *  `even` (0..1, absent: 0) comes before both: how far the dark and the bright places come to the mean of the piece */
export type Tint = readonly [r: number, g: number, b: number, sat: number, even?: number];
export const greyOf = (c: readonly number[]): number => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
/** the mean colour of a piece with its tint, as fsRock has it (`even` leaves the mean) */
export function tinted(c: readonly number[], [r, g, b, sat]: Tint): number[] {
  const grey = greyOf(c);
  return [r, g, b].map((k, i) => { const v = Math.max(grey + (c[i]! - grey) * sat, 0); return v * k / (1 + v * (k - 1)); });
}

/** how strongly an asset takes the scene's repeating detail, and the metres that a repeat spans on it (0, 0: not at all) */
export function detailOf(d: { readonly metres: number; readonly assets: Readonly<Record<string, DetailOf>> } | null, asset: string): readonly [strength: number, metres: number] {
  const v = d?.assets[asset];
  return v === undefined ? [0, d?.metres ?? 0] : typeof v === 'number' ? [v, d!.metres] : v;
}

/** the levels of a piece less one: the level of its root */
export const rootOf = (a: TileAsset): number => a.bytes.length - 1;
/** the tiles of a piece */
export const tilesOf = (a: TileAsset): number => a.bytes.reduce((s, l) => s + l.length, 0);
/** the first tile of level l in the row of a piece's tiles, finest level first (N tiles a side at level 0) */
export const levelAt = (N: number, l: number): number => (N * N - (N >> l) ** 2) * 4 / 3;
/** a tile's file, relative to the index */
export const tilePath = (id: string, a: TileAsset, l: number, y: number, x: number): string => `${id}/t/${l === rootOf(a) ? 'root' : `${l}/${y}_${x}`}.bin`;

const headOf = new WeakMap<TileHead, Uint8Array>();
/** a picture's data in its container: an AVIF file */
function avif(h: TileHead, data: Uint8Array): Uint8Array<ArrayBuffer> {
  let c = headOf.get(h); if (!c) headOf.set(h, c = Uint8Array.from(atob(h.b), (x) => x.charCodeAt(0)));
  const f = new Uint8Array(c.length + data.length), v = new DataView(f.buffer);
  f.set(c); f.set(data, c.length); v.setUint32(h.at[0], data.length); v.setUint32(h.at[1], data.length + 8); return f;
}
/** the two AVIF pictures of a tile's file, checked, and whether the normal is at half the size */
export function openTile(b: Uint8Array, d: TileIndex, name: string): { readonly color: Uint8Array<ArrayBuffer>; readonly normal: Uint8Array<ArrayBuffer>; readonly half: boolean } {
  const no = (why: string): never => { throw new DamagedFile(`${name}: ${why}`); };
  if (b.length < 16) no(`${b.length} B, a tile's file has at least 16`);
  const v = new DataView(b.buffer, b.byteOffset, b.length), nc = v.getUint32(8, true), k = v.getUint32(12, true), kind = k >>> 28, nn = k & 0xfffffff;
  if (v.getUint32(0, true) !== TILE_MAGIC) no('not a tile\'s file');
  if (16 + nc + nn !== b.length || kind < 1 || kind >= d.heads.length) no(`${b.length} B, its head says ${16 + nc + nn}`);
  const is = xxh32(b.subarray(8)), said = v.getUint32(4, true); if (is !== said) no(`checksum ${is.toString(16)}, its head says ${said.toString(16)}`);
  return { color: avif(d.heads[0]!, b.subarray(16, 16 + nc)), normal: avif(d.heads[kind]!, b.subarray(16 + nc)), half: kind === 2 };
}

// ---- the tile table: one word a tile
/** no picture of the tile, nor of one above it, is there */
export const NO_TILE = 0xffffffff;
/** what the shader reads for a tile: the slot and the level of the finest resident tile over it, how far that one has faded in
 *  (0..1), and how many levels finer it is than what was shown before (0..2) */
export const tileWord = (slot: number, level: number, fade: number, d: number): number => (slot | (level << 16) | (Math.round(Math.min(Math.max(fade, 0), 1) * 255) << 20) | (Math.min(d, 2) << 28)) >>> 0;
/** the words of a piece from its own resident tiles (`own`: the word of each tile, or NO_TILE): a tile that is not there takes the word of the one above it */
export function fillTable(own: Uint32Array, N: number, out: Uint32Array): void {
  const L = Math.log2(N);
  for (let l = L; l >= 0; l--) {
    const T = N >> l, at = levelAt(N, l), up = l < L ? levelAt(N, l + 1) : 0;
    for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) { const i = at + y * T + x; out[i] = own[i] !== NO_TILE || l === L ? own[i]! : out[up + (y >> 1) * (T >> 1) + (x >> 1)]!; }
  }
}
/** The tiles to hold. `area`: the pixels that ask for each tile; `pieces`: the side N (tiles) and the first tile of each.
 *  - A tile that fewer than `least` pixels ask for is not worth its bytes: its wish goes to the tile above, with those of its
 *    neighbours, and to the root in the end, which is always there. One that was wanted last time (`last.want`) stays down to half of that.
 *  - A tile that does not come (`gone`) gives its wish to the tile above in the same way.
 *  - When more are asked for than nine tenths of `slots`, `least` rises by steps of half an octave (`bias`) until they fit: the tiles that
 *    the fewest pixels see go first. It falls again only when a fifth of the slots stays free. The slots between keep what a view at rest
 *    asks for now and then, or it would come and go for ever. */
export interface TilePlan { readonly want: Float32Array; readonly bias: number; readonly count: number; /** the least area (pixels) at this `bias` */ readonly low: number }
export function planTiles(area: Float32Array, pieces: readonly { readonly N: number; readonly base: number }[], slots: number, least: number, last: TilePlan | null, gone?: Uint8Array): TilePlan {
  const at = (bias: number): TilePlan => {
    const want = new Float32Array(area.length), low = least * 2 ** (bias / 2); let count = 0;
    for (const { N, base } of pieces) {
      const L = Math.log2(N);
      for (let l = 0; l < L; l++) {
        const T = N >> l, from = base + levelAt(N, l), up = l + 1, over = base + levelAt(N, up), W = N >> up;
        for (let y = 0; y < T; y++) for (let x = 0; x < T; x++) {
          const i = from + y * T + x, a = area[i]! + want[i]!; if (!a) continue;
          if (!gone?.[i] && a >= (last && last.want[i]! > 0 ? low * 0.5 : low)) { want[i] = a; count++; continue; }
          want[i] = 0; if (up < L) want[over + (y >> 1) * W + (x >> 1)]! += a;
        }
      }
    }
    return { want, bias, count, low };
  };
  let b = Math.max((last?.bias ?? 0) - 1, 0), p = at(b);
  while (p.count > slots * (b < (last?.bias ?? 0) ? 0.8 : 0.9)) p = at(++b);
  return p;
}
