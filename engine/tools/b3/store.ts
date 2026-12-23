// One store from the assets built apart, offline: the pages that a view fetches together lie in one file.
// usage: bun tools/b3/store.ts <out store> <folder of built assets> ...
// A folder holds <asset>/p<k>.bin with either geo.json (tools/hero/build.ts) or <asset>.json (tools/b3/forest.ts) beside it. A
// later folder's asset takes the place of an earlier one's.
// Writes <out>/packs/<name>-<checksum>.bin and <out>/geo.json (engine-geo/2, docs/scene.md "Packed files"):
// - first: the first image of every material (an eighth of its size) of the assets here and of the store's grounds. The
//   store keeps them beside the coarsest mesh LOD and the leaf cards, which a cluster view does not draw
// - roots-<k>: the root pages of every asset, which every view asks for, in runs of at most FIRST_BYTES
// - inst: the part-instance tables, their instances sorted by cell, then ordered (page-codec.ts) and deflated
// - <asset>-<k>: the other pages of an asset, in runs of at most PACK_BYTES, sorted by the largest error that a cluster of
//   the page takes the place of: the distance from which a view asks for the page. A far plant fetches the first runs only
// A page is ordered with its voxels (page-codec.ts VOXEL_ORDER) and deflated again with libdeflate; a voxel's normal is
// rounded to NORMAL_BITS a component of its 6 (the angle moves by at most a few degrees). A vertex's texture coordinates
// are rounded to a quarter of a texel of the part's largest image (they move by at most an eighth).
// A page's record names the file `p`, its place `at` and its stored bytes `n`. The host serves whole files only (no Range).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync, inflateRawSync } from 'node:zlib';
import { filterInstances, filterPage, unfilterPage } from '../../src/store/page-codec.ts';
import { indexText, sumOf } from '../../src/store/checksum.ts';
import type { GeoAssetRec, GeoIndexDoc, GeoPageRec } from '../../src/store/contract.ts';
import { loadCatalog, storeFile } from './lib.ts';

const FIRST_BYTES = Number(process.env['PACK_FIRST'] ?? 1024) * 1024, PACK_BYTES = Number(process.env['PACK_KB'] ?? 256) * 1024;
const [out, ...from] = process.argv.slice(2);
if (!out || !from.length) { console.log('usage: bun tools/b3/store.ts <out store> <folder of built assets> ...'); process.exit(1); }
const NORMAL_BITS = Number(process.env['NORMAL_BITS'] ?? 4);
const read = (p: string) => new Uint8Array(readFileSync(p));
/** the normals of a page's voxels, rounded in place */
function roundNormals(b: Uint8Array): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), n = dv.getUint32(4, true), q = 1 << (6 - NORMAL_BITS), r6 = (x: number) => Math.min(Math.round(x / q) * q, 64 - q);
  const count = (m: number): number => { let c = 0; for (; m; m &= m - 1) c++; return c; };
  if (NORMAL_BITS < 6) for (let c = 0; c < n; c++) {
    const o = 16 + c * 64, w = dv.getUint32(o + 52, true), at = dv.getUint32(o + 44, true), v = dv.getUint32(o + 48, true); if (!((w >>> 24) & 1)) continue;
    let nv = 0; for (let k = 0; k < (w & 255); k++) nv += count(dv.getUint32(at + k * 16 + 8, true)) + count(dv.getUint32(at + k * 16 + 12, true));
    for (let i = 0; i < nv; i++) { const x = dv.getUint32(v + i * 4, true); dv.setUint32(v + i * 4, ((x & 0xf000ffff) | (r6((x >>> 16) & 63) << 16) | (r6((x >>> 22) & 63) << 22)) >>> 0, true); }
  }
  return b;
}
/** the texture coordinates of a page's vertices, rounded in place; steps: the step of u and v by part */
function roundUv(b: Uint8Array, steps: readonly (readonly [number, number])[]): Uint8Array {
  const dv = new DataView(b.buffer, b.byteOffset, b.length), n = dv.getUint32(4, true), seen = new Set<number>(), r = (x: number, q: number) => Math.min(65535, Math.round(x / q) * q);
  for (let c = 0; c < n; c++) {
    const o = 16 + c * 64, w = dv.getUint32(o + 52, true), at = dv.getUint32(o + 44, true), q = steps[(w >>> 16) & 255]; if ((w >>> 24) & 9 || !q) continue;
    for (let i = 0; i < (w & 255); i++) { const v = at + i * 12; if (seen.has(v)) continue; seen.add(v); dv.setUint16(v + 8, r(dv.getUint16(v + 8, true), q[0]), true); dv.setUint16(v + 10, r(dv.getUint16(v + 10, true), q[1]), true); }
  }
  return b;
}
const UV = process.env['UV_TEXEL'] ?? '4', cat = loadCatalog();
const uvSteps = (rec: GeoAssetRec): [number, number][] => rec.parts.map((p) => { const S = cat.assets[rec.id]?.materials[p.mat]?.size ?? 4096; return [2, 3].map((a) => (Number(UV) ? 2 ** Math.max(0, Math.floor(Math.log2(65535 / (S * Number(UV) * Math.max(p.uvo[a]!, 1e-6))))) : 1)) as [number, number]; });
/** the largest error that a page's clusters take the place of (metres) */
const reach = (b: Uint8Array): number => { const dv = new DataView(b.buffer, b.byteOffset, b.length); let m = 0; for (let c = 0; c < dv.getUint32(4, true); c++) m = Math.max(m, dv.getFloat32(16 + c * 64 + 36, true)); return m; };
/** a page as the store writes it */
function stored(b: Uint8Array, rec: GeoPageRec, steps: readonly (readonly [number, number])[]): Uint8Array {
  const page = roundUv(roundNormals(rec.z ? unfilterPage(new Uint8Array(inflateRawSync(b))) : b.slice()), steps), f = filterPage(page, true);
  if (!Buffer.from(unfilterPage(f)).equals(page)) throw new Error(`${rec.p}: the stored order does not give the page back`);
  const z = Bun.deflateSync(f, { level: 12, library: 'libdeflate' }); if (inflateRawSync(z).length !== f.length) throw new Error(`${rec.p}: the deflate does not give the page back`);
  return new Uint8Array(z);
}
/** a part-instance table as the store writes it: sorted by cell and part (the engine draws runs of one cell) */
function storedTable(b0: Uint8Array, z: boolean): Uint8Array {
  const b = z ? unfilterPage(new Uint8Array(inflateRawSync(b0))) : b0, dv = new DataView(b.buffer, b.byteOffset, b.length), n = dv.getUint32(4, true), w = (i: number) => dv.getUint32(16 + i * 16 + 12, true), s = b.slice();
  Array.from({ length: n }, (_, i) => i).sort((x, y) => (w(x) & 0xffffff) - (w(y) & 0xffffff) || (w(x) >>> 24) - (w(y) >>> 24) || x - y).forEach((i, k) => s.set(b.subarray(16 + i * 16, 32 + i * 16), 16 + k * 16));
  const f = filterInstances(s); if (!Buffer.from(unfilterPage(f)).equals(s)) throw new Error('the stored order does not give the part-instance table back');
  return new Uint8Array(Bun.deflateSync(f, { level: 12, library: 'libdeflate' }));
}
const assets = new Map<string, { rec: GeoAssetRec; dir: string }>();
for (const dir of from) {
  const one = (rec: GeoAssetRec) => assets.set(rec.id, { rec, dir });
  if (existsSync(dir + '/geo.json')) { const g = JSON.parse(readFileSync(dir + '/geo.json', 'utf8')) as GeoIndexDoc; for (const [id, a] of Object.entries(g.assets)) one({ ...(a as GeoAssetRec), id: (a as GeoAssetRec).id ?? id }); }
  else for (const f of readdirSync(dir)) if (f.endsWith('.json')) one((JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as { rec: GeoAssetRec }).rec);
}
if (existsSync(out + '/packs')) rmSync(out + '/packs', { recursive: true });
mkdirSync(out + '/packs', { recursive: true });

interface Item { bytes: Uint8Array; put: (p: string, at: number) => void }
const files: { name: string; n: number }[] = [];
/** a run of items as one file, named by its checksum (the host caches a file for good) */
function pack(name: string, items: Item[]): void {
  if (!items.length) return;
  const n = items.reduce((s, x) => s + x.bytes.length, 0), b = new Uint8Array(n); let at = 0;
  for (const x of items) { b.set(x.bytes, at); at += x.bytes.length; }
  const p = `packs/${name}-${sumOf(b)}.bin`; at = 0; for (const x of items) { x.put(p, at); at += x.bytes.length; }
  writeFileSync(`${out}/${p}`, b); files.push({ name: p, n });
}
/** runs of at most `max` bytes */
function runs(items: Item[], max: number): Item[][] {
  const o: Item[][] = []; let bytes = 0;
  items.forEach((x) => { const l = o[o.length - 1]; if (l && bytes + x.bytes.length <= max) { l.push(x); bytes += x.bytes.length; } else { o.push([x]); bytes = x.bytes.length; } });
  return o;
}
type Mut<T> = { -readonly [K in keyof T]: T[K] };
const made: Record<string, GeoAssetRec> = {}, first: Item[] = [], inst: Item[] = [], rest: [string, Item[]][] = [];
for (const [id, { rec, dir }] of [...assets].sort((a, b) => a[0].localeCompare(b[0]))) {
  const steps = uvSteps(rec), pages = rec.pages.map((p) => ({ ...p })) as Mut<GeoPageRec>[], again = (k: number): Uint8Array => { const r = pages[k]!, b = stored(read(`${dir}/${r.p}`), r, steps); r.n = b.length; r.raw ??= rec.pages[k]!.n; r.z = 1; return b; }, item = (k: number): Item => ({ bytes: again(k), put: (p, at) => { pages[k]!.p = p; pages[k]!.at = at; } });
  const roots = pages.flatMap((p, k) => (p.deps.length ? [] : [k])), others = pages.flatMap((p, k) => (p.deps.length ? [k] : []));
  for (const k of roots) first.push(item(k));
  const far = rec.pages.map((p) => { const b = read(`${dir}/${p.p}`); return reach(p.z ? unfilterPage(new Uint8Array(inflateRawSync(b))) : b); });
  rest.push([id, others.sort((x, y) => far[y]! - far[x]! || x - y).map(item)]);
  const models = rec.assembly?.models.map((m) => { const r = { ...m, inst: { ...m.inst } as Mut<typeof m.inst> }; const b = storedTable(read(`${dir}/${m.inst.p}`), !!m.inst.z); r.inst.n = b.length; r.inst.z = 1; inst.push({ bytes: b, put: (p, at) => { r.inst.p = p; r.inst.at = at; } }); return r; });
  made[id] = { ...rec, id, pages, ...(models ? { assembly: { models } } : {}) };
}
runs(first, FIRST_BYTES).forEach((r, k) => pack(`roots-${k}`, r));
runs(inst, FIRST_BYTES).forEach((r, k) => pack(`inst-${k}`, r));
for (const [id, items] of rest) runs(items, PACK_BYTES).forEach((r, k) => pack(`${id}-${k}`, r));
// the first images: a file holds each once
const images: Record<string, ([number, number, number, number] | null)[]> = {}, img: Item[] = [], imgAt = { p: '', n: 0 };
for (const [id, A] of Object.entries(cat.assets).sort((a, b) => a[0].localeCompare(b[0]))) {
  if (!made[id] && A.kind !== 'ground') continue;
  images[id] = A.materials.map((m) => {
    const f = m.first, b = f && storeFile(A.files[f.f]!); if (!b) return null;
    const r: [number, number, number, number] = [0, f.c[1], 0, f.n[1]]; [f.c, f.n].forEach((o, k) => img.push({ bytes: b.subarray(o[0], o[0] + o[1]), put: (p, at) => { imgAt.p = p; r[k * 2] = at; } })); return r;
  });
}
pack('first', img); imgAt.n = files[files.length - 1]!.n;
const cache = new Map<string, Uint8Array>();
const text = indexText({ format: 'engine-geo/2', assets: made, first: { ...imgAt, images } } as unknown as GeoIndexDoc, (p) => { let b = cache.get(p); if (!b) cache.set(p, b = read(`${out}/${p}`)); return b; });
writeFileSync(`${out}/geo.json`, text);
const bytes = files.reduce((s, f) => s + f.n, 0);
console.log(`${assets.size} assets, ${Object.values(made).reduce((s, a) => s + a.pages.length, 0)} pages in ${files.length} files, ${bytes} B (images ${imgAt.n}, roots ${files.filter((f) => f.name.startsWith('packs/roots-')).reduce((s, f) => s + f.n, 0)}, inst ${files.filter((f) => f.name.startsWith('packs/inst-')).reduce((s, f) => s + f.n, 0)}); geo.json ${text.length} B, gzip ${gzipSync(new TextEncoder().encode(text)).length} B`);
for (const a of Object.values(made).map((a) => [a.id, a.pages.reduce((s, p) => s + p.n, 0) + (a.assembly?.models.reduce((s, m) => s + m.inst.n, 0) ?? 0)] as const).sort((x, y) => y[1] - x[1]).slice(0, 12)) console.log(`  ${a[0]} ${a[1]} B`);
