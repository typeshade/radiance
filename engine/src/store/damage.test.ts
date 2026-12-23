// Damaged store files (docs/scene.md "Cluster geometry"): each field the readers refuse, by file, field and figure; the
// checksums; and 3,000 single-bit flips with a fixed seed in each kind of file, all refused.
import { describe, expect, test } from 'bun:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { indexSum, indexText, sumOf, xxh32 } from './checksum.ts';
import { checkGeoIndex, checkStored, DamagedFile, decodeInstances, geoIndexFaults, INST_MAGIC, PAGE_MAGIC, pageFaults, quatEncode, readGeoIndex, scaleEncode, type GeoAssetRec, type GeoIndexDoc, type GeoPageRec } from './contract.ts';
import { filterPage, openPage, unfilterPage } from './page-codec.ts';

const rng = (seed: number) => (n: number) => Math.floor((seed = (seed * 48271) % 2147483647) / 2147483647 * n);
const bytes = (t: string) => new TextEncoder().encode(t);

/** an index of one page with a file of first images */
const withFirst = (images: unknown, n = 100): GeoIndexDoc => ({ format: 'engine-geo/2', assets: { a: { id: 'a', step: 0.001, lo: [0, 0, 0], parts: [{ model: 'm', part: 0, mat: 0, uvo: [0, 0, 1, 1] }], pages: [{ p: 'a/p0.bin', n: 1000, clusters: 1, deps: [] }] } }, first: { p: 'packs/first.bin', n, images } } as unknown as GeoIndexDoc);
test('the file of first images: its places, its checksum in the index, and a damaged file', () => {
  expect(geoIndexFaults(withFirst({ a: [[0, 40, 40, 60], null] }))).toEqual([]);
  expect(geoIndexFaults(withFirst({ a: [[0, 40, 41, 60]] }))).toEqual(['first: the images of a are not places in a file of 100 B']);
  expect(geoIndexFaults(withFirst({ a: [[0, 40, 40]] }))).toEqual(['first: the images of a are not places in a file of 100 B']);
  const img = Uint8Array.from({ length: 100 }, (_, i) => i * 7), pg = page(1), doc = withFirst({ a: [[0, 40, 40, 60]] }), p0 = (doc.assets as Record<string, GeoAssetRec>)['a']!.pages[0] as { n: number }; p0.n = pg.length;
  const read = (b: Uint8Array) => (p: string) => (p === 'packs/first.bin' ? b : pg), g = readGeoIndex(bytes(indexText(doc, read(img))), 'geo.json');
  expect(g.first!.h).toBe(sumOf(img)); expect(checkGeoIndex(g, read(img))).toEqual([]);
  const bad = img.slice(); bad[7]! ^= 1; expect(checkGeoIndex(g, read(bad))).toEqual([`packs/first.bin: the file's checksum is ${sumOf(bad)}, the index names ${sumOf(img)}`]);
});

/** a page of `n` clusters of 6 vertices and 4 triangles, each child page one of `kids` */
function page(n: number, kids: readonly number[] = []): Uint8Array {
  const at = 16 + n * 64, per = 6 * 12 + 12, b = new Uint8Array(at + n * per), dv = new DataView(b.buffer), rnd = rng(n * 77 + 5);
  dv.setUint32(0, PAGE_MAGIC, true); dv.setUint32(4, n, true); dv.setUint32(12, b.length, true);
  for (let c = 0; c < n; c++) {
    const o = 16 + c * 64, v = at + c * per;
    [c * 0.1, 1, 2, 0.5, 0.01, c * 0.1, 1, 2, 0.9, 0.02].forEach((x, k) => dv.setFloat32(o + k * 4, x, true));
    dv.setUint32(o + 40, kids.length ? kids[c % kids.length]! : 0xffffffff, true); dv.setUint32(o + 44, v, true); dv.setUint32(o + 48, v + 72, true); dv.setUint32(o + 52, 6 | (4 << 8), true);
    for (let k = 0; k < 36; k++) dv.setUint16(v + k * 2, rnd(65536), true);
    b.set([0, 1, 2, 2, 1, 3, 3, 1, 4, 4, 1, 5], v + 72);
  }
  return b;
}
function instances(count: number, cells: number): Uint8Array {
  const b = new Uint8Array(16 + count * 16 + cells * 32), dv = new DataView(b.buffer), rnd = rng(9);
  dv.setUint32(0, INST_MAGIC, true); dv.setUint32(4, count, true); dv.setUint32(8, cells, true);
  for (let i = 0; i < count; i++) { const o = 16 + i * 16; dv.setUint32(o, (rnd(65536) | (rnd(65536) << 16)) >>> 0, true); dv.setUint32(o + 4, (rnd(65536) | (scaleEncode(0.5 + i * 0.01) << 16)) >>> 0, true); dv.setUint32(o + 8, quatEncode([0, 0, 0, 1]), true); dv.setUint32(o + 12, ((i % cells) | (1 << 24)) >>> 0, true); }
  for (let c = 0; c < cells; c++) [1, 2, 3, 0.5, 0.07].forEach((x, k) => dv.setFloat32(16 + count * 16 + c * 32 + k * 4, x, true));
  return b;
}
/** a store in memory: 4 deflated pages, one page as it is, an instance file, and the index with its checksums */
function store() {
  const raws = [page(3), page(8, [0]), page(12, [0]), page(20, [1, 2]), page(5, [0])], files = new Map<string, Uint8Array>();
  const pages: GeoPageRec[] = raws.map((r, k) => { const z = k < 4, b = z ? new Uint8Array(deflateRawSync(filterPage(r), { level: 9 })) : r, p = `t/p${k}.bin`; files.set(p, b); return { p, n: b.length, ...(z ? { z: 1, raw: r.length } : {}), clusters: new DataView(r.buffer).getUint32(4, true), deps: [[], [0], [0], [1, 2], [0]][k]! }; });
  const inst = instances(60, 4); files.set('t/m.inst', inst);
  const A: GeoAssetRec = { id: 't', step: 0.001, lo: [0, 0, 0], parts: [{ model: 'm', part: 0, mat: 0, uvo: [0, 0, 1, 1] }, { model: '', part: 0, mat: 0, uvo: [0, 0, 1, 1], lib: 1 }], pages, assembly: { models: [{ model: 'm', part: 0, inst: { p: 't/m.inst', n: inst.length, count: 60, cells: 4, lo: [-1, 0, -1], size: [2, 4, 2] } }] } };
  const plain: GeoIndexDoc = { format: 'engine-geo/2', assets: { t: A } }, read = (p: string) => files.get(p)!, text = bytes(indexText(plain, read)), g = readGeoIndex(text, 'geo.json');
  return { files, plain, read, text, g, A: (g.assets as Record<string, GeoAssetRec>)['t']! };
}
const inflate = (b: Uint8Array) => new Uint8Array(inflateRawSync(b)), openRaw = (b: Uint8Array) => unfilterPage(inflate(b));

describe('the checksum', () => {
  test('is XXH32: the known values, and the runtime\'s own over every length and place', () => {
    expect(['', 'a', 'abc', 'Nobody inspects the spammish repetition'].map((t) => sumOf(bytes(t)))).toEqual(['02cc5d05', '550d7456', '32d153ff', 'e2293b2f']);
    const rnd = rng(3), all = Uint8Array.from({ length: 400 }, () => rnd(256));
    for (let n = 0; n < 200; n++) for (const at of [0, 1, 4]) expect(xxh32(all.subarray(at, at + n))).toBe((Bun as unknown as { hash: { xxHash32(b: Uint8Array, seed: number): number } }).hash.xxHash32(all.slice(at, at + n), 0));
  });
  test('the index names one for each file and one for itself; an index without any is read as before', () => {
    const s = store(); expect(checkGeoIndex(s.g, s.read, openRaw)).toEqual([]);
    expect(s.A.pages.map((p) => p.h)).toEqual(s.A.pages.map((p) => sumOf(s.read(p.p)))); expect(s.A.assembly!.models[0]!.inst.h).toBe(sumOf(s.read('t/m.inst')));
    expect(indexSum(s.text)!.is).toBe(s.g.sum!);
    expect(checkGeoIndex(readGeoIndex(bytes(JSON.stringify(s.plain)), 'geo.json'), s.read, openRaw)).toEqual([]);
    expect(indexText(s.g, s.read)).toBe(new TextDecoder().decode(s.text));   // written again: the same bytes
  });
  test('refuses a file with other bytes, and an index with a changed one, with both figures', () => {
    const s = store(), P = s.A.pages[1]!, b = s.read(P.p).slice(); b[20]! ^= 1;
    expect(() => checkStored(b, P)).toThrow(`t/p1.bin: the file's checksum is ${sumOf(b)}, the index names ${P.h}`);
    const t = s.text.slice(); t[t.length - 30]! ^= 1; expect(() => readGeoIndex(t, 'geo.json')).toThrow(`cluster index geo.json: its checksum is ${indexSum(t)!.is}, it names ${s.g.sum}`);
  });
  test('refuses an index with some checksums only', () => {
    const s = store(), A = s.A, half = { ...s.g, assets: [{ ...A, pages: A.pages.map((p, k) => { const { h, ...r } = p; return k ? p : (void h, r); }) }] };
    expect(geoIndexFaults(half)).toEqual(['t page 0: t/p0.bin: h undefined is no checksum of 8 hex digits']);
    const { sum: _, ...none } = s.g; expect(geoIndexFaults(none)).toEqual(['sum: the index names checksums of its files and none of its own']);
  });
});

describe('a damaged field is refused by its file, its name and its figure', () => {
  const edit = (f: (dv: DataView, b: Uint8Array) => void): string | null => { const b = page(2); f(new DataView(b.buffer), b); return pageFaults('p', b, { p: 'p', n: b.length, clusters: 2, deps: [] }, 1, 1); };
  const R = 16 + 64;   // cluster 1's record
  test('a cluster page: spheres, errors, triangle indices', () => {
    expect(edit(() => undefined)).toBeNull();
    expect(edit((v) => v.setFloat32(R + 16, -0.5, true))).toBe('p: cluster 1: own error is -0.5 m (0 to 10000)');
    expect(edit((v) => v.setFloat32(R + 16, NaN, true))).toBe('p: cluster 1: own error is NaN m (0 to 10000)');
    expect(edit((v) => v.setFloat32(R + 36, NaN, true))).toBe('p: cluster 1: parent error is NaN m (0 to 10000)');
    expect(edit((v) => v.setFloat32(R + 36, 0.0078125, true))).toMatch(/^p: cluster 1: parent error 0.0078125 m is under its own 0.0099\d+ m$/);
    expect(edit((v) => v.setFloat32(R + 4, NaN, true))).toBe('p: cluster 1: own sphere y is NaN m (-10000 to 10000)');
    expect(edit((v) => v.setFloat32(R + 20, Infinity, true))).toBe('p: cluster 1: parent sphere x is Infinity m (-10000 to 10000)');
    expect(edit((v) => v.setFloat32(R + 12, -1, true))).toBe('p: cluster 1: own sphere r is -1 m (0 to 10000)');
    expect(edit((_v, b) => { b[b.length - 1] = 6; })).toBe('p: cluster 1: triangle 3 names vertex 6, the cluster has 6');
    // a root's parent error is the largest number: that stays allowed, on the parent only
    expect(edit((v) => v.setFloat32(R + 36, 3.4e38, true))).toBeNull(); expect(edit((v) => v.setFloat32(R + 16, 3.4e38, true))).toMatch(/own error is 3.39\d+e\+38 m/);
  });
  test('an instance file: scale, part, cell sphere and error', () => {
    const s = store(), rec = s.A.assembly!.models[0]!.inst, free = (({ h: _, ...r }) => r)(rec);
    const e = (f: (dv: DataView) => void) => () => { const b = s.read('t/m.inst').slice(); f(new DataView(b.buffer)); decodeInstances(b, free, s.A.parts); };
    expect(e(() => undefined)).not.toThrow();
    expect(e((v) => v.setUint16(16 + 6, 0, true))).toThrow('t/m.inst: instance 0 has the scale 0.0625, the end of its range (over 1/16 and under 16)');
    expect(e((v) => v.setUint16(16 + 16 + 6, 65535, true))).toThrow('t/m.inst: instance 1 has the scale 16, the end of its range (over 1/16 and under 16)');
    expect(e((v) => v.setUint8(16 + 15, 0))).toThrow('t/m.inst: instance 0 names part 0, which is no library part but one of model m');
    const cell = 16 + 60 * 16 + 32;
    expect(e((v) => v.setFloat32(cell + 8, NaN, true))).toThrow('t/m.inst: cell 1: sphere z is NaN m (-10000 to 10000)');
    expect(e((v) => v.setFloat32(cell + 16, -1, true))).toThrow('t/m.inst: cell 1: error is -1 m (0 to 10000)');
    expect(() => scaleEncode(16.5)).toThrow('instance scale 16.5: over 1/16 and under 16'); expect(() => scaleEncode(1 / 20)).toThrow('instance scale 0.05'); expect(() => scaleEncode(NaN)).toThrow('instance scale NaN');
  });
  test('the index: sizes, boxes, dependencies', () => {
    const s = store(), A = (s.plain.assets as Record<string, GeoAssetRec>)['t']!, M = A.assembly!.models[0]!;
    const g = (a: Partial<GeoAssetRec>): string[] => geoIndexFaults({ format: 'engine-geo/2', assets: { t: { ...A, ...a } } });
    const box = (inst: object) => g({ assembly: { models: [{ ...M, inst: { ...M.inst, ...inst } }] } });
    expect(g({})).toEqual([]);
    expect(box({ size: [2, 1e30, 2] })).toEqual(['t assembly m: t/m.inst: the index names size [2,1e+30,2] (three numbers of 0 to 10000 m)']);
    expect(box({ size: [2, -4, 2] })[0]).toContain('size [2,-4,2]'); expect(box({ lo: [0, null, 0] })[0]).toContain('lo [0,null,0]');
    expect(box({ count: 61 })).toEqual(['t assembly m: t/m.inst: 61 instances and 4 cells are not a file of 1104 B']);
    const P = (k: number, r: object) => g({ pages: A.pages.map((p, i) => (i === k ? { ...p, ...r } : p)) });
    expect(P(1, { raw: 1e9 })[0]).toContain('t page 1: a file p, n'); expect(P(1, { n: -1 })[0]).toContain('n -1 B'); expect(P(1, { clusters: 300 })[0]).toContain('clusters 300 (at most 255)');
    expect(P(1, { deps: [9] })).toEqual(['t page 1: dependency 9 is not another page of the asset']);
    expect(P(1, { deps: [3] })).toEqual(['t: pages 1, 3 depend on each other in a cycle']);
    expect(g({ step: 1e9 })[0]).toContain('not step 1000000000');
    expect(() => readGeoIndex(bytes('{"format":"engine-geo/1","ass'), 'geo.json')).toThrow(DamagedFile);
    expect(() => readGeoIndex(bytes(JSON.stringify({ format: 'engine-geo/1', sum: 'xyz', assets: [] })), 'geo.json')).toThrow('sum: not eight hex digits after the format');
  });
});

test('3,000 single-bit flips in each kind of file, a fixed seed: all refused', async () => {
  const s = store(), rnd = rng(20261223), flip = (b: Uint8Array) => { const c = b.slice(); c[rnd(c.length)]! ^= 1 << rnd(8); return c; };
  const pages = s.A.pages, inst = s.A.assembly!.models[0]!.inst; let page = 0, file = 0, index = 0;
  for (let i = 0; i < 3000; i++) {
    const P = pages[rnd(pages.length)]!;
    try { await openPage(flip(s.read(P.p)), P, pages.length, 2, inflate); } catch (e) { if (e instanceof DamagedFile) page++; }
    try { decodeInstances(flip(s.read(inst.p)), inst, s.A.parts); } catch (e) { if (e instanceof DamagedFile) file++; }
    try { readGeoIndex(flip(s.text), 'geo.json'); } catch (e) { if (e instanceof DamagedFile) index++; }
  }
  expect([page, file, index]).toEqual([3000, 3000, 3000]);
});
