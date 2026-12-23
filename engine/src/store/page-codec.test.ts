import { describe, expect, test } from 'bun:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { filterPage, unfilterPage, VOXEL_ORDER } from './page-codec.ts';
import { checkGeoIndex, PAGE_MAGIC, GEO_FORMAT, type GeoIndexDoc } from './contract.ts';

/** a page of `n` clusters over one shared vertex pool (as the builder writes it), every third cluster a voxel cluster */
function page(n: number): Uint8Array {
  const NV = 40, NT = 30, pool = 16 + n * 64, step = 20, verts = (n - 1) * step + NV, tri = pool + verts * 12, triB = (NT * 3 + 3) & ~3, len = tri + n * triB;
  const b = new Uint8Array(len), dv = new DataView(b.buffer); dv.setUint32(0, PAGE_MAGIC, true); dv.setUint32(4, n, true); dv.setUint32(12, len, true);
  let r = 7; const rnd = () => (r = (r * 48271) % 2147483647);
  for (let v = 0; v < verts; v++) for (let f = 0; f < 6; f++) dv.setUint16(pool + v * 12 + f * 2, (v * 700 * (f + 1) + rnd() % 50) & 0xffff, true);
  for (let c = 0; c < n; c++) {
    const o = 16 + c * 64, vox = c % 3 === 2, at = tri + c * triB;
    for (let k = 0; k < 10; k++) dv.setFloat32(o + k * 4, c + k / 7, true);
    dv.setUint32(o + 40, 0xffffffff, true); dv.setUint32(o + 44, vox ? at : pool + c * step * 12, true); dv.setUint32(o + 48, vox ? at + 32 : at, true); dv.setUint32(o + 52, vox ? 2 | (1 << 24) : NV | (NT << 8), true);
    for (let i = 0; i < triB; i++) b[at + i] = vox ? rnd() & 255 : i < NT * 3 ? Math.min(NV - 1, rnd() % (1 + (i >> 1))) : 0;
    if (vox) for (let k = 0; k < 2; k++) { dv.setUint16(at + k * 16 + 6, k * 3, true); dv.setUint32(at + k * 16 + 8, 7 << (k * 5), true); dv.setUint32(at + k * 16 + 12, 0, true); }   // two bricks of 3 voxels
  }
  return b;
}
const pack = (b: Uint8Array) => new Uint8Array(deflateRawSync(filterPage(b), { level: 9 })), open = (b: Uint8Array) => unfilterPage(new Uint8Array(inflateRawSync(b)));

describe('page codec', () => {
  test('gives every page back byte for byte, shared vertices and voxel clusters included', () => {
    for (const n of [1, 2, 3, 12, 60]) { const b = page(n); expect(Buffer.from(open(pack(b))).equals(b)).toBe(true); }
  });
  test('gives a page back whose voxels are ordered too, and says so in its first word', () => {
    for (const n of [1, 2, 3, 12, 60]) { const b = page(n), f = filterPage(b, true); expect(new DataView(f.buffer).getUint32(0, true)).toBe(VOXEL_ORDER); expect(Buffer.from(unfilterPage(f)).equals(b)).toBe(true); }
  });
  test('an ordered page with a damaged byte opens or throws, but never reads past its end', () => {
    const f = filterPage(page(12), true);
    for (let i = 8; i < f.length; i += 7) { const d = f.slice(); d[i] = d[i]! ^ 0x5a; expect(unfilterPage(d).length).toBe(f.length); }
  });
  test('the stored order compresses smaller than the page as it is', () => {
    const b = page(60); expect(pack(b).length).toBeLessThan(deflateRawSync(b, { level: 9 }).length * 0.8);
  });
  test('refuses bytes that cannot be a page', () => {
    expect(() => unfilterPage(new Uint8Array(8))).toThrow('a stored page of 8 B');
    const b = page(1); new DataView(b.buffer).setUint32(4, 5000, true); expect(() => unfilterPage(b)).toThrow(`a stored page of ${b.length} B with 5000 clusters`);
  });
  test('the index check opens a deflated page and names one whose file or bytes are wrong', () => {
    const b = page(3), z = pack(b), g = (n: number, raw: number): GeoIndexDoc => ({ format: GEO_FORMAT, assets: { a: { id: 'a', step: 0.001, lo: [0, 0, 0], parts: [{ model: 'm', part: 0, mat: 0, uvo: [0, 0, 1, 1] }], pages: [{ p: 'a/p0.bin', n, z: 1, raw, clusters: 3, deps: [] }] } } });
    expect(checkGeoIndex(g(z.length, b.length), () => z, open)).toEqual([]);
    expect(checkGeoIndex(g(z.length + 1, b.length), () => z, open)).toEqual([`a/p0.bin: the file holds ${z.length} B, the index names ${z.length + 1} B`]);
    expect(checkGeoIndex(g(z.length, b.length + 4), () => z, open)).toEqual([`a/p0.bin: the page holds ${b.length} B, the index names ${b.length + 4} B`]);
    expect(checkGeoIndex(g(z.length, b.length), () => z)).toEqual(['a/p0.bin: a deflated page, and no way to open it was given']);
  });
});
