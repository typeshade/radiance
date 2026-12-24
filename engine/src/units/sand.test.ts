// Bare ground: the uniform that the shader reads, the bytes of the reliefs, and the rules of `terrain.sand`.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkScene } from '../store/contract.ts';
import { lookOf, SAND, SAND_BYTES, sandValues } from './sand.ts';

test('the look: the defaults under what the scene says', () => {
  expect(lookOf({})).toEqual(SAND);
  expect(lookOf({ ripples: 0, wind: [0, 1] })).toEqual({ ...SAND, ripples: 0, wind: [0, 1] });
});

test('the uniform: a unit wind, the ripple against 0.1 m, the metres of the ground texture', () => {
  const v = sandValues(lookOf({ wind: [3, 4], ripple: 0.2, seed: 2, stone: [1, 0.5, 0.25] }), 2.5);
  expect(v.wind.slice(0, 2)).toEqual([0.6, 0.8]); expect(v.wind[3]).toBeCloseTo(2, 12);
  expect(v.share).toEqual([SAND.ripples, SAND.crust, SAND.gravel, SAND.grain]);
  expect(v.look).toEqual([SAND.patches, SAND.damp, SAND.reach, SAND.glints]);
  expect(v.stone).toEqual([1, 0.5, 0.25, 2.5]);
  expect(v.more[0]).not.toBe(sandValues(lookOf({ seed: 3 }), 2.5).more[0]);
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
  expect(of({}, { grounds: ['a', 'b'] }).join()).toContain('one ground');
  expect(of({}, { mix: { layers: [] } }).join()).toContain('no terrain.mix');
  // the schema names the same fields
  const s = JSON.parse(readFileSync(join(import.meta.dir, '../../docs/scene.schema.json'), 'utf8')) as { properties: { terrain: { properties: { sand: { properties: object } } } } };
  expect(Object.keys(s.properties.terrain.properties.sand.properties).sort()).toEqual(Object.keys(SAND).sort());
});
