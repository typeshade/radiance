import { describe, expect, test } from 'bun:test';
import { checkGeoIndex, geoAssetList, pageFaults, PAGE_MAGIC, GEO_FORMAT, type GeoIndexDoc } from './contract.ts';

/** a page of n triangle clusters, each with 3 vertices and 1 triangle, packed after the records */
function page(n: number, o: { child?: number; part?: number; nt?: number; voxel?: boolean; magic?: number } = {}): Uint8Array {
  const rec = 16 + n * 64, per = 36 + 4, len = rec + n * per, w = new Uint32Array(len / 4);
  w[0] = o.magic ?? PAGE_MAGIC; w[1] = n; w[3] = len;
  for (let c = 0; c < n; c++) {
    const r = 4 + c * 16, at = rec + c * per;
    w[r + 10] = o.child ?? 0xffffffff; w[r + 11] = at; w[r + 12] = at + 36;
    w[r + 13] = 3 | ((o.nt ?? 1) << 8) | ((o.part ?? 0) << 16) | ((o.voxel ? 1 : 0) << 24);
  }
  return new Uint8Array(w.buffer);
}
const rec = (b: Uint8Array, deps: number[] = []) => ({ p: 'a/p0.bin', n: b.length, clusters: new Uint32Array(b.buffer)[1]!, deps });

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
  test('names a missing page, a root with dependencies and a dependency on itself', () => {
    const b = page(1), g: GeoIndexDoc = { format: GEO_FORMAT, assets: [{ id: 'rock', ...asset([{ ...rec(b), deps: [1] }, { ...rec(b), p: 'a/p1.bin', deps: [1] }]) }] };
    expect(checkGeoIndex(g, (p) => (p === 'a/p1.bin' ? null : b))).toEqual(['rock page 0: the root page depends on nothing', 'rock page 1: dependency 1 is not another page of the asset', 'rock page 1: a/p1.bin missing']);
  });
  test('refuses another format', () => {
    expect(checkGeoIndex({ format: 'x', assets: [] }, () => null)).toEqual(['format: "x", not engine-geo/1']);
  });
});
