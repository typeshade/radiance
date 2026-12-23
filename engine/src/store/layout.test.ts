import { describe, expect, test } from 'bun:test';
import { decodeInstances, pageFaults } from './contract.ts';
import { groundAt } from './plants.ts';
import type { Scene } from './types.ts';
import { placeTable, plainPage, terrainOf, turned, unitOf } from '../../tools/cave_scene.ts';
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
  test('a plain image is a PNG file', () => { const b = png(2, 1, () => [1, 2, 3]); expect([...b.subarray(0, 4)]).toEqual([137, 80, 78, 71]); expect(new DataView(b.buffer).getUint32(16)).toBe(2); });
});
