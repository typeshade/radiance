// A scene document from a layout of pieces (docs/convert.md "Make a scene from a layout"): every piece of the layout stands at a
// place, a full rotation and a uniform scale, which a scene's instances (x, z and a turn) cannot say. So each piece becomes an
// assembly of the scene (docs/scene.md "Assemblies"): its parts are library parts, its places are the part instances, and one
// instance of the assembly stands in the scene. The sand map becomes the terrain. The layout's plain walls that keep the
// light out become one more piece.
// usage (from engine/): bun tools/cave_scene.ts <layout.json> <store dir> <scene dir inside the store> [--scans=<pattern>] [--slots=<n>] [--tiles=<index>,<n>] [--like=<scene.json>] [--mark]
//   --like: the scene document whose look the new one keeps (default: the one that it replaces). See `kept`. A field that an option names is new
//   --scans: the pieces that take an error of two pixels in place of one (a pattern of ids, default ^khs_)     --slots: the 64 KiB page slots the scene asks for (default 1536)
//   --tiles: the index of the pieces' texture tiles, relative to the scene (docs/scene.md "Texture tiles"), and the slots of their pool (default 256). `rock_tiles.py tint` makes the tint of pieces that have none
//   <store dir>: from tools/rock_store.ts     --mark: the plain walls are red, so a picture shows where they can be seen
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { indexText } from '../src/store/checksum.ts';
import { GEO_FORMAT, INST_MAGIC, PAGE_MAGIC, STORE_FORMAT, checkScene, geoAssetList, quatDecode, quatEncode, scaleDecode, scaleEncode, sliceOf, toInternal, type GeoAssetRec, type GeoIndexDoc, type GeoPageRec, type SceneDoc, type Vec3 } from '../src/store/contract.ts';
import { encodeHeight, groundAt } from '../src/store/plants.ts';
import type { AssetRec, Catalog } from '../src/store/types.ts';
import { concat, modelOf, plain } from './rock_store.ts';

export interface Layout {
  readonly instances: readonly { readonly piece: string; readonly p: readonly number[]; readonly q: readonly number[]; readonly s: number }[];
  /** `light_version_of`: a copy of fewer triangles for a renderer without levels. The scene takes the piece itself */
  readonly pieces?: Readonly<Record<string, { readonly light_version_of?: string }>>;
  readonly cameras: Readonly<Record<string, { readonly position: Vec3; readonly direction: Vec3; readonly fov_x_deg: number }>>;
  readonly sun: { readonly direction: Vec3 };
  readonly sand: { readonly map: string; readonly size: readonly [number, number]; readonly step: number; readonly origin: readonly [number, number]; readonly min_y: number; readonly max_y: number };
  readonly blockers: readonly { readonly name: string; readonly vertices: readonly Vec3[]; readonly triangles: readonly (readonly [number, number, number])[] }[];
}
type V3 = [number, number, number];
/** the colours (sRGB) of the ground without a picture, pale sand, and of the walls that keep the light out: 0.42 and 0.36 of the light */
export const SAND: V3 = [174, 172, 168], ROCK: V3 = [167, 159, 153];

/** the height of the view (radians) of a camera that a layout gives by its width, in a 16:9 picture */
export const heightOf = (degrees: number): number => 2 * Math.atan(Math.tan(degrees * Math.PI / 360) * 9 / 16);

/** v turned by the quaternion q (x, y, z, w) */
export function turned(q: readonly number[], v: readonly number[]): V3 {
  const [x, y, z, w] = q as [number, number, number, number], [a, b, c] = v as V3, tx = 2 * (y * c - z * b), ty = 2 * (z * a - x * c), tz = 2 * (x * b - y * a);
  return [a + w * tx + y * tz - z * ty, b + w * ty + z * tx - x * tz, c + w * tz + x * ty - y * tx];
}
/** How much larger than the scene an assembly is built, and drawn smaller again: a part instance holds a scale over 1/16 and
 *  under 16, and a layout has stones at 1/38 of their size. */
export function unitOf(scales: readonly number[]): number {
  const a = Math.min(...scales), b = Math.max(...scales); let u = 1; while (a * u < 0.07) u *= 2; while (b * u > 15) u /= 2;
  if (!(a * u > 1 / 16)) throw new Error(`the places of a piece have scales of ${a} to ${b}, over a range of 255`); return u;
}
/** The part-instance table of a piece's places, `parts` library parts each. A stored rotation is rounded, so the position is
 *  the one that leaves the piece's middle `mid` where it was. Positions and scales are `unit` times the scene's (unitOf). `far`: the largest move of a corner of the box lo, hi (m). */
export function placeTable(places: Layout['instances'], parts: number, lo: readonly number[], hi: readonly number[], unit = 1): { bytes: Uint8Array; count: number; lo: V3; size: V3; far: number } {
  const mid = lo.map((v, k) => (v + hi[k]!) / 2), corners = Array.from({ length: 8 }, (_, i) => lo.map((v, k) => ((i >> k) & 1 ? hi[k]! : v)));
  const l = places.map((x0) => {
    const x = { ...x0, p: x0.p.map((v) => v * unit), s: x0.s * unit };
    const n = Math.hypot(...x.q), q = x.q.map((v) => v / n), r = quatEncode(q), c = scaleEncode(x.s), s = scaleDecode(c), a = turned(q, mid), b = turned(quatDecode(r), mid);
    return { x, q, r, c, s, p: [0, 1, 2].map((k) => x.p[k]! + a[k]! * x.s - b[k]! * s) as V3 };
  });
  const at = [0, 1, 2].map((k) => Math.min(...l.map((x) => x.p[k]!))) as V3, size = [0, 1, 2].map((k) => Math.max(...l.map((x) => x.p[k]!)) - at[k]!) as V3;
  const bytes = new Uint8Array(16 + l.length * parts * 16), dv = new DataView(bytes.buffer); let o = 16, far = 0;
  dv.setUint32(0, INST_MAGIC, true); dv.setUint32(4, l.length * parts, true);
  for (const e of l) {
    const w = [0, 1, 2].map((k) => (size[k]! > 0 ? Math.round((e.p[k]! - at[k]!) / size[k]! * 65535) : 0));
    for (let part = 0; part < parts; part++, o += 16) [w[0]! | (w[1]! << 16), w[2]! | (e.c << 16), e.r, 0xffffff | (part << 24)].forEach((v, k) => dv.setUint32(o + k * 4, v >>> 0, true));
    for (const c of corners) { const a = turned(e.q, c), b = turned(quatDecode(e.r), c); far = Math.max(far, Math.hypot(...[0, 1, 2].map((k) => e.x.p[k]! + e.x.s * a[k]! - (at[k]! + w[k]! / 65535 * size[k]! + e.s * b[k]!))) / unit); }
  }
  return { bytes, count: l.length * parts, lo: at, size, far };
}
/** Plain triangles as one page of clusters without coarser levels (each triangle has its own corners and its own normal). */
export function plainPage(tris: readonly (readonly [Vec3, Vec3, Vec3])[]): { bytes: Uint8Array; clusters: number; lo: V3; hi: V3; step: number } {
  const all = tris.flat(), lo = [0, 1, 2].map((k) => Math.min(...all.map((v) => v[k]!))) as V3, hi = [0, 1, 2].map((k) => Math.max(...all.map((v) => v[k]!))) as V3, step = Math.max(...hi.map((v, k) => v - lo[k]!)) / 65535;
  const EACH = 42, n = Math.ceil(tris.length / EACH); if (n > 128) throw new Error(`${tris.length} plain triangles, one page holds ${128 * EACH}`);
  const head = 16 + n * 64, bytes = new Uint8Array(head + tris.length * 36 + n * 128), dv = new DataView(bytes.buffer); let at = head;
  dv.setUint32(0, PAGE_MAGIC, true); dv.setUint32(4, n, true);
  for (let c = 0; c < n; c++) {
    const l = tris.slice(c * EACH, (c + 1) * EACH), pts = l.flat(), a = [0, 1, 2].map((k) => Math.min(...pts.map((v) => v[k]!))), b = [0, 1, 2].map((k) => Math.max(...pts.map((v) => v[k]!)));
    const ball = [...a.map((v, k) => (v + b[k]!) / 2), Math.hypot(...a.map((v, k) => b[k]! - v)) / 2], r = 16 + c * 64, v0 = at, t0 = v0 + pts.length * 12;
    [...ball, 0, ...ball, 3.4e38].forEach((v, k) => dv.setFloat32(r + k * 4, v, true));
    [0xffffffff, v0, t0, pts.length | (l.length << 8)].forEach((v, k) => dv.setUint32(r + 40 + k * 4, v, true));
    l.forEach((t, i) => {
      const e = [1, 2].map((j) => [0, 1, 2].map((k) => t[j]![k]! - t[0][k]!)) as [V3, V3], m = [e[0][1] * e[1][2] - e[0][2] * e[1][1], e[0][2] * e[1][0] - e[0][0] * e[1][2], e[0][0] * e[1][1] - e[0][1] * e[1][0]] as V3, s = m.reduce((x, v) => x + Math.abs(v), 0) || 1;
      let x = m[0] / s, y = m[1] / s; if (m[2] < 0) [x, y] = [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
      const oct = Math.round(x * 127) + 128 | (Math.round(y * 127) + 128) << 8;
      t.forEach((v, j) => { const g = v.map((p, k) => Math.round((p - lo[k]!) / step)), o = v0 + (i * 3 + j) * 12; dv.setUint32(o, (g[0]! | (g[1]! << 16)) >>> 0, true); dv.setUint32(o + 4, (g[2]! | (oct << 16)) >>> 0, true); bytes[t0 + i * 3 + j] = i * 3 + j; });
    });
    at = (t0 + l.length * 3 + 3) & ~3;
  }
  dv.setUint32(12, at, true);
  return { bytes: bytes.slice(0, at), clusters: n, lo, hi, step };
}
/** The sand map as a square terrain round the origin with the map's step. Past the map's edge the edge goes on. */
export function terrainOf(s: Layout['sand'], h: Uint16Array): { n: number; size: number; h: Uint16Array } {
  const [w, d] = s.size, ends = [s.origin[0], s.origin[0] + (w - 1) * s.step, s.origin[1], s.origin[1] + (d - 1) * s.step], half = Math.ceil(Math.max(...ends.map(Math.abs)) / s.step - 1e-6), n = 2 * half + 1, o = new Uint16Array(n * n);
  if (h.length !== w * d) throw new Error(`the sand map holds ${h.length} heights, the layout names ${w} x ${d}`);
  const cl = (v: number, m: number) => Math.min(Math.max(v, 0), m), at = (i: number, j: number) => h[cl(j, d - 1) * w + cl(i, w - 1)]!;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = cl(((i - half) * s.step - s.origin[0]) / s.step, w - 1), z = cl(((j - half) * s.step - s.origin[1]) / s.step, d - 1), a = Math.floor(x + 1e-4), b = Math.floor(z + 1e-4), u = Math.max(x - a, 0), v = Math.max(z - b, 0);
    o[j * n + i] = Math.round((at(a, b) * (1 - u) + at(a + 1, b) * u) * (1 - v) + (at(a, b + 1) * (1 - u) + at(a + 1, b + 1) * u) * v);
  }
  return { n, size: (n - 1) * s.step, h: o };
}

type Open = { [K in keyof SceneDoc]?: unknown } & Readonly<Record<string, unknown>>;
/** A new scene document with the look of an old one. The layout gives the terrain, the pieces, their places, the direction of the sun and the
 *  views; a view that the old document has too keeps its field of view. Whatever else the old document holds stays: the page slots and the error (`geometry`), the texture tiles with their tint and
 *  detail, the sky, the sun's colour, the exposure and each field that this tool does not know. `asked`: what an option names, which wins.
 *  `bare`: the pieces of the scene that the old tint does not name. */
export function kept(fresh: SceneDoc, old: SceneDoc | null, asked: { readonly slots?: number; readonly textures?: { readonly index: string; readonly slots: number }; /** from the new document's folder to the old one's */ readonly up?: string } = {}): { doc: SceneDoc; bare: string[] } {
  const ids = new Set(fresh.meshes.map((m) => m.id.split('/')[0]!)), only = <T>(l: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(l).filter(([k]) => ids.has(k)));
  const was = old?.textures, now = was && asked.up ? { ...was, index: join(asked.up, was.index).replace(/\\/g, '/') } : was, t = now || asked.textures ? { ...now, ...asked.textures } as NonNullable<SceneDoc['textures']> : undefined;
  const textures = t && { ...t, ...(t.tint ? { tint: only(t.tint) } : {}), ...(t.detail ? { detail: { ...t.detail, assets: only(t.detail.assets) } } : {}) };
  const doc = { ...(old as Open | null), ...fresh, terrain: { ...old?.terrain, ...fresh.terrain }, sky: { ...fresh.sky, ...old?.sky }, sun: { ...fresh.sun, ...old?.sun, dir: fresh.sun.dir }, geometry: { ...fresh.geometry, ...old?.geometry, index: fresh.geometry!.index, ...(asked.slots ? { slots: asked.slots } : {}) }, ...(textures ? { textures } : {}) } as SceneDoc;
  if (old && old.firstView in doc.views) (doc as { firstView: string }).firstView = old.firstView;
  (doc as { views: SceneDoc['views'] }).views = Object.fromEntries(Object.entries(fresh.views).map(([k, v]) => { const fov = old?.views[k]?.fov ?? v.fov; return [k, fov === undefined ? v : { ...v, fov }]; }));
  return { doc, bare: textures?.tint ? [...ids].filter((k) => !(k in textures.tint!) && k !== 'walls') : [] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [layoutPath, store, out] = process.argv.slice(2).filter((x) => !x.startsWith('--')).map((x) => x.replace(/\\/g, '/').replace(/\/$/, ''));
  if (!layoutPath || !store || !out) { console.log('usage: bun tools/cave_scene.ts <layout.json> <store dir> <scene dir inside the store> [--mark]'); process.exit(1); }
  const scans = new RegExp(process.argv.find((x) => x.startsWith('--scans='))?.slice(8) || '^khs_'), slots = Number(process.argv.find((x) => x.startsWith('--slots='))?.slice(8) || 0), tiles = process.argv.map((x) => /^--tiles=([^,]+)(?:,(\d+))?$/.exec(x)).find((x) => x);
  const J = JSON.parse(readFileSync(layoutPath, 'utf8')) as Layout, L: Layout = { ...J, instances: J.instances.map((x) => ({ ...x, piece: J.pieces?.[x.piece]?.light_version_of ?? x.piece })) }, up = relative(out, store).replace(/\\/g, '/') || '.', name = out.split('/').at(-1)!;
  const cat = JSON.parse(readFileSync(store + '/assets/catalog.json', 'utf8')) as Catalog, geo = new Map(geoAssetList(JSON.parse(readFileSync(store + '/geo.json', 'utf8')) as GeoIndexDoc).map((a) => [a.id, a]));
  mkdirSync(out, { recursive: true });
  const pieces = [...new Set(L.instances.map((x) => x.piece))].sort(), missing = pieces.filter((p) => !geo.has(p)); if (missing.length) throw new Error(`the store has no piece ${missing.join(', ')}`);
  const moved = (A: AssetRec): AssetRec => ({ ...A, files: A.files.map((f) => ({ ...f, p: `${up}/assets/${f.p}` })) }), files = new Map<string, Uint8Array>(), assets: Record<string, GeoAssetRec> = {}, sand = plain((mkdirSync(out + '/plain', { recursive: true }), out), 'sand', SAND), used: Record<string, AssetRec> = { plain_ground: { ...cat.assets['plain_ground']!, files: sand.files, materials: [sand.material('plain_ground_0')] } };
  const put = (p: string, b: Uint8Array): string => { files.set(p, b); writeFileSync(`${out}/${p}`, b); return p; }, read = (p: string): Uint8Array => { let b = files.get(p); if (!b) files.set(p, b = new Uint8Array(readFileSync(`${out}/${p}`))); return b; };

  // the terrain, and the place where the assemblies stand: the middle of the map as a placement word rounds it
  const raw = readFileSync(`${dirname(layoutPath)}/${L.sand.map}`), T = terrainOf(L.sand, new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)));
  const flat = encodeHeight(T.h, T.n), packed = new Uint8Array(deflateRawSync(flat, { level: 9 })), mid = (Math.round(0.5 * 16383) / 16383 - 0.5) * T.size;
  const height = { file: { p: put('height.bin', packed), n: packed.length, z: flat.length }, n: T.n, min: L.sand.min_y, max: L.sand.max_y };

  // the pieces: the boxes of their places, then a table each
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity]; let far = 0; const units = new Map<string, number>();
  const grow = (v: readonly number[]) => { for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k]!, v[k]!); hi[k] = Math.max(hi[k]!, v[k]!); } };
  const boxes = new Map(pieces.map((id) => { const m = cat.assets[id]!.models![0]!; return [id, { lo: [...m.lo], hi: m.lo.map((v, k) => v + m.size[k]!) }]; }));
  for (const x of L.instances) { const b = boxes.get(x.piece)!; for (let i = 0; i < 8; i++) grow(turned(x.q, b.lo.map((v, k) => ((i >> k) & 1 ? b.hi[k]! : v))).map((v, k) => x.p[k]! + x.s * v)); }
  const tables: Uint8Array[] = []; let placed = 0;   // (the tables of all pieces are one file: the engine reads them all before its first picture)
  const roots: { page: GeoPageRec; put: (p: string, at: number) => void; bytes: Uint8Array }[] = [];
  for (const id of pieces) {
    const a = geo.get(id)!, b = boxes.get(id)!, l = L.instances.filter((x) => x.piece === id).map((x) => ({ ...x, p: [x.p[0]! - mid, x.p[1]!, x.p[2]! - mid] })), u = unitOf(l.map((x) => x.s)), t = placeTable(l, a.parts.length, b.lo, b.hi, u); units.set(id, u); far = Math.max(far, t.far);
    const pages = a.pages.map((p) => ({ ...p, p: `${up}/${p.p}` })) as { p: string; at?: number }[];
    a.pages.forEach((p, i) => { if (!p.deps.length) roots.push({ page: p, bytes: sliceOf(read(`${up}/${p.p}`), p), put: (f, at) => { pages[i]!.p = f; pages[i]!.at = at; } }); });
    // a library part takes the material of the model's part of the same number. The model's own parts hold no cluster
    const lib = a.parts.map((p, i) => ({ ...p, model: '', part: 0, lib: 1, matPart: i })), own = a.parts.map((p, i) => ({ ...p, model: id, part: i }));
    assets[id] = { ...a, ...(scans.test(id) ? { tau: 2 } : {}), parts: [...lib, ...own], pages: pages as unknown as GeoPageRec[], assembly: { models: [{ model: id, part: 0, inst: { p: 'places.bin', at: placed, n: t.bytes.length, count: t.count, cells: 0, lo: t.lo, size: t.size } }] } };
    tables.push(t.bytes); placed += t.bytes.length;
  }
  put('places.bin', concat(tables));
  // the plain walls that keep the light out
  const walls = L.blockers.flatMap((b) => b.triangles.map((t) => t.map((i) => b.vertices[i]!) as unknown as [Vec3, Vec3, Vec3]));
  if (walls.length) {
    const p = plainPage(walls), paint = plain(out, 'walls', process.argv.includes('--mark') ? [255, 0, 0] : ROCK), uvo = [0, 0, 1, 1], glo = [p.lo[0] - mid, p.lo[1], p.lo[2] - mid], page = p.bytes.slice(), dv = new DataView(page.buffer);
    for (let c = 0; c < p.clusters; c++) for (const k of [0, 2, 5, 7]) dv.setFloat32(16 + c * 64 + k * 4, dv.getFloat32(16 + c * 64 + k * 4, true) - mid, true);
    assets['walls'] = { id: 'walls', step: p.step, lo: glo, parts: [{ model: 'walls', part: 0, mat: 0, alpha: false, uvo }], pages: [{ p: put('walls.bin', page), n: page.length, clusters: p.clusters, levels: [0, 0], deps: [] }] };
    used['walls'] = { kind: 'plant', files: paint.files, materials: [paint.material('walls_0')], models: [modelOf('walls', glo, [p.hi[0] - mid, p.hi[1], p.hi[2] - mid], [{ mat: 0, uvo }])] };
  }
  // every root page of the scene in one file or two: the first picture needs them all
  for (let i = 0, k = 0; i < roots.length; k++) { const l: Uint8Array[] = [], f = `roots-${k}.bin`; let size = 0; for (; i < roots.length && (!l.length || size + roots[i]!.bytes.length <= 1 << 20); i++) { roots[i]!.put(f, size); l.push(roots[i]!.bytes); size += roots[i]!.bytes.length; } put(f, concat(l)); }
  for (const id of pieces) used[id] = { ...moved(cat.assets[id]!), models: [modelOf(id, [lo[0] - mid, lo[1], lo[2] - mid].map((v) => v * units.get(id)!), [hi[0] - mid, hi[1], hi[2] - mid].map((v) => v * units.get(id)!), cat.assets[id]!.models![0]!.parts)] };
  const index = indexText({ format: GEO_FORMAT, assets }, read); writeFileSync(out + '/geo.json', index); writeFileSync(out + '/catalog.json', JSON.stringify({ format: STORE_FORMAT, assets: used }));

  const meshes = Object.keys(assets), params = { cls: 'rock', smin: 1, smax: 1, lean: 0, sink: 0, far: 3000, shadow: 3000, thin: 1, sway: 0, flutter: 0, through: 0, cover: 0 };
  const views = Object.fromEntries(Object.entries(L.cameras).map(([k, c]) => { const n = Math.hypot(...c.direction), [x, y, z] = c.direction.map((v) => v / n) as V3; return [k, { pos: c.position, yaw: Math.atan2(x, -z), pitch: Math.asin(y), fov: heightOf(c.fov_x_deg) }]; }));
  const at = process.argv.find((x) => x.startsWith('--like='))?.slice(7).replace(/\\/g, '/') ?? `${out}/${name}.scene.json`, old = existsSync(at) ? JSON.parse(readFileSync(at, 'utf8')) as SceneDoc : null;
  if (!old && process.argv.some((x) => x.startsWith('--like='))) throw new Error(`no scene document ${at}`);
  const fresh: SceneDoc = {
    format: 'engine-scene/1', name, store: './', terrain: { size: T.size, height, grounds: ['plain_ground'] }, meshes: meshes.map((m) => ({ id: `${m}/${m}`, params: { ...params, smin: 1 / (units.get(m) ?? 1), smax: 1 / (units.get(m) ?? 1) } })),
    instances: [{ kind: 'list', items: meshes.map((_, i) => [i, 0, 0, 0, 1, 0.5] as const) }],
    sun: { dir: L.sun.direction.map((v) => -v) as V3, color: [2.6, 2.3, 1.9, 0.6] }, sky: { fog: 0.00001 }, views, firstView: Object.keys(views)[0]!, geometry: { index: 'geo.json', slots: 1536 },
  } as SceneDoc;
  const { doc, bare } = kept(fresh, old, { ...(slots ? { slots } : {}), ...(tiles ? { textures: { index: tiles[1]!, slots: Number(tiles[2] || old?.textures?.slots || 256) } } : {}), up: relative(out, dirname(at)).replace(/\\/g, '/') });
  // the assemblies hang at height 0 of the layout: the engine stands an instance on the ground, so it sinks by the ground there
  const ground = groundAt(T.h, toInternal(doc).scene, mid, mid), final: SceneDoc = { ...doc, meshes: doc.meshes.map((m) => ({ ...m, params: { ...m.params, sink: ground / m.params.smin } })) }, bad = checkScene(final);
  if (bad.length) { console.log(bad.join('\n')); process.exit(1); }
  writeFileSync(`${out}/${name}.scene.json`, JSON.stringify(final));
  console.log(`${name}.scene.json: ${pieces.length} pieces at ${L.instances.length} places, ${walls.length} plain triangles, terrain ${T.n} x ${T.n}. A corner of a piece moves by at most ${(far * 1000).toFixed(1)} mm (rounded rotations).`);
  if (old) console.log(`the look is that of ${at}${bare.length ? `. No tint: ${bare.join(', ')}. Run tools/rock_tiles.py tint` : ''}`);
}
