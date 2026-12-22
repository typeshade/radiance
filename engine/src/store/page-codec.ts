// The stored form of a cluster page (`z` on its index record): the page's bytes put in an order that compresses, then
// deflated (raw). The GPU form is unchanged: a load inflates and undoes the order, then uploads.
// Order: the 16 B header as it is; the cluster records (64 B each) by byte plane; then the body in place, where each
// run of 12 B vertices holds, per 16-bit field, the zigzag difference from the vertex before, by byte plane (all low
// bytes of field 0, all high bytes of field 0, ...), and each triangle index is how far it lies under the next index not
// yet used by its cluster (0: a new vertex). The runs are read from the records, so no table is stored.
import { checkStored, DamagedFile, PAGE_BYTES, pageFaults, type GeoPageRec } from './contract.ts';

const VB = 12, REC = 64, HEAD = 16;
const fault = (n: number, w1: number) => { if (n < HEAD || n > PAGE_BYTES || HEAD + w1 * REC > n) throw new Error(`a stored page of ${n} B with ${w1} clusters`); };

/** the vertex runs [start, vertices] of a page, in order, from its plain header and records: ranges that overlap or
 *  touch on the same 12 B grid are one run; a range on another grid keeps only what lies past the run before it */
function vertexRuns(b: Uint8Array, clusters: number): [number, number][] {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), at: [number, number][] = [];
  for (let c = 0; c < clusters; c++) {
    const r = HEAD + c * REC, w = dv.getUint32(r + 52, true), o = dv.getUint32(r + 44, true), nv = w & 255;
    if (!((w >>> 24) & 9) && nv && o >= HEAD + clusters * REC && o + nv * VB <= b.length) at.push([o, o + nv * VB]);
  }
  at.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: [number, number][] = []; let s = -1, e = -1;
  const flush = () => { if (e > s) out.push([s, (e - s) / VB]); };
  for (const [a, z] of at) {
    if (s >= 0 && a <= e && (a - s) % VB === 0) { e = Math.max(e, z); continue; }
    let from = a; if (s >= 0) { while (from < e) from += VB; flush(); }
    if (from < z) { s = from; e = z; } else { s = e; }
  }
  if (s >= 0) flush();
  return out;
}

/** the triangle blocks [start, indices] of a page's mesh clusters */
function triangleBlocks(b: Uint8Array, clusters: number): [number, number][] {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), out: [number, number][] = [];
  for (let c = 0; c < clusters; c++) {
    const r = HEAD + c * REC, w = dv.getUint32(r + 52, true), o = dv.getUint32(r + 48, true), ni = ((w >>> 8) & 255) * 3;
    if (!((w >>> 24) & 9) && ni && o >= HEAD + clusters * REC && o + ni <= b.length) out.push([o, ni]);
  }
  return out;
}

/** a page's bytes in the stored order (before the deflate) */
export function filterPage(b: Uint8Array): Uint8Array {
  const n = new DataView(b.buffer, b.byteOffset, b.length).getUint32(4, true); fault(b.length, n);
  const out = b.slice(); let o = HEAD;
  for (let k = 0; k < REC; k++) for (let c = 0; c < n; c++) out[o++] = b[HEAD + c * REC + k]!;
  for (const [s, nv] of vertexRuns(b, n)) for (let f = 0; f < VB / 2; f++) {
    let p = 0; const lo = s + f * 2 * nv, hi = lo + nv;
    for (let v = 0; v < nv; v++) { const x = b[s + v * VB + f * 2]! | (b[s + v * VB + f * 2 + 1]! << 8), d = ((x - p) << 16) >> 16, z = ((d << 1) ^ (d >> 15)) & 0xffff; p = x; out[lo + v] = z & 255; out[hi + v] = z >> 8; }
  }
  for (const [s, ni] of triangleBlocks(b, n)) for (let i = 0, next = 0; i < ni; i++) { const t = b[s + i]!; out[s + i] = (next - t) & 255; if (t >= next) next = t + 1; }
  return out;
}

/** the page's own bytes from its stored order */
export function unfilterPage(b: Uint8Array): Uint8Array {
  if (b.length < HEAD) throw new Error(`a stored page of ${b.length} B`);
  const n = new DataView(b.buffer, b.byteOffset, b.length).getUint32(4, true); fault(b.length, n);
  const out = b.slice(); let o = HEAD;
  for (let k = 0; k < REC; k++) for (let c = 0; c < n; c++) out[HEAD + c * REC + k] = b[o++]!;
  for (const [s, nv] of vertexRuns(out, n)) for (let f = 0; f < VB / 2; f++) {
    let p = 0; const lo = s + f * 2 * nv, hi = lo + nv;
    for (let v = 0; v < nv; v++) { const z = b[lo + v]! | (b[hi + v]! << 8), x = (p + ((z >>> 1) ^ -(z & 1))) & 0xffff; p = x; out[s + v * VB + f * 2] = x & 255; out[s + v * VB + f * 2 + 1] = x >> 8; }
  }
  for (const [s, ni] of triangleBlocks(out, n)) for (let i = 0, next = 0; i < ni; i++) { const t = (next - b[s + i]!) & 255; out[s + i] = t; if (t >= next) next = t + 1; }
  return out;
}

/** A page ready for the GPU from its stored file: the checksum, the inflate, the order, then the page's own rules
 *  (`pageFaults`). Throws DamagedFile with the file, the field and the figure. */
export async function openPage(b: Uint8Array, rec: GeoPageRec, pages: number, parts: number, inflate: (b: Uint8Array) => Promise<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  checkStored(b, rec);
  let p = b; if (rec.z) try { p = unfilterPage(await inflate(b)); } catch (e) { throw new DamagedFile(`${rec.p}: the stored page does not open (${(e as Error).message})`); }
  const bad = pageFaults(rec.p, p, rec, pages, parts); if (bad) throw new DamagedFile(bad);
  return p;
}
