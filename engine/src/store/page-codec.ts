// The stored form of a cluster page (`z` on its index record): the page's bytes put in an order that compresses, then
// deflated (raw). The GPU form is unchanged: a load inflates and undoes the order, then uploads.
// Order: the 16 B header as it is; the cluster records (64 B each) by byte plane; then the body in place, where each
// run of 12 B vertices holds, per 16-bit field, the zigzag difference from the vertex before, by byte plane (all low
// bytes of field 0, all high bytes of field 0, ...), and each triangle index is how far it lies under the next index not
// yet used by its cluster (0: a new vertex). The runs are read from the records, so no table is stored.
// A page whose stored header begins with VOXEL_ORDER in place of the page magic has its voxels ordered too: the bricks of
// all its voxel clusters by byte plane (corner: the difference from the brick before; first voxel: the difference from
// the count of the mask bits before it), then the voxels of all of them by byte plane.
// A part-instance table (`z` on its record) is stored the same way: its header, then its instances (16 B) and its cells
// (32 B), each by byte plane. Its first word is INST_ORDER in place of the table's magic.
import { checkStored, DamagedFile, decodeInstances, INST_MAGIC, PAGE_BYTES, PAGE_MAGIC, pageFaults, type GeoAssemblyModelRec, type GeoPageRec } from './contract.ts';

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

/** the first word of a stored page whose voxels are ordered ("B3V1"; opened, the page has the page magic) */
export const VOXEL_ORDER = 0x31563342;
const BRICK = 16, VOXEL = 4;

/** the voxel clusters of a page: [offset of the bricks, bricks, offset of the voxels] */
function voxelBlocks(b: Uint8Array, clusters: number): [number, number, number][] {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), out: [number, number, number][] = [];
  for (let c = 0; c < clusters; c++) {
    const r = HEAD + c * REC, w = dv.getUint32(r + 52, true), o = dv.getUint32(r + 44, true), v = dv.getUint32(r + 48, true), nb = w & 255;
    if (((w >>> 24) & 1) && nb && o >= HEAD + clusters * REC && o + nb * BRICK <= b.length && v >= HEAD + clusters * REC && v <= b.length) out.push([o, nb, v]);
  }
  return out;
}
const bits = (m: number): number => { let x = m - ((m >>> 1) & 0x55555555); x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
const zig = (d: number): number => { const x = (d << 16) >> 16; return ((x << 1) ^ (x >> 15)) & 0xffff; }, zag = (z: number): number => (z >>> 1) ^ -(z & 1);

/** the voxels of a page's voxel clusters into their stored order (`back`: out of it), in place: `b` becomes `out` */
function voxelOrder(b: Uint8Array, out: Uint8Array, clusters: number, back: boolean): void {
  const blocks = voxelBlocks(back ? out : b, clusters); let n = 0; for (const x of blocks) n += x[1];
  // the bricks' bytes one after another, over the clusters: the place of byte i of brick k is at[k] + i
  const at = new Int32Array(n); { let k = 0; for (const [o, nb] of blocks) for (let i = 0; i < nb; i++) at[k++] = o + i * BRICK; }
  const place = (i: number): number => at[i >> 4]! + (i & 15), plain = back ? out : b, stored = back ? b : out, dv = new DataView(plain.buffer, plain.byteOffset, plain.length);
  const words = new Int32Array(blocks.length);
  // the masks first: they tell the first voxels
  for (let p = 0; p < 8; p++) for (let k = 0; k < n; k++) { const s = place((8 + p) * n + k), t = at[k]! + 8 + p; if (back) out[t] = b[s]!; else out[s] = b[t]!; }
  const before = new Int32Array(n);
  { let k = 0; blocks.forEach(([, nb], c) => { let sum = 0; for (let i = 0; i < nb; i++, k++) { before[k] = sum; sum += bits(dv.getUint32(at[k]! + 8, true)) + bits(dv.getUint32(at[k]! + 12, true)); } words[c] = sum; }); }
  for (let f = 0; f < 4; f++) {
    let prev = 0;
    for (let k = 0; k < n; k++) {
      const lo = place(2 * f * n + k), hi = place((2 * f + 1) * n + k), t = at[k]! + 2 * f;
      if (back) { const x = (zag(stored[lo]! | (stored[hi]! << 8)) + (f < 3 ? prev : before[k]!)) & 0xffff; dv.setUint16(t, x, true); prev = x; }
      else { const x = dv.getUint16(t, true), z = zig(x - (f < 3 ? prev : before[k]!)); out[lo] = z & 255; out[hi] = z >> 8; prev = x; }
    }
  }
  // the voxels, one after another over the clusters (a damaged page may name voxels past its end: they stay)
  const from: number[] = [], to: number[] = []; let m = 0;
  blocks.forEach(([, , v], c) => { const w = words[c]!; if (v + w * VOXEL > b.length) return; from.push(m); to.push(v); m += w; });
  const spot = new Int32Array(m); from.forEach((s, c) => { const e = from[c + 1] ?? m; for (let i = s; i < e; i++) spot[i] = to[c]! + (i - s) * VOXEL; });
  for (let p = 0; p < VOXEL; p++) for (let k = 0; k < m; k++) { const i = p * m + k, s = spot[i >> 2]! + (i & 3), t = spot[k]! + p; if (back) out[t] = b[s]!; else out[s] = b[t]!; }
}

/** a page's bytes in the stored order (before the deflate); `voxels`: its voxel clusters in their order too */
export function filterPage(b: Uint8Array, voxels = false): Uint8Array {
  const n = new DataView(b.buffer, b.byteOffset, b.length).getUint32(4, true); fault(b.length, n);
  const out = b.slice(); let o = HEAD;
  for (let k = 0; k < REC; k++) for (let c = 0; c < n; c++) out[o++] = b[HEAD + c * REC + k]!;
  for (const [s, nv] of vertexRuns(b, n)) for (let f = 0; f < VB / 2; f++) {
    let p = 0; const lo = s + f * 2 * nv, hi = lo + nv;
    for (let v = 0; v < nv; v++) { const x = b[s + v * VB + f * 2]! | (b[s + v * VB + f * 2 + 1]! << 8), d = ((x - p) << 16) >> 16, z = ((d << 1) ^ (d >> 15)) & 0xffff; p = x; out[lo + v] = z & 255; out[hi + v] = z >> 8; }
  }
  for (const [s, ni] of triangleBlocks(b, n)) for (let i = 0, next = 0; i < ni; i++) { const t = b[s + i]!; out[s + i] = (next - t) & 255; if (t >= next) next = t + 1; }
  if (voxels) { voxelOrder(b, out, n, false); new DataView(out.buffer).setUint32(0, VOXEL_ORDER, true); }
  return out;
}

/** the first word of a stored part-instance table ("HIN2"; opened, the table has "HIN1") */
export const INST_ORDER = 0x324e4948;
const INST = 16, CELL = 32;
/** a part-instance table between its own order and the stored one (`back`: out of it) */
function instanceOrder(b: Uint8Array, back: boolean): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), n = dv.getUint32(4, true), m = dv.getUint32(8, true), out = b.slice();
  if (HEAD + n * INST + m * CELL !== b.length) throw new Error(`a table of ${b.length} B with ${n} instances and ${m} cells`);
  for (const [s, k, w] of [[HEAD, n, INST], [HEAD + n * INST, m, CELL]] as const) for (let p = 0; p < w; p++) for (let i = 0; i < k; i++) { const t = s + i * w + p, z = s + p * k + i; if (back) out[t] = b[z]!; else out[z] = b[t]!; }
  new DataView(out.buffer).setUint32(0, back ? INST_MAGIC : INST_ORDER, true);
  return out;
}
/** a part-instance table in the stored order (before the deflate) */
export const filterInstances = (b: Uint8Array): Uint8Array => instanceOrder(b, false);
/** a part-instance table ready for the engine from its stored bytes, deflated (`z`) or not */
export async function openInstances(b: Uint8Array, rec: GeoAssemblyModelRec['inst'], parts: Parameters<typeof decodeInstances>[2], inflate: (b: Uint8Array) => Promise<Uint8Array> | Uint8Array): Promise<ReturnType<typeof decodeInstances>> {
  if (!rec.z) return decodeInstances(b, rec, parts);
  checkStored(b, rec); let raw: Uint8Array;
  try { raw = await inflate(b); } catch (e) { throw new DamagedFile(`${rec.p}: the stored table does not open (${(e as Error).message})`); }
  return decodeInstances(b, rec, parts, () => unfilterPage(raw));
}

/** the own bytes of a page or a part-instance table from the stored order */
export function unfilterPage(b: Uint8Array): Uint8Array {
  if (b.length < HEAD) throw new Error(`a stored page of ${b.length} B`);
  if (new DataView(b.buffer, b.byteOffset, b.length).getUint32(0, true) === INST_ORDER) return instanceOrder(b, true);
  const n = new DataView(b.buffer, b.byteOffset, b.length).getUint32(4, true); fault(b.length, n);
  const out = b.slice(); let o = HEAD;
  for (let k = 0; k < REC; k++) for (let c = 0; c < n; c++) out[HEAD + c * REC + k] = b[o++]!;
  for (const [s, nv] of vertexRuns(out, n)) for (let f = 0; f < VB / 2; f++) {
    let p = 0; const lo = s + f * 2 * nv, hi = lo + nv;
    for (let v = 0; v < nv; v++) { const z = b[lo + v]! | (b[hi + v]! << 8), x = (p + ((z >>> 1) ^ -(z & 1))) & 0xffff; p = x; out[s + v * VB + f * 2] = x & 255; out[s + v * VB + f * 2 + 1] = x >> 8; }
  }
  for (const [s, ni] of triangleBlocks(out, n)) for (let i = 0, next = 0; i < ni; i++) { const t = (next - b[s + i]!) & 255; out[s + i] = t; if (t >= next) next = t + 1; }
  if (new DataView(b.buffer, b.byteOffset, b.length).getUint32(0, true) === VOXEL_ORDER) { voxelOrder(b, out, n, true); new DataView(out.buffer).setUint32(0, PAGE_MAGIC, true); }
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
