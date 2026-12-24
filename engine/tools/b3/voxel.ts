// Stage B3, offline, phase B: voxel clusters for aggregate geometry (alpha-tested parts, leaf cards).
// The source is sampled once (points with area, opacity from the texture, colour, normal); every voxel level is
// made from those samples, so a coarse level keeps the opacity of the source and does not thicken.
//
// Voxel cluster in a page (record words as for a mesh cluster, with these meanings):
//   [11] byte offset of the brick block, [12] byte offset of the voxel block,
//   [13] brickCount | s << 8 | part << 16 | 1 << 24 (s: voxel edge = step x 2^s, the asset's grid step)
//   brick, 16 B: w0 = ox | oy << 16, w1 = oz | first << 16, w2, w3 = occupancy (bit x + 4y + 16z of the 4 x 4 x 4 voxels)
//     (ox, oy, oz: the brick's corner on the asset grid, q units; first: index of its first voxel in the voxel block)
//   voxel, 4 B, occupied voxels only, brick by brick, in bit order: rgb565 | octNormal 6 + 6 << 16 | coverage 4 << 28
//     (coverage c/15: the share of the voxel the source covers, used as a stochastic or alpha-to-coverage opacity)
//   A shaded hit reads: the record (resident for the cluster), the brick (one 16-byte read, mask included), the voxel
//   (one 4-byte read at first + popcount(mask below the bit)). Error of a voxel cluster = 4 x voxel edge (the brick edge:
//   a brick is one pixel where the cluster gives way to the finer level).
import { spawnSync } from 'node:child_process';
import type { Catalog, ModelRec, PartRec, MaterialRec } from './lib.ts';
import { storeFile, morton3, sphereOfSpheres, TriGrid, rng, type Sphere } from './lib.ts';
import { MeshoptDecoder } from '../../lib/meshopt_decoder.mjs';
import type { Mesh, Cluster } from './build.ts';
import { fitLevel, trueCover, RING } from '../hero/cover.ts';

export interface VoxCluster { bytes: Uint8Array; nBricks: number; s: number; brickBytes: number }
/** B3b: a card cluster's records, 24 B a card: qx | qy << 16; qz | hx << 16 | hy << 24 (half sizes as sqrt(h / maxhalf) x 255);
 *  quaternion (as the store's card record); octahedral normal (2 bytes) | flip << 31; u0 | v0 << 16; u1 | v1 << 16 (the texture
 *  rectangle in the part's stored uv units, as a vertex's) */
export interface CardCluster { bytes: Uint8Array; n: number; maxhalf: number }
export const CARDS_PER_CLUSTER = 64;
export const ERR_PER_VOXEL = 4;
/** the most bricks of a voxel cluster (at most 255: the record holds 8 bits). A build may set another count for its asset */
let maxBricks = 32;
export const setMaxBricks = (n: number): void => { if (!(n >= 1 && n <= 255)) throw new Error(`${n} bricks a voxel cluster: 1 to 255`); maxBricks = n; };
const PY = 'D:/poc/vtex/.venv/Scripts/python.exe';

/** a texture as RGBA8, at most 256 px a side (decoded with PIL) */
const texCache = new Map<string, { w: number; h: number; px: Uint8Array }>();
export function texture(path: string): { w: number; h: number; px: Uint8Array } {
  let t = texCache.get(path);
  if (t) return t;
  const code = 'import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert("RGBA")\nim.thumbnail((256,256))\nsys.stdout.buffer.write(im.size[0].to_bytes(4,"little")+im.size[1].to_bytes(4,"little")+im.tobytes())';
  const r = spawnSync(PY, ['-I', '-X', 'utf8', '-c', code, path], { maxBuffer: 1 << 24 });
  if (r.status !== 0) throw new Error(`texture ${path}: ${r.stderr}`);
  const b = new Uint8Array(r.stdout), dv = new DataView(b.buffer, b.byteOffset);
  t = { w: dv.getUint32(0, true), h: dv.getUint32(4, true), px: b.subarray(8) }; texCache.set(path, t); return t;
}
const sampleTex = (t: { w: number; h: number; px: Uint8Array }, u: number, v: number): [number, number, number, number] => {
  const x = Math.min(t.w - 1, Math.floor((u - Math.floor(u)) * t.w)), y = Math.min(t.h - 1, Math.floor((v - Math.floor(v)) * t.h)), o = (y * t.w + x) * 4;
  return [t.px[o]!, t.px[o + 1]!, t.px[o + 2]!, t.px[o + 3]!];
};
const octDec = (ex: number, ey: number): [number, number, number] => {
  let x = ex, y = ey; const z = 1 - Math.abs(x) - Math.abs(y), t = Math.max(-z, 0);
  x += x >= 0 ? -t : t; y += y >= 0 ? -t : t; const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l];
};
const octEnc = (n: number[], bits: number): [number, number] => {
  const l = Math.abs(n[0]!) + Math.abs(n[1]!) + Math.abs(n[2]!) || 1; let x = n[0]! / l, y = n[1]! / l;
  if (n[2]! < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  const m = (1 << bits) - 1; return [Math.round((x * 0.5 + 0.5) * m), Math.round((y * 0.5 + 0.5) * m)];
};
const quat = (w: number): [number, number, number, number] => {
  const v = [w & 1023, (w >>> 10) & 1023, (w >>> 20) & 1023].map((x) => (x / 1023 - 0.5) * 1.41421356), big = Math.sqrt(Math.max(1 - v[0]! ** 2 - v[1]! ** 2 - v[2]! ** 2, 0)), i = (w >>> 30) & 3;
  return i === 0 ? [big, v[0]!, v[1]!, v[2]!] : i === 1 ? [v[0]!, big, v[1]!, v[2]!] : i === 2 ? [v[0]!, v[1]!, big, v[2]!] : [v[0]!, v[1]!, v[2]!, big];
};
const qrot = (q: number[], v: number[]): number[] => {
  const t = [2 * (q[1]! * v[2]! - q[2]! * v[1]!), 2 * (q[2]! * v[0]! - q[0]! * v[2]!), 2 * (q[0]! * v[1]! - q[1]! * v[0]!)];
  return [v[0]! + q[3]! * t[0]! + (q[1]! * t[2]! - q[2]! * t[1]!), v[1]! + q[3]! * t[1]! + (q[2]! * t[0]! - q[0]! * t[2]!), v[2]! + q[3]! * t[2]! + (q[0]! * t[1]! - q[1]! * t[0]!)];
};

/** the samples of a part: position (m), area weight (m^2), opacity, colour (0..255), normal */
export class Samples {
  x: number[] = []; y: number[] = []; z: number[] = []; w: number[] = []; a: number[] = []; r: number[] = []; g: number[] = []; b: number[] = []; nx: number[] = []; ny: number[] = []; nz: number[] = [];
  n = 0;
  /** size: the most samples there will be, kept in 44 B each (a crown has tens of millions). Without it the fields grow */
  constructor(size?: number) { if (size !== undefined) for (const k of ['x', 'y', 'z', 'w', 'a', 'r', 'g', 'b', 'nx', 'ny', 'nz'] as const) this[k] = new Float32Array(size) as unknown as number[]; }
  push(p: number[], w: number, c: number[], n: number[]) { const i = this.n++; this.x[i] = p[0]!; this.y[i] = p[1]!; this.z[i] = p[2]!; this.w[i] = w; this.a[i] = c[3]! / 255; this.r[i] = c[0]!; this.g[i] = c[1]!; this.b[i] = c[2]!; this.nx[i] = n[0]!; this.ny[i] = n[1]!; this.nz[i] = n[2]!; }
}

export interface VoxCtx {
  S: Samples;
  /** samples of each source triangle (key: the three vertex ids) */
  triSamples: Map<string, number[]>;
  /** B3b: the leaf cards as card clusters (level 0, error 0): at most CARDS_PER_CLUSTER card records of 24 B each */
  cardClusters: { cards: CardCluster; smp: Int32Array; sphere: Sphere }[];
  cardV0: number;
  /** the source triangle (three vertex ids) of each triangle's first sample. voxelGroup makes it */
  firstOf?: Map<number, number[]>;
}

/** sample the part's mesh triangles and its leaf cards */
export async function voxelContext(cat: Catalog, id: string, _m: ModelRec, p: PartRec, mat: MaterialRec, M: Mesh, T: Int32Array, part: number): Promise<VoxCtx> {
  const A = cat.assets[id]!, tex = texture(`${STORE_ASSETS()}/${A.files[mat.c]!.p}`), S = new Samples(), R = rng(1234 + part), triSamples = new Map<string, number[]>();
  const P = M.pidP;
  // mesh: about two samples per triangle of mean area, at least one each
  const nt = T.length / 3; let areaSum = 0; const area = new Float64Array(nt);
  for (let t = 0; t < nt; t++) {
    const a = M.vpid[T[t * 3]!]! * 3, b = M.vpid[T[t * 3 + 1]!]! * 3, c = M.vpid[T[t * 3 + 2]!]! * 3;
    const ux = P[b]! - P[a]!, uy = P[b + 1]! - P[a + 1]!, uz = P[b + 2]! - P[a + 2]!, vx = P[c]! - P[a]!, vy = P[c + 1]! - P[a + 1]!, vz = P[c + 2]! - P[a + 2]!;
    area[t] = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2; areaSum += area[t]!;
  }
  const mean = nt ? areaSum / nt : 1, uvo = p.uvo, umax = p.umax;
  for (let t = 0; t < nt; t++) {
    const k = Math.max(1, Math.round(2 * area[t]! / mean)), list: number[] = [], vs = [T[t * 3]!, T[t * 3 + 1]!, T[t * 3 + 2]!];
    for (let i = 0; i < k; i++) {
      let r1 = R(), r2 = R(); if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; } const w0 = 1 - r1 - r2, wt = [w0, r1, r2];
      const pos = [0, 1, 2].map((ax) => vs.reduce((s, v, j) => s + wt[j]! * P[M.vpid[v]! * 3 + ax]!, 0));
      const u = vs.reduce((s, v, j) => s + wt[j]! * M.vuv[v * 2]!, 0), vv = vs.reduce((s, v, j) => s + wt[j]! * M.vuv[v * 2 + 1]!, 0);
      const col = sampleTex(tex, uvo[0]! + u / umax * uvo[2]!, uvo[1]! + vv / umax * uvo[3]!);
      const nn = [0, 0, 0]; vs.forEach((v, j) => { const o = M.voct[v]!, d = octDec(((o & 255) - 128) / 127, ((o >>> 8) - 128) / 127); for (let ax = 0; ax < 3; ax++) nn[ax] = nn[ax]! + wt[j]! * d[ax]!; });
      list.push(S.n); S.push(pos, area[t]! / k, col, nn);
    }
    triSamples.set(vs.join(','), list);
  }
  // leaf cards: the records of LOD 0 (every card), each sampled about 4 times per v0^2 of its area; the cards themselves
  // become card clusters of at most CARDS_PER_CLUSTER cards in Morton order (B3b: cards near, voxels far)
  const cardClusters: VoxCtx['cardClusters'] = []; let cardV0 = 0;
  if (p.cards) {
    await MeshoptDecoder.ready;
    const cd = p.cards, pal = new Uint16Array(cd.npal * 4), palFile = storeFile(A.files[cd.pal.f]!);
    MeshoptDecoder.decodeVertexBuffer(new Uint8Array(pal.buffer), cd.npal, 8, palFile.subarray(cd.pal.o[0], cd.pal.o[0] + cd.pal.o[1]));
    const rows = new Uint32Array(cd.n * 4);
    for (const t of cd.tiers) { const f = storeFile(A.files[t.f]!), r = new Uint8Array(t.n * 16); MeshoptDecoder.decodeVertexBuffer(r, t.n, 16, f.subarray(t.o[0], t.o[0] + t.o[1])); rows.set(new Uint32Array(r.buffer), t.at * 4); }
    const zw = [uvo[2]! / 65520, uvo[3]! / 65520];
    cardV0 = cardVoxel(cd.maxhalf, M.step);
    const v0 = M.step * 2 ** cardV0;
    const q16 = (x: number) => Math.min(65535, Math.max(0, Math.round(x)));
    const recs: { key: number; w: number[]; s0: number; s1: number; c: number[]; r: number }[] = [];
    for (let ci = 0; ci < cd.n; ci++) {
      const x = rows[ci * 4]!, y = rows[ci * 4 + 1]!, zq = rows[ci * 4 + 2]!, wq = rows[ci * 4 + 3]!;
      const c = [cd.lo[0]! + (x & 0xffff) * cd.size[0]! / 65535, cd.lo[1]! + (x >>> 16) * cd.size[1]! / 65535, cd.lo[2]! + (y & 0xffff) * cd.size[2]! / 65535];
      const hx = ((y >>> 16) & 255) / 255, hy = ((y >>> 24) & 255) / 255, half = [hx * hx * cd.maxhalf, hy * hy * cd.maxhalf], q = quat(zq);
      const ri = (wq >>> 16) & 0x7fff, flip = (wq >>> 31) & 1, rr = [pal[ri * 4]!, pal[ri * 4 + 1]!, pal[ri * 4 + 2]!, pal[ri * 4 + 3]!];
      const r0 = [(rr[0]! & 0xfff0) * zw[0]!, rr[1]! * zw[1]!], r1 = [rr[2]! * zw[0]!, rr[3]! * zw[1]!];
      const n = octDec(((wq & 255) - 128) / 127, (((wq >>> 8) & 255) - 128) / 127), ar = 4 * half[0]! * half[1]!;
      const k = Math.max(1, Math.min(64, Math.round(4 * ar / (v0 * v0)))), s0 = S.n;
      for (let i = 0; i < k; i++) {
        const su = R() * 2 - 1, sv = R() * 2 - 1, tv = flip ? -sv : sv, o = qrot(q, [su * half[0]!, sv * half[1]!, 0]);
        const u = uvo[0]! + r0[0]! + (su * 0.5 + 0.5) * (r1[0]! - r0[0]!), vv = uvo[1]! + r0[1]! + (tv * 0.5 + 0.5) * (r1[1]! - r0[1]!);
        S.push([c[0]! + o[0]!, c[1]! + o[1]!, c[2]! + o[2]!], ar / k, sampleTex(tex, u, vv), n);
      }
      const qp = [0, 1, 2].map((a) => q16((c[a]! - M.lo[a]!) / M.step));
      const uv = (a: number, t: number) => q16(t / uvo[a + 2]! * umax);
      recs.push({ key: morton3(...(qp.map((v) => v >> 6) as [number, number, number])), s0, s1: S.n, c, r: Math.hypot(half[0]!, half[1]!),
        w: [qp[0]! | (qp[1]! << 16), qp[2]! | (((y >>> 16) & 255) << 16) | (((y >>> 24) & 255) << 24), zq, (wq & 0xffff) | (flip << 31), uv(0, r0[0]!) | (uv(1, r0[1]!) << 16), uv(0, r1[0]!) | (uv(1, r1[1]!) << 16)] });
    }
    recs.sort((a, b) => a.key - b.key);
    for (let k = 0; k < recs.length; k += CARDS_PER_CLUSTER) {
      const list = recs.slice(k, k + CARDS_PER_CLUSTER), bytes = new Uint8Array(list.length * 24), dv = new DataView(bytes.buffer), smp: number[] = [];
      list.forEach((r, i) => { r.w.forEach((x, j) => dv.setUint32(i * 24 + j * 4, x >>> 0, true)); for (let s = r.s0; s < r.s1; s++) smp.push(s); });
      cardClusters.push({ cards: { bytes, n: list.length, maxhalf: cd.maxhalf }, smp: Int32Array.from(smp), sphere: sphereOfSpheres(list.map((r) => [r.c[0]!, r.c[1]!, r.c[2]!, r.r] as Sphere)) });
    }
  }
  return { S, triSamples, cardClusters, cardV0 };
}
let storeAssets = '';
const STORE_ASSETS = () => storeAssets;
export const setStoreAssets = (s: string) => { storeAssets = s; };

/** v0 of the cards: the power of two (grid steps) nearest the cards' largest half size */
export const cardVoxel = (maxhalf: number, step: number): number => Math.max(0, Math.round(Math.log2(maxhalf / step)));

/** voxels of a sample set at edge step x 2^s, cut into clusters of at most `maxBricks` bricks (Morton order).
 *  fine: with s above it, a voxel's coverage is measured on the columns of edge step x 2^fine through it (the mean of the
 *  three axes), so content that lies in clumps keeps the gaps between them; without it the content counts as spread evenly.
 *  solid: a closed surface (bark, rock). true: a voxel that it crosses is covered whole. 'share': by the area that the surface in
 *  it covers. Along an axis that is (front + back + |front - back|) / 2, as for a convex piece. A voxel with one side of the surface
 *  in it (front - back) counts by the axis that it faces. A voxel with both sides (a thin branch) counts by the mean of the two
 *  level axes, because plants are seen from the side. So a voxel at an outline or on a thin branch does not count whole */
export function voxelize(S: Samples, idx: Int32Array, s: number, M: Mesh, solid: boolean | 'share' = false, fine = s): { vox: VoxCluster; smp: Int32Array; sphere: Sphere }[] {
  const v = M.step * 2 ** s, inv = 1 / v, lo = M.lo;
  const cols = s > fine && !solid, fi = 1 / (M.step * 2 ** fine), nf = 2 ** (s - fine);
  const acc = new Map<number, { col: Map<number, number>; A: number; r: number; g: number; b: number; n: number[]; smp: number[]; P: number[]; N: number[]; Q: number[] }>();
  const K = 1 << 16;   // voxel coordinates < 65536 >> s
  for (const i of idx) {
    const vx = Math.floor((S.x[i]! - lo[0]!) * inv), vy = Math.floor((S.y[i]! - lo[1]!) * inv), vz = Math.floor((S.z[i]! - lo[2]!) * inv);
    const key = (Math.max(0, vx) * K + Math.max(0, vy)) * K + Math.max(0, vz);
    let e = acc.get(key); if (!e) acc.set(key, e = { col: new Map(), A: 0, r: 0, g: 0, b: 0, n: [0, 0, 0], smp: [], P: [0, 0, 0], N: [0, 0, 0], Q: [0, 0, 0] });
    const wa = S.w[i]! * S.a[i]!; e.A += wa; e.r += wa * S.r[i]!; e.g += wa * S.g[i]!; e.b += wa * S.b[i]!;
    if (solid === 'share') [S.nx[i]!, S.ny[i]!, S.nz[i]!].forEach((x, a) => { e!.P[a] = e!.P[a]! + Math.abs(x) * wa; e!.N[a] = e!.N[a]! + x * wa; e!.Q[a] = e!.Q[a]! + (x * wa) ** 2; });
    if (cols) {
      const u = [S.x[i]! - lo[0]!, S.y[i]! - lo[1]!, S.z[i]! - lo[2]!].map((c) => ((Math.floor(c * fi) % nf) + nf) % nf);
      for (let a = 0; a < 3; a++) { const k = (a * nf + u[(a + 1) % 3]!) * nf + u[(a + 2) % 3]!; e.col.set(k, (e.col.get(k) ?? 0) + wa); }
    }
    // normals of two-sided leaves: added with the sign that agrees with the sum so far
    const sg = (e.n[0]! * S.nx[i]! + e.n[1]! * S.ny[i]! + e.n[2]! * S.nz[i]!) < 0 ? -1 : 1;
    e.n[0] = e.n[0]! + sg * wa * S.nx[i]!; e.n[1] = e.n[1]! + sg * wa * S.ny[i]!; e.n[2] = e.n[2]! + sg * wa * S.nz[i]!; e.smp.push(i);
  }
  // bricks
  const bricks = new Map<number, { bx: number; by: number; bz: number; vox: { bit: number; word: number }[]; smp: number[] }>();
  for (const [key, e] of acc) {
    // B3b: a solid part's surface covers the voxel it crosses (its share of a voxel is not an area share)
    let open = 0; for (const a of e.col.values()) open += 1 - Math.exp(-0.5 * a * fi * fi);
    // (the sum of a few samples' normals is not zero by chance: their own squares are taken off)
    const net = solid === 'share' ? e.N.map((x, a) => Math.sqrt(Math.max(0, x * x - e.Q[a]!))) : [];
    const cov = solid === 'share' ? Math.min(1, Math.max(...net, (net[0]! + e.P[0]! + net[2]! + e.P[2]!) / 4) / (v * v)) : solid ? 1 : cols ? open / (3 * nf * nf) : 1 - Math.exp(-0.5 * e.A / (v * v)); const c4 = Math.round(cov * 15);
    if (c4 < 1) continue;
    const vz = key % K, vy = Math.floor(key / K) % K, vx = Math.floor(key / K / K);
    const rgb = [e.r / e.A, e.g / e.A, e.b / e.A], [ox, oy] = octEnc(e.n[0]! || e.n[1]! || e.n[2]! ? e.n : [0, 1, 0], 6);
    const word = ((Math.round(rgb[0]! / 255 * 31) << 11) | (Math.round(rgb[1]! / 255 * 63) << 5) | Math.round(rgb[2]! / 255 * 31)) | (ox << 16) | (oy << 22) | (c4 << 28);
    const bk = ((vx >> 2) * K + (vy >> 2)) * K + (vz >> 2);
    let b = bricks.get(bk); if (!b) bricks.set(bk, b = { bx: vx >> 2, by: vy >> 2, bz: vz >> 2, vox: [], smp: [] });
    b.vox.push({ bit: (vx & 3) + 4 * (vy & 3) + 16 * (vz & 3), word: word >>> 0 }); for (const k of e.smp) b.smp.push(k);
  }
  const list = [...bricks.values()]; if (!list.length) return [];
  const mx = Math.max(1, ...list.map((b) => Math.max(b.bx, b.by, b.bz)));
  const key = (b: { bx: number; by: number; bz: number }) => morton3(Math.floor(b.bx / mx * 1023), Math.floor(b.by / mx * 1023), Math.floor(b.bz / mx * 1023));
  list.sort((a, b) => key(a) - key(b));
  const out: { vox: VoxCluster; smp: Int32Array; sphere: Sphere }[] = [];
  const nC = Math.ceil(list.length / maxBricks), per = Math.ceil(list.length / nC);
  for (let k = 0; k < list.length; k += per) {
    const bs = list.slice(k, k + per), nv = bs.reduce((s, b) => s + b.vox.length, 0);
    const buf = new Uint8Array(bs.length * 16 + nv * 4), dv = new DataView(buf.buffer); let first = 0;
    const lo3 = [Infinity, Infinity, Infinity], hi3 = [-Infinity, -Infinity, -Infinity], smp: number[] = [];
    bs.forEach((b, j) => {
      b.vox.sort((x, y) => x.bit - y.bit);
      const o = [b.bx, b.by, b.bz].map((c) => c * 4 * 2 ** s);
      if (Math.max(...o) > 65535) throw new Error(`a brick corner ${o} beyond the grid`);
      let m0 = 0, m1 = 0; for (const x of b.vox) { if (x.bit < 32) m0 |= 1 << x.bit; else m1 |= 1 << (x.bit - 32); }
      dv.setUint32(j * 16, o[0]! | (o[1]! << 16), true); dv.setUint32(j * 16 + 4, o[2]! | (first << 16), true); dv.setUint32(j * 16 + 8, m0 >>> 0, true); dv.setUint32(j * 16 + 12, m1 >>> 0, true);
      b.vox.forEach((x, i) => dv.setUint32(bs.length * 16 + (first + i) * 4, x.word, true)); first += b.vox.length;
      for (let a = 0; a < 3; a++) { lo3[a] = Math.min(lo3[a]!, lo[a]! + o[a]! * M.step); hi3[a] = Math.max(hi3[a]!, lo[a]! + (o[a]! + 4 * 2 ** s) * M.step); }
      for (const k of b.smp) smp.push(k);
    });
    if (first > 65535) throw new Error('a voxel cluster with more than 65535 voxels');
    const c = [0, 1, 2].map((a) => (lo3[a]! + hi3[a]!) / 2), r = Math.hypot(hi3[0]! - lo3[0]!, hi3[1]! - lo3[1]!, hi3[2]! - lo3[2]!) / 2;
    out.push({ vox: { bytes: buf, nBricks: bs.length, s, brickBytes: bs.length * 16 }, smp: Int32Array.from(smp), sphere: [c[0]!, c[1]!, c[2]!, r] });
  }
  return out;
}

/** The groups of one voxel level (edge step x 2^s) as sample lists: a grid cell that several groups reach goes whole to the
 *  group with the most area in it, so no cell is written twice. A group keeps its lists where it would lose all of them. */
export function ownCells(S: Samples, groups: readonly ArrayLike<number>[], s: number, M: Mesh): number[][] {
  const inv = 1 / (M.step * 2 ** s), K = 1 << 16, key = (i: number): number => (Math.max(0, Math.floor((S.x[i]! - M.lo[0]!) * inv)) * K + Math.max(0, Math.floor((S.y[i]! - M.lo[1]!) * inv))) * K + Math.max(0, Math.floor((S.z[i]! - M.lo[2]!) * inv));
  const own = new Map<number, [group: number, area: number]>();
  groups.forEach((g, gi) => {
    const mine = new Map<number, number>(); for (let j = 0; j < g.length; j++) { const i = g[j]!, k = key(i); mine.set(k, (mine.get(k) ?? 0) + S.w[i]! * S.a[i]!); }
    for (const [k, a] of mine) { const o = own.get(k); if (!o || a > o[1]) own.set(k, [gi, a]); }
  });
  const out: number[][] = groups.map(() => []);
  groups.forEach((g) => { for (let j = 0; j < g.length; j++) out[own.get(key(g[j]!))![0]]!.push(g[j]!); });
  return out.map((l, gi) => (l.length ? l : Array.from(groups[gi]!)));
}

/** the directions of a group's fit: three level ones, three from above */
const RING6 = RING.filter((_, i) => i % 2 === 0);

/** a voxel group: the members' samples at the smallest s whose error is above the members' and whose bytes are at most
 *  half the members' (or the part's top). 'share': the group's coverages are then fitted to the outline of its source triangles
 *  (tools/hero/cover.ts). A triangle belongs to the group that holds its first sample */
export function voxelGroup(ctx: VoxCtx, M: Mesh, mem: Cluster[], memBytes: number, solid: boolean | 'share' = false, errPerVoxel = ERR_PER_VOXEL): { prods: { vox: VoxCluster; smp: Int32Array; sphere: Sphere }[]; err: number; s: number } | null {
  const all = new Set<number>(); for (const c of mem) for (const i of c.smp ?? []) all.add(i);
  if (!all.size) return null;
  const idx = Int32Array.from(all), maxErr = Math.max(...mem.map((c) => c.ownErr));
  let s = Math.max(0, Math.ceil(Math.log2(maxErr * 1.0001 / (errPerVoxel * M.step)) + 1e-9));
  if (errPerVoxel * M.step * 2 ** s <= maxErr) s++;
  for (; s < 16; s++) {
    const prods = voxelize(ctx.S, idx, s, M, solid), bytes = prods.reduce((x, p) => x + 64 + p.vox.bytes.length, 0);
    if (prods.length && (bytes <= memBytes * 0.5 || (prods.length === 1 && prods[0]!.vox.nBricks <= 2))) {
      if (solid === 'share') {
        const first = ctx.firstOf ??= new Map([...ctx.triSamples].map(([key, l]) => [l[0]!, key.split(',').map(Number)])), tri: number[] = [];
        for (const i of idx) for (const x of first.get(i) ?? []) for (let a = 0; a < 3; a++) tri.push(M.pidP[M.vpid[x]! * 3 + a]!);
        const e = M.step * 2 ** s, size = Math.max(...[0, 1, 2].map((a) => { let l = Infinity, h = -Infinity; for (let i = a; i < tri.length; i += 3) { l = Math.min(l, tri[i]!); h = Math.max(h, tri[i]!); } return h - l; }));
        if (!(size > 0 && size < 400 * e)) return { prods, err: errPerVoxel * e, s };   // a group that is thin and long: its shares stay
        const truth = trueCover(Float32Array.from(tri), Math.max(e / 6, size / 1000), RING6);
        if (truth.every((x) => x > 0)) fitLevel(prods.map((p) => p.vox), M.lo, M.step, truth, RING6, 3);
      }
      return { prods, err: errPerVoxel * M.step * 2 ** s, s };
    }
  }
  return null;
}

/** each sample of a group goes to the product triangle nearest it */
export function partitionSamples(M: Mesh, smp: Int32Array, S: Samples, prodTris: Int32Array[]): Int32Array[] {
  const out: number[][] = prodTris.map(() => []);
  const T: number[] = [], owner: number[] = [];
  prodTris.forEach((t, k) => { for (let i = 0; i < t.length; i++) T.push(M.vpid[t[i]!]!); for (let i = 0; i < t.length / 3; i++) owner.push(k); });
  if (!T.length) return out.map((o) => Int32Array.from(o));
  const g = new TriGrid(new Float64Array(M.pidP), T);
  for (const i of smp) { g.dist(S.x[i]!, S.y[i]!, S.z[i]!); out[owner[g.lastTri]!]!.push(i); }
  return out.map((o) => Int32Array.from(o));
}

export const enclose = (S: Sphere[], extra: number): Sphere => { const s = sphereOfSpheres(S); return [s[0], s[1], s[2], s[3] + extra]; };
