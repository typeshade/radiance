// Stage B3, offline, phase C: stored bytes of the cluster pages against today's store, per asset.
// usage: bun engine/tools/b3/report.ts
// New: the pages of engine/out/store_b3 (raw = the GPU bytes, gzip -9 and brotli 11 per page, as each page is fetched alone;
// a page that is stored deflated counts its stored bytes, and so do the part-instance tables).
// Today (a): the byte ranges of the mesh LODs of the same parts in the store's files (meshopt-coded; "stored" = the range
// times the file's deflate ratio, gzip and brotli of the ranges of each file), and the GPU bytes they decode to
// (12 B a vertex, 4 B an index, every LOD). Today (cards): the leaf-card records and palettes of the parts with cards
// (kept as level 0 of the cards; the voxel levels sit above them).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { sliceOf } from '../../src/store/contract.ts';
import { unfilterPage } from '../../src/store/page-codec.ts';
import { gzipSync, brotliCompressSync, constants, inflateRawSync } from 'node:zlib';
import { OUT, REPORT, loadCatalog, storeFile, readPage } from './lib.ts';

interface GeoAsset { id: string; parts: { model: string; part: number; voxel: boolean; lib?: number }[]; pages: { p: string; at?: number; n: number; z?: number; voxel?: number }[]; assembly?: { models: { inst: { n: number } }[] } }
const geo = JSON.parse(readFileSync(`${OUT}/geo.json`, 'utf8')) as { assets: Record<string, GeoAsset> };
const cat = loadCatalog();
const gz = (b: Uint8Array) => gzipSync(b, { level: 9 }).length;
const br = (b: Uint8Array) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;

// triangle block: the plain 3 B form against indices packed at ceil(log2(vertexCount)) bits (a shift and a mask on the GPU)
const tri = { pages: 0, plain: 0, packed: 0, records: 0, vertices: 0, voxel: 0 };
const rows: Record<string, unknown>[] = [], tot = { newRaw: 0, newGz: 0, newBr: 0, todayStored: 0, todayRaw: 0, todayGz: 0, todayBr: 0, todayGpu: 0, cardsStored: 0 };
for (const [id, g] of Object.entries(geo.assets)) {
  const A = cat.assets[id]!;
  let raw = 0, gzs = 0, brs = 0, vraw = 0;
  for (const [k, p] of g.pages.entries()) {
    const f = sliceOf(new Uint8Array(readFileSync(`${OUT}/${p.p}`)), p), b = p.z ? unfilterPage(new Uint8Array(inflateRawSync(f))) : f; raw += b.length; gzs += p.z ? f.length : gz(b); brs += p.z ? f.length : br(b); if (p.voxel) vraw += b.length;
    tri.pages += b.length;
    for (const c of readPage(b, k).clusters) {
      tri.records += 64;
      if (c.flags & 1) { tri.voxel += c.nv * 16 + (c.vox?.length ?? 0) * 4; continue; }
      tri.vertices += c.nv * 12; tri.plain += (c.nt * 3 + 3) & ~3; tri.packed += (Math.ceil(c.nt * 3 * Math.max(1, Math.ceil(Math.log2(c.nv))) / 8) + 3) & ~3;
    }
  }
  for (const m of g.assembly?.models ?? []) { gzs += m.inst.n; brs += m.inst.n; }
  // today's ranges per file
  const mesh = new Map<number, [number, number][]>(), cards = new Map<number, [number, number][]>(); let gpu = 0;
  const add = (m: Map<number, [number, number][]>, f: number, o: [number, number]) => { let l = m.get(f); if (!l) m.set(f, l = []); l.push(o); };
  for (const gp of g.parts) {
    if (gp.lib) continue;   // a library part stands in an assembly: the model's own part is on the list
    const m = A.models!.find((x) => x.name === gp.model)!, p = m.parts[gp.part]!;
    for (const l of p.lods) if (l && l.ni) { add(mesh, l.f, l.v); add(mesh, l.f, l.i); gpu += l.nv * 12 + l.ni * 4; }
    if (p.cards) { add(cards, p.cards.pal.f, p.cards.pal.o); for (const t of p.cards.tiers) add(cards, t.f, t.o); }
  }
  const measure = (m: Map<number, [number, number][]>) => {
    let r = 0, st = 0, z = 0, b = 0;
    for (const [f, list] of m) {
      const rec = A.files[f]!, data = storeFile(rec), parts = list.map((o) => data.subarray(o[0], o[0] + o[1])), n = parts.reduce((s, x) => s + x.length, 0);
      const cat2 = new Uint8Array(n); let at = 0; for (const x of parts) { cat2.set(x, at); at += x.length; }
      r += n; st += n * (rec.z ? rec.n / rec.z : 1); z += gz(cat2); b += br(cat2);
    }
    return { raw: r, stored: Math.round(st), gzip: z, brotli: b };
  };
  const tm = measure(mesh), tc = measure(cards);
  const row = { id, pages: g.pages.length, newRaw: raw, newGzip: gzs, newBrotli: brs, newVoxelPagesRaw: vraw, today: tm, todayGpu: gpu, cards: tc,
    ratioStored: +(brs / tm.stored).toFixed(3), ratioBrotli: +(brs / tm.brotli).toFixed(3), ratioGpu: +(raw / gpu).toFixed(3) };
  rows.push(row);
  tot.newRaw += raw; tot.newGz += gzs; tot.newBr += brs; tot.todayStored += tm.stored; tot.todayRaw += tm.raw; tot.todayGz += tm.gzip; tot.todayBr += tm.brotli; tot.todayGpu += gpu; tot.cardsStored += tc.stored;
  console.log(`| ${id} | ${g.pages.length} | ${raw} | ${gzs} | ${brs} | ${tm.raw} | ${tm.stored} | ${tm.brotli} | ${gpu} | ${(brs / tm.stored).toFixed(2)} | ${(raw / gpu).toFixed(2)} | ${tc.stored || ''} |`);
}
console.log('| asset | pages | new raw (GPU) | new gzip | new brotli | today LOD ranges raw | today stored | today brotli | today GPU | new brotli / today stored | new raw / today GPU | today cards stored |');
console.log('total', JSON.stringify(tot), 'brotli/stored', (tot.newBr / tot.todayStored).toFixed(3), 'raw/gpu', (tot.newRaw / tot.todayGpu).toFixed(3));
const gj = readFileSync(`${OUT}/geo.json`);
mkdirSync(REPORT, { recursive: true });
console.log('page bytes by block', JSON.stringify(tri), 'packed indices would save', ((tri.plain - tri.packed) / tri.pages * 100).toFixed(1), '% of the pages');
writeFileSync(`${REPORT}/bytes.json`, JSON.stringify({ rows, total: tot, blocks: tri, geoJson: { raw: gj.length, gzip: gz(gj), brotli: br(gj) } }, null, 1));
console.log(`geo.json ${gj.length} B, gzip ${gz(gj)} B, brotli ${br(gj)} B`);
