// The cone of the sun and the map of the casters (shaders/lib-casters.shade.ts, casters.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { cellsOf, pictureIn } from './casters.ts';
import { turnOf } from './contact.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';

const lib = shaderFns('lib-casters'), sun = shaderFns('lib-sun'), map = shaderFns('casters');
const texel = 0.031, spots = { u: [0, 0, 0, 0], v: [0, 0, 0, 0], ref: [0.5, 0.5, 0.5, 0.5], layer: [0, 2, 3, 4], size: 2048 };
const cone = (place: number, turn = 0.0175, out = 0.5) => ({ spots, uv: [0, 0], texel, plane: { tilt: [0, 0], over: 0 }, metre: 0.005, place, turn, out, a: [0, 0], b: [0, 0] });

test('SunCone radius: the edge is as wide as the disc of the sun is over the way to the caster, and a caster close by keeps the grid from showing', () => {
  const radius = (place: number, mean: number): number => lib['SunCone_radius']!(cone(place), mean) as number;
  expect(radius(0, 30) * texel).toBeCloseTo(Math.hypot(30 * 0.004625, texel), 9); expect(radius(12, 42)).toBeCloseTo(radius(0, 30), 9);
  expect(radius(0, 0)).toBeCloseTo(1, 9); expect(radius(5, 1)).toBeCloseTo(1, 9);
  for (let h = 0; h < 34; h += 0.1) expect(radius(0, h + 0.1)).toBeGreaterThan(radius(0, h));
});

test('SunPlane along and above: a surface gets nearer to the sun along the map as its slope says, and the spot lies over it by most of what it was moved', () => {
  // (a map 64 m wide and 200 m deep, the sun straight above: u is x, v is z, and a metre up is 1/200 of the depth)
  const map = [1 / 32, 0, 0, 0, 0, 0, -1 / 200, 0, 0, -1 / 32, 0, 0, 0, 0, 0.5, 1], root = Math.SQRT1_2;
  const along = (n: number[]): number[] => Array.from(sun['SunPlane_along']!(map, n) as number[]), above = (n: number[]): number => sun['SunPlane_above']!(map, n, texel) as number;
  expect(along([0, 1, 0]).map(Math.abs)).toEqual([0, 0]);
  const slope = along([-root, root, 0]); expect(slope[0]).toBeCloseTo(64 / 200, 6); expect(slope[1]).toBeCloseTo(0, 6);
  expect(along([-1, 0.01, 0])[0]).toBeCloseTo(6 * 64 / 200, 6);
  expect(above([0, 1, 0]) * 200).toBeCloseTo(1.35 * texel, 6); expect(above([-root, root, 0]) * 200).toBeCloseTo(1.35 * texel / root, 6);
});

test('SunCone ring: the fours of a question lie evenly over the disc, each four across its middle, and no two of its reads are at one place', () => {
  for (const fours of [1, 2, 4]) {
    const all: number[][] = []; for (let k = 0; k < fours; k++) { const q = lib['SunCone_ring']!(cone(0), k, fours, [0, 0.125, 0.0625, 0.1875][k]!, 3) as { x: ArrayLike<number>; y: ArrayLike<number> }; for (let i = 0; i < 4; i++) all.push([q.x[i]!, q.y[i]!]); }
    for (const axis of [0, 1]) expect(all.reduce((a, p) => a + p[axis]!, 0)).toBeCloseTo(0, 5);
    expect(all.reduce((a, p) => a + Math.hypot(...p) ** 2, 0) / all.length).toBeCloseTo(4.5, 4);   // (half the square of the radius, as over a full disc)
    let least = 9; all.forEach((p, i) => all.forEach((q, k) => { if (k > i) least = Math.min(least, Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!)); })); expect(least).toBeGreaterThan(0.9);
  }
});

test('SunCone ring with turns: over the frames the reads of a texel lie evenly over the whole disc', () => {
  const now = [0, 0, 0, 0]; let square = 0, x = 0, y = 0, n = 0, inner = 0; for (let f = 0; f < 200; f++) { turnOf(f, now); const [turn, , , out] = now as [number, number, number, number]; for (let k = 0; k < 2; k++) { const q = lib['SunCone_ring']!(cone(0, turn / 4, out), k, 2, [0, 0.125][k]!, 1) as { x: ArrayLike<number>; y: ArrayLike<number> }; for (let i = 0; i < 4; i++) { const r = Math.hypot(q.x[i]!, q.y[i]!); square += r * r; x += Math.abs(q.x[i]!); y += Math.abs(q.y[i]!); if (r < 0.5) inner++; n++; expect(r).toBeLessThanOrEqual(1); } } }
  expect(square / n).toBeCloseTo(0.5, 1); expect(inner / n).toBeCloseTo(0.25, 1); expect(x / y).toBeCloseTo(1, 1);
});

test('Told sun: the high casters leave a share, and the low ones that part of it which the reads past the high ones have. Where none is past them the low ones take nothing', () => {
  const sun = (high: number, free: number, clear: number): number => lib['Told_sun']!({ high, free, clear, reads: 0 }) as number;
  expect(sun(0.4, 1, 1)).toBeCloseTo(0.4, 9); expect(sun(0.4, 0.25, 1)).toBeCloseTo(0.1, 2); expect(sun(0.4, 0, 0)).toBeCloseTo(0.4, 9); expect(sun(0, 0, 1)).toBe(0);
  for (let clear = 0; clear <= 1; clear += 0.05) for (let part = 0; part <= 1; part += 0.1) { const s = sun(0.5, clear * part, clear); expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThanOrEqual(0.5 + 1e-9); }
});

test('Casters left: the light goes to none over a part of a tile, for the places below the casters that hide the sun', () => {
  const left = (hidden: number, height: number, place: number): number => lib['Casters_left']!({ hidden, cover: hidden * height + (1 - hidden) * -1000 }, place) as number;
  expect(left(1, 12, 0)).toBeCloseTo(0, 6); expect(left(0.8, 12, 0)).toBeCloseTo(0.5, 6); expect(left(0.5, 12, 0)).toBe(1); expect(left(1, 12, 13)).toBe(1); expect(left(0.9, 12, 13)).toBe(1); expect(left(0, 0, 0)).toBe(1);
});

test('Casters shift: a place of the world keeps its tile and its place in it while the near map goes with the eye, by whole and half texels', () => {
  const size = 2048; let least = 9, most = -9;
  for (let step = -40; step < 40; step++) {
    // (the map begins at `from` texels of the world. The noise is that of numbers of 32 bits)
    const from = [step / 2, 300 - step / 2], map = new Array<number>(16).fill(0); map[12] = -(from[0]! + 1e-4) * 2 / size; map[13] = (from[1]! - 1e-4) * 2 / size;
    const [x, y] = Array.from(lib['Casters_shift']!(map, size) as ArrayLike<number>) as [number, number]; least = Math.min(least, x, y); most = Math.max(most, x, y);
    // the place 7.25, 311.5 of the world, in tiles of the map: the part of a tile stays
    const part = (k: number, v: number): number => (((v - from[k]! + size / 2 + [x, y][k]!) / 4) % 1 + 1) % 1; expect(part(0, 7.25)).toBeCloseTo(7.25 / 4 % 1, 9); expect(part(1, 311.5)).toBeCloseTo(311.5 / 4 % 1, 9);
  }
  expect([least, most]).toEqual([0, 3.5]);
});

test('casters reaches: a caster counts as far off as the disc of the sun lies at its height, and nothing below the ground does', () => {
  const reaches = (up: number, far: number): boolean => map['reaches']!(up, far, texel) as boolean;
  expect(reaches(0.1, 1.4)).toBe(true); expect(reaches(0.1, 3)).toBe(false); expect(reaches(-0.1, 0)).toBe(false); expect(reaches(30, 5.9)).toBe(true); expect(reaches(30, 6.1)).toBe(false);
});

test('pictureIn: the part of the map that holds the eye and the corners of the picture, in whole groups', () => {
  // (a map 64 m wide over the origin, the sun straight above, the eye looks along x)
  const map = [1 / 32, 0, 0, 0, 0, 0, -1 / 200, 0, 0, -1 / 32, 0, 0, 0, 0, 0.5, 1], out = { first: [0, 0], groups: [0, 0] };
  pictureIn(out, map, [0, 2, 0], [0, 0, 1], [0, 0.5, 0], [1, 0, 0], 30, 512); const at = (k: number, uv: number): boolean => uv * 512 >= out.first[k]! && uv * 512 <= out.first[k]! + out.groups[k]! * 8;
  expect([at(0, 0.5), at(0, 0.5 + 30 / 64), at(1, 0.5 - 30 / 64), at(1, 0.5 + 30 / 64)]).toEqual([true, true, true, true]); expect(at(0, 0.4)).toBe(false); expect(out.first.every((v) => v % 8 === 0)).toBe(true);
});

test('cellsOf: the cells under the tiles of the part, and a group more on each side where the map goes on', () => {
  const of = (first: number, groups: number) => { const out = { first: [0, 0], groups: [0, 0] }; cellsOf(out, { first: [first, first], groups: [groups, groups] }, 1024); return [out.first[0], out.groups[0]]; };
  expect(of(80, 3)).toEqual([152, 8]); expect(of(0, 2)).toEqual([0, 5]); expect(of(496, 2)).toEqual([984, 5]); expect(of(0, 64)).toEqual([0, 128]); expect(of(40, 0)).toEqual([72, 0]);
});
