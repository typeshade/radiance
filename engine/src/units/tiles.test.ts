// The texture tiles of the scanned rocks: the index, a tile's file, the table that the shaders read, the plan of what to hold,
// and the units a scene's pieces give (store/tiles.ts, units/tiles.ts).
import { expect, test } from 'bun:test';
import { xxh32 } from '../store/checksum.ts';
import { DamagedFile } from '../store/contract.ts';
import { detailOf, fillTable, levelAt, NO_TILE, openTile, planTiles, readTileIndex, TILE_MAGIC, tileWord, type TileAsset, type TileIndex, tinted } from '../store/tiles.ts';
import { checkScene } from '../store/contract.ts';
import third from '../store/fixtures/third.scene.json';
import { tileId, tileList, tileSlotBytes, tileSlots } from './tiles.ts';

const levels = (N: number): number[][] => { const o: number[][] = []; for (let W = N; W >= 1; W >>= 1) o.push(new Array<number>(W * W).fill(1000 + W)); return o; };
const piece = (N: number): TileAsset => ({ size: N * 512, metres: 10, rough: 0.8, mean: [0.2, 0.15, 0.1], bytes: levels(N) });
const head = { b: btoa(String.fromCharCode(...new Uint8Array(20).fill(7))), at: [4, 12] as const };
const index = (assets: Record<string, TileAsset>): TileIndex => ({ format: 'engine-tiles/1', tile: 512, edge: 8, heads: [head, head, head], assets });
const text = (d: unknown) => new TextEncoder().encode(JSON.stringify(d));

test('an index is read, and one that does not hold is refused with what is wrong', () => {
  const d = index({ a: piece(4), b: piece(1) });
  expect(readTileIndex(text(d), 'x')).toEqual(d);
  expect(() => readTileIndex(text({ ...d, format: 'engine-tiles/2' }), 'x')).toThrow('tile index x: format engine-tiles/2, the engine reads engine-tiles/1');
  expect(() => readTileIndex(new Uint8Array([1, 2]), 'x')).toThrow('tile index x: not JSON');
  expect(() => readTileIndex(text(index({ a: { ...piece(4), size: 1500 } })), 'x')).toThrow('assets.a.size: 1500; 512 times a power of two');
  expect(() => readTileIndex(text(index({ a: { ...piece(4), bytes: levels(2) } })), 'x')).toThrow('assets.a.bytes: the bytes of every tile of 3 levels');
  expect(() => readTileIndex(text(index({ a: { ...piece(4), mean: [1] } })), 'x')).toThrow('assets.a: rough and mean');
});

const file = (c: number[], n: number[], kind: number): Uint8Array => {
  const b = new Uint8Array(16 + c.length + n.length), v = new DataView(b.buffer); v.setUint32(0, TILE_MAGIC, true); v.setUint32(8, c.length, true); v.setUint32(12, ((kind << 28) | n.length) >>> 0, true);
  b.set(c, 16); b.set(n, 16 + c.length); v.setUint32(4, xxh32(b.subarray(8)), true); return b;
};
test('a tile\'s file gives two AVIF pictures with their lengths in the container; damage is named', () => {
  const d = index({}), t = openTile(file([1, 2, 3], [9, 8], 2), d, 'p/t/0/0_1.bin');
  expect(t.half).toBe(true); expect([...t.color.subarray(20)]).toEqual([1, 2, 3]); expect([...t.normal.subarray(20)]).toEqual([9, 8]);
  const v = new DataView(t.color.buffer); expect([v.getUint32(4), v.getUint32(12), t.color[0], t.color[19]]).toEqual([3, 11, 7, 7]);
  expect(openTile(file([1], [2], 1), d, 'x').half).toBe(false);
  const bad = file([1, 2, 3], [9, 8], 1); bad[17] = 77;
  expect(() => openTile(bad, d, 'p/t/0/0_1.bin')).toThrow(DamagedFile); expect(() => openTile(bad, d, 'p/t/0/0_1.bin')).toThrow(/^p\/t\/0\/0_1.bin: checksum [0-9a-f]+, its head says/);
  expect(() => openTile(file([1], [2], 1).subarray(0, 17), d, 'x')).toThrow('x: 17 B, its head says 18');
  expect(() => openTile(new Uint8Array(40), d, 'x')).toThrow('x: not a tile\'s file');
});

test('the table: a tile that is not there takes the word of the one above it, up to none', () => {
  const N = 4, own = new Uint32Array(21).fill(NO_TILE), out = new Uint32Array(21);
  expect([0, 1, 2].map((l) => levelAt(N, l))).toEqual([0, 16, 20]);
  fillTable(own, N, out); expect(out.every((w) => w === NO_TILE)).toBe(true);
  const root = tileWord(5, 2, 1, 0), mid = tileWord(6, 1, 0, 1), fine = tileWord(7, 0, 1, 0);
  own[20] = root; own[16 + 3] = mid; own[15] = fine; fillTable(own, N, out);
  expect(out[0]).toBe(root); expect(out[16]).toBe(root); expect(out[10]).toBe(mid); expect(out[15]).toBe(fine); expect(out[14]).toBe(mid);
  expect([mid & 65535, (mid >>> 16) & 15, (mid >>> 20) & 255, mid >>> 28]).toEqual([6, 1, 0, 1]);
  expect(tileWord(65535, 6, 1, 9)).not.toBe(NO_TILE);
});

test('the plan: a wish of too few pixels goes to the tile above with its neighbours\', what does not fit moves up a level, and a plan stays where it was', () => {
  const P = [{ N: 4, base: 0 }], area = new Float32Array(21);
  area[0] = 60; area[1] = 60; area[15] = 500; area[10] = 30;
  const p = planTiles(area, P, 100, 100, null);
  expect([...p.want].flatMap((w, i) => (w ? [[i, w]] : []))).toEqual([[15, 500], [16, 120]]);   // (30 pixels alone: the root)
  expect(p.count).toBe(2);
  area[15] = 60; expect(planTiles(area, P, 100, 100, p).want[15]).toBe(60); expect(planTiles(area, P, 100, 100, null).want[15]).toBe(0);
  const all = new Float32Array(21).fill(0); all.fill(1000, 0, 16);
  // too many for the pool: those that the fewest pixels see go up first, the others stay sharp
  for (const i of [0, 1, 4, 5]) all[i] = 110;
  const q = planTiles(all, P, 15, 100, null); expect([q.bias, q.count, q.want[0], q.want[16], q.want[2]]).toEqual([1, 13, 0, 440, 1000]);
  expect(planTiles(all, P, 18, 100, q).bias).toBe(1); expect(planTiles(all, P, 20, 100, q).bias).toBe(0);
  const r = planTiles(all, P, 3, 100, null); expect(r.count).toBe(0);   // (the root is always there)
  // a tile that was given up: its pixels ask for the tile above
  const gone = new Uint8Array(21); gone[2] = 1; const g = planTiles(all, P, 100, 100, null, gone); expect([g.want[2], g.want[17], g.want[3]]).toEqual([0, 1000, 1000]);
  // a view at rest whose wishes waver does not change its step
  let p1 = planTiles(all, P, 15, 100, null); for (let i = 0; i < 20; i++) { all[3] = i & 1 ? 100 : 1000; const n = planTiles(all, P, 15, 100, p1); expect(n.bias).toBe(1); p1 = n; }
});

test('a tint: the saturation, then a gain that keeps black and white', () => {
  // (`even` moves what is off the mean, so the mean itself stays)
  expect(tinted([0.2, 0.15, 0.1], [2, 1, 1, 0.6, 0.5])).toEqual(tinted([0.2, 0.15, 0.1], [2, 1, 1, 0.6]));
  expect(tinted([0.2, 0.15, 0.1], [1, 1, 1, 1]).map((v) => +v.toFixed(6))).toEqual([0.2, 0.15, 0.1]);
  expect(tinted([1, 1, 1], [3, 0.2, 7, 0.5]).map((v) => +v.toFixed(6))).toEqual([1, 1, 1]); expect(tinted([0, 0, 0], [3, 0.2, 7, 0.5])).toEqual([0, 0, 0]);
  expect(new Set(tinted([0.2, 0.15, 0.1], [2, 2, 2, 0]).map((v) => +v.toFixed(6))).size).toBe(1); expect(tinted([0.25, 0.25, 0.25], [3, 1, 1, 1]).map((v) => +v.toFixed(6))).toEqual([0.5, 0.25, 0.25]);
});

test('the units of the pieces of a scene, and the slots by tier', () => {
  const l = tileList(index({ a: piece(2), b: piece(4) }), ['b', 'a']);
  expect(l.total).toBe(26); expect(l.pieces).toEqual([{ id: 'b', N: 4, base: 0 }, { id: 'a', N: 2, base: 21 }]);
  const t = l.tiles.find((x) => x.at === 6)!; expect([t.asset, t.l, t.y, t.x, t.path, t.n]).toEqual(['b', 0, 1, 2, 'b/t/0/1_2.bin', 1004]); expect(tileId(t.asset, t.l, t.y, t.x)).toBe('tile:b:0/1_2');
  expect(l.tiles.find((x) => x.at === 25)!.path).toBe('a/t/root.bin');
  expect(tileSlotBytes(528, true)).toBe(2 * 16 * (132 * 132 + 66 * 66 + 33 * 33 + 17 * 17 + 9 * 9)); expect(tileSlotBytes(528, false)).toBe(8 * (528 * 528 + 264 * 264 + 132 * 132 + 66 * 66 + 33 * 33));
  expect(tileSlots('desktop', true, undefined, 33, 6000, 2048)).toBe(256); expect(tileSlots('laptop', true, 400, 33, 6000, 2048)).toBe(200); expect(tileSlots('phone', true, 256, 33, 6000, 2048)).toBe(128); expect(tileSlots('phone', false, 256, 33, 6000, 2048)).toBe(64); expect(tileSlots('phone', true, 32, 33, 6000, 2048)).toBe(33); expect(tileSlots('desktop', true, 384, 1, 21, 2048)).toBe(21); expect(tileSlots('desktop', true, 384, 1, 999, 256)).toBe(256);
});

test('an asset takes the detail at the scale of the scene or at its own', () => {
  const d = { metres: 1.3, assets: { a: 0.5, b: [1.2, 0.55] as const } };
  expect(detailOf(d, 'a')).toEqual([0.5, 1.3]); expect(detailOf(d, 'b')).toEqual([1.2, 0.55]); expect(detailOf(d, 'c')[0]).toBe(0); expect(detailOf(null, 'a')).toEqual([0, 0]);
});

test('a scene names a tint and a detail that hold, or the fault', () => {
  const doc = (textures: object): string => checkScene({ ...third, textures } as never).join(' ');
  const detail = { piece: 'detail', metres: 1.3, assets: { a: 1 } };
  expect(doc({ index: 'tex.json', tint: { a: [2, 2, 2, 0.6], b: [2, 2, 2, 0.6, 0.5] }, detail })).not.toContain('textures');
  expect(doc({ index: 'tex.json', tint: { b: [2, 2, 2, 0.6, 1.5] } })).toContain('textures.tint.b');
  expect(doc({ index: 'tex.json', detail: { ...detail, assets: { a: 1, b: [1.2, 0.55] } } })).not.toContain('textures');
  for (const b of [[1.2, 0], [3, 0.55], [1.2], 'x']) expect(doc({ index: 'tex.json', detail: { ...detail, assets: { b } } })).toContain('textures.detail');
  expect(doc({ index: 'tex.json', detail: { ...detail, metres: 0 } })).toContain('textures.detail'); expect(doc({ index: 'tex.json', detail: { ...detail, assets: { a: 3 } } })).toContain('textures.detail');
});
