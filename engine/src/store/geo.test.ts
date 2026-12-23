import { describe, expect, test } from 'bun:test';
import { checkGeoIndex, geoAssetList, pageFaults, PAGE_MAGIC, GEO_FORMAT, INST_MAGIC, decodeInstances, quatEncode, scaleEncode, type GeoIndexDoc } from './contract.ts';

/** a page of n triangle clusters, each with 3 vertices and 1 triangle, packed after the records */
function page(n: number, o: { child?: number; part?: number; nt?: number; voxel?: boolean; magic?: number } = {}): Uint8Array {
  const rec = 16 + n * 64, per = 36 + 4, len = rec + n * per, w = new Uint32Array(len / 4);
  const f = new Float32Array(w.buffer);
  w[0] = o.magic ?? PAGE_MAGIC; w[1] = n; w[3] = len;
  for (let c = 0; c < n; c++) {
    const r = 4 + c * 16, at = rec + c * per;
    f[r + 3] = 1; f[r + 4] = 0.01; f[r + 8] = 2; f[r + 9] = 0.02;   // spheres and errors: own and parent
    w[r + 10] = o.child ?? 0xffffffff; w[r + 11] = at; w[r + 12] = at + 36;
    w[r + 13] = 3 | ((o.nt ?? 1) << 8) | ((o.part ?? 0) << 16) | ((o.voxel ? 1 : 0) << 24);
  }
  const b = new Uint8Array(w.buffer);
  for (let c = 0; c < n; c++) b.set([0, 1, 2], rec + c * per + 36);
  return b;
}
const rec = (b: Uint8Array, deps: number[] = []) => ({ p: 'a/p0.bin', n: b.length, clusters: new Uint32Array(b.buffer)[1]!, deps });

test('an asset may name its own factor of the error bound', () => {
  const b = page(1), g = (tau?: unknown) => ({ format: GEO_FORMAT, assets: [{ id: 'a', ...(tau === undefined ? {} : { tau }), step: 0.001, lo: [0, 0, 0], parts: [{ model: 'm', part: 0, mat: 0, uvo: [0, 0, 1, 1] }], pages: [rec(b)] }] }) as unknown as GeoIndexDoc;
  for (const t of [undefined, 1, 2]) expect(checkGeoIndex(g(t), () => b)).toEqual([]);
  for (const t of [0, -1, 'x', null, 17]) expect(checkGeoIndex(g(t), () => b).join()).toContain('no factor of the error bound');
});

describe('pageFaults', () => {
  test('a well-formed page has no fault', () => {
    const b = page(2); expect(pageFaults('p', b, rec(b), 1, 1)).toBeNull();
  });
  test('refuses a length other than the index names, with both figures', () => {
    const b = page(1); expect(pageFaults('p', b, { ...rec(b), n: b.length + 4 })).toBe(`p: the page holds ${b.length} B, the index names ${b.length + 4} B`);
  });
  test('refuses a page without the magic', () => {
    const b = page(1, { magic: 7 }); expect(pageFaults('p', b, rec(b))).toBe('p: no page magic (0x7)');
  });
  test('refuses a cluster over 128 triangles', () => {
    const b = page(1, { nt: 129 }); expect(pageFaults('p', b, rec(b))).toBe('p: cluster 0 has 129 triangles (at most 128)');
  });
  test('refuses a child page past the asset and a part past its list', () => {
    const b = page(1, { child: 3 }); expect(pageFaults('p', b, rec(b), 2)).toBe('p: cluster 0 names child page 3, the asset has 2');
    const c = page(1, { part: 2 }); expect(pageFaults('p', c, rec(c), 1, 2)).toBe('p: cluster 0 names part 2, the asset has 2');
  });
  test('reads a voxel cluster as bricks, not vertices', () => {
    const b = page(1, { voxel: true, nt: 1 }); expect(pageFaults('p', b, rec(b))).toBe("p: voxel cluster 0's bricks or voxels pass the page");
  });
});

describe('checkGeoIndex', () => {
  const asset = (pages: { p: string; n: number; clusters: number; deps: number[] }[]) => ({ step: 0.001, lo: [0, 0, 0], parts: [{ model: 'm', part: 0, mat: 0, uvo: [0, 0, 1, 1] }], pages });
  test('reads assets as a list or by id', () => {
    expect(geoAssetList({ format: GEO_FORMAT, assets: { rock: asset([]) } as unknown as GeoIndexDoc['assets'] }).map((a) => a.id)).toEqual(['rock']);
  });
  test('a sound index has no fault', () => {
    const b = page(1), g: GeoIndexDoc = { format: GEO_FORMAT, assets: { rock: { id: 'rock', ...asset([rec(b), { ...rec(b), p: 'a/p1.bin', deps: [0] }]) } } };
    expect(checkGeoIndex(g, () => b)).toEqual([]);
  });
  test('pages packed into one file are read at their places, and a place outside the file is a fault', () => {
    const b = page(1), c = page(2), f = new Uint8Array(b.length + c.length); f.set(b); f.set(c, b.length);
    const g = (at: number): GeoIndexDoc => ({ format: GEO_FORMAT, assets: { rock: { id: 'rock', ...asset([{ ...rec(b), p: 'packs/a.bin', at: 0 } as never, { ...rec(c, [0]), p: 'packs/a.bin', at } as never]) } } });
    expect(checkGeoIndex(g(b.length), () => f)).toEqual([]);
    expect(checkGeoIndex(g(b.length + 4), () => f).length).toBe(1);
    expect(checkGeoIndex(g(-4), () => f).join()).toContain('a place in a packed file is 0 to 26214400');
  });
  test('names a missing page, a root with dependencies and a dependency on itself', () => {
    const b = page(1), g: GeoIndexDoc = { format: GEO_FORMAT, assets: [{ id: 'rock', ...asset([{ ...rec(b), deps: [1] }, { ...rec(b), p: 'a/p1.bin', deps: [1] }]) }] };
    expect(checkGeoIndex(g, (p) => (p === 'a/p1.bin' ? null : b))).toEqual(['rock page 0: the root page depends on nothing', 'rock page 1: dependency 1 is not another page of the asset', 'rock page 1: a/p1.bin missing']);
  });
  test('a library part may take the material of any part of the model, and only a library part may', () => {
    const inst = new Uint8Array(16); new DataView(inst.buffer).setUint32(0, INST_MAGIC, true);
    const b = page(1), own = (part: number, matPart?: number) => ({ model: 'm', part, mat: part, uvo: [0, 0, 1, 1], ...(matPart === undefined ? {} : { matPart }) });
    const faults = (parts: object[]) => checkGeoIndex({ format: 'engine-geo/2', assets: [{ id: 'tree', ...asset([rec(b)]), parts, assembly: { models: [{ model: 'm', part: 1, inst: { p: 'm.inst', n: 16, count: 0, cells: 0, lo: [0, 0, 0], size: [1, 1, 1] } }] } }] } as unknown as GeoIndexDoc, (p) => (p === 'm.inst' ? inst : b));
    const lib = (matPart?: unknown) => ({ model: '', part: 0, mat: 0, uvo: [0, 0, 1, 1], lib: 1, ...(matPart === undefined ? {} : { matPart }) });
    expect(faults([own(0), own(1), lib(), lib(0), lib(1)])).toEqual([]);
    expect(faults([own(0), own(1), lib(2)])).toEqual(['tree part 2: matPart 2 is no part of model m (0, 1)']);
    expect(faults([own(0), own(1), lib('0')])).toEqual(['tree part 2: matPart 0 is no part of model m (0, 1)']);
    expect(faults([own(0, 1), own(1), lib()])).toEqual(["tree part 0: matPart 1 on a part of model m (only a library part takes another part's material)"]);
  });
  test('refuses another format', () => {
    expect(checkGeoIndex({ format: 'x', assets: [] }, () => null)).toEqual(['format: "x", not one of engine-geo/1, engine-geo/2']);
  });
});

const LIB = Array.from({ length: 4 }, () => ({ model: '', lib: 1 }));
describe('part instances (engine-geo/2)', () => {
  const file = (count: number, cells: number, part = 1, cell = 0) => {
    const b = new Uint8Array(16 + count * 16 + cells * 32), dv = new DataView(b.buffer);
    dv.setUint32(0, INST_MAGIC, true); dv.setUint32(4, count, true); dv.setUint32(8, cells, true);
    const q = [0.2, -0.5, 0.3, 0.7835], l = Math.hypot(...q), qn = q.map((x) => x / l);
    for (let i = 0; i < count; i++) { const o = 16 + i * 16; dv.setUint32(o, 65535 | (32768 << 16), true); dv.setUint32(o + 4, (0 | (scaleEncode(1.37) << 16)) >>> 0, true); dv.setUint32(o + 8, quatEncode(qn), true); dv.setUint32(o + 12, (cell | (part << 24)) >>> 0, true); }
    for (let c = 0; c < cells; c++) { const o = 16 + count * 16 + c * 32; [1, 2, 3, 0.5, 0.074].forEach((v, k) => dv.setFloat32(o + k * 4, v, true)); }
    return { b, qn, rec: { p: 'x.inst', n: b.length, count, cells, lo: [-1, 0, -2], size: [2, 4, 4] } };
  };
  test('decodes position, scale, rotation, part and cell within the quantisation', () => {
    const { b, qn, rec } = file(3, 1); const { inst, cells } = decodeInstances(b, rec, LIB);
    expect(inst.length).toBe(3);
    expect(inst[0]!.p[0]).toBeCloseTo(1, 5); expect(inst[0]!.p[1]).toBeCloseTo(2, 3); expect(inst[0]!.p[2]).toBeCloseTo(-2, 5);
    expect(Math.abs(inst[0]!.s - 1.37)).toBeLessThan(1.37 * 1e-4);
    const d = Math.abs(inst[0]!.q.reduce((s, x, k) => s + x * qn[k]!, 0)); expect(d).toBeGreaterThan(0.99999);
    expect(inst[0]!.part).toBe(1); expect(inst[0]!.cell).toBe(0); expect(cells[0]!.err).toBeCloseTo(0.074, 6);
  });
  test('refuses a part past the asset, a cell past the file and a length other than the counts', () => {
    const a = file(1, 1, 9); expect(() => decodeInstances(a.b, a.rec, LIB)).toThrow('x.inst: instance 0 names part 9, the asset has 4');
    const c = file(1, 1, 1, 5); expect(() => decodeInstances(c.b, c.rec, LIB)).toThrow('x.inst: instance 0 names cell 5, the file has 1');
    const n = file(2, 0); expect(() => decodeInstances(n.b, { ...n.rec, n: n.b.length + 16, count: 3 }, LIB)).toThrow('x.inst: the file holds 48 B, the index names 64 B, its counts 64 B');
  });
});
