// Hero tree, part 6: stored bytes of the hero fir (three variants) as an assembly against the other forms of the same tree.
// usage: bun tools/hero/bytes.ts [out json = out/report/hero/bytes.json]
// Each file is compressed alone, as it is served: gzip level 9 and brotli quality 9 (window 24) for every row, so the
// rows compare like for like; brotli quality 11 too where the row is under 50 MB.
// Rows: (a) the source glTF's geometry buffer (fir_tree_01.bin, every primitive of the three variants), (b) today's
// store bake of fir_tree_01 (its mesh LOD files and leaf-card files in the shipped store, as stored: raw deflate, and
// the brotli of their inflated bytes), (c) the B3b cluster pages of fir_tree_01 (out/store_b3b), (d) the hero assembly
// (out/store_hero: pages, instance files, index; raw, gzip and brotli of the inflated bytes, `stored` as they lie).
import { readFileSync, readdirSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { gzipSync, brotliCompressSync, inflateRawSync, constants as zc } from 'node:zlib';
import { unfilterPage } from '../../src/store/page-codec.ts';

const ENGINE = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const OUTF = process.argv[2] ?? ENGINE + 'out/report/hero/bytes.json';
const STORE = (process.env['ENGINE_STORE'] ?? 'D:/poc/forest/site').replace(/\\/g, '/');
const SOURCE = 'D:/poc/forest/assets/ph/fir_tree_01/fir_tree_01.bin';
// brotli parameters 2 and 5: BROTLI_PARAM_LGWIN and BROTLI_PARAM_SIZE_HINT (node:zlib constants; the local node.d.ts names only QUALITY)
const br = (b: Uint8Array, q: number) => brotliCompressSync(b, { params: { [zc.BROTLI_PARAM_QUALITY]: q, 2: 24, 5: b.length } }).length;
function row(name: string, files: { path: string; raw?: Uint8Array }[], stored?: number, q11 = true) {
  let raw = 0, gz = 0, b9 = 0, b11 = 0;
  for (const f of files) {
    const b = f.raw ?? new Uint8Array(readFileSync(f.path));
    raw += b.length; gz += gzipSync(b, { level: 9 }).length; b9 += br(b, 9); if (q11) b11 += br(b, 11);
  }
  const r = { name, files: files.length, raw, gzip9: gz, brotli9: b9, ...(q11 ? { brotli11: b11 } : {}), ...(stored !== undefined ? { stored } : {}) };
  console.log(JSON.stringify(r)); return r;
}
const rows: Record<string, unknown>[] = [];
// (a) source
rows.push({ ...row('source glTF geometry buffer (3 variants)', [{ path: SOURCE }], statSync(SOURCE).size, false), triangles: 6982937 + 0 });
// (b) store bake: the asset's .bin files (mesh LODs, base, card tiers and palettes), inflated for the compressors
const cat = JSON.parse(readFileSync(STORE + '/assets/catalog.json', 'utf8'));
const A = cat.assets['fir_tree_01'];
const binFiles = (A.files as { p: string; n: number; z?: number }[]).filter((f) => f.p.startsWith('fir_tree_01/') && f.p.endsWith('.bin') && !/_d\./.test(f.p));
const storedB = binFiles.reduce((s, f) => s + f.n, 0);
rows.push({ ...row('store bake fir_tree_01: mesh LOD and card files (inflated)', binFiles.map((f) => { const b = new Uint8Array(readFileSync(STORE + '/assets/' + f.p)); return { path: f.p, raw: f.z ? new Uint8Array(inflateRawSync(b)) : b }; }), storedB), storedFiles: binFiles.map((f) => f.p),
  lod0Triangles: (A.models as { parts: { lods: ({ ni: number } | null)[]; cards?: { n: number } }[] }[]).reduce((s, m) => s + m.parts.reduce((t, p) => t + (p.lods[0]?.ni ?? 0) / 3, 0), 0),
  cards: (A.models as { parts: { cards?: { n: number } }[] }[]).reduce((s, m) => s + m.parts.reduce((t, p) => t + (p.cards?.n ?? 0), 0), 0) });
// (c) B3b cluster pages
const b3b = ENGINE + 'out/store_b3b/fir_tree_01';
if (existsSync(b3b)) rows.push(row('B3b cluster pages fir_tree_01', readdirSync(b3b).map((f) => ({ path: b3b + '/' + f }))));
// (d) the hero assembly
const pageRec = new Map<string, { p: string; z?: number }>(JSON.parse(readFileSync(ENGINE + 'out/store_hero/geo.json', 'utf8')).assets['fir_tree_01'].pages.map((p: { p: string }) => [p.p, p]));
const hd = ENGINE + 'out/store_hero', hf = readdirSync(hd + '/fir_tree_01');
const hb = JSON.parse(readFileSync(hd + '/build.json', 'utf8'));
rows.push({ ...row('hero assembly: pages + instance files + index', [...hf.map((f) => { const path = hd + '/fir_tree_01/' + f; return pageRec.get('fir_tree_01/' + f)?.z ? { path, raw: unfilterPage(new Uint8Array(inflateRawSync(new Uint8Array(readFileSync(path))))) } : { path }; }), { path: hd + '/geo.json' }], hf.reduce((s, f) => s + statSync(hd + '/fir_tree_01/' + f).size, statSync(hd + '/geo.json').size)), pages: hf.filter((f) => f.endsWith('.bin')).length,
  instFiles: row('hero instance files alone', hf.filter((f) => f.endsWith('.inst')).map((f) => ({ path: hd + '/fir_tree_01/' + f }))), clusterBytes: hb.clusterBytes });
mkdirSync(OUTF.replace(/\/[^/]*$/, ''), { recursive: true });
writeFileSync(OUTF, JSON.stringify({ date: new Date().toISOString(), rows }, null, 1));
