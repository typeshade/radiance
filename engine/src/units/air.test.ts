// The light in the air (units/air.ts, shaders/lib-air.shade.ts): one medium for every scene, the slices of its volumes, their bytes, and the order in
// which the rays ask the shadow map.
import { describe, expect, test } from 'bun:test';
import { checkScene } from '../store/contract.ts';
import { AIR, airBytes, depthOfSlice, GRID, mediumOf, sliceAt } from './air.ts';

describe('the medium', () => {
  test('of a scene with a plain fog is that fog: its density at the lowest ground, thinning by 0.035 a metre, even', () => {
    const m = mediumOf({ fog: 0.0045 }, -3);
    expect([m.density, m.falloff, m.base, m.uneven, m.motes]).toEqual([0.0045, 0.035, -3, 0, 0]); expect(m.bodies).toEqual([]);
  });
  test('of a scene with an air is what the document says, and the default for the rest', () => {
    const m = mediumOf({ fog: 0.0045, air: { density: 0.02, motes: 1 } }, 7);
    expect([m.density, m.motes, m.base, m.forward, m.reach]).toEqual([0.02, 1, 7, AIR.forward, AIR.reach]);
    expect(mediumOf({ fog: 0, air: { base: 2 } }, 7).base).toBe(2);
  });
});

describe('the volumes', () => {
  test('have slices that begin at the eye, end at the reach and grow without a jump', () => {
    const n = GRID.slices, at = Array.from({ length: n + 1 }, (_, k) => depthOfSlice(k, 60, n));
    expect(at[0]).toBe(0); expect(at[n]).toBeCloseTo(60, 9);
    for (let k = 1; k < n; k++) { const grow = (at[k + 1]! - at[k]!) / (at[k]! - at[k - 1]!); expect(grow).toBeGreaterThan(1); expect(grow).toBeLessThan(1.1); }
    for (const z of [0, 0.3, 4, 59.9]) expect(depthOfSlice(sliceAt(z, 60, n), 60, n)).toBeCloseTo(z, 9);
    expect(sliceAt(500, 60, n)).toBe(n);
  });
  test('fit the bits of a ray and the layers of four sums, and 13 MB at 1920 x 1080 and at 2560 x 1440', () => {
    expect(GRID.slices % 3).toBe(0); expect(GRID.slices).toBeLessThanOrEqual(64);
    expect(airBytes(GRID, [1920, 1080])).toBe(11984640); expect(airBytes(GRID, [2560, 1440])).toBeLessThan(13e6);
  });
  test('ask 16 places of a slice in any 4 x 4 rays, each once (air.shade.ts march)', () => {
    const turn = (x: number, y: number): number => { const e = x ^ y; return ((e & 1) << 3) | ((y & 1) << 2) | (e & 2) | ((y & 2) >> 1); };
    for (const [x0, y0] of [[0, 0], [1, 0], [3, 2], [6, 5]] as const) expect(new Set(Array.from({ length: 16 }, (_, i) => turn(x0 + (i & 3), y0 + (i >> 2)))).size).toBe(16);
  });
  test('have a phase function that sends on what comes in, whichever way it goes (lib-air.shade.ts phaseOf)', () => {
    const phase = (c: number, g: number): number => { const e = 1 + g * g - 2 * g * c; return 0.25 * (0.65 * (1 - g * g) / (e * Math.sqrt(e)) + 0.35); };
    for (const g of [0, 0.4, 0.9]) { let s = 0; const n = 20000; for (let i = 0; i < n; i++) s += phase(-1 + 2 * (i + 0.5) / n, g) * 2 / n * 2 * Math.PI; expect(s).toBeCloseTo(Math.PI, 2); }
  });
});

test('a document with a wrong air is refused with the field\'s name', () => {
  const faults = (air: unknown): string => checkScene({ sky: { fog: 0, air } }).filter((x) => x.startsWith('sky')).join('; ');
  expect(faults({ density: 0.02, falloff: 0, base: -2, color: [1, 0.9, 0.8], forward: 0, uneven: 1, size: 2, drift: [0, -0.1, 0], streaks: 1, around: 0.5, reach: 60, motes: 1, bodies: [{ at: [0, 9, 0], size: [5, 5, 5], density: 0.02 }] })).toBe('');
  expect(faults({ density: -1 })).toContain('sky.air.density: 0 to 1, not -1'); expect(faults({ forward: 1 })).toContain('sky.air.forward');
  expect(faults({ colour: [1, 1, 1] })).toContain('sky.air.colour: not a field of the air'); expect(faults({ color: [1, 2, 1] })).toContain('sky.air.color');
  const b = { at: [0, 0, 0], size: [1, 1, 1], density: 0.1 }; expect(faults({ bodies: [b, b, b, b, b] })).toContain('at most 4'); expect(faults({ bodies: [{ ...b, size: [0, 1, 1] }] })).toContain('sky.air.bodies');
  expect(faults([])).toBe('sky.air: an object');
});
