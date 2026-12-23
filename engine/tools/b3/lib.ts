// Stage B3, offline: shared parts of the cluster-page builder (build.ts) and its checker (check.ts).
// - the store's catalog and its LOD 0 meshes (meshopt-coded streams, files raw-deflated when the catalog gives `z`)
// - the page format "B3P1" (writer constants and a reader that works from the file bytes alone)
import { inflateRawSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { MeshoptDecoder } from '../../lib/meshopt_decoder.mjs';

export const STORE = (process.env['ENGINE_STORE'] ?? 'D:/poc/forest/site').replace(/\\/g, '/');
export const ENGINE = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
export const OUT = process.env['B3_OUT'] ?? ENGINE + 'out/store_b3';
export const REPORT = process.env['B3_REPORT'] ?? ENGINE + 'out/report/b3/builder';

// ---- page format (see geo.json "format" for the same text)
export const MAGIC = 0x31503342;          // bytes 42 33 50 31 = "B3P1"
export const PAGE_BYTES = 65536;
export const HEADER = 16, RECORD = 64, VERTEX = 12;
export const NONE = 0xffffffff;
export const ROOT_ERR = 3.4e38;
/** a parent error read back from f32: 3.4e38 rounds to 3.3999999521e38 */
export const isRootErr = (e: number): boolean => e >= 3e38;
export const FLAG_VOXEL = 1;

export interface FileRec { p: string; n: number; z?: number }
export interface LodRec { nv: number; ni: number; f: number; v: [number, number]; i: [number, number] }
export interface PartRec { mat: number; uvo: number[]; umax: number; sway: number; lods: (LodRec | null)[]; cards?: CardsRec }
export interface CardsRec { n: number; npal: number; counts: number[]; src: number; lo: number[]; size: number[]; maxhalf: number; pal: { f: number; o: [number, number] }; tiers: { at: number; n: number; f: number; o: [number, number] }[] }
export interface ModelRec { name: string; lo: number[]; size: number[]; sphere: number[]; pmax: number; nlod: number; parts: PartRec[] }
export interface MaterialRec { name: string; alpha: boolean; double?: boolean; cutoff?: number; c: number; n: number; size?: number; first?: { f: number; size: number; c: [number, number]; n: [number, number] } }
export interface AssetRec { kind: string; files: FileRec[]; materials: MaterialRec[]; models?: ModelRec[] }
export interface Catalog { format: number; assets: Record<string, AssetRec> }

export const loadCatalog = (): Catalog => JSON.parse(readFileSync(STORE + '/assets/catalog.json', 'utf8'));

const fileCache = new Map<string, Uint8Array>();
/** a store file as the page holds it after the fetch (inflated when the catalog names `z`) */
export function storeFile(f: FileRec): Uint8Array {
  let d = fileCache.get(f.p);
  if (!d) {
    const raw = new Uint8Array(readFileSync(STORE + '/assets/' + f.p));
    if (raw.length !== f.n) throw new Error(`${f.p}: ${raw.length} B on disk, the catalog names ${f.n}`);
    d = f.z ? new Uint8Array(inflateRawSync(raw)) : raw;
    if (f.z && d.length !== f.z) throw new Error(`${f.p}: inflates to ${d.length} B, the catalog names ${f.z}`);
    fileCache.set(f.p, d);
  }
  return d;
}

export interface SrcMesh {
  /** positions in the model's metres (decoded from the model's grid) */
  pos: Float64Array;
  /** octahedral normal as stored (low byte x, high byte y, 128 = 0) */
  oct: Uint16Array;
  /** uv as stored (0..umax of the part) */
  uv: Uint16Array;
  idx: Uint32Array;
  nv: number;
}

export async function decodeLod(A: AssetRec, m: ModelRec, l: LodRec): Promise<SrcMesh> {
  await MeshoptDecoder.ready;
  const data = storeFile(A.files[l.f]!), cut = (o: [number, number]) => data.subarray(o[0], o[0] + o[1]);
  const vb = new Uint8Array(l.nv * 12), ib = new Uint8Array(l.ni * 4);
  MeshoptDecoder.decodeVertexBuffer(vb, l.nv, 12, cut(l.v));
  MeshoptDecoder.decodeIndexBuffer(ib, l.ni, 4, cut(l.i));
  const u16 = new Uint16Array(vb.buffer), pos = new Float64Array(l.nv * 3), oct = new Uint16Array(l.nv), uv = new Uint16Array(l.nv * 2);
  for (let i = 0; i < l.nv; i++) {
    for (let a = 0; a < 3; a++) pos[i * 3 + a] = m.lo[a]! + u16[i * 6 + a]! * (m.size[a]! / m.pmax);
    oct[i] = u16[i * 6 + 3]!; uv[i * 2] = u16[i * 6 + 4]!; uv[i * 2 + 1] = u16[i * 6 + 5]!;
  }
  return { pos, oct, uv, idx: new Uint32Array(ib.buffer), nv: l.nv };
}

// ---- reading a page from its bytes alone
export interface PageCluster {
  page: number; index: number;
  own: [number, number, number, number]; ownErr: number;
  par: [number, number, number, number]; parErr: number;
  childPage: number; vOff: number; tOff: number;
  nv: number; nt: number; part: number; flags: number; level: number; group: number;
  /** vertex words (3 per vertex) and triangles (3 local indices each) */
  verts: Uint32Array; tris: Uint8Array;
  /** voxel clusters: the voxel words, and s (voxel edge = step x 2^s); verts holds the bricks (4 words each) */
  vox?: Uint32Array; s?: number;
}
export interface PageRead { magic: number; count: number; flags: number; used: number; clusters: PageCluster[] }

export function readPage(buf: Uint8Array, page: number): PageRead {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = dv.getUint32(0, true), count = dv.getUint32(4, true), flags = dv.getUint32(8, true), used = dv.getUint32(12, true);
  if (magic !== MAGIC) throw new Error(`page ${page}: magic ${magic.toString(16)}`);
  if (used !== buf.length) throw new Error(`page ${page}: bytesUsed ${used}, file ${buf.length}`);
  if (used > PAGE_BYTES) throw new Error(`page ${page}: ${used} B over ${PAGE_BYTES}`);
  const clusters: PageCluster[] = [];
  for (let i = 0; i < count; i++) {
    const o = HEADER + i * RECORD, f = (k: number) => dv.getFloat32(o + k * 4, true), u = (k: number) => dv.getUint32(o + k * 4, true);
    const w13 = u(13), nv = w13 & 255, nt = (w13 >>> 8) & 255, vOff = u(11), tOff = u(12), voxel = ((w13 >>> 24) & 1) === 1;
    if (voxel) {
      // bricks of 4 words (corner, first voxel, 64-bit mask), then one word per occupied voxel
      if (vOff + nv * 16 > used || tOff !== vOff + nv * 16) throw new Error(`page ${page} cluster ${i}: brick block out of place`);
      const bricks = new Uint32Array(nv * 4); for (let k = 0; k < nv * 4; k++) bricks[k] = dv.getUint32(vOff + k * 4, true);
      let n = 0;
      for (let b = 0; b < nv; b++) {
        if ((bricks[b * 4 + 1]! >>> 16) !== n) throw new Error(`page ${page} cluster ${i} brick ${b}: first voxel ${bricks[b * 4 + 1]! >>> 16}, expected ${n}`);
        n += popcount(bricks[b * 4 + 2]!) + popcount(bricks[b * 4 + 3]!);
      }
      if (tOff + n * 4 > used) throw new Error(`page ${page} cluster ${i}: voxel block out of the page`);
      const vox = new Uint32Array(n); for (let k = 0; k < n; k++) vox[k] = dv.getUint32(tOff + k * 4, true);
      clusters.push({ page, index: i, own: [f(0), f(1), f(2), f(3)], ownErr: f(4), par: [f(5), f(6), f(7), f(8)], parErr: f(9), childPage: u(10), vOff, tOff,
        nv, nt: 0, part: (w13 >>> 16) & 255, flags: (w13 >>> 24) & 255, level: u(14) & 255, group: u(15), verts: bricks, tris: new Uint8Array(0), vox, s: nt });
      continue;
    }
    if (((w13 >>> 24) & 8) !== 0) {
      // card cluster: nv cards of 24 B at word [11]; word [12] is the f32 largest half size, not a block offset
      if (nv > 64 || vOff + nv * 24 > used) throw new Error(`page ${page} cluster ${i}: card block out of the page`);
      clusters.push({ page, index: i, own: [f(0), f(1), f(2), f(3)], ownErr: f(4), par: [f(5), f(6), f(7), f(8)], parErr: f(9), childPage: u(10), vOff, tOff: 0,
        nv, nt: 0, part: (w13 >>> 16) & 255, flags: (w13 >>> 24) & 255, level: u(14) & 255, group: u(15), verts: new Uint32Array(0), tris: new Uint8Array(0) });
      continue;
    }
    if (vOff + nv * VERTEX > used || tOff + nt * 3 > used) throw new Error(`page ${page} cluster ${i}: blocks out of the page`);
    const verts = new Uint32Array(nv * 3); for (let k = 0; k < nv * 3; k++) verts[k] = dv.getUint32(vOff + k * 4, true);
    clusters.push({ page, index: i, own: [f(0), f(1), f(2), f(3)], ownErr: f(4), par: [f(5), f(6), f(7), f(8)], parErr: f(9), childPage: u(10), vOff, tOff,
      nv, nt, part: (w13 >>> 16) & 255, flags: (w13 >>> 24) & 255, level: u(14) & 255, group: u(15), verts, tris: buf.slice(tOff, tOff + nt * 3) });
  }
  return { magic, count, flags, used, clusters };
}

export const popcount = (x: number): number => { x = x - ((x >>> 1) & 0x55555555); x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };

// ---- small geometry helpers
export const morton3 = (x: number, y: number, z: number): number => {
  // x, y, z in 0..1023
  const sp = (v: number) => { v &= 1023; v = (v | (v << 16)) & 0x030000ff; v = (v | (v << 8)) & 0x0300f00f; v = (v | (v << 4)) & 0x030c30c3; v = (v | (v << 2)) & 0x09249249; return v; };
  return sp(x) | (sp(y) << 1) | (sp(z) << 2);
};

export type Sphere = [number, number, number, number];
export function sphereOfPoints(P: ArrayLike<number>, ids: Iterable<number>): Sphere {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], list: number[] = [];
  for (const i of ids) { list.push(i); for (let a = 0; a < 3; a++) { const v = P[i * 3 + a]!; if (v < lo[a]!) lo[a] = v; if (v > hi[a]!) hi[a] = v; } }
  const c = [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2];
  let r = 0; for (const i of list) r = Math.max(r, Math.hypot(P[i * 3]! - c[0]!, P[i * 3 + 1]! - c[1]!, P[i * 3 + 2]! - c[2]!));
  return [c[0]!, c[1]!, c[2]!, r];
}
export function sphereOfSpheres(S: Sphere[]): Sphere {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const s of S) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a]!, s[a]! - s[3]); hi[a] = Math.max(hi[a]!, s[a]! + s[3]); }
  const c = [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2];
  let r = 0; for (const s of S) r = Math.max(r, Math.hypot(s[0] - c[0]!, s[1] - c[1]!, s[2] - c[2]!) + s[3]);
  return [c[0]!, c[1]!, c[2]!, r];
}

/** squared distance from point p to triangle abc (Ericson, Real-Time Collision Detection 5.1.5) */
export function pointTri2(px: number, py: number, pz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): number {
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz, d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz; }
      else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz, d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
        else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz; }
          else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz); }
            else { const den = 1 / (va + vb + vc), v = vb * den, w = vc * den; qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w; }
          }
        }
      }
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz; return dx * dx + dy * dy + dz * dz;
}

/** nearest-triangle queries over a fixed triangle soup (uniform grid of triangle boxes) */
export class TriGrid {
  cell: number; lo: number[]; n: number[]; cells = new Map<number, number[]>();
  /** the triangle the last dist() found nearest */
  lastTri = -1; private readonly mark: Int32Array; private turn = 0;   // the triangles that this dist() has seen
  constructor(readonly P: Float64Array, readonly T: ArrayLike<number>, cellHint?: number) {
    const nt = T.length / 3, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]; this.mark = new Int32Array(nt);
    for (let i = 0; i < T.length; i++) for (let a = 0; a < 3; a++) { const v = P[T[i]! * 3 + a]!; lo[a] = Math.min(lo[a]!, v); hi[a] = Math.max(hi[a]!, v); }
    const ext = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!, 1e-6);
    this.cell = cellHint ?? ext / Math.max(4, Math.cbrt(nt) * 1.5); this.lo = lo.map((v) => v - 1e-9);
    this.n = [0, 1, 2].map((a) => Math.max(1, Math.ceil((hi[a]! - lo[a]! + 2e-9) / this.cell)));
    for (let t = 0; t < nt; t++) {
      const b0 = [Infinity, Infinity, Infinity], b1 = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) for (let a = 0; a < 3; a++) { const v = P[T[t * 3 + k]! * 3 + a]!; b0[a] = Math.min(b0[a]!, v); b1[a] = Math.max(b1[a]!, v); }
      const i0 = b0.map((v, a) => this.ci(v, a)), i1 = b1.map((v, a) => this.ci(v, a));
      for (let x = i0[0]!; x <= i1[0]!; x++) for (let y = i0[1]!; y <= i1[1]!; y++) for (let z = i0[2]!; z <= i1[2]!; z++) {
        const k = (x * this.n[1]! + y) * this.n[2]! + z; let l = this.cells.get(k); if (!l) this.cells.set(k, l = []); l.push(t);
      }
    }
  }
  ci(v: number, a: number): number { return Math.min(this.n[a]! - 1, Math.max(0, Math.floor((v - this.lo[a]!) / this.cell))); }
  /** distance to the nearest triangle (searched outward ring by ring; exact) */
  dist(px: number, py: number, pz: number): number {
    const P = this.P, T = this.T, c = [this.ci(px, 0), this.ci(py, 1), this.ci(pz, 2)];
    let best = Infinity; const mark = this.mark, turn = ++this.turn; this.lastTri = -1;
    const maxR = Math.max(this.n[0]!, this.n[1]!, this.n[2]!);
    // distance from the point to the outside of the grid box (the point may lie outside)
    const out = Math.hypot(...[px, py, pz].map((v, a) => Math.max(0, this.lo[a]! - v, v - (this.lo[a]! + this.n[a]! * this.cell))));
    for (let r = 0; r <= maxR; r++) {
      if (best < Infinity && Math.sqrt(best) < Math.max(0, (r - 1)) * this.cell + out * 0) break;
      for (let x = c[0]! - r; x <= c[0]! + r; x++) for (let y = c[1]! - r; y <= c[1]! + r; y++) for (let z = c[2]! - r; z <= c[2]! + r; z++) {
        if (Math.max(Math.abs(x - c[0]!), Math.abs(y - c[1]!), Math.abs(z - c[2]!)) !== r) continue;
        if (x < 0 || y < 0 || z < 0 || x >= this.n[0]! || y >= this.n[1]! || z >= this.n[2]!) continue;
        const l = this.cells.get((x * this.n[1]! + y) * this.n[2]! + z); if (!l) continue;
        for (const t of l) {
          if (mark[t] === turn) continue; mark[t] = turn;
          const a = T[t * 3]! * 3, b = T[t * 3 + 1]! * 3, cc = T[t * 3 + 2]! * 3;
          const d = pointTri2(px, py, pz, P[a]!, P[a + 1]!, P[a + 2]!, P[b]!, P[b + 1]!, P[b + 2]!, P[cc]!, P[cc + 1]!, P[cc + 2]!);
          if (d < best) { best = d; this.lastTri = t; }
        }
      }
    }
    return Math.sqrt(best);
  }
}

/** a deterministic random generator (mulberry32) */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
