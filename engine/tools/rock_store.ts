// One store from solid pieces (docs/convert.md "Make a store of rocks"): the folders that `convert solid` writes, a
// catalog and a plain grey material for every piece, and a plain grey ground. The pages keep their bytes. They go into
// packed files: <piece>/root.bin holds the pages that depend on nothing, <piece>/<k>.bin the others in the order of the
// index (coarse levels first), in runs of at most PACK bytes.
// usage (from engine/): bun tools/rock_store.ts <built dir> <store dir>     <built dir>/<piece>/geo.json for each piece
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { indexText } from '../src/store/checksum.ts';
import { clusterBoxes } from '../src/store/cluster-box.ts';
import { GEO_FORMAT, STORE_FORMAT, geoAssetList, sliceOf, type GeoAssetRec, type GeoIndexDoc, type GeoPageRec } from '../src/store/contract.ts';
import { unfilterPage } from '../src/store/page-codec.ts';
import type { MaterialRec, ModelRec } from '../src/store/types.ts';

/** the most bytes of a packed file (convert/src/store.rs has the same) */
export const PACK = 256 * 1024;
/** the texels a side of a plain image and of its first, small one */
const PLAIN = 1024, FIRST = 128;
type Bytes = Uint8Array<ArrayBuffer>;

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc = (b: Uint8Array): number => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** an RGB image as a PNG file */
export function png(w: number, h: number, at: (x: number, y: number) => readonly [number, number, number]): Bytes {
  const raw = new Uint8Array(h * (1 + w * 3)); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(at(x, y), y * (1 + w * 3) + 1 + x * 3);
  const chunk = (name: string, d: Uint8Array): Uint8Array => { const b = new Uint8Array(12 + d.length), v = new DataView(b.buffer); v.setUint32(0, d.length); b.set(new TextEncoder().encode(name), 4); b.set(d, 8); v.setUint32(8 + d.length, crc(b.subarray(4, 8 + d.length))); return b; };
  const head = new Uint8Array(13); { const v = new DataView(head.buffer); v.setUint32(0, w); v.setUint32(4, h); head[8] = 8; head[9] = 2; }
  return concat([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))]);
}
export function concat(l: readonly Uint8Array[]): Bytes { const o = new Uint8Array(l.reduce((s, b) => s + b.length, 0)); let at = 0; for (const b of l) { o.set(b, at); at += b.length; } return o; }

/** a page's own bytes from its stored ones */
export const opened = (b: Uint8Array, p: GeoPageRec): Uint8Array => (p.z ? unfilterPage(new Uint8Array(inflateRawSync(b))) : b);
/** the box of a piece's finest level, in metres */
export function boxOf(a: GeoAssetRec, read: (p: GeoPageRec) => Uint8Array): { lo: [number, number, number]; hi: [number, number, number] } {
  const lo: [number, number, number] = [Infinity, Infinity, Infinity], hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of a.pages) {
    if (p.levels && p.levels[0]! > 0) continue;
    const w = new Uint32Array(opened(read(p), p).slice().buffer), b = clusterBoxes(w, a.lo, a.step);
    for (let c = 0; c < w[1]!; c++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k]!, b[c * 8 + k]! - b[c * 8 + 4 + k]!); hi[k] = Math.max(hi[k]!, b[c * 8 + k]! + b[c * 8 + 4 + k]!); }
  }
  return { lo, hi };
}
/** the catalog's record of a model that is drawn from cluster pages alone */
export function modelOf(name: string, lo: readonly number[], hi: readonly number[], parts: readonly { readonly mat: number; readonly uvo: readonly number[] }[]): ModelRec {
  const size = [0, 1, 2].map((k) => hi[k]! - lo[k]!), c = [0, 1, 2].map((k) => (lo[k]! + hi[k]!) / 2);
  return { name, kind: 'rock', lo, size, sphere: [...c, Math.hypot(...size) / 2], height: hi[1]!, radius: Math.max(...[lo[0]!, hi[0]!, lo[2]!, hi[2]!].map(Math.abs)), pmax: 65535, nlod: 1, parts: parts.map((p) => ({ mat: p.mat, uvo: p.uvo, umax: 65535, sway: 0, lods: [null] })) } as unknown as ModelRec;
}
/** the two images of a plain material (`rgb`: its colour) as files of an asset: [first images of both, colour, the rest]. A texel of a
 *  metre: no view asks for more than the first image */
export function plain(dir: string, name: string, rgb: readonly [number, number, number]): { files: { p: string; n: number }[]; material: (name: string) => MaterialRec } {
  // the second image: the normal's x and y above, the roughness and the light that reaches the point below
  const pair = (S: number) => [png(S, S, () => rgb), png(2 * S, S * 1.5, (x, y) => { const v = y < S ? 128 : x < S / 2 ? 225 : x < S ? 255 : 128; return [v, v, v]; })] as const, [c, n] = pair(PLAIN), [c1, n1] = pair(FIRST);
  mkdirSync(dir + '/plain', { recursive: true });
  const files = ([['first.bin', concat([c1, n1])], ['c.png', c], ['n.png', n]] as const).map(([f, b]) => { const p = `plain/${name}.${f}`; writeFileSync(dir + '/' + p, b); return { p, n: b.length }; });
  return { files, material: (m) => ({ name: m, size: PLAIN, alpha: false, double: true, texel_mm: 1000, cutoff: 0, first: { f: 0, size: FIRST, c: [0, c1.length], n: [c1.length, n1.length] }, c: 1, n: 2, d: -1 }) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [built, out] = process.argv.slice(2).map((x) => x.replace(/\\/g, '/').replace(/\/$/, ''));
  if (!built || !out) { console.log('usage: bun tools/rock_store.ts <built dir> <store dir>'); process.exit(1); }
  const names = readdirSync(built).filter((d) => existsSync(`${built}/${d}/geo.json`)).sort(), grey = plain((mkdirSync(out + '/assets', { recursive: true }), out + '/assets'), 'grey', [140, 140, 140]);
  const assets: Record<string, GeoAssetRec> = {}, cat: Record<string, unknown> = { plain_ground: { kind: 'ground', metres: 4, source: 'a plain grey ground', files: grey.files, materials: [grey.material('plain_ground_0')] } };
  let bytes = 0, files = 0;
  for (const id of names) {
    const dir = `${built}/${id}`, a = geoAssetList(JSON.parse(readFileSync(dir + '/geo.json', 'utf8')) as GeoIndexDoc)[0]!, fig = JSON.parse(readFileSync(dir + '/build.json', 'utf8')) as { triangles: number; source: string };
    if (a.id !== id) throw new Error(`${dir}: holds the asset ${a.id}`);
    const seen = new Map<string, Uint8Array>(), read = (p: GeoPageRec): Uint8Array => { let b = seen.get(p.p); if (!b) seen.set(p.p, b = new Uint8Array(readFileSync(dir + '/' + p.p))); return sliceOf(b, p); };
    const { lo, hi } = boxOf(a, read), pages: GeoPageRec[] = []; let run: Uint8Array[] = [], size = 0, name = 'root', k = 0;
    mkdirSync(`${out}/${id}`, { recursive: true });
    const flush = (): void => { if (run.length) { writeFileSync(`${out}/${id}/${name}.bin`, concat(run)); files++; bytes += size; } run = []; size = 0; name = String(k++); };
    a.pages.forEach((p, i) => {
      const b = read(p); if (i > 0 && (a.pages[i - 1]!.deps.length === 0) !== (p.deps.length === 0) || size + b.length > PACK) flush();
      const { h: _, ...rest } = p; pages[i] = { ...rest, p: `${id}/${name}.bin`, at: size }; run.push(b); size += b.length;
    });
    flush();
    assets[id] = { ...a, pages };
    cat[id] = { kind: 'plant', source: `${fig.source}, ${fig.triangles} triangles, a plain grey material`, files: grey.files, materials: a.parts.map((_, i) => grey.material(`${id}_${i}`)), models: [modelOf(id, lo, hi, a.parts)] };
  }
  const held = new Map<string, Uint8Array>();
  writeFileSync(out + '/geo.json', indexText({ format: GEO_FORMAT, assets }, (p) => { let b = held.get(p); if (!b) { held.clear(); held.set(p, b = new Uint8Array(readFileSync(`${out}/${p}`))); } return b; }));
  writeFileSync(out + '/assets/catalog.json', JSON.stringify({ format: STORE_FORMAT, assets: cat }));
  console.log(`${names.length} pieces, ${files} files of pages, ${bytes} B`);
}
