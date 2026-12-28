import { describe, expect, test } from 'bun:test';
import { decodeInstances, pageFaults, type SceneDoc } from './contract.ts';
import { groundAt } from './plants.ts';
import type { Scene } from './types.ts';
import { heightOf, kept, placeTable, plainPage, terrainOf, turned, unitOf } from '../../tools/cave_scene.ts';
import { png } from '../../tools/rock_store.ts';

const unit = (q: number[]): number[] => { const n = Math.hypot(...q); return q.map((v) => v / n); };

describe('a scene from a layout (tools/cave_scene.ts)', () => {
  test('a turn about y by 90 degrees takes +x to -z', () => {
    turned([0, Math.SQRT1_2, 0, Math.SQRT1_2], [1, 0, 0]).forEach((v, k) => expect(v).toBeCloseTo([0, 0, -1][k]!, 6));
  });
  test('the engine reads the places back: the middle of a piece stays, its corners move by at most the figure given', () => {
    const lo = [-3, 0, -1], hi = [5, 9, 2], mid = [1, 4.5, 0.5];
    const places = [[1, 2, 3, 0.1, -0.7, 0.2, 0.6, 0.42], [-14, 7, -30, 0.9, 0.1, -0.3, 0.2, 0.8], [9, 0.5, 12, 0, 0, 0, 1, 1]].map((v) => ({ piece: 'a', p: v.slice(0, 3), q: unit(v.slice(3, 7)), s: v[7]! }));
    const t = placeTable(places, 2, lo, hi), read = decodeInstances(t.bytes, { p: 'a', n: t.bytes.length, count: t.count, cells: 0, lo: t.lo, size: t.size }, [{ lib: 1, model: '' }, { lib: 1, model: '' }]);
    expect(read.inst.length).toBe(6); expect(t.far).toBeLessThan(0.02);
    read.inst.forEach((x, i) => {
      const e = places[i >> 1]!, off = (v: number[]) => { const a = turned(e.q, v), b = turned(x.q, v); return Math.hypot(...[0, 1, 2].map((k) => e.p[k]! + e.s * a[k]! - x.p[k]! - x.s * b[k]!)); };
      expect(x.part).toBe(i & 1); expect(x.cell).toBe(0xffffff); expect(off(mid)).toBeLessThan(0.001); expect(off(lo)).toBeLessThanOrEqual(t.far + 1e-6); expect(off(hi)).toBeLessThanOrEqual(t.far + 1e-6);
    });
  });
  test('a table of small stones is built larger, and its places stay', () => {
    expect(unitOf([0.5, 2])).toBe(1); expect(() => unitOf([0.01, 9])).toThrow('range');
    const places = [0.03, 0.4].map((s) => ({ piece: 'a', p: [4, 1, -9], q: unit([0.3, 0.2, 0.1, 0.9]), s })), u = unitOf(places.map((x) => x.s)), t = placeTable(places, 1, [0, 0, 0], [1, 1, 1], u);
    const read = decodeInstances(t.bytes, { p: 'a', n: t.bytes.length, count: 2, cells: 0, lo: t.lo, size: t.size }, [{ lib: 1, model: '' }]);
    expect(u).toBe(4); expect(t.far).toBeLessThan(0.002);
    read.inst.forEach((x, i) => { expect(x.s / u).toBeCloseTo(places[i]!.s, 4); x.p.forEach((v, k) => expect(Math.abs(v / u - places[i]!.p[k]!)).toBeLessThan(0.002)); });
  });
  test('plain triangles make a sound page', () => {
    const tris = Array.from({ length: 100 }, (_, i) => [[i, 0, 0], [i, 0, 1], [i + 1, 0, 0]] as [[number, number, number], [number, number, number], [number, number, number]]), p = plainPage(tris);
    expect(p.clusters).toBe(3); expect(pageFaults('walls', p.bytes, { p: 'walls', n: p.bytes.length, clusters: 3, deps: [] }, 1, 1)).toBeNull();
    // up: the octahedral normal is (0, 1)
    expect(new DataView(p.bytes.buffer).getUint32(16 + 3 * 64 + 4, true) >>> 16).toBe(128 | (255 << 8));
  });
  test('the sand keeps its heights at its own points, and its edge goes on past the map', () => {
    const w = 6, d = 9, h = Uint16Array.from({ length: w * d }, (_, i) => i * 1000), s = { map: '', size: [w, d] as const, step: 0.5, origin: [-1, -3] as const, min_y: 0, max_y: 65.535 }, t = terrainOf(s, h);
    const scene = { size: t.size, height: { n: t.n, min: 0, max: 65.535 } } as Scene;
    expect(t.n).toBe(13); expect(t.size).toBe(6);
    for (let j = 0; j < d; j++) for (let i = 0; i < w; i++) if (i > 0 && j > 0) expect(groundAt(t.h, scene, -1 + i * 0.5, -3 + j * 0.5)).toBeCloseTo(h[j * w + i]! / 1000, 2);
    expect(t.h[0]).toBe(h[0]!); expect(t.h.at(-1)).toBe(h.at(-1)!);
  });
  test('a new layout keeps the look of the scene: slots, error, tiles, tint, detail, sky, sun colour and fields it does not know', () => {
    const rec = (n: string, x: object) => ({ format: 'engine-scene/1', name: n, store: './', terrain: { size: 9, grounds: ['plain_ground'] }, instances: [], sun: { dir: [0, 1, 0], color: [2, 2, 2, 1] }, sky: { fog: 1 }, views: { [n]: {} }, firstView: n, ...x }) as unknown as SceneDoc;
    const look = { tint: { a: [1, 2, 3, 1], gone: [1, 1, 1, 1] }, detail: { piece: 'detail', metres: 1.3, assets: { a: 1, gone: 1 } } };
    const old = rec('one', { meshes: [{ id: 'a/a' }, { id: 'gone/gone' }], geometry: { index: 'old.json', slots: 700, tau: 2 }, textures: { index: '../tiles/tex.json', slots: 256, ...look }, sun: { dir: [1, 0, 0], color: [9, 9, 9, 9] }, sky: { fog: 7 }, air: { fields: [1] }, views: { two: {} }, firstView: 'two' });
    const fresh = rec('two', { meshes: [{ id: 'a/a' }, { id: 'b/b' }, { id: 'walls/walls' }], geometry: { index: 'geo.json', slots: 1536 } }), { doc, bare } = kept(fresh, old, { up: '../one' }), d = doc as unknown as Record<string, unknown>;
    expect(doc.geometry).toEqual({ index: 'geo.json', slots: 700, tau: 2 }); expect(doc.name).toBe('two'); expect(doc.meshes).toEqual(fresh.meshes); expect(bare).toEqual(['b']);
    expect(doc.textures as unknown).toEqual({ index: '../tiles/tex.json', slots: 256, tint: { a: [1, 2, 3, 1] }, detail: { piece: 'detail', metres: 1.3, assets: { a: 1 } } });
    expect(doc.sun).toEqual({ dir: [0, 1, 0], color: [9, 9, 9, 9] }); expect(doc.sky).toEqual({ fog: 7 }); expect(d['air']).toEqual({ fields: [1] }); expect(doc.firstView).toBe('two');
    // an option wins, and a first scene has the tool's own values
    const b = kept(fresh, old, { slots: 1024, textures: { index: 'x.json', slots: 384 } }).doc; expect(b.geometry).toEqual({ index: 'geo.json', slots: 1024, tau: 2 }); expect(b.textures!.index).toBe('x.json'); expect(b.textures!.slots).toBe(384); expect(b.textures!.tint).toBeDefined();
    expect(kept(fresh, null)).toEqual({ doc: fresh, bare: [] });
    // a view keeps the old field of view, else it has the layout's
    const at = (fov?: number) => ({ pos: [0, 2, 0] as const, yaw: 0, pitch: 0, ...(fov ? { fov } : {}) }), v = kept({ ...fresh, views: { a: at(0.9), b: at(0.9), c: at() } }, { ...old, views: { a: at(0.8), b: at() } }).doc.views;
    expect([v['a']!.fov, v['b']!.fov]).toEqual([0.8, 0.9]); expect('fov' in v['c']!).toBe(false); expect(heightOf(75)).toBeCloseTo(0.8154, 2);
  });
  test('a plain image is a PNG file', () => { const b = png(2, 1, () => [1, 2, 3]); expect([...b.subarray(0, 4)]).toEqual([137, 80, 78, 71]); expect(new DataView(b.buffer).getUint32(16)).toBe(2); });
});
