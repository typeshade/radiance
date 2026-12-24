// Bare ground: the uniform that the shader reads, the bytes of the reliefs, and the rules of `terrain.sand`.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkScene } from '../store/contract.ts';
import { lookOf, SAND, SAND_BYTES, sandValues, stepOf, TILE, tilesOf } from './sand.ts';

test('the look: the defaults under what the scene says', () => {
  expect(lookOf({})).toEqual(SAND);
  expect(lookOf({ ripples: 0, wind: [0, 1] })).toEqual({ ...SAND, ripples: 0, wind: [0, 1] });
});

test('the uniform: a unit wind, the ripple against 0.1 m, the metres of the ground texture', () => {
  const v = sandValues(lookOf({ wind: [3, 4], ripple: 0.2, seed: 2, stone: [1, 0.5, 0.25] }), { metres: 2.5, tall: [0.02, 0.01] });
  expect(v.wind.slice(0, 2)).toEqual([0.6, 0.8]); expect(v.wind[3]).toBeCloseTo(2, 12);
  expect(v.share).toEqual([SAND.ripples, SAND.crust, SAND.gravel, SAND.grain]);
  expect(v.look).toEqual([SAND.patches, SAND.damp, SAND.reach, SAND.glints]);
  expect(v.stone).toEqual([1, 0.5, 0.25, 2.5]);
  expect(v.more.slice(1)).toEqual([0.02, 0.01, 2]);   // the metres of two scans, and how many there are
  expect(sandValues(SAND, { metres: 1, tall: [] }).more.slice(1)).toEqual([0, 0, 0]);
  expect(v.more[0]).not.toBe(sandValues(lookOf({ seed: 3 }), { metres: 2.5, tall: [] }).more[0]);
});

test('the tiles: they cover the ground, hold its heights, and get coarser with the distance', () => {
  const t = tilesOf(24, (x, z) => x + 2 * z);
  expect(t.n * t.side).toBeCloseTo(24, 9); expect(t.side).toBeCloseTo(TILE.side, 9); expect(t.low.length).toBe(t.n ** 2);
  expect(t.low[0]).toBeCloseTo(-36, 5); expect(t.high[0]).toBeCloseTo(-36 + 3 * t.side, 5); expect(t.high.at(-1)).toBeCloseTo(36, 5);
  expect(tilesOf(4000, () => 0).n).toBe(160);
  const s = [0, 5.9, 6, 14, 34, 1e5].map((d) => stepOf(d * 2, 2)); expect(s).toEqual([0, 0, 1, 2, 3, 3]);
});

test('no gap where two steps meet: the vertices of the finer tile lie on the coarser ones there', () => {
  // the shader moves the odd vertices onto the even ones between 0.7 and 1 of the reach. A coarser tile lies past the reach of the finer step with all its
  // points, so the finer tile's moves are complete on the side they share. That side ends one diagonal past the reach at most: the coarser tile has not begun to move
  TILE.reach.slice(1, -1).forEach((r, i) => expect(TILE.reach[i]! + Math.SQRT2).toBeLessThan(0.7 * r));
  TILE.quads.slice(1).forEach((q, i) => expect(TILE.quads[i]).toBe(2 * q));
});

test('the reliefs: four of 1024 x 1024 with every mip level', () => {
  expect(SAND_BYTES).toBe(4 * 4 * ((4 ** 11 - 1) / 3));
});

test('the rules of terrain.sand', () => {
  // (the other parts of this document are not whole: only the lines on the sand are read)
  const of = (sand: unknown, more: object = {}): string[] => checkScene({ format: 'engine-scene/1', terrain: { grounds: ['a'], sand, ...more } }).filter((x) => x.startsWith('terrain.sand'));
  expect(of({})).toEqual([]); expect(of(SAND)).toEqual([]);
  expect(of({ ripples: 3 }).join()).toContain('terrain.sand.ripples: 0 to 2, not 3');
  expect(of({ dunes: 1 }).join()).toContain('terrain.sand.dunes: not a field of the sand');
  expect(of({ wind: [0, 0] }).join()).toContain('terrain.sand.wind');
  expect(of({ stone: [1, 1] }).join()).toContain('terrain.sand.stone');
  expect(of([]).join()).toContain('an object');
  expect(of({}, { grounds: ['a', 'b'] })).toEqual([]); expect(of({}, { grounds: ['a', 'b', 'c'] }).join()).toContain('one or two grounds');
  expect(of({}, { mix: { layers: [] } }).join()).toContain('no terrain.mix');
  // the schema names the same fields
  const s = JSON.parse(readFileSync(join(import.meta.dir, '../../docs/scene.schema.json'), 'utf8')) as { properties: { terrain: { properties: { sand: { properties: object } } } } };
  expect(Object.keys(s.properties.terrain.properties.sand.properties).sort()).toEqual(Object.keys(SAND).sort());
});
