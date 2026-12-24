// The checksum of a stored file: XXH32 with seed 0 (github.com/Cyan4973/xxHash, doc/xxhash_spec.md), 8 hex digits. It
// reads 16 bytes a step with 32-bit multiplies, so it needs no table and no asynchronous call. Each step is a bijection of
// the word it reads, so damage inside one 32-bit word (a flipped bit, a wrong byte) always changes the sum; other
// damage goes unseen once in 2^32. It guards against damage, not against a person who writes both the file and its sum.
import { sliceOf, type GeoAssetRec, type GeoIndexDoc } from './contract.ts';

const P1 = 0x9e3779b1 | 0, P2 = 0x85ebca77 | 0, P3 = 0xc2b2ae3d | 0, P4 = 0x27d4eb2f, P5 = 0x165667b1;
const round = (a: number, w: number): number => { const x = (a + Math.imul(w, P2)) | 0; return Math.imul((x << 13) | (x >>> 19), P1); };

export function xxh32(b: Uint8Array): number {
  const n = b.length, words = n >> 2, w = b.byteOffset % 4 === 0 ? new Uint32Array(b.buffer, b.byteOffset, words) : new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + words * 4));
  let i = 0, h: number;
  if (n >= 16) {
    let a = (P1 + P2) | 0, c = P2, d = 0, e = -P1 | 0;
    for (const end = words - 3; i < end; i += 4) { a = round(a, w[i]!); c = round(c, w[i + 1]!); d = round(d, w[i + 2]!); e = round(e, w[i + 3]!); }
    h = (((a << 1) | (a >>> 31)) + ((c << 7) | (c >>> 25)) + ((d << 12) | (d >>> 20)) + ((e << 18) | (e >>> 14))) | 0;
  } else h = P5;
  h = (h + n) | 0;
  for (; i < words; i++) { h = (h + Math.imul(w[i]!, P3)) | 0; h = Math.imul((h << 17) | (h >>> 15), P4); }
  for (let k = words * 4; k < n; k++) { h = (h + Math.imul(b[k]!, P5)) | 0; h = Math.imul((h << 11) | (h >>> 21), P1); }
  h = Math.imul(h ^ (h >>> 15), P2); h = Math.imul(h ^ (h >>> 13), P3);
  return (h ^ (h >>> 16)) >>> 0;
}
/** the checksum as the index writes it */
export const sumOf = (b: Uint8Array): string => xxh32(b).toString(16).padStart(8, '0');

/** where an index's own checksum stands: right after its format, so its place is found without a parse */
const SUM = /^\{"format":"[^"]*","sum":"([0-9a-f]{8})"/;
const ZERO = '00000000';
/** the bytes of an index's text with its own checksum counted as eight zeros: null when the text names none */
export function indexSum(b: Uint8Array): { named: string; is: string } | null {
  const m = SUM.exec(new TextDecoder().decode(b.subarray(0, 200))); if (!m) return null;
  const c = b.slice(), at = m[0].length - 9; for (let i = 0; i < 8; i++) c[at + i] = 48;
  return { named: m[1]!, is: sumOf(c) };
}

/** the text of an index with the checksum of each file it names (`h` of a page and of an instance file, over the bytes as
 *  they are stored) and its own (`sum`). `read`: a file's stored bytes by its path in the index. The builders write this. */
export function indexText(g: GeoIndexDoc, read: (p: string) => Uint8Array): string {
  const one = (a: GeoAssetRec): GeoAssetRec => ({ ...a, pages: a.pages.map((p) => ({ ...p, h: sumOf(sliceOf(read(p.p), p)) })),
    ...(a.assembly ? { assembly: { ...a.assembly, models: a.assembly.models.map((m) => ({ ...m, inst: { ...m.inst, h: sumOf(sliceOf(read(m.inst.p), m.inst)) } })) } } : {}) });
  const assets = Array.isArray(g.assets) ? (g.assets as readonly GeoAssetRec[]).map(one) : Object.fromEntries(Object.entries(g.assets as Readonly<Record<string, GeoAssetRec>>).map(([id, a]) => [id, one(a)]));
  const { format, sum: _, assets: __, first: f, ...rest } = g as GeoIndexDoc & Record<string, unknown>, first = f as GeoIndexDoc['first'];
  const text = JSON.stringify({ format, sum: ZERO, assets, ...(first ? { first: { ...first, h: sumOf(read(first.p)) } } : {}), ...rest });
  return text.replace(`"sum":"${ZERO}"`, () => `"sum":"${sumOf(new TextEncoder().encode(text))}"`);
}
