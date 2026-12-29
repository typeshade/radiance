// The cone of the sun and the map of the casters (shaders/lib-casters.shade.ts, casters.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { edgeFor, edgeValue, fourMaps } from '../frame/near-maps.ts';
import { cellsOf } from './casters.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';

const lib = shaderFns('lib-casters'), map = shaderFns('casters'), disc = shaderFns('math/disc');
const texel = 0.031, spot = { uv: [0, 0], ref: 0.5, size: 2048, texel, metre: 0.005, layer: 0, mid: [0, 0] };
const cone = (place: number) => ({ spot, tilt: [0, 0], over: 0, place, way: { way: [1, 0] }, own: 0, odd: false, a: [0, 0], b: [0, 0] });

test('the switch: the draws know the edge by one number, and the cone reads that less one. Without the temporal filter the soft edge stands in', () => {
  const reads = (edge: 'soft' | 'narrow' | 'rays' | 'rays2', gathered: boolean): number => lib['coneReads']!(edgeValue(edge, gathered)) as number;
  expect([reads('rays', true), reads('rays2', true), reads('soft', true), reads('narrow', true)]).toEqual([4, 8, 0, 0]);
  expect([edgeValue('rays', false), edgeValue('rays2', false), edgeValue('soft', false), edgeValue('narrow', false)]).toEqual([1, 1, 1, 0]);
  const own = (soft: number, gathered: boolean): number => edgeValue(edgeFor({ soft }), gathered);
  expect([own(1, true), own(1, false), own(0, true), own(0, false)]).toEqual([5, 1, 0, 0]); expect(edgeFor({ soft: 1 }, 'soft')).toBe('soft');
  expect([fourMaps({ name: 'desktop', soft: 1 }, 'rays'), fourMaps({ name: 'phone', soft: 0 }, 'rays')]).toEqual([true, false]);
});

test('SunCone radius: the edge is as wide as the disc of the sun is over the way to the caster, and a caster close by keeps the grid from showing', () => {
  const radius = (place: number, mean: number): number => lib['SunCone_radius']!(cone(place), mean) as number;
  expect(radius(0, 30) * texel).toBeCloseTo(30 * 0.004625, 3); expect(radius(12, 42)).toBeCloseTo(radius(0, 30), 9);
  expect(radius(0, 0)).toBeCloseTo(0.25, 9); expect(radius(5, 1)).toBeCloseTo(0.25, 9);
  for (let h = 0; h < 34; h += 0.1) expect(radius(0, h + 0.1)).toBeGreaterThan(radius(0, h));
});

test('SunCone along and above: a surface gets nearer to the sun along the map as its slope says, and the spot lies over it by most of what it was moved', () => {
  // (a map 64 m wide and 200 m deep, the sun straight above: u is x, v is z, and a metre up is 1/200 of the depth)
  const map = [1 / 32, 0, 0, 0, 0, 0, -1 / 200, 0, 0, -1 / 32, 0, 0, 0, 0, 0.5, 1], root = Math.SQRT1_2;
  const along = (n: number[]): number[] => Array.from(lib['SunCone_along']!(map, n) as number[]), above = (n: number[]): number => lib['SunCone_above']!(map, n, texel) as number;
  expect(along([0, 1, 0]).map(Math.abs)).toEqual([0, 0]);
  const slope = along([-root, root, 0]); expect(slope[0]).toBeCloseTo(64 / 200, 6); expect(slope[1]).toBeCloseTo(0, 6);
  expect(along([-1, 0.01, 0])[0]).toBeCloseTo(6 * 64 / 200, 6);
  expect(above([0, 1, 0]) * 200).toBeCloseTo(1.35 * texel, 6); expect(above([-root, root, 0]) * 200).toBeCloseTo(1.35 * texel / root, 6);
});

test('lightOf: what the narrow reads say that no high caster hides. The wide ones stand in where one hides them all, and there is no more than all the light', () => {
  const share = (open: number, both: number, clear: number): number => (lib['lightOf']!(0.4, 0.4 * open, both, clear) as number) / 0.4;
  expect(share(0.3, 1, 1)).toBe(1); expect(share(0.3, 0.25, 1)).toBeCloseTo(0.25, 9); expect(share(0.3, 0, 0)).toBeCloseTo(0.3, 9); expect(share(1, 0.5, 0.5)).toBeCloseTo(1, 9);
  for (let clear = 0; clear <= 1; clear += 0.05) for (let part = 0; part <= 1; part += 0.1) { const s = share(0.5, clear * part, clear); expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThanOrEqual(1); }
});

test('casters reaches: a caster counts as far off as the disc of the sun lies at its height, and nothing below the ground does', () => {
  const reaches = (up: number, far: number): boolean => map['reaches']!(up, far, texel) as boolean;
  expect(reaches(0.1, 1.4)).toBe(true); expect(reaches(0.1, 3)).toBe(false); expect(reaches(-0.1, 0)).toBe(false); expect(reaches(30, 5.9)).toBe(true); expect(reaches(30, 6.1)).toBe(false);
});

test('cellsOf: the cells under the tiles of the part, and a group more on each side where the map goes on', () => {
  const of = (first: number, groups: number) => { const out = { first: [0, 0], groups: [0, 0] }; cellsOf(out, { first: [first, first], groups: [groups, groups] }, 1024); return [out.first[0], out.groups[0]]; };
  expect(of(80, 3)).toEqual([152, 8]); expect(of(0, 2)).toEqual([0, 5]); expect(of(496, 2)).toEqual([984, 5]); expect(of(0, 64)).toEqual([0, 128]); expect(of(40, 0)).toEqual([72, 0]);
});

test('Disc quarter, eighth and wound: a quarter and an eighth of a turn, and places that are even over the disc', () => {
  const quarter = disc['Disc_quarter']!({ way: [1, 0] }) as { way: ArrayLike<number> }; expect(quarter.way[0]).toBeCloseTo(0, 9); expect(quarter.way[1]).toBe(1);
  const eighth = disc['Disc_eighth']!({ way: [1, 0] }) as { way: ArrayLike<number> }; expect(eighth.way[0]).toBeCloseTo(Math.SQRT1_2, 7); expect(eighth.way[1]).toBeCloseTo(Math.SQRT1_2, 7);
  let square = 0; const mid = [0, 0], n = 400; for (let k = 0; k < n; k++) { const p = Array.from(disc['wound']!((k + 0.5) / n, 5) as number[]); mid[0]! += p[0]! / n; mid[1]! += p[1]! / n; square += (p[0]! ** 2 + p[1]! ** 2) / n; }
  expect(square).toBeCloseTo(0.5, 3); expect(Math.hypot(...mid)).toBeLessThan(0.05);
});
