// The cut's table: the clusters of usable pages in blocks, so that a plant or a part instance leaves out whole levels of its
// hierarchy at one test each (shaders/clusters.shade.ts, block). A block holds at most BLOCK_MAX clusters of one part and
// level that lie together, all voxels or none, and all under a voxel group or none.

export const BLOCK = 14;
export const BLOCK_MAX = 16;
const REC = 16;
const f = new Float32Array(1), u = new Uint32Array(f.buffer);
const bits = (x: number): number => { f[0] = x; return u[0]!; };
/** the next larger (smaller) 32-bit value: a bound stays a bound after rounding */
const up = (x: number): number => bits(x <= 0 ? 0 : Math.fround(x) >= x ? x : x * (1 + 2 ** -23));
const down = (x: number): number => bits(x <= 0 ? 0 : Math.fround(x) <= x ? x : x * (1 - 2 ** -23));

/** a usable page: its slot, its clusters' records (16 words each) and boxes (8 floats each: middle, half sides) */
export interface TablePage { readonly slot: number; readonly rec: Uint32Array; readonly box: Float32Array }
interface Entry { e: number; pg: TablePage; c: number; key: string; m: number }

const spread = (v: number): number => { let r = 0; for (let k = 0; k < 10; k++) r += ((v >> k) & 1) * 8 ** k; return r; };

/** The clusters of the parts that `of` takes, as blocks appended to `out`; `child` is the global index of a cluster's children's page and whether
 *  it is usable. Returns the first block's place in `out` and the number of blocks. */
export function pushBlocks(out: number[], pages: readonly TablePage[], of: (part: number) => boolean, child: (page: number) => { g: number; usable: boolean }): [number, number] {
  const all: Entry[] = []; let hi = 1e-9; const lo = [Infinity, Infinity, Infinity], top = [-Infinity, -Infinity, -Infinity];
  const each = (fn: (pg: TablePage, c: number, F: Float32Array) => void): void => { for (const pg of pages) { const n = pg.rec.length / REC, F = new Float32Array(pg.rec.buffer, pg.rec.byteOffset, pg.rec.length); for (let c = 0; c < n; c++) if (of((pg.rec[c * REC + 13]! >>> 16) & 255)) fn(pg, c, F); } };
  each((pg, c) => { for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a]!, pg.box[c * 8 + a]!); top[a] = Math.max(top[a]!, pg.box[c * 8 + a]!); } });
  for (let a = 0; a < 3; a++) hi = Math.max(hi, top[a]! - lo[a]!);
  each((pg, c) => {
    const w13 = pg.rec[c * REC + 13]!, fl = w13 >>> 24, q = (a: number) => Math.floor((pg.box[c * 8 + a]! - lo[a]!) / hi * 1023);
    all.push({ e: (pg.slot << 8) | c, pg, c, key: `${(w13 >>> 16) & 255}|${pg.rec[c * REC + 14]! & 255}|${fl & 3}`, m: spread(q(0)) + 2 * spread(q(1)) + 4 * spread(q(2)) });
  });
  const by = new Map<string, Entry[]>(); for (const x of all) { let l = by.get(x.key); if (!l) by.set(x.key, l = []); l.push(x); }
  const blocks: Entry[][] = [];
  for (const l of by.values()) { l.sort((a, b) => a.m - b.m); const n = Math.ceil(l.length / BLOCK_MAX), per = Math.ceil(l.length / n); for (let k = 0; k < l.length; k += per) blocks.push(l.slice(k, k + per)); }
  const at = out.length; let tail = at + blocks.length * BLOCK; const after: number[] = [];
  for (const b of blocks) {
    const mid = [0, 1, 2].map((a) => { let x = Infinity, y = -Infinity; for (const { pg, c } of b) { x = Math.min(x, pg.box[c * 8 + a]! - pg.box[c * 8 + 4 + a]!); y = Math.max(y, pg.box[c * 8 + a]! + pg.box[c * 8 + 4 + a]!); } return Math.fround((x + y) / 2); });
    let pe = 0, rp = 0, oe = Infinity, ro = 0, big = 0, rad = 0; const kids = new Set<number>(), fl = b[0]!.pg.rec[b[0]!.c * REC + 13]! >>> 24;
    for (const { pg, c } of b) {
      const F = new Float32Array(pg.rec.buffer, pg.rec.byteOffset + c * REC * 4, REC), flags = pg.rec[c * REC + 13]! >>> 24, off = (o: number) => Math.hypot(F[o]! - mid[0]!, F[o + 1]! - mid[1]!, F[o + 2]! - mid[2]!);
      pe = Math.max(pe, F[9]!); rp = Math.max(rp, F[9]! > 1e29 ? 0 : off(5) + F[8]!); ro = Math.max(ro, off(0)); big = Math.max(big, F[4]!);
      rad = Math.max(rad, Math.hypot(...[0, 1, 2].map((a) => Math.abs(pg.box[c * 8 + a]! - mid[a]!) + pg.box[c * 8 + 4 + a]!)));
      let open = F[4]! > 0; if (open && !(flags & 16)) { const k = child(pg.rec[c * REC + 10]!); open = k.usable; kids.add(k.g); }
      oe = Math.min(oe, open ? F[4]! : 0);
    }
    out.push(tail + after.length, b.length, bits(Math.min(pe, 1e30)), up(rp * 1.00001), down(oe * 0.99999), up(ro * 1.00001), fl & 3, up(rad * 1.00001), tail + after.length + b.length, kids.size, bits(mid[0]!), bits(mid[1]!), bits(mid[2]!), up(big));
    for (const x of b) after.push(x.e); for (const k of kids) after.push(k);
  }
  tail += after.length; for (const x of after) out.push(x);
  return [at, blocks.length];
}
