// Hero tree, part 2 and 3, offline: one tree asset built from parts, from the full-resolution source.
// usage: bun tools/hero/build.ts <export dir (tools/hero/export_source.py)> [out dir = engine/out/store_hero]
// Writes <out>/fir_tree_01/p<k>.bin (pages, format B3P1), <out>/fir_tree_01/<model>.inst (part instances, HIN1),
// <out>/geo.json (engine-geo/2, docs/scene.md "Assemblies") and <out>/build.json (figures).
// - skeleton: each variant's bark, trunk and dead branches at full resolution, through the B3 builder (buildPart: clusters
//   of at most 128 triangles, groups simplified by edge collapse, voxel levels over the roots)
// - library: each unique twig once, in its own frame: its triangles as clusters (level 0, error 0), then voxel levels
//   of edge e1, 2 e1, 4 e1 (error = one voxel edge: a voxel is one pixel where its level is selected)
// - assembly: per variant, the table of twig instances; aggregate voxel levels over the placed twigs, by cells of the
//   crown, starting at the edge above every instance's root error (scaled) and halving to the tree's top
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { gzipSync, brotliCompressSync, constants as zc } from 'node:zlib';
import { Mesh, buildPart, buildClusters, packAsset, extraFlags, clusterBytes, type Cluster, type Group } from '../b3/build.ts';
import { Samples, voxelize, type VoxCtx } from '../b3/voxel.ts';
import { sphereOfPoints, sphereOfSpheres, rng, ROOT_ERR, morton3, HEADER, PAGE_BYTES, type Sphere } from '../b3/lib.ts';
import { INST_MAGIC, FLAG_INST_KIDS, FLAG_EDGE_ERR, quatEncode, scaleEncode, type GeoIndexDoc } from '../../src/store/contract.ts';
import { indexText } from '../../src/store/checksum.ts';

const SRC = process.argv[2] ?? 'D:/poc/forest/radiance/engine/out/hero/src';
const OUTD = process.argv[3] ?? new URL('../../out/store_hero', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const ID = 'fir_tree_01';
/** the store's materials of fir_tree_01 (catalog material index by source material) */
const STORE_MAT: Record<string, number> = { bark: 0, trunk_a: 1, twig: 2, dead_branches: 3, trunk_b: 4, trunk_c: 5 };
/** the store models' parts, by material (the store's part order differs from the source's) */
const STORE_PARTS: Record<string, number[]> = { fir_tree_01_a_LOD0: [0, 1, 2, 3], fir_tree_01_b_LOD0: [0, 2, 3, 4], fir_tree_01_c_LOD0: [0, 2, 3, 5] };
/** the finest twig voxel: about the needle's width */
const TWIG_VOXEL_M = Number(process.env['HERO_TWIG_VOXEL'] ?? 0.0185);
const TWIG_LEVELS = Number(process.env['HERO_TWIG_LEVELS'] ?? 2);
/** an aggregate cell of the first level holds CELL_VOXELS voxels a side */
const CELL_VOXELS = 16;
const GROUP_BYTES = PAGE_BYTES - HEADER - 2048;

interface Meta {
  variants: { mesh: string; node: string; parts: { mat: string; file: string; nv: number; nt: number; uv: string }[]; instances: number; twig_tris: number; lo: number[]; hi: number[] }[];
  twigs: { id: number; nv: number; nt: number; radius: number; stems: number[]; needles: number }[];
  textures: Record<string, string>;
}
const meta = JSON.parse(readFileSync(`${SRC}/meta.json`, 'utf8')) as Meta;
const f32 = (f: string) => new Float32Array(readFileSync(`${SRC}/${f}`).buffer.slice(0));
const u32 = (f: string) => new Uint32Array(readFileSync(`${SRC}/${f}`).buffer.slice(0));
const texCache = new Map<string, { w: number; h: number; px: Uint8Array }>();
function tex(name: string) {
  let t = texCache.get(name); if (t) return t;
  const b = new Uint8Array(readFileSync(`${SRC}/tex_${name}.rgba`)), dv = new DataView(b.buffer);
  t = { w: dv.getUint32(0, true), h: dv.getUint32(4, true), px: b.subarray(8) }; texCache.set(name, t); return t;
}
const sampleTex = (t: { w: number; h: number; px: Uint8Array }, u: number, v: number): number[] => {
  const x = Math.min(t.w - 1, Math.floor((u - Math.floor(u)) * t.w)), y = Math.min(t.h - 1, Math.floor((v - Math.floor(v)) * t.h)), o = (y * t.w + x) * 4;
  return [t.px[o]!, t.px[o + 1]!, t.px[o + 2]!, t.px[o + 3]!];
};
const octOf = (n: number[]): number => {
  const l = Math.abs(n[0]!) + Math.abs(n[1]!) + Math.abs(n[2]!) || 1; let x = n[0]! / l, y = n[1]! / l;
  if (n[2]! < 0) { const ox = x; x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1); y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1); }
  return Math.round(128 + 127 * x) | (Math.round(128 + 127 * y) << 8);
};
const qrot = (q: number[], v: number[]): number[] => {
  const t = [2 * (q[1]! * v[2]! - q[2]! * v[1]!), 2 * (q[2]! * v[0]! - q[0]! * v[2]!), 2 * (q[0]! * v[1]! - q[1]! * v[0]!)];
  return [v[0]! + q[3]! * t[0]! + (q[1]! * t[2]! - q[2]! * t[1]!), v[1]! + q[3]! * t[1]! + (q[2]! * t[0]! - q[0]! * t[2]!), v[2]! + q[3]! * t[2]! + (q[0]! * t[1]! - q[1]! * t[0]!)];
};

// ---------------------------------------------------------------- the asset grid
// each variant in the store's model frame: x and z centred on the box, the lowest point at y = 0 (the store bake's frame)
const off = meta.variants.map((v) => [-(v.lo[0]! + v.hi[0]!) / 2, -v.lo[1]!, -(v.lo[2]! + v.hi[2]!) / 2]);
const lo = [0, 1, 2].map((a) => Math.min(...meta.variants.map((v, i) => v.lo[a]! + off[i]![a]!)));
const hi = [0, 1, 2].map((a) => Math.max(...meta.variants.map((v, i) => v.hi[a]! + off[i]![a]!)));
const step = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!) / 65535;
/** the library's anchor: a part's frame origin on the grid (inside the box, a part's radius from its floor) */
const ANCHOR = [0, 1.0, 0];
const C: Cluster[] = [], G: Group[] = [], meshes: Mesh[] = [];
const parts: Record<string, unknown>[] = [], figs: Record<string, unknown> = { step_mm: step * 1000, lo, parts: [] as unknown[] };

/** a mesh of the asset grid from plain arrays; pos is moved by `shift`; uv quantised over its own range */
function gridMesh(pos: Float32Array, nrm: Float32Array, uv: Float32Array, idx: Uint32Array, shift: number[]): { M: Mesh; T: Int32Array; uvo: number[] } {
  const M = new Mesh(lo, step), nv = pos.length / 3;
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (let i = 0; i < nv; i++) { u0 = Math.min(u0, uv[i * 2]!); u1 = Math.max(u1, uv[i * 2]!); v0 = Math.min(v0, uv[i * 2 + 1]!); v1 = Math.max(v1, uv[i * 2 + 1]!); }
  const ur = Math.max(u1 - u0, 1e-6), vr = Math.max(v1 - v0, 1e-6), vmap = new Int32Array(nv);
  for (let i = 0; i < nv; i++) {
    const q = [0, 1, 2].map((a) => Math.min(65535, Math.max(0, Math.round((pos[i * 3 + a]! + shift[a]! - lo[a]!) / step))));
    vmap[i] = M.vertex(M.pidOf(q[0]!, q[1]!, q[2]!), octOf([nrm[i * 3]!, nrm[i * 3 + 1]!, nrm[i * 3 + 2]!]), Math.round((uv[i * 2]! - u0) / ur * 65535), Math.round((uv[i * 2 + 1]! - v0) / vr * 65535));
  }
  const out: number[] = [], seen = new Set<string>();
  for (let t = 0; t < idx.length; t += 3) {
    const v = [vmap[idx[t]!]!, vmap[idx[t + 1]!]!, vmap[idx[t + 2]!]!], q = v.map((x) => M.vpid[x]!);
    if (q[0] === q[1] || q[1] === q[2] || q[0] === q[2]) continue;
    const r = q.indexOf(Math.min(...q)), key = [q[r], q[(r + 1) % 3], q[(r + 2) % 3]].join(','); if (seen.has(key)) continue; seen.add(key);
    out.push(...v);
  }
  return { M, T: Int32Array.from(out), uvo: [u0, v0, ur, vr] };
}

/** samples of a mesh's triangles: at least `minK` a triangle, about one per (cell / 2)^2 of area; colour and alpha from
 *  the texture (uv through uvo); positions on the grid (metres) */
function sampleMesh(M: Mesh, T: Int32Array, uvo: number[], t: { w: number; h: number; px: Uint8Array }, cell: number, minK: number, seed: number, opaque: boolean): VoxCtx {
  const S = new Samples(), R = rng(seed), triSamples = new Map<string, number[]>(), P = M.pidP, nt = T.length / 3;
  const per = (cell / 2) ** 2;
  for (let k = 0; k < nt; k++) {
    const vs = [T[k * 3]!, T[k * 3 + 1]!, T[k * 3 + 2]!], p = vs.map((v) => M.vpid[v]! * 3);
    const ux = P[p[1]!]! - P[p[0]!]!, uy = P[p[1]! + 1]! - P[p[0]! + 1]!, uz = P[p[1]! + 2]! - P[p[0]! + 2]!, vx = P[p[2]!]! - P[p[0]!]!, vy = P[p[2]! + 1]! - P[p[0]! + 1]!, vz = P[p[2]! + 2]! - P[p[0]! + 2]!;
    const area = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2, n = Math.min(256, Math.max(minK, Math.ceil(area / per))), list: number[] = [];
    for (let i = 0; i < n; i++) {
      let r1 = R(), r2 = R(); if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; } const w = [1 - r1 - r2, r1, r2];
      const pos = [0, 1, 2].map((a) => w[0]! * P[p[0]! + a]! + w[1]! * P[p[1]! + a]! + w[2]! * P[p[2]! + a]!);
      const u = vs.reduce((s, v, j) => s + w[j]! * M.vuv[v * 2]!, 0) / 65535 * uvo[2]! + uvo[0]!, vv = vs.reduce((s, v, j) => s + w[j]! * M.vuv[v * 2 + 1]!, 0) / 65535 * uvo[3]! + uvo[1]!;
      const c = sampleTex(t, u, vv); if (opaque) c[3] = 255;
      const nn = [0, 0, 0]; vs.forEach((v, j) => { const o = M.voct[v]!, ex = ((o & 255) - 128) / 127, ey = ((o >>> 8) - 128) / 127; let x = ex, y = ey; const z = 1 - Math.abs(x) - Math.abs(y), tt = Math.max(-z, 0); x += x >= 0 ? -tt : tt; y += y >= 0 ? -tt : tt; const l = Math.hypot(x, y, z) || 1; nn[0] = nn[0]! + w[j]! * x / l; nn[1] = nn[1]! + w[j]! * y / l; nn[2] = nn[2]! + w[j]! * z / l; });
      list.push(S.n); S.push(pos, area / n, c, nn);
    }
    triSamples.set(vs.join(','), list);
  }
  return { S, triSamples, cardClusters: [], cardV0: 0 };
}

/** the coarsest level of a texture (texels a side) whose mean opacity on the mesh's surface is within 5 % of the finest's */
function cutLevel(ctx: VoxCtx, M: Mesh, T: Int32Array, uvo: number[], t: { w: number; h: number; px: Uint8Array }): number {
  const R = rng(5), nt = T.length / 3, at: [number, number, number][] = [];
  for (let k = 0; k < nt; k++) {
    const vs = [T[k * 3]!, T[k * 3 + 1]!, T[k * 3 + 2]!], area = (ctx.triSamples.get(vs.join(',')) ?? []).reduce((s, i) => s + ctx.S.w[i]!, 0);
    for (let i = 0; i < 8; i++) { let a = R(), b = R(); if (a + b > 1) { a = 1 - a; b = 1 - b; } const w = [1 - a - b, a, b]; at.push([vs.reduce((s, v, j) => s + w[j]! * M.vuv[v * 2]!, 0) / 65535 * uvo[2]! + uvo[0]!, vs.reduce((s, v, j) => s + w[j]! * M.vuv[v * 2 + 1]!, 0) / 65535 * uvo[3]! + uvo[1]!, area / 8]); }
  }
  let w = t.w, h = t.h, lv = Float32Array.from({ length: w * h }, (_, i) => t.px[i * 4 + 3]! / 255), first = 0, best = w;
  for (;;) {
    let sum = 0, all = 0; for (const [u, v, a] of at) { sum += a * lv[Math.min(h - 1, Math.floor((v - Math.floor(v)) * h)) * w + Math.min(w - 1, Math.floor((u - Math.floor(u)) * w))]!; all += a; }
    const m = sum / all; if (!first) first = m; if (m < 0.95 * first) return best; best = w;
    if (w < 8 || h < 8) return best;
    const n = new Float32Array(w * h / 4), W = w / 2; for (let y = 0; y < h / 2; y++) for (let x = 0; x < W; x++) n[y * W + x] = (lv[2 * y * w + 2 * x]! + lv[2 * y * w + 2 * x + 1]! + lv[(2 * y + 1) * w + 2 * x]! + lv[(2 * y + 1) * w + 2 * x + 1]!) / 4;
    lv = n; w /= 2; h /= 2;
  }
}

const enclose = (s: Sphere[], extra: number): Sphere => { const o = sphereOfSpheres(s); return [o[0], o[1], o[2], o[3] + extra]; };
/** spatial chunks of clusters: Morton order of their sphere centres, at most `max` members and GROUP_BYTES bytes each */
function chunks(ids: number[], max: number): number[][] {
  if (!ids.length) return [];
  const cs = ids.map((i) => C[i]!.own), l3 = [0, 1, 2].map((a) => Math.min(...cs.map((s) => s[a]!))), h3 = [0, 1, 2].map((a) => Math.max(...cs.map((s) => s[a]!))), ext = Math.max(h3[0]! - l3[0]!, h3[1]! - l3[1]!, h3[2]! - l3[2]!, 1e-9);
  const order = ids.map((id) => [id, morton3(...([0, 1, 2].map((a) => Math.floor((C[id]!.own[a]! - l3[a]!) / ext * 1023)) as [number, number, number]))] as const).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
  const out: number[][] = []; let cur: number[] = [], bytes = 0;
  for (const id of order) { const b = clusterBytes(C[id]!); if (cur.length && (cur.length >= max || bytes + b > GROUP_BYTES)) { out.push(cur); cur = []; bytes = 0; } cur.push(id); bytes += b; }
  if (cur.length) out.push(cur);
  return out;
}
/** a voxel group over `mem` at edge step * 2^s (error = the edge, above every member's): its products become clusters */
function voxelLevel(M: Mesh, ctx: VoxCtx, mem: number[], s: number, part: number, level: number, flags: number, fine: number): { prods: number[]; err: number } | null {
  const all = new Set<number>(); for (const c of mem) for (const i of C[c]!.smp ?? []) all.add(i);
  if (!all.size) return null;
  const edge = step * 2 ** s, prodsV = voxelize(ctx.S, Int32Array.from(all), s, M, false, fine);
  if (!prodsV.length) return null;
  const err = Math.max(edge, ...mem.map((c) => C[c]!.ownErr * 1.0001)), gs = enclose(mem.map((c) => C[c]!.own), edge * Math.sqrt(3)), gid = G.length, prods: number[] = [];
  for (const pv of prodsV) { const cl: Cluster = { tris: new Int32Array(0), level, own: gs, ownErr: err, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, voxel: pv.vox, smp: pv.smp }; extraFlags.set(cl, flags); prods.push(C.length); C.push(cl); }
  for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
  G.push({ members: mem, products: prods, sphere: gs, err, level: level - 1, how: 'voxel', part });
  return { prods, err };
}

// ---------------------------------------------------------------- the library: each unique twig
const T0 = performance.now();
const sTwig = Math.max(0, Math.round(Math.log2(TWIG_VOXEL_M / step)));
const twigInfo: { part: number; rootErr: number; uvo: number[]; ctx: VoxCtx; M: Mesh; levels: number[]; bytes: number[]; tris: number }[] = [];
const libFirst = 3 * 4;   // asset parts: 4 per model (skeleton 3 + the twig part of the aggregate), then the library
for (const tw of meta.twigs) {
  const part = libFirst + tw.id;
  const { M, T, uvo } = gridMesh(f32(`twig${tw.id}.pos`), f32(`twig${tw.id}.nrm`), f32(`twig${tw.id}.uv`), u32(`twig${tw.id}.idx`), ANCHOR);
  meshes[part] = M;
  const ctx = sampleMesh(M, T, uvo, tex('twig'), step * 2 ** sTwig, 2, 77 + tw.id, false);
  let cur: number[] = [];
  for (const t of buildClusters(M, T)) {
    const l: number[] = []; for (let i = 0; i < t.length; i += 3) l.push(...(ctx.triSamples.get(`${t[i]},${t[i + 1]},${t[i + 2]}`) ?? []));
    cur.push(C.length); C.push({ tris: t, level: 0, own: sphereOfPoints(M.pidP, Array.from(t, (v) => M.vpid[v]!)), ownErr: 0, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part, smp: Int32Array.from(l) });
  }
  let rootErr = 0; const levels: number[] = [], bytes: number[] = [cur.reduce((s, c) => s + clusterBytes(C[c]!), 0)];
  for (let k = 0; k < TWIG_LEVELS; k++) {
    const nxt: number[] = [];
    for (const mem of chunks(cur, 8)) { const r = voxelLevel(M, ctx, mem, sTwig + k, part, k + 1, FLAG_EDGE_ERR, sTwig); if (r) { nxt.push(...r.prods); rootErr = Math.max(rootErr, r.err); } }
    levels.push(step * 2 ** (sTwig + k)); bytes.push(nxt.reduce((s, c) => s + clusterBytes(C[c]!), 0)); cur = nxt;
    if (cur.length <= 1) break;
  }
  twigInfo.push({ part, rootErr, uvo, ctx, M, levels, bytes, tris: T.length / 3 });
  parts[part] = { model: '', part: tw.id, mat: STORE_MAT['twig'], alpha: true, uvo, lib: 1, cut: cutLevel(ctx, M, T, uvo, tex('twig')) };
  (figs['parts'] as unknown[]).push({ part, twig: tw.id, triangles: T.length / 3, levels_m: levels, bytes, rootErr, roots: cur.length });
  console.log(`twig ${tw.id}: ${T.length / 3} triangles, voxel levels ${levels.map((e) => (e * 1000).toFixed(1) + ' mm').join(', ')}, bytes ${bytes.join(' / ')}, root error ${(rootErr * 1000).toFixed(1)} mm, ${cur.length} root clusters, cut ${parts[part]!['cut']}`);
}

// ---------------------------------------------------------------- skeleton and assembly of each variant
const assembly: Record<string, unknown>[] = [];
const asm: { model: string; inst: Uint8Array; cells: number; count: number; levels: { edge: number; clusters: number; bricks: number; voxels: number; bytes: number }[] }[] = [];
for (const [vi, v] of meta.variants.entries()) {
  const model = v.node, sp = STORE_PARTS[model]!, base = vi * 4;
  // skeleton parts, in the store's part order
  const byMat = new Map(v.parts.map((p) => [STORE_MAT[p.mat]!, p]));
  let twigPart = -1;
  for (let k = 0; k < 4; k++) {
    const mat = sp[k]!, part = base + k;
    if (mat === STORE_MAT['twig']) { twigPart = part; continue; }
    const p = byMat.get(mat)!; const t0 = performance.now();
    const { M, T, uvo } = gridMesh(f32(p.file + '.pos'), f32(p.file + '.nrm'), f32(p.file + '.uv'), u32(p.file + '.idx'), off[vi]!);
    meshes[part] = M;
    const ctx = sampleMesh(M, T, uvo, tex(meta.textures[p.mat]!), 0.02, 1, 1000 + part, true);
    const res = buildPart(M, T, part, C, G, ctx, false);
    parts[part] = { model, part: k, mat, alpha: false, uvo };
    (figs['parts'] as unknown[]).push({ part, model, mat: p.mat, triangles: T.length / 3, clusters: res.clusters.length, levels: res.levels, roots: res.roots.length, rootTris: res.roots.reduce((s, r) => s + C[r]!.tris.length / 3, 0), ms: Math.round(performance.now() - t0) });
    console.log(`${model} ${p.mat}: ${T.length / 3} triangles, ${res.clusters.length} clusters, ${res.levels} levels, ${res.roots.length} roots, ${Math.round(performance.now() - t0)} ms`);
  }
  parts[twigPart] = { model, part: sp.indexOf(STORE_MAT['twig']!), mat: STORE_MAT['twig'], alpha: true, uvo: twigInfo[0]!.uvo };
  // the instances: model = t + R (s x) for x in the twig's own frame (centroid at 0); on the grid x = ANCHOR + frame point,
  // so the stored position is t - R (s ANCHOR)
  const rows = f32(`${model}_inst.f32`), n = rows.length / 9;
  const I = Array.from({ length: n }, (_, i) => {
    const r = rows.subarray(i * 9, i * 9 + 9), q = [r[2]!, r[3]!, r[4]!, r[5]!], s = r[1]!, t = [r[6]! + off[vi]![0]!, r[7]! + off[vi]![1]!, r[8]! + off[vi]![2]!];
    const ra = qrot(q, ANCHOR.map((x) => x * s));
    return { twig: r[0]!, s, q, t, p: [t[0]! - ra[0]!, t[1]! - ra[1]!, t[2]! - ra[2]!], cell: -1 };
  });
  // aggregate: the first level's edge is the smallest above every instance's root error (scaled)
  const rootMax = Math.max(...I.map((x) => twigInfo[x.twig]!.rootErr * x.s));
  let sA = sTwig; while (step * 2 ** sA <= rootMax) sA++;
  // placed samples: each twig's samples reduced to its finest-but-one voxel grid (sum of alpha-weighted area, mean colour
  // and normal), placed by each instance
  const red = twigInfo.map((ti) => reduceSamples(ti.ctx.S, ti.M, step * 2 ** (sTwig + 1)));
  const S = new Samples(); const instSmp: Int32Array[] = [];
  for (const x of I) {
    const R0 = red[x.twig]!, s0 = S.n;
    for (let k = 0; k < R0.n; k++) {
      const lp = [R0.x[k]! - ANCHOR[0]!, R0.y[k]! - ANCHOR[1]!, R0.z[k]! - ANCHOR[2]!].map((c) => c * x.s), w = qrot(x.q, lp), nn = qrot(x.q, [R0.nx[k]!, R0.ny[k]!, R0.nz[k]!]);
      S.push([x.t[0]! + w[0]!, x.t[1]! + w[1]!, x.t[2]! + w[2]!], R0.w[k]! * x.s * x.s, [R0.r[k]!, R0.g[k]!, R0.b[k]!, 255], nn);
    }
    instSmp.push(Int32Array.from({ length: S.n - s0 }, (_, i) => s0 + i));
  }
  const ctxA: VoxCtx = { S, triSamples: new Map(), cardClusters: [], cardV0: 0 };
  const MA = meshes[twigPart] = new Mesh(lo, step);
  // level 1: cells of CELL_VOXELS voxels a side; a cell's group = its instances (by the twig's placed centre)
  const levelsOut: { edge: number; clusters: number; bricks: number; voxels: number; bytes: number }[] = [];
  const cellOf = (p: number[], size: number) => [0, 1, 2].map((a) => Math.floor((p[a]! - lo[a]!) / size)).join(',');
  const cells = new Map<string, number[]>(); const c1 = step * 2 ** sA * CELL_VOXELS;
  I.forEach((x, i) => { const k = cellOf(x.t, c1); let l = cells.get(k); if (!l) cells.set(k, l = []); l.push(i); });
  const cellRecs: { sphere: Sphere; err: number }[] = [];
  let cur: number[] = [], level = 10;
  const edge1 = step * 2 ** sA;
  for (const [, ids] of [...cells.entries()].sort()) {
    const smp: number[] = []; for (const i of ids) for (const k of instSmp[i]!) smp.push(k);
    const prodsV = voxelize(S, Int32Array.from(smp), sA, MA, false, sTwig + 1);
    const gs = enclose(ids.map((i) => [I[i]!.t[0]!, I[i]!.t[1]!, I[i]!.t[2]!, meta.twigs[I[i]!.twig]!.radius * I[i]!.s] as Sphere), edge1 * Math.sqrt(3));
    const err = Math.max(edge1, rootMax * 1.0001), ci = cellRecs.length; cellRecs.push({ sphere: gs, err });
    for (const i of ids) I[i]!.cell = ci;
    for (const pv of prodsV) { const cl: Cluster = { tris: new Int32Array(0), level, own: gs, ownErr: err, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part: twigPart, voxel: pv.vox, smp: pv.smp }; extraFlags.set(cl, FLAG_INST_KIDS | FLAG_EDGE_ERR | 4); cur.push(C.length); C.push(cl); }
  }
  const lvStat = (ids: number[], e: number) => { let b = 0, vx = 0, by = 0; for (const c of ids) { b += C[c]!.voxel!.nBricks; vx += (C[c]!.voxel!.bytes.length - C[c]!.voxel!.brickBytes) / 4; by += clusterBytes(C[c]!); } levelsOut.push({ edge: e, clusters: ids.length, bricks: b, voxels: vx, bytes: by }); };
  lvStat(cur, edge1);
  // the levels above: octree parents of the cells (chunked to fit a page), edge doubled each level, to one cluster
  let sL = sA, csize = c1;
  while (cur.length > 1 && sL < sA + 8) {
    sL++; csize *= 2; level++;
    const byCell = new Map<string, number[]>(); for (const c of cur) { const k = cellOf(C[c]!.own, csize); let l = byCell.get(k); if (!l) byCell.set(k, l = []); l.push(c); }
    const nxt: number[] = [];
    for (const [, ids] of [...byCell.entries()].sort()) for (const mem of chunks(ids, 64)) { const r = voxelLevel(MA, ctxA, mem, sL, twigPart, level, FLAG_EDGE_ERR, sTwig + 1); if (r) nxt.push(...r.prods); }
    if (!nxt.length) break;
    lvStat(nxt, step * 2 ** sL);
    if (nxt.length >= cur.length && csize > 64) break;
    cur = nxt;
  }
  // the instance file
  const plo = [0, 1, 2].map((a) => Math.min(...I.map((x) => x.p[a]!))), phi = [0, 1, 2].map((a) => Math.max(...I.map((x) => x.p[a]!))), psize = [0, 1, 2].map((a) => Math.max(phi[a]! - plo[a]!, 1e-6));
  const buf = new Uint8Array(16 + n * 16 + cellRecs.length * 32), dv = new DataView(buf.buffer);
  dv.setUint32(0, INST_MAGIC, true); dv.setUint32(4, n, true); dv.setUint32(8, cellRecs.length, true);
  I.forEach((x, i) => {
    const o = 16 + i * 16, q = [0, 1, 2].map((a) => Math.round((x.p[a]! - plo[a]!) / psize[a]! * 65535));
    dv.setUint32(o, (q[0]! | (q[1]! << 16)) >>> 0, true); dv.setUint32(o + 4, (q[2]! | (scaleEncode(x.s) << 16)) >>> 0, true);
    dv.setUint32(o + 8, quatEncode(x.q), true); dv.setUint32(o + 12, ((x.cell < 0 ? 0xffffff : x.cell) | ((libFirst + x.twig) << 24)) >>> 0, true);
  });
  cellRecs.forEach((c, k) => { const o = 16 + n * 16 + k * 32; c.sphere.forEach((v, j) => dv.setFloat32(o + j * 4, v, true)); dv.setFloat32(o + 16, c.err, true); });
  asm.push({ model, inst: buf, cells: cellRecs.length, count: n, levels: levelsOut });
  assembly.push({ model, part: sp.indexOf(STORE_MAT['twig']!), inst: { p: `${ID}/${model}.inst`, n: buf.length, count: n, cells: cellRecs.length, lo: plo, size: psize } });
  console.log(`${model}: ${n} instances, ${cellRecs.length} cells, aggregate from ${(edge1 * 1000).toFixed(1)} mm (instance root error max ${(rootMax * 1000).toFixed(1)} mm): ${levelsOut.map((l) => `${(l.edge * 1000).toFixed(0)} mm ${l.clusters} cl ${l.voxels} vox ${l.bytes} B`).join('; ')}`);
}

/** a sample set reduced to a voxel grid of edge e: per occupied voxel the alpha-weighted area (weight, alpha 1), the
 *  weighted centroid, mean colour and normal */
function reduceSamples(S0: Samples, M: Mesh, e: number): Samples {
  const acc = new Map<string, number[]>();
  for (let i = 0; i < S0.n; i++) {
    const wa = S0.w[i]! * S0.a[i]!; if (wa <= 0) continue;
    const k = Math.floor((S0.x[i]! - M.lo[0]!) / e) + ',' + Math.floor((S0.y[i]! - M.lo[1]!) / e) + ',' + Math.floor((S0.z[i]! - M.lo[2]!) / e);
    let a = acc.get(k); if (!a) acc.set(k, a = new Array(10).fill(0));
    const sg = (a[7]! * S0.nx[i]! + a[8]! * S0.ny[i]! + a[9]! * S0.nz[i]!) < 0 ? -1 : 1;
    const add = [wa, wa * S0.x[i]!, wa * S0.y[i]!, wa * S0.z[i]!, wa * S0.r[i]!, wa * S0.g[i]!, wa * S0.b[i]!, sg * wa * S0.nx[i]!, sg * wa * S0.ny[i]!, sg * wa * S0.nz[i]!]; for (let j = 0; j < 10; j++) a[j] = a[j]! + add[j]!;
  }
  const S = new Samples();
  for (const a of acc.values()) { const l = Math.hypot(a[7]!, a[8]!, a[9]!) || 1; S.push([a[1]! / a[0]!, a[2]! / a[0]!, a[3]! / a[0]!], a[0]!, [a[4]! / a[0]!, a[5]! / a[0]!, a[6]! / a[0]!, 255], [a[7]! / l, a[8]! / l, a[9]! / l]); }
  return S;
}

// ---------------------------------------------------------------- pages, files, index
if (existsSync(OUTD + '/' + ID)) rmSync(OUTD + '/' + ID, { recursive: true });
mkdirSync(OUTD, { recursive: true });
// the finest triangle levels whose error is under FLOOR_M are left out: the group's products become the finest there is.
// 0.5 mm is a pixel at 1080 lines from 0.47 m: a trunk's source triangles say no more to an eye farther off than that
const FLOOR_M = Number(process.env['HERO_FLOOR_MM'] ?? 0.5) / 1000;
for (const f of [0.25, 0.5, 1, 2]) { let b = 0, n = 0; C.forEach((c) => { if (!c.voxel && c.memberOf >= 0 && G[c.memberOf]!.how !== 'voxel' && G[c.memberOf]!.err <= f / 1000) { b += clusterBytes(c); n++; } }); console.log(`under ${f} mm: ${n} clusters, ${b} B`); }
{
  const drop = G.map((g) => g.how !== 'voxel' && g.err <= FLOOR_M), gone = C.map((c) => c.memberOf >= 0 && drop[c.memberOf]!);
  G.forEach((g, gi) => { if (!drop[gi]) for (const m of g.members) if (gone[m]) throw new Error('a dropped cluster in a kept group'); });
  const gAt: number[] = [], cAt: number[] = []; let gn = 0, cn = 0; drop.forEach((d) => gAt.push(d ? -1 : gn++)); gone.forEach((d) => cAt.push(d ? -1 : cn++));
  C.forEach((c) => { if (c.src >= 0 && drop[c.src]) { c.src = -1; c.ownErr = 0; } else if (c.src >= 0) c.src = gAt[c.src]!; if (c.memberOf >= 0) c.memberOf = gAt[c.memberOf]!; });
  const G2 = G.filter((_, i) => !drop[i]), C2 = C.filter((_, i) => !gone[i]);
  for (const g of G2) { g.members = g.members.map((c) => cAt[c]!); g.products = g.products.map((c) => cAt[c]!); }
  figs['floor'] = { mm: FLOOR_M * 1000, groups: G.length - G2.length, clusters: C.length - C2.length, bytes: C.reduce((s, c, i) => s + (gone[i] ? clusterBytes(c) : 0), 0) };
  C.length = 0; for (const c of C2) C.push(c); G.length = 0; for (const g of G2) G.push(g);
}
const pk = packAsset(ID, C, G, meshes, lo, step, OUTD, true);
for (const a of asm) writeFileSync(`${OUTD}/${ID}/${a.model}.inst`, a.inst);
const geo = { format: 'engine-geo/2', assets: { [ID]: { id: ID, step, lo, parts: parts.map((p) => p!), pages: pk.pagesJson, root: pk.rootPage, roots: pk.rootPages, assembly: { models: assembly } } } };
writeFileSync(`${OUTD}/geo.json`, indexText(geo as unknown as GeoIndexDoc, (p) => new Uint8Array(readFileSync(`${OUTD}/${p}`))));
// stored bytes: pages (deflated files), instance files and index as they lie, and gzip -9 / brotli 11 of each file alone
let raw = 0, gz = 0, br = 0;
const files = [...pk.pagesJson.map((p) => `${OUTD}/${(p as { p: string }).p}`), ...asm.map((a) => `${OUTD}/${ID}/${a.model}.inst`), `${OUTD}/geo.json`];
for (const f of files) { const b = readFileSync(f); raw += b.length; gz += gzipSync(b, { level: 9 }).length; br += brotliCompressSync(b, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length; }
const byKind: Record<string, number> = { skeleton: 0, library: 0, aggregate: 0 };
for (const c of C) { const b = clusterBytes(c); const k = c.part >= libFirst ? 'library' : (parts[c.part] as { alpha?: boolean }).alpha ? 'aggregate' : 'skeleton'; byKind[k] = byKind[k]! + b; }
Object.assign(figs, { pages: pk.slots, pageBytes: pk.raw, fill: pk.raw / (pk.slots * PAGE_BYTES), deps: pk.depHist, stored: { files: files.length, bytes: raw, inflated: raw + pk.raw - pk.stored, gzip9: gz, brotli11: br }, clusterBytes: byKind, clusters: C.length, groups: G.length,
  assembly: asm.map((a) => ({ model: a.model, instances: a.count, cells: a.cells, instBytes: a.inst.length, levels: a.levels.map((l) => ({ ...l, bytesPerVoxel: l.bytes / Math.max(l.voxels, 1) })) })), seconds: (performance.now() - T0) / 1000 });
writeFileSync(`${OUTD}/build.json`, JSON.stringify(figs, null, 1));
console.log(`pages ${pk.slots}, ${pk.raw} B (fill ${(pk.raw / (pk.slots * PAGE_BYTES) * 100).toFixed(1)} %), stored ${files.length} files ${raw} B, inflated ${raw + pk.raw - pk.stored} gzip ${gz} brotli ${br}; ${((performance.now() - T0) / 1000).toFixed(1)} s`);
