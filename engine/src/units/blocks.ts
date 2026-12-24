// The cut's table: the clusters of usable pages in blocks, so that a plant or a part instance leaves out whole levels of its
// hierarchy at one test each (shaders/clusters.shade.ts, block). A block holds at most BLOCK_MAX clusters of one part and
// level that lie together, all voxels or none, and all under a voxel group or none.
// This runs on the page's thread while a scene streams, so it works on flat arrays and makes no object for a cluster.

export const BLOCK = 14;
export const BLOCK_MAX = 16;
const REC = 16;
const f = new Float32Array(1), u = new Uint32Array(f.buffer);
const bits = (x: number): number => { f[0] = x; return u[0]!; };
/** the next larger (smaller) 32-bit value: a bound stays a bound after rounding */
const up = (x: number): number => bits(x <= 0 ? 0 : Math.fround(x) >= x ? x : x * (1 + 2 ** -23));
const down = (x: number): number => bits(x <= 0 ? 0 : Math.fround(x) <= x ? x : x * (1 - 2 ** -23));
const len = (x: number, y: number, z: number): number => Math.sqrt(x * x + y * y + z * z);

/** a usable page: its slot, its clusters' records (16 words each) and boxes (8 floats each: middle, half sides) */
export interface TablePage { readonly slot: number; readonly rec: Uint32Array; readonly box: Float32Array }

/** The clusters of an asset's usable pages by part, in the order of the pages. An entry is the page's place << 8 | the cluster. */
export interface Scan { readonly pages: readonly TablePage[]; readonly F: readonly Float32Array[]; readonly parts: ReadonlyMap<number, readonly number[]>; /** by part: 1 for triangles, 2 for voxels, or both */ readonly kinds: ReadonlyMap<number, number> }
export function scanPages(pages: readonly TablePage[]): Scan {
  const parts = new Map<number, number[]>(), kinds = new Map<number, number>();
  for (let i = 0; i < pages.length; i++) {
    const rec = pages[i]!.rec; let part = -1, l: number[] = [];
    for (let c = 0, n = rec.length / REC; c < n; c++) {
      const w = rec[c * REC + 13]!, p = (w >>> 16) & 255; if (p !== part) { part = p; l = parts.get(p)!; if (!l) parts.set(p, l = []); }
      l.push((i << 8) | c); kinds.set(p, (kinds.get(p) ?? 0) | ((w >>> 24) & 1 ? 2 : 1));
    }
  }
  return { pages, F: pages.map((p) => new Float32Array(p.rec.buffer, p.rec.byteOffset, p.rec.length)), parts, kinds };
}
/** how many clusters the parts that `of` takes have */
export const countOf = (s: Scan, of: (part: number) => boolean): number => { let n = 0; for (const [p, l] of s.parts) if (of(p)) n += l.length; return n; };

/** ten bits, each three places from the next */
const spread = (v: number): number => { v = (v | (v << 16)) & 0x30000ff; v = (v | (v << 8)) & 0x300f00f; v = (v | (v << 4)) & 0x30c30c3; return (v | (v << 2)) & 0x9249249; };

/** The clusters of the parts that `of` takes, as blocks appended to `out`; `child` is the global index of a cluster's children's page and whether
 *  it is usable. Returns the first block's place in `out` and the number of blocks. */
export function pushBlocks(out: number[], from: readonly TablePage[] | Scan, of: (part: number) => boolean, child: (page: number) => { g: number; usable: boolean }): [number, number] {
  const s = 'parts' in from ? from : scanPages(from), { pages, F } = s, lists = [...s.parts].filter(([p]) => of(p)).map(([, l]) => l);
  const lo = [Infinity, Infinity, Infinity], top = [-Infinity, -Infinity, -Infinity];
  for (const l of lists) for (const e of l) { const b = pages[e >>> 8]!.box, o = (e & 255) * 8; for (let a = 0; a < 3; a++) { const x = b[o + a]!; if (x < lo[a]!) lo[a] = x; if (x > top[a]!) top[a] = x; } }
  const hi = Math.max(1e-9, top[0]! - lo[0]!, top[1]! - lo[1]!, top[2]! - lo[2]!);
  // one group for each part, level and kind, in the order in which the pages first name them
  const groups: number[][] = [];
  for (const l of lists) { const by: (number[] | undefined)[] = []; for (const e of l) { const r = pages[e >>> 8]!.rec, o = (e & 255) * REC, k = ((r[o + 14]! & 255) << 2) | ((r[o + 13]! >>> 24) & 3); let g = by[k]; if (!g) groups.push(g = by[k] = []); g.push(e); } }
  groups.sort((a, b) => a[0]! - b[0]!);
  const blocks: Uint32Array[] = [];
  for (const g of groups) {
    // along a space-filling curve; the place in the group is in the low bits, so equal places keep their order
    const key = new Float64Array(g.length), q = (x: number, a: number) => spread(Math.floor((x - lo[a]!) / hi * 1023));
    for (let i = 0; i < g.length; i++) { const e = g[i]!, b = pages[e >>> 8]!.box, o = (e & 255) * 8; key[i] = (q(b[o]!, 0) + 2 * q(b[o + 1]!, 1) + 4 * q(b[o + 2]!, 2)) * 0x400000 + i; }
    key.sort(); const sorted = new Uint32Array(g.length); for (let i = 0; i < g.length; i++) sorted[i] = g[key[i]! % 0x400000]!;
    const n = Math.ceil(g.length / BLOCK_MAX), per = Math.ceil(g.length / n); for (let k = 0; k < g.length; k += per) blocks.push(sorted.subarray(k, k + per));
  }
  const at = out.length, tail = at + blocks.length * BLOCK, after: number[] = [], kids: number[] = [];
  for (const b of blocks) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < b.length; i++) {
      const e = b[i]!, B = pages[e >>> 8]!.box, o = (e & 255) * 8, x = B[o]!, y = B[o + 1]!, z = B[o + 2]!, hx = B[o + 4]!, hy = B[o + 5]!, hz = B[o + 6]!;
      if (x - hx < x0) x0 = x - hx; if (y - hy < y0) y0 = y - hy; if (z - hz < z0) z0 = z - hz; if (x + hx > x1) x1 = x + hx; if (y + hy > y1) y1 = y + hy; if (z + hz > z1) z1 = z + hz;
    }
    const mx = Math.fround((x0 + x1) / 2), my = Math.fround((y0 + y1) / 2), mz = Math.fround((z0 + z1) / 2);
    let pe = 0, rp = 0, oe = Infinity, ro = 0, big = 0, rad = 0; kids.length = 0;
    for (let i = 0; i < b.length; i++) {
      const e = b[i]!, pg = pages[e >>> 8]!, R = F[e >>> 8]!, B = pg.box, o = (e & 255) * REC, h = (e & 255) * 8, own = R[o + 4]!, par = R[o + 9]!;
      pe = Math.max(pe, par); if (par <= 1e29) rp = Math.max(rp, len(R[o + 5]! - mx, R[o + 6]! - my, R[o + 7]! - mz) + R[o + 8]!);
      ro = Math.max(ro, len(R[o]! - mx, R[o + 1]! - my, R[o + 2]! - mz)); big = Math.max(big, own);
      rad = Math.max(rad, len(Math.abs(B[h]! - mx) + B[h + 4]!, Math.abs(B[h + 1]! - my) + B[h + 5]!, Math.abs(B[h + 2]! - mz) + B[h + 6]!));
      let open = own > 0; if (open && !((pg.rec[o + 13]! >>> 24) & 16)) { const k = child(pg.rec[o + 10]!); open = k.usable; if (!kids.includes(k.g)) kids.push(k.g); }
      oe = Math.min(oe, open ? own : 0);
    }
    const w = tail + after.length, e0 = b[0]!;
    out.push(w, b.length, bits(Math.min(pe, 1e30)), up(rp * 1.00001), down(oe * 0.99999), up(ro * 1.00001), (pages[e0 >>> 8]!.rec[(e0 & 255) * REC + 13]! >>> 24) & 3, up(rad * 1.00001), w + b.length, kids.length, bits(mx), bits(my), bits(mz), up(big));
    for (let i = 0; i < b.length; i++) after.push(((pages[b[i]! >>> 8]!.slot << 8) | (b[i]! & 255))); for (const k of kids) after.push(k);
  }
  for (const x of after) out.push(x);
  return [at, blocks.length];
}

/** the blocks of one draw model or library part, made from place 0. `putBlocks` lays them at another place of the table */
export interface Piece { readonly words: Uint32Array; readonly blocks: number; readonly clusters: number }
export function pieceOf(s: Scan, of: (part: number) => boolean, child: (page: number) => { g: number; usable: boolean }): Piece {
  const out: number[] = [], [, blocks] = pushBlocks(out, s, of, child); return { words: new Uint32Array(out), blocks, clusters: countOf(s, of) };
}
export function putBlocks(table: Uint32Array, at: number, p: Piece): void {
  table.set(p.words, at); for (let b = 0, o = at; b < p.blocks; b++, o += BLOCK) { table[o]! += at; table[o + 8]! += at; }
}
