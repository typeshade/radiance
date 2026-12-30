// The soft shadow (shaders/lib-sun.shade.ts), run on the CPU. What needs a shadow map is in tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { TYPESHADE_SRC } from '../../tools/env.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';
import { basis } from '../scene/math.ts';
import { KEPT, NEAR } from './contact.ts';
import { clipOf } from './post.ts';

const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => { texels: Float32Array } };

const sun = shaderFns('lib-sun');

test('nearPart: narrow, the far map takes over at the split, as it did. Soft, little by little over the last tenth before it', () => {
  const part = (away: number, on: boolean): number => sun['nearPart']!(away, 30, on) as number;
  expect([0, 29.9, 30, 30.01, 60].map((a) => part(a, false))).toEqual([1, 1, 1, 0, 0]);
  expect([0, 27, 30, 60].map((a) => part(a, true))).toEqual([1, 1, 0, 0]); expect(part(28.5, true)).toBeCloseTo(0.5, 6);
  for (let a = 26; a < 31; a += 0.02) expect(Math.abs(part(a, true) - part(a + 0.02, true))).toBeLessThan(0.011);
});

/** a picture for the history: the eye at `eye` looks along yaw 0 and the pitch, and `seen` says what the way d (one metre deep) meets: the share of the sun, the depth in metres and the normal. */
function history(eye: readonly [number, number, number], pitch: number, seen: (d: readonly number[]) => readonly [number, number, readonly number[]], cone = false) {
  const [W, H] = KEPT, tex = new CpuTexture(W, NEAR[1] + H, 'r32float'), code = sun['keptCode']! as (s: number, z: number, n: readonly number[]) => number, B = basis(0, pitch), t = Math.tan(0.5);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = ((x + 0.5) / W * 2 - 1) * t * W / H, b = (1 - (y + 0.5) / H * 2) * t, [s, z, n] = seen([0, 1, 2].map((k) => B.f[k]! + B.r[k]! * a + B.u[k]! * b)); tex.texels[(NEAR[1] + y) * W + x] = z > 0 ? code(s, z, n) : 0;
  }
  const was = clipOf(B.r, B.u, B.f, eye, 1, W / H); return (p: readonly number[], n: readonly number[]): number[] => sun['kept']!(p, n, NEAR[1], was, tex, cone) as number[];
}

test('the history knows the shadow of a surface where it was, and nothing of another surface or of what was not in the picture', () => {
  // a wall 10 m off, in the shade right of its middle, and a post 2 m off before its left side
  const n = [0, 0, 1], at = history([0, 0, 0], 0, (d) => d[0]! < -0.6 ? [1, 2, n] : [d[0]! < 0 ? 1 : 0.25, 10, n]), sunny = at([-1, 0, -10], n), dark = at([1, 0, -10], n);
  expect(sunny[1]).toBe(1); expect(dark[1]).toBe(1); expect(sunny[0]!).toBeCloseTo(1, 2); expect(dark[0]!).toBeCloseTo(0.25, 2);
  expect(at([-8, 0, -10], n)[1]).toBe(0);      // (the post hid it)
  expect(at([1, 0, -8], n)[1]).toBe(0);        // (a surface before the wall)
  expect(at([20, 0, -10], n)[1]).toBe(0);      // (beside the picture)
  expect(at([1, 0, 10], n)[1]).toBe(0);        // (behind the camera)
});

test('the ground behind a low plant does not take the shadow of the plant, and flat ground far off still knows its own', () => {
  // the eye is 1.7 m over the ground. A row of dark blades of 10 cm stands 3 m off, across the way
  const E = 1.7, up = [0, 1, 0], front = [0, 0, 1], at = history([0, E, 0], -0.4, (d) => { const z = -d[2]!, f = 1 / z * 3, y = E + d[1]! * f; return y >= 0 && y < 0.1 ? [0, f, front] : d[1]! < -0.01 ? [1, E / -d[1]!, up] : [0, 0, up]; });
  // the blades hid the ground from 3 m to 3.19 m. A step to the side or ahead shows it
  let hidden = 0; for (let z = 3.005; z < 3.18; z += 0.01) { hidden++; const k = at([0.2, 0, -z], up); expect(k[1]! * (1 - k[0]!)).toBeLessThan(0.02); } expect(hidden).toBeGreaterThan(10);
  for (const z of [2, 2.9, 3.3, 5, 10, 18, 25, 29]) for (const x of [0, 0.37, 1.1]) { const k = at([x, 0, -z], up); expect(k[1]).toBe(1); expect(k[0]!).toBeCloseTo(1, 2); }
  // the blade knows its own shade
  const own = at([0, 0.05, -3], front); expect(own[1]).toBe(1); expect(own[0]!).toBeLessThan(0.01);
});

test('with the cone one texel of the surface is enough, or one of the next four round them', () => {
  // a wall 10 m off, in the shade, with a sunny post before it that ends at x = 0. The wall beside it is seen from the post's rim on
  const n = [0, 0, 1], seen = (d: readonly number[]): readonly [number, number, readonly number[]] => d[0]! < 0 ? [1, 2, n] : [0.25, 10, n], soft = history([0, 0, 0], 0, seen), cone = history([0, 0, 0], 0, seen, true), texel = 10 * 2 * Math.tan(0.5) / KEPT[1];
  // (the rim lies between two texels. So many texels past it:)
  for (const [past, half, one] of [[1, 1, 1], [0.2, 1, 1], [-0.2, 0, 1], [-1.2, 0, 1], [-3, 0, 0]] as const) {
    const at = [past * texel, 0, -10], a = soft(at, n), b = cone(at, n); expect([past, a[1], b[1]]).toEqual([past, half, one]); if (one) expect(b[0]!).toBeCloseTo(0.25, 2);
  }
});

test('the wide reads go along the surface: a trunk that leans off the light does not shade itself, and a caster over it counts', () => {
  // the surface gets 0.002 nearer to the sun with each texel along u, and the spot lies 0.001 over it
  const raise = (x: number[], y: number[], least: number): number[] => Array.from(sun['SunPlane_raise']!({ tilt: [0.002, 0], over: 0.001 }, x, y, least) as ArrayLike<number>).map((v) => Number(v.toFixed(6)));
  expect(raise([2, 0, -2, 1], [0, 2, 0, 5], 0)).toEqual([0.003, 0, 0, 0.001]); expect(raise([2, 0, -2, 1], [0, 2, 0, 5], 0.002)).toEqual([0.003, 0.002, 0.002, 0.002]);
});

test('a texel of the history gives its share back and its distance within 0.4 mm at 1 m and 2 mm at 30 m, for a normal of any way', () => {
  const code = sun['keptCode']! as (s: number, z: number, n: readonly number[]) => number;
  for (const n of [[1, 0, 0], [-0.6, 0.5, -0.62], [0, 1, 0], [0.1, -0.99, 0.1], [0, 0.6, 0.8], [0.2, 0.3, -0.93]]) for (const z of [0.2, 1, 3.3, 30]) for (const s of [0, 0.5, 1]) {
    const c = code(s, z, n), v = Math.abs(c); expect(Number.isInteger(c)).toBe(true); expect(v).toBeLessThan(2 ** 24); expect(Math.fround(c)).toBe(c); expect((v % 256 / 255) ** 2).toBeCloseTo(s, 2); expect(sun['keptShare']!(c)).toBeCloseTo(s, 2); expect(Math.abs(sun['keptFar']!(c) as number - z)).toBeLessThan(0.004 * z + 0.002); expect(sun['keptWith']!(c, s)).toBe(c);
    expect(Math.abs(32 * (Math.floor(v / 1024) / 16383) ** 2 - z)).toBeLessThan(0.0004 * Math.sqrt(z)); expect(n[Math.floor(v / 256) % 4]! * Math.sign(c)).toBeGreaterThan(0.577);
  }
});
