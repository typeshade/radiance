// Flip one bit at a time in the files of a cluster store and count the flips the engine's readers refuse (page-codec.ts
// openPage and openInstances, contract.ts readGeoIndex), and time the checksums and the page rules over all pages.
// usage (from engine/): bun tools/flip_check.ts <store folder> [flips]   exit 1 when a flip goes unseen; reads only
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { sumOf } from '../src/store/checksum.ts';
import { geoAssetList, pageFaults, readGeoIndex, sliceOf } from '../src/store/contract.ts';
import { openInstances, openPage, unfilterPage } from '../src/store/page-codec.ts';

const dir = resolve(process.argv[2] ?? ''), N = Number(process.argv[3] ?? 3000), read = (p: string) => new Uint8Array(readFileSync(join(dir, p)));
const index = read('geo.json'), g = readGeoIndex(index, 'geo.json'), list = geoAssetList(g);
const pages = list.flatMap((A) => A.pages.map((P) => ({ A, P, b: sliceOf(read(P.p), P) }))), insts = list.flatMap((A) => (A.assembly?.models ?? []).map((m) => ({ A, rec: m.inst, b: sliceOf(read(m.inst.p), m.inst) })));
const inflate = (b: Uint8Array) => new Uint8Array(inflateRawSync(b));
let seed = 20261223; const rnd = (n: number) => Math.floor((seed = (seed * 48271) % 2147483647) / 2147483647 * n);
const flip = (b: Uint8Array) => { const c = b.slice(); c[rnd(c.length)]! ^= 1 << rnd(8); return c; };
let bad = 0;
const count = async (what: string, n: number, one: () => Promise<unknown> | unknown) => {
  if (!n) return; let seen = 0;
  for (let i = 0; i < N; i++) try { await one(); } catch { seen++; }
  console.log(`${what}: ${seen} of ${N} single-bit flips refused`); if (seen < N) bad++;
};
await count(`${pages.length} pages`, pages.length, () => { const x = pages[rnd(pages.length)]!; return openPage(flip(x.b), x.P, x.A.pages.length, x.A.parts.length, inflate); });
await count(`${insts.length} instance files`, insts.length, () => { const x = insts[rnd(insts.length)]!; return openInstances(flip(x.b), x.rec, x.A.parts, inflate); });
await count('the index', 1, () => readGeoIndex(flip(index), 'geo.json'));
// the time of the checks, the median of 21 passes over all pages after one pass to warm up
const open = pages.map((x) => (x.P.z ? unfilterPage(inflate(x.b)) : x.b)), all = [...pages, ...insts].reduce((s, x) => s + x.b.length, 0);
const time = (f: () => void): number => { f(); const t = Array.from({ length: 21 }, () => { const t0 = performance.now(); f(); return performance.now() - t0; }).sort((a, b) => a - b); return t[10]!; };
const T = { sums: time(() => { for (const x of pages) sumOf(x.b); for (const x of insts) sumOf(x.b); }), rules: time(() => pages.forEach((x, i) => pageFaults(x.P.p, open[i]!, x.P, x.A.pages.length, x.A.parts.length))), inflate: time(() => { for (const x of pages) if (x.P.z) unfilterPage(inflate(x.b)); }) };
console.log(`checksums of ${pages.length} pages and ${insts.length} instance files, ${all} B: ${T.sums.toFixed(2)} ms (${(all / T.sums / 1e6).toFixed(2)} GB/s); the page rules ${T.rules.toFixed(2)} ms; for scale, inflate and unfilter ${T.inflate.toFixed(1)} ms`);
process.exit(bad ? 1 : 0);
