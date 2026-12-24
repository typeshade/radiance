// Trees built from parts, offline: one asset of a tree's variants, from the full-resolution source.
// usage: bun tools/hero/build.ts <export dir> [out dir = engine/out/store_hero] [tree = fir]
// The tree is an entry of tools/hero/trees.json (HERO_TREES: another file, as tools/b3/forest_trees.json): its materials, the models' parts, the library's levels, the thresholds.
// The export is that of export_source.py (the fir's glTF) or export_usd.py (every USD tree).
// Writes <out>/<id>/p<k>.bin (pages, format B3P1), <out>/<id>/<model>.inst (part instances, HIN1),
// <out>/geo.json (engine-geo/2, docs/scene.md "Assemblies") and <out>/build.json (figures).
// - skeleton: each variant's trunk and branches at full resolution, through the B3 builder (buildPart: clusters of at most
//   128 triangles, groups simplified by edge collapse, voxel levels over the roots)
// - library: each unique part once, in its own frame. Its triangles as clusters (level 0, error 0), then
//   - triangle levels at the errors of `triangles_mm`, for parts made of loose pieces (leaves, twig tubes: pieces.ts)
//   - `voxel_levels` voxel levels of edge e1, 2 e1, 4 e1 (error = one voxel edge: a voxel is one pixel where it is selected)
// - assembly: per variant, the table of part instances; aggregate voxel levels over the placed parts, by cells of the
//   crown, starting at the edge above every instance's root error (scaled) and halving to the tree's top
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { gzipSync, brotliCompressSync, constants as zc } from 'node:zlib';
import { Mesh, buildPart, buildClusters, packAsset, uniqueKey, extraFlags, gainCodes, clusterBytes, type Cluster, type Group, type PartOpts } from '../b3/build.ts';
import { Samples, ownCells, setMaxBricks, voxelize, type VoxCtx } from '../b3/voxel.ts';
import { sphereOfPoints, sphereOfSpheres, rng, ROOT_ERR, morton3, HEADER, PAGE_BYTES, type Sphere } from '../b3/lib.ts';
import { prisms, skeletonLevels, tubeLevels } from './skeleton.ts';
import { pieceLevels, type PieceOut } from './pieces.ts';
import { CHECK, DOME, directedCover, fitDirections, fitLevel, trueCover } from './cover.ts';
import { INST_MAGIC, FLAG_INST_KIDS, FLAG_EDGE_ERR, quatDecode, quatEncode, scaleDecode, scaleEncode, type GeoIndexDoc } from '../../src/store/contract.ts';
import { indexText } from '../../src/store/checksum.ts';

const SRC = process.argv[2] ?? 'D:/poc/forest/radiance/engine/out/hero/src';
const OUTD = process.argv[3] ?? new URL('../../out/store_hero', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const TREE = process.argv[4] ?? 'fir';
/** a tree of trees.json */
interface TreeConf {
  id: string;
  /** the store's materials of the asset (catalog material index by name), and each model's parts by material, in the store's order */
  materials: Record<string, number>; models: Record<string, string[]>;
  /** the material of the assembly's part: the aggregate and every library part that names no other */
  crown: string;
  /** a library part's frame origin on the grid (inside the box, a part's radius from its floor); without it the middle */
  anchor?: number[];
  /** library parts stored at the size of their largest instance, so that a part's error is one in the tree */
  normalise?: boolean;
  library: Record<string, { alpha: boolean; triangles_mm?: number[]; /** the coarsest levels: leaves of one to four triangles, tubes of three sides (coarse.ts) */ coarse?: boolean; /** a level may draw a leaf as a strip of textured quads (pieces.ts stripPiece) */ strips?: boolean; /** the floor of its parts that have one instance (loose pieces of a grid cell) */ loose_floor_mm?: number }>;
  /** the finest voxel of a library part (about a needle's width) and its levels; an aggregate cell holds cell_voxels a side */
  /** the aggregate starts at this edge or above: broad leaves cost less as triangles than as voxels up to it */
  aggregate_m?: number;
  voxel_m: number; voxel_levels: number; cell_voxels: number; floor_mm: number;
  /** the library's floor where it is not the skeleton's */
  library_floor_mm?: number;
  /** how the skeleton's levels are built (tools/b3/build.ts PartOpts), and its materials whose upper levels are voxels as an
   *  aggregate's are (thin branches: their triangles do not go down) */
  skeleton?: PartOpts & { voxels?: string[] };
  /** the errors of the skeleton's levels over its floor, millimetres: its tubes are then simplified whole and end as prisms
   *  (skeleton.ts), in place of the levels of tools/b3/build.ts */
  skeleton_mm?: number[];
  /** the most that a skeleton's picture may stretch at its floor: the longer scale of a triangle's uv over the shorter one */
  skeleton_stretch?: number;
  /** a voxel cell of the aggregate belongs to one group (tools/b3/voxel.ts ownCells) */
  own_cells?: boolean;
  /** the most bricks of a voxel cluster (tools/b3/voxel.ts setMaxBricks) */
  voxel_bricks?: number;
  /** broad leaves: the aggregate's coverage is fitted to the crown's true outline (cover.ts), by one factor a level (true) or
   *  by a factor for each axis of each cluster ("directions") */
  fit_cover?: boolean | 'directions';
  /** pages hold one tree's own clusters or one library part's, where the level allows it */
  shelves?: boolean;
  /** flat sRGB colours that stand for the textures a source does not have */
  standin?: Record<string, number[]>;
}
const CONF = (JSON.parse(readFileSync(process.env['HERO_TREES'] ?? new URL('./trees.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'utf8')) as Record<string, TreeConf>)[TREE]!;
if (!CONF) throw new Error(`tools/hero/trees.json has no tree ${TREE}`);
const ID = CONF.id, STORE_MAT = CONF.materials;
const TWIG_VOXEL_M = Number(process.env['HERO_TWIG_VOXEL'] ?? CONF.voxel_m);
const TWIG_LEVELS = Number(process.env['HERO_TWIG_LEVELS'] ?? CONF.voxel_levels);
const AGG_M = Number(process.env['HERO_AGGREGATE_M'] ?? CONF.aggregate_m ?? 0);
const CELL_VOXELS = CONF.cell_voxels;
/** the finest triangle levels whose error is under FLOOR_M are left out: the group's products become the finest there is.
 *  0.5 mm is a pixel at 1080 lines from 0.47 m: a trunk's source triangles say no more to an eye farther off than that */
const FLOOR_M = Number(process.env['HERO_FLOOR_MM'] ?? CONF.floor_mm) / 1000;
const LIB_FLOOR_M = process.env['HERO_FLOOR_MM'] || CONF.library_floor_mm === undefined ? FLOOR_M : CONF.library_floor_mm / 1000;
const GROUP_BYTES = PAGE_BYTES - HEADER - 2048;

interface Meta {
  variants: { mesh: string; node: string; parts: { mat: string; file: string; nv: number; nt: number; uv: string }[]; instances: number; twig_tris: number; lo: number[]; hi: number[] }[];
  twigs: { id: number; nv: number; nt: number; radius: number; mat?: string; /** the source object the part comes from */ sig?: string; scale?: number[]; loose?: 1 }[];
  textures: Record<string, string>;
}
const meta = JSON.parse(readFileSync(`${SRC}/meta.json`, 'utf8')) as Meta;
const f32 = (f: string) => new Float32Array(readFileSync(`${SRC}/${f}`).buffer.slice(0));
const u32 = (f: string) => new Uint32Array(readFileSync(`${SRC}/${f}`).buffer.slice(0));
const texCache = new Map<string, { w: number; h: number; px: Uint8Array }>();
/** a material's colour image: the export's, or one texel of its stand-in colour */
function tex(mat: string) {
  const name = mat === CONF.crown && !CONF.standin ? mat : meta.textures[mat] ?? mat;
  let t = texCache.get(name); if (t) return t;
  const flat = meta.textures[mat] ? undefined : CONF.standin?.[mat]; if (flat) { t = { w: 1, h: 1, px: Uint8Array.from([...flat, 255]) }; texCache.set(name, t); return t; }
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
const ANCHOR = CONF.anchor ?? lo.map((x) => x + 32768 * step);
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
  const gs = enclose(mem.map((c) => C[c]!.own), edge * Math.sqrt(3)), err = uniqueKey(G, gs, Math.max(edge, ...mem.map((c) => C[c]!.ownErr * 1.0001))), gid = G.length, prods: number[] = [];
  for (const pv of prodsV) { const cl: Cluster = { tris: new Int32Array(0), level, own: gs, ownErr: err, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, voxel: pv.vox, smp: pv.smp }; extraFlags.set(cl, flags); prods.push(C.length); C.push(cl); }
  for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
  G.push({ members: mem, products: prods, sphere: gs, err, level: level - 1, how: 'voxel', part });
  return { prods, err };
}

/** HERO_CACHE: a folder that keeps the clusters of the skeletons, of the library's triangle levels and of the crowns between
 *  builds of one source (they take most of the time of a tree). Empty it when tools/b3/build.ts changes. `make` adds clusters and
 *  groups at the end of C and G, `ids` names the lists of cluster ids in what it returns */
async function kept<R>(name: string, files: string[], by: unknown, part: number, make: () => R | Promise<R>, ids: (r: R) => number[][]): Promise<R> {
  const dir = process.env['HERO_CACHE'], M = meshes[part]!; if (!dir) return make();
  const h = Bun.hash(JSON.stringify([step, lo, by]) + files.map((f) => Bun.hash(readFileSync(f))).join()), at = `${dir}/${TREE}_${name}_${h.toString(16)}.v8`, c0 = C.length, g0 = G.length;
  const move = (c: Cluster[], g: Group[], r: R, dc: number, dg: number) => { for (const x of c) { if (x.memberOf >= 0) x.memberOf += dg; if (x.src >= 0) x.src += dg; } for (const l of new Set([...g.flatMap((x) => [x.members, x.products]), ...ids(r)])) l.forEach((i, k) => { l[k] = i + dc; }); };
  if (existsSync(at)) {
    const k = deserialize(readFileSync(at)) as { c: Cluster[]; g: Group[]; f: (number | undefined)[]; g8?: (readonly number[] | undefined)[]; m: object; r: R };
    move(k.c, k.g, k.r, c0, g0); k.c.forEach((x, i) => { x.part = part; C.push(x); if (k.f[i] !== undefined) extraFlags.set(x, k.f[i]!); const g8 = k.g8?.[i]; if (g8) gainCodes.set(x, g8); }); k.g.forEach((x) => { x.part = part; G.push(x); });
    Object.assign(M, k.m); return k.r;
  }
  const r = await make(), c = C.slice(c0), g = G.slice(g0); move(c, g, r, -c0, -g0);
  mkdirSync(dir, { recursive: true }); writeFileSync(at, serialize({ c, g, f: c.map((x) => extraFlags.get(x)), g8: c.map((x) => gainCodes.get(x)), m: { vq: M.vq, voct: M.voct, vuv: M.vuv, vpid: M.vpid, pidQ: M.pidQ, pidP: M.pidP }, r }));
  move(c, g, r, c0, g0); return r;
}

/** the tools whose text decides what `kept` keeps */
const code = (...names: string[]) => names.map((f) => new URL(`./${f}.ts`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

// ---------------------------------------------------------------- the library: each unique twig
const T0 = performance.now();
if (CONF.voxel_bricks) setMaxBricks(CONF.voxel_bricks);
const sTwig = Math.max(0, Math.round(Math.log2(TWIG_VOXEL_M / step)));
const twigInfo: { part: number; rootErr: number; uvo: number[]; ctx: VoxCtx; M: Mesh; levels: number[]; bytes: number[]; tris: number }[] = [];
const partBase = meta.variants.map((_, i) => meta.variants.slice(0, i).reduce((s, v) => s + CONF.models[v.node]!.length, 0));
const libFirst = partBase[partBase.length - 1]! + CONF.models[meta.variants[meta.variants.length - 1]!.node]!.length;   // each model's parts (its skeleton and the aggregate's), then the library
if (libFirst + meta.twigs.length > 256) throw new Error(`${ID}: ${libFirst + meta.twigs.length} parts, an instance names at most 256`);
/** a library part's stored size over its source's */
const norm = meta.twigs.map((t) => (CONF.normalise ? t.scale![1]! : 1));
/** the point of a library part that its place in the tree must keep, in the part's frame at its stored size: a branch grows
 *  up the y axis of its frame, so the middle of its bark's lowest hundredth is where it leaves the trunk. The leaves of a
 *  branch take the point of its bark (one source object, `sig`). A part without bark takes its middle */
const holds = meta.twigs.map((t) => {
  const b = meta.twigs.find((x) => x.sig !== undefined && x.sig === t.sig && (x.mat ?? CONF.crown) !== CONF.crown); if (!b) return [0, 0, 0];
  const P = f32(`twig${b.id}.pos`); let y0 = Infinity, y1 = -Infinity; for (let i = 1; i < P.length; i += 3) { y0 = Math.min(y0, P[i]!); y1 = Math.max(y1, P[i]!); }
  const c = [0, 0, 0]; let n = 0; for (let i = 0; i < P.length; i += 3) if (P[i + 1]! <= y0 + 0.01 * (y1 - y0)) { n++; for (let a = 0; a < 3; a++) c[a] = c[a]! + P[i + a]!; }
  return c.map((x) => x / n * norm[t.id]!);
});
for (const tw of meta.twigs) {
  const part = libFirst + tw.id, mat = tw.mat ?? CONF.crown, conf = CONF.library[mat]!, own = mat === CONF.crown ? undefined : CONF.models[meta.variants[0]!.node]!.indexOf(mat), t0 = performance.now();
  if (!conf || own === -1) throw new Error(`${TREE}: library part ${tw.id} is of ${mat}, which the library or the model does not have`);
  const { M, T, uvo } = gridMesh(f32(`twig${tw.id}.pos`).map((x) => x * norm[tw.id]!), f32(`twig${tw.id}.nrm`), f32(`twig${tw.id}.uv`), u32(`twig${tw.id}.idx`), ANCHOR);
  meshes[part] = M;
  const ctx = sampleMesh(M, T, uvo, tex(mat), step * 2 ** sTwig, 2, 77 + tw.id, false);
  let cur: number[] = [], rootErr = 0, pc: PieceOut | null = null;
  if (conf.triangles_mm) {
    const floor = tw.loose && conf.loose_floor_mm ? conf.loose_floor_mm / 1000 : LIB_FLOOR_M;
    const opt = { errs: conf.triangles_mm.map((x) => x / 1000).filter((x) => x > floor), floor, ...(conf.strips ? { opaque: (u: number, v: number) => sampleTex(tex(mat), uvo[0]! + u / 65535 * uvo[2]!, uvo[1]! + v / 65535 * uvo[3]!)[3]! >= 128 } : {}), double: conf.alpha, ...(conf.coarse && process.env['HERO_COARSE'] !== '0' ? { coarse: true } : {}), groupBytes: GROUP_BYTES };
    pc = await kept(`part${tw.id}`, [`${SRC}/twig${tw.id}.pos`, `${SRC}/twig${tw.id}.uv`, `${SRC}/twig${tw.id}.idx`, ...code('pieces', 'coarse')], [norm[tw.id], opt], part, () => pieceLevels(M, T, part, C, G, opt), (r) => r.blocks.map((b) => b.clusters));
    rootErr = pc.rootErr; cur = pc.blocks.flatMap((b) => b.clusters);
    // the samples of a whole piece go to the first cluster of its block: a voxel group takes whole blocks
    if (TWIG_LEVELS) for (const b of pc.blocks) { const l: number[] = []; for (const p of b.pieces) { const s = pc.pieces[p]!; for (let i = 0; i < s.length; i += 3) l.push(...(ctx.triSamples.get(`${s[i]},${s[i + 1]},${s[i + 2]}`) ?? [])); } b.clusters.forEach((c, i) => { C[c]!.smp = Int32Array.from(i ? [] : l); }); }
  } else for (const t of buildClusters(M, T)) {
    const l: number[] = []; for (let i = 0; i < t.length; i += 3) l.push(...(ctx.triSamples.get(`${t[i]},${t[i + 1]},${t[i + 2]}`) ?? []));
    cur.push(C.length); C.push({ tris: t, level: 0, own: sphereOfPoints(M.pidP, Array.from(t, (v) => M.vpid[v]!)), ownErr: 0, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part, smp: Int32Array.from(l) });
  }
  // the voxel levels come above the triangle levels (packAsset orders a part's groups by level)
  const triLevels = pc ? pc.levels.length - 1 : 0, levels: number[] = [], bytes: number[] = [cur.reduce((s, c) => s + clusterBytes(C[c]!), 0)];
  for (let k = 0; k < TWIG_LEVELS; k++) {
    const nxt: number[] = [];
    for (const mem of pc && k === 0 ? pc.blocks.map((b) => b.clusters) : chunks(cur, 8)) { const r = voxelLevel(M, ctx, mem, sTwig + k, part, triLevels + k + 1, FLAG_EDGE_ERR, sTwig); if (r) { nxt.push(...r.prods); rootErr = Math.max(rootErr, r.err); } }
    levels.push(step * 2 ** (sTwig + k)); bytes.push(nxt.reduce((s, c) => s + clusterBytes(C[c]!), 0)); cur = nxt;
    if (cur.length <= 1) break;
  }
  twigInfo.push({ part, rootErr, uvo, ctx, M, levels, bytes, tris: T.length / 3 });
  parts[part] = { model: '', part: tw.id, mat: STORE_MAT[mat], alpha: conf.alpha, uvo, lib: 1, ...(conf.coarse && !conf.alpha ? { sheets: 1 } : {}), ...(own === undefined ? {} : { matPart: own }), ...(tex(mat).w > 1 ? { cut: cutLevel(ctx, M, T, uvo, tex(mat)) } : {}) };
  (figs['parts'] as unknown[]).push({ part, twig: tw.id, triangles: T.length / 3, levels_m: levels, bytes, rootErr, roots: cur.length, ...(pc ? { mat, size: norm[tw.id], pieces: pc.pieces.length, triangleLevels: pc.levels } : {}) });
  if (pc) console.log(`part ${tw.id} ${mat}: ${T.length / 3} triangles, ${pc.pieces.length} pieces, levels ${pc.levels.map((l) => `${l.mm} mm ${l.triangles} tris ${l.bytes} B`).join(', ')}, ${Math.round(performance.now() - t0)} ms`);
  if (!pc) console.log(`twig ${tw.id}: ${T.length / 3} triangles, voxel levels ${levels.map((e) => (e * 1000).toFixed(1) + ' mm').join(', ')}, bytes ${bytes.join(' / ')}, root error ${(rootErr * 1000).toFixed(1)} mm, ${cur.length} root clusters, cut ${parts[part]!['cut']}`);
}

// ---------------------------------------------------------------- skeleton and assembly of each variant
const assembly: Record<string, unknown>[] = [];
const asm: { model: string; inst: Uint8Array; cells: number; count: number; levels: { edge: number; clusters: number; bricks: number; voxels: number; bytes: number }[] }[] = [];
for (const [vi, v] of meta.variants.entries()) {
  const model = v.node, sp = CONF.models[model]!.map((m) => STORE_MAT[m]!), base = partBase[vi]!, crown = STORE_MAT[CONF.crown]!;
  // skeleton parts, in the store's part order
  const byMat = new Map(v.parts.map((p) => [STORE_MAT[p.mat]!, p]));
  let twigPart = -1;
  for (let k = 0; k < sp.length; k++) {
    const mat = sp[k]!, part = base + k;
    if (mat === crown) { twigPart = part; continue; }
    const p = byMat.get(mat); const t0 = performance.now();
    if (!p) { parts[part] = { model, part: k, mat, alpha: false, uvo: [0, 0, 1, 1] }; meshes[part] = new Mesh(lo, step); continue; }   // the material is the library's alone
    const { M, T, uvo } = gridMesh(f32(p.file + '.pos'), f32(p.file + '.nrm'), f32(p.file + '.uv'), u32(p.file + '.idx'), off[vi]!);
    meshes[part] = M;
    const srcOf = [`${SRC}/${p.file}.pos`, `${SRC}/${p.file}.idx`], errs = CONF.skeleton_mm && [FLOOR_M, ...CONF.skeleton_mm.map((x) => x / 1000).filter((x) => x > FLOOR_M)];
    const res = errs ? await kept(`${model}_${p.mat}`, [...srcOf, ...code('skeleton', 'pieces', 'coarse')], [off, errs, ...(CONF.skeleton_stretch ? [CONF.skeleton_stretch] : [])], part, async () => {
      const tubes = await tubeLevels(M, T, errs, Number(process.env['HERO_JOBS'] ?? 6), CONF.skeleton_stretch ? { size: [uvo[2]!, uvo[3]!], most: CONF.skeleton_stretch } : undefined); for (const l of tubes.levels) prisms(M, l, errs);
      const r = skeletonLevels(M, tubes, errs, part, C, G, GROUP_BYTES); console.log(`${model} ${p.mat}: ${tubes.pieces.length} tubes, levels ${r.levels.map((l) => `${l.mm} mm ${l.triangles} tris ${l.clusters} cl`).join(', ')}`);
      return { clusters: r.clusters, levels: r.levels.length, roots: r.roots };
    }, (r) => [r.roots]) : await kept(`${model}_${p.mat}`, srcOf, [off, CONF.skeleton ?? 0], part, () => { const ctx = sampleMesh(M, T, uvo, tex(p.mat), 0.02, 1, 1000 + part, true), r = buildPart(M, T, part, C, G, ctx, !!CONF.skeleton?.voxels?.includes(p.mat), CONF.skeleton); return { clusters: r.clusters.length, levels: r.levels, roots: r.roots }; }, (r) => [r.roots]);
    parts[part] = { model, part: k, mat, alpha: false, uvo };
    (figs['parts'] as unknown[]).push({ part, model, mat: p.mat, triangles: T.length / 3, clusters: res.clusters, levels: res.levels, roots: res.roots.length, rootTris: res.roots.reduce((s, r) => s + C[r]!.tris.length / 3, 0), ms: Math.round(performance.now() - t0) });
    console.log(`${model} ${p.mat}: ${T.length / 3} triangles, ${res.clusters} clusters, ${res.levels} levels, ${res.roots.length} roots, ${Math.round(performance.now() - t0)} ms`);
  }
  parts[twigPart] = { model, part: sp.indexOf(crown), mat: crown, alpha: CONF.library[CONF.crown]!.alpha, uvo: twigInfo[0]!.uvo };
  // the instances: model = t + R (s x) for x in the twig's own frame (centroid at 0); on the grid x = ANCHOR + frame point.
  // The table keeps R in 10 bits a component and s in 16. A turn that is 2 mrad off, about a grid whose corner is 16 m away,
  // puts a branch 30 mm off. So the stored position takes the stored R and s, and puts the part's holding point c right:
  // t + R (s c) = p + R' (s' (ANCHOR + c)). The rest of the part is off by what the turn alone gives, 5 mm at 2 m from it
  const rows = f32(`${model}_inst.f32`), n = rows.length / 9;
  const I = Array.from({ length: n }, (_, i) => {
    const r = rows.subarray(i * 9, i * 9 + 9), q = [r[2]!, r[3]!, r[4]!, r[5]!], s = r[1]! / norm[r[0]!]!, t = [r[6]! + off[vi]![0]!, r[7]! + off[vi]![1]!, r[8]! + off[vi]![2]!];
    const c = holds[r[0]!]!, qs = quatDecode(quatEncode(q)), ss = scaleDecode(scaleEncode(s)), at = qrot(q, c.map((x) => x * s)), ra = qrot(qs, ANCHOR.map((x, a) => (x + c[a]!) * ss));
    return { twig: r[0]!, s, q, t, p: [t[0]! + at[0]! - ra[0]!, t[1]! + at[1]! - ra[1]!, t[2]! + at[2]! - ra[2]!], cell: -1 };
  });
  // the crown: what the voxel levels, the cells and the fit leave (kept like the triangle levels: it takes minutes and gigabytes)
  interface LevelStat { edge: number; clusters: number; bricks: number; voxels: number; bytes: number }
  meshes[twigPart] = new Mesh(lo, step);
  const crownOf = () => {
  // aggregate: the first level's edge is the smallest above every instance's root error (scaled)
  const rootMax = Math.max(...I.map((x) => twigInfo[x.twig]!.rootErr * x.s));
  let sA = Math.max(sTwig, AGG_M ? Math.round(Math.log2(AGG_M / step)) : 0); while (step * 2 ** sA <= rootMax) sA++;
  Bun.gc(true);   // the samples of the model before take gigabytes
  // placed samples: each twig's samples reduced to its finest-but-one voxel grid (sum of alpha-weighted area, mean colour
  // and normal), placed by each instance
  // (without voxel levels in the library: to its finest, one under the aggregate's)
  const sFine = TWIG_LEVELS ? sTwig + 1 : sTwig;
  const red = twigInfo.map((ti) => reduceSamples(ti.ctx.S, ti.M, step * 2 ** sFine));
  const S = new Samples(I.reduce((n, x) => n + red[x.twig]!.n, 0)), instSmp: Int32Array[] = [];
  for (const x of I) {
    const R0 = red[x.twig]!, s0 = S.n;
    for (let k = 0; k < R0.n; k++) {
      const lp = [R0.x[k]! - ANCHOR[0]!, R0.y[k]! - ANCHOR[1]!, R0.z[k]! - ANCHOR[2]!].map((c) => c * x.s), w = qrot(x.q, lp), nn = qrot(x.q, [R0.nx[k]!, R0.ny[k]!, R0.nz[k]!]);
      S.push([x.t[0]! + w[0]!, x.t[1]! + w[1]!, x.t[2]! + w[2]!], R0.w[k]! * x.s * x.s, [R0.r[k]!, R0.g[k]!, R0.b[k]!, 255], nn);
    }
    instSmp.push(Int32Array.from({ length: S.n - s0 }, (_, i) => s0 + i));
  }
  const ctxA: VoxCtx = { S, triSamples: new Map(), cardClusters: [], cardV0: 0 };
  const MA = meshes[twigPart]!;
  // level 1: cells of CELL_VOXELS voxels a side; a cell's group = its instances (by the twig's placed centre)
  const levelsOut: LevelStat[] = [], seenAt = C.length; let cover: unknown;
  const cellOf = (p: number[], size: number) => [0, 1, 2].map((a) => Math.floor((p[a]! - lo[a]!) / size)).join(',');
  const cells = new Map<string, number[]>(); const c1 = step * 2 ** sA * CELL_VOXELS;
  I.forEach((x, i) => { const k = cellOf(x.t, c1); let l = cells.get(k); if (!l) cells.set(k, l = []); l.push(i); });
  const cellRecs: { sphere: Sphere; err: number }[] = [];
  let cur: number[] = [], level = 10; const byLevel: number[][] = [];
  const edge1 = step * 2 ** sA;
  const byKey = [...cells.entries()].sort(); let lists: ArrayLike<number>[] = byKey.map(([, ids]) => { const smp = new Int32Array(ids.reduce((n, i) => n + instSmp[i]!.length, 0)); let n = 0; for (const i of ids) { smp.set(instSmp[i]!, n); n += instSmp[i]!.length; } return smp; });
  if (CONF.own_cells) lists = ownCells(S, lists, sA, MA);
  for (const [at, [, ids]] of byKey.entries()) {
    const prodsV = voxelize(S, Int32Array.from(lists[at]!), sA, MA, false, sFine);
    const gs = enclose(ids.map((i) => [I[i]!.t[0]!, I[i]!.t[1]!, I[i]!.t[2]!, meta.twigs[I[i]!.twig]!.radius * norm[I[i]!.twig]! * I[i]!.s] as Sphere), edge1 * Math.sqrt(3));
    const err = Math.max(edge1, rootMax * 1.0001), ci = cellRecs.length; cellRecs.push({ sphere: gs, err });
    for (const i of ids) I[i]!.cell = ci;
    for (const pv of prodsV) { const cl: Cluster = { tris: new Int32Array(0), level, own: gs, ownErr: err, par: null, parErr: ROOT_ERR, memberOf: -1, src: -1, part: twigPart, voxel: pv.vox, smp: pv.smp }; extraFlags.set(cl, FLAG_INST_KIDS | FLAG_EDGE_ERR | 4); cur.push(C.length); C.push(cl); }
  }
  const lvStat = (ids: number[], e: number) => { byLevel.push(ids); let b = 0, vx = 0, by = 0; for (const c of ids) { b += C[c]!.voxel!.nBricks; vx += (C[c]!.voxel!.bytes.length - C[c]!.voxel!.brickBytes) / 4; by += clusterBytes(C[c]!); } levelsOut.push({ edge: e, clusters: ids.length, bricks: b, voxels: vx, bytes: by }); };
  lvStat(cur, edge1);
  // the levels above: octree parents of the cells (chunked to fit a page), edge doubled each level, to one cluster
  let sL = sA, csize = c1;
  while (cur.length > 1 && sL < sA + 8) {
    sL++; csize *= 2; level++;
    const byCell = new Map<string, number[]>(); for (const c of cur) { const k = cellOf(C[c]!.own, csize); let l = byCell.get(k); if (!l) byCell.set(k, l = []); l.push(c); }
    const nxt: number[] = [], groups = [...byCell.entries()].sort().flatMap(([, ids]) => [...chunks(ids, 64)]);
    if (CONF.own_cells) ownCells(S, groups.map((mem) => mem.flatMap((c) => Array.from(C[c]!.smp ?? []))), sL, MA).forEach((l, g) => groups[g]!.forEach((c, j) => { C[c]!.smp = Int32Array.from(j ? [] : l); }));
    for (const mem of groups) { const r = voxelLevel(MA, ctxA, mem, sL, twigPart, level, FLAG_EDGE_ERR, sFine); if (r) nxt.push(...r.prods); }
    if (!nxt.length) break;
    lvStat(nxt, step * 2 ** sL);
    if (nxt.length >= cur.length && csize > 64) break;
    cur = nxt;
  }
  if (CONF.fit_cover) {
    // the placed parts' triangles at an error of FIT_M (a pixel of the finest level is many times larger)
    const FIT_M = 0.004, own = twigInfo.map((ti) => C.flatMap((c) => (c.part === ti.part && !c.voxel && c.ownErr <= FIT_M && c.parErr > FIT_M ? Array.from(c.tris, (v) => ti.M.vpid[v]!) : [])));
    const tri = new Float32Array(I.reduce((n, x) => n + own[x.twig]!.length * 3, 0)); let at = 0;
    for (const x of I) { const P = twigInfo[x.twig]!.M.pidP; for (const q of own[x.twig]!) { const w = qrot(x.q, [0, 1, 2].map((a) => (P[q * 3 + a]! - ANCHOR[a]!) * x.s)); for (let a = 0; a < 3; a++) tri[at++] = x.t[a]! + w[a]!; } }
    if (CONF.fit_cover === 'directions') {
      const truth = trueCover(tri, 0.01, DOME), fits = byLevel.map((ids) => {
        const axes = ids.map((c) => { const w = [0, 0, 0]; let sum = 0; for (const i of C[c]!.smp ?? []) { const a = S.w[i]! * S.a[i]!; sum += a; w[0] = w[0]! + a * Math.abs(S.nx[i]!); w[1] = w[1]! + a * Math.abs(S.ny[i]!); w[2] = w[2]! + a * Math.abs(S.nz[i]!); } return w.map((x) => (sum > 0 ? Math.max(0.05, 2 * x / sum) : 1)); });
        const f = fitDirections(ids.map((c) => C[c]!.voxel!), axes, lo, step, truth); ids.forEach((c, i) => gainCodes.set(C[c]!, f.codes[i]!)); return f;
      });
      // the same at directions that the fit did not see
      const seen = trueCover(tri, 0.01, CHECK), check = byLevel.map((ids, i) => directedCover(ids.map((c) => C[c]!.voxel!), fits[i]!.codes, lo, step, CHECK).map((x, k) => x / seen[k]!));
      const at = (y: number[]) => [0, 1, 2, 3].map((e) => (y.slice(e * 3, e * 3 + 3).reduce((a, b) => a + b, 0) / 3).toFixed(3)).join(' ');
      cover = { trueArea_m2: truth, levels: fits.map((f, i) => ({ edge: levelsOut[i]!.edge, gain: f.gain, before: f.before, by: f.by, check: check[i]! })) };
      console.log(`${model}: cover of the voxel levels over the true one at 0, 20, 40 and 60 degrees, before the fit and after, and between them at 8, 30, 50 and 75 degrees:\n${fits.map((f, i) => `  ${(levelsOut[i]!.edge * 1000).toFixed(0)} mm ${at(f.before)} -> ${at(f.by)} (${Math.min(...f.by).toFixed(3)} to ${Math.max(...f.by).toFixed(3)}, factors ${f.gain.map((x) => x.toFixed(2)).join(' ')}), ${at(check[i]!)}`).join('\n')}`);
    } else {
    const truth = trueCover(tri, 0.01);
    const fits = byLevel.map((ids) => fitLevel(ids.map((c) => C[c]!.voxel!), lo, step, truth));
    cover = { trueArea_m2: truth, levels: fits.map((f, i) => ({ edge: levelsOut[i]!.edge, ...f })) };
    console.log(`${model}: cover of the voxel levels over the true one, before the fit and after: ${fits.map((f, i) => `${(levelsOut[i]!.edge * 1000).toFixed(0)} mm ${f.before.toFixed(3)} -> ${f.after.toFixed(3)} (factor ${f.gain.toFixed(2)}, by direction ${Math.min(...f.by).toFixed(3)} to ${Math.max(...f.by).toFixed(3)})`).join('; ')}`);
    }
  }
  for (let c = seenAt; c < C.length; c++) delete C[c]!.smp;
  return { cells: cellRecs, cellOf: I.map((x) => x.cell), levels: levelsOut, rootMax, edge1, cover };
  };
  const made = await kept(`${model}_crown`, [`${SRC}/${model}_inst.f32`, ...meta.twigs.flatMap((t) => ['pos', 'uv', 'idx'].map((e) => `${SRC}/twig${t.id}.${e}`)), ...code('build', 'cover', 'pieces', 'coarse', '../b3/voxel')], [vi, CONF, AGG_M, TWIG_LEVELS, TWIG_VOXEL_M, process.env['HERO_COARSE'] ?? ''], twigPart, crownOf, () => []);
  const cellRecs = made.cells, levelsOut = made.levels, { rootMax, edge1 } = made; I.forEach((x, i) => { x.cell = made.cellOf[i]!; }); if (made.cover) ((figs['cover'] ??= {}) as Record<string, unknown>)[model] = made.cover;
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
  assembly.push({ model, part: sp.indexOf(crown), inst: { p: `${ID}/${model}.inst`, n: buf.length, count: n, cells: cellRecs.length, lo: plo, size: psize } });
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
for (const f of [0.25, 0.5, 1, 2]) { let b = 0, n = 0; C.forEach((c) => { if (!c.voxel && c.memberOf >= 0 && G[c.memberOf]!.how !== 'voxel' && G[c.memberOf]!.err <= f / 1000) { b += clusterBytes(c); n++; } }); console.log(`under ${f} mm: ${n} clusters, ${b} B`); }
{
  const drop = G.map((g) => g.how !== 'voxel' && g.err <= (g.part >= libFirst ? LIB_FLOOR_M : FLOOR_M)), gone = C.map((c) => c.memberOf >= 0 && drop[c.memberOf]!);
  G.forEach((g, gi) => { if (!drop[gi]) for (const m of g.members) if (gone[m]) throw new Error('a dropped cluster in a kept group'); });
  const gAt: number[] = [], cAt: number[] = []; let gn = 0, cn = 0; drop.forEach((d) => gAt.push(d ? -1 : gn++)); gone.forEach((d) => cAt.push(d ? -1 : cn++));
  C.forEach((c) => { if (c.src >= 0 && drop[c.src]) { c.src = -1; c.ownErr = 0; } else if (c.src >= 0) c.src = gAt[c.src]!; if (c.memberOf >= 0) c.memberOf = gAt[c.memberOf]!; });
  const G2 = G.filter((_, i) => !drop[i]), C2 = C.filter((_, i) => !gone[i]);
  for (const g of G2) { g.members = g.members.map((c) => cAt[c]!); g.products = g.products.map((c) => cAt[c]!); }
  figs['floor'] = { mm: FLOOR_M * 1000, groups: G.length - G2.length, clusters: C.length - C2.length, bytes: C.reduce((s, c, i) => s + (gone[i] ? clusterBytes(c) : 0), 0) };
  C.length = 0; for (const c of C2) C.push(c); G.length = 0; for (const g of G2) G.push(g);
}
// a shelf for each tree, and one for each library part (a library part serves several trees, so no tree owns it)
const shelfOf = (part: number) => part >= libFirst ? part : meta.variants.findIndex((v) => v.node === (parts[part] as { model: string }).model);
const pk = packAsset(ID, C, G, meshes, lo, step, OUTD, true, CONF.shelves ? shelfOf : undefined);
for (const a of asm) writeFileSync(`${OUTD}/${ID}/${a.model}.inst`, a.inst);
const geo = { format: 'engine-geo/2', assets: { [ID]: { id: ID, step, lo, parts: parts.map((p) => p!), pages: pk.pagesJson, root: pk.rootPage, roots: pk.rootPages, assembly: { models: assembly } } } };
writeFileSync(`${OUTD}/geo.json`, indexText(geo as unknown as GeoIndexDoc, (p) => new Uint8Array(readFileSync(`${OUTD}/${p}`))));
// stored bytes: pages (deflated files), instance files and index as they lie, and gzip -9 / brotli 11 of each file alone
let raw = 0, gz = 0, br = 0;
const files = [...pk.pagesJson.map((p) => `${OUTD}/${(p as { p: string }).p}`), ...asm.map((a) => `${OUTD}/${ID}/${a.model}.inst`), `${OUTD}/geo.json`];
for (const f of files) { const b = readFileSync(f); raw += b.length; gz += gzipSync(b, { level: 9 }).length; br += brotliCompressSync(b, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length; }
const byKind: Record<string, number> = { skeleton: 0, library: 0, aggregate: 0 };
for (const c of C) { const b = clusterBytes(c); const k = c.part >= libFirst ? 'library' : (parts[c.part] as { alpha?: boolean }).alpha ? 'aggregate' : 'skeleton'; byKind[k] = byKind[k]! + b; }
// each model's own cluster bytes (its skeleton and its aggregate); the library is every model's
const byModel = Object.fromEntries(meta.variants.map((v) => [v.node, { skeleton: 0, aggregate: 0 }]));
for (const c of C) if (c.part < libFirst) { const p = parts[c.part] as { model: string; mat: number }; byModel[p.model]![p.mat === STORE_MAT[CONF.crown] ? 'aggregate' : 'skeleton'] += clusterBytes(c); }
Object.assign(figs, { byModel, pages: pk.slots, pageBytes: pk.raw, fill: pk.raw / (pk.slots * PAGE_BYTES), deps: pk.depHist, stored: { files: files.length, bytes: raw, inflated: raw + pk.raw - pk.stored, gzip9: gz, brotli11: br }, clusterBytes: byKind, clusters: C.length, groups: G.length,
  assembly: asm.map((a) => ({ model: a.model, instances: a.count, cells: a.cells, instBytes: a.inst.length, levels: a.levels.map((l) => ({ ...l, bytesPerVoxel: l.bytes / Math.max(l.voxels, 1) })) })), seconds: (performance.now() - T0) / 1000 });
writeFileSync(`${OUTD}/build.json`, JSON.stringify(figs, null, 1));
console.log(`pages ${pk.slots}, ${pk.raw} B (fill ${(pk.raw / (pk.slots * PAGE_BYTES) * 100).toFixed(1)} %), stored ${files.length} files ${raw} B, inflated ${raw + pk.raw - pk.stored} gzip ${gz} brotli ${br}; ${((performance.now() - T0) / 1000).toFixed(1)} s`);
