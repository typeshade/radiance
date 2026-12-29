// The parts of the water's shader that need no binding (shaders/lib-pool.shade.ts), run on the CPU.
// Verifies: Design 0115.2
// Verifies: Design 0115.5
import { expect, test } from 'bun:test';
import { shaderFns } from '../../../tools/shader_cpu.ts';
import { wavesOf } from './waves.ts';

const lib = shaderFns('lib-pool');
const list = (v: unknown): number[] => Array.from(v as ArrayLike<number>);
const NONE = [0, 0];

test('the slope of a ripple is the difference of its heights', () => {
  for (const [i, w] of wavesOf(0.01, 0.8, 6, 3).entries()) {
    const wave = [w.kx, w.kz, w.crest, 0.7 * i], h = 1e-4;
    for (const [x, z] of [[0.1, 0.2], [-1.3, 0.45], [2.2, -0.9]] as const) {
      const at = (dx: number, dz: number): number => list(lib['ripple']!([x + dx, z + dz], wave, NONE, NONE))[0]!, [, sx, sz, lost] = list(lib['ripple']!([x, z], wave, NONE, NONE));
      const steep = w.crest * Math.hypot(w.kx, w.kz);
      expect(Math.abs((at(h, 0) - at(-h, 0)) / (2 * h) - sx!)).toBeLessThan(1e-3 * steep); expect(Math.abs((at(0, h) - at(0, -h)) / (2 * h) - sz!)).toBeLessThan(1e-3 * steep);
      expect(lost).toBe(0);
    }
  }
});
test('a ripple smaller than a pixel goes, and the variance of its slope stays', () => {
  const k = 20, crest = 0.004, all = 0.25 * (crest * k) ** 2, of = (pixel: number): number[] => list(lib['ripple']!([0.3, 0], [k, 0, crest, 0], [pixel, 0], [0, pixel]));
  const wide = of(1), near = of(0.001);
  expect(Math.hypot(wide[0]!, wide[1]!)).toBeLessThan(1e-9); expect(wide[3]! / all).toBeCloseTo(1, 6);
  expect(near[3]! / all).toBeLessThan(0.001);
  // half gone: what shows and what is lost make the whole
  const half = of(0.06), shown = Math.hypot(half[0]! / crest, half[1]! / (crest * k)); expect(shown).toBeGreaterThan(0.5); expect(shown).toBeLessThan(0.9); expect(half[3]! / all + shown * shown).toBeCloseTo(1, 5);
});

// ---- the walk, over the depth picture of one wall. The eye is at 0 and looks along -z, x and y of a picture are -1..1 for 45 degrees to each side
const NEAR = 0.15, FAR = 3000, depthOf = (z: number): number => FAR / (FAR - NEAR) * (1 - NEAR / z);
const trial = shaderFns('lib-pool.trial', `"use typeshade";
import { walk, inPicture } from "./lib-pool.shade.ts";
/** wall: the plane x * wall.x + y * wall.y + z = -wall.z, seen where y is over wall.w; behind it is the sky */
export function overWall(from: vec3, way: vec3, steps: i32, start: f32, wall: vec4): vec4 {
  return walk(from, way, steps, start, 0.35, (at) => {
    const away = wall.z / (1. - wall.x * at.x - wall.y * at.y);
    return select(1., 3000. / 2999.85 * (1. - 0.15 / away), at.y > wall.w);
  });
}
/** a post before the wall: a ray may go by behind it */
export function pastPost(from: vec3, way: vec3, steps: i32, post: vec2, wall: f32): vec4 {
  return walk(from, way, steps, 0.5, 0.35, (at) => {
    const away = select(wall, 2., at.x > post.x && at.x < post.y);
    return 3000. / 2999.85 * (1. - 0.15 / away);
  });
}
export function stays(from: vec2, way: vec2): f32 { return inPicture(from, way); }`);
type V3 = readonly [number, number, number];
const seen = (p: V3): number[] => [p[0] / -p[2], p[1] / -p[2], depthOf(-p[2])];
/** a ray from p along d, as the shader gives it to the walk: a line of the picture that ends at its edge */
function line(p: V3, d: V3): { from: number[]; way: number[] } {
  const t = d[2] > 0 ? (-p[2] - NEAR) / d[2] : 1000, a = seen(p), b = seen([p[0] + d[0] * t, p[1] + d[1] * t, p[2] + d[2] * t]), way = b.map((v, k) => v - a[k]!), part = trial['stays']!(a.slice(0, 2), way.slice(0, 2)) as number;
  return { from: a, way: way.map((v) => v * part) };
}
test('a walk over the picture of one wall meets the wall within one pixel', () => {
  const H = 540;   // pixels of half a picture of 1080
  let met = 0;
  for (const lean of [[0, 0], [0.3, 0], [-0.4, 0.25], [0, -0.3]] as const) for (const dir of [[0, 0.3, -1], [0.4, 0.2, -1], [-0.5, 0.45, -0.7], [0.15, 0.08, -1]] as const) for (const steps of [24, 16]) for (const start of [0, 0.5, 1]) {
    const p: V3 = [0.4, -1, -4], away = 9, l = Math.hypot(...dir), d = dir.map((v) => v / l) as unknown as V3;
    // the wall is x * lean.x + y * lean.y - z = away
    const s = (away - (p[0] * lean[0] + p[1] * lean[1] - p[2])) / (d[0] * lean[0] + d[1] * lean[1] - d[2]), true_ = seen([p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s]);
    if (s < 0 || Math.max(Math.abs(true_[0]!), Math.abs(true_[1]!)) > 0.98) continue;
    const r = line(p, d), got = list(trial['overWall']!(r.from, r.way, steps, start, [-lean[0], -lean[1], away, -2]));
    expect(got[3]).toBe(1); expect(Math.hypot(got[0]! - true_[0]!, got[1]! - true_[1]!) * H).toBeLessThan(1); met++;
  }
  expect(met).toBeGreaterThan(60);
});
test('a walk that finds nothing says so, and ends where the line ends', () => {
  const r = line([0, -1, -4], [0, 0.6, -0.8]), got = list(trial['overWall']!(r.from, r.way, 24, 0.5, [0, 0, 9, 2]));
  expect(got[3]).toBe(0); for (let k = 0; k < 2; k++) expect(got[k]).toBeCloseTo(r.from[k]! + r.way[k]!, 6);
});
test('a walk goes by behind a thin post and meets the wall after it', () => {
  // (the post is 2 m from the eye, the ray 4 m and more: what lies 2 m behind a surface has not met it)
  const p: V3 = [-1.6, -0.5, -4], d: V3 = [0.6, 0.1, -0.79], r = line(p, d), s = (9 - 4) / 0.79, want = seen([p[0] + d[0] * s, p[1] + d[1] * s, -9]);
  const got = list(trial['pastPost']!(r.from, r.way, 24, [-0.2, -0.05], 9)); expect(got[3]).toBe(1); expect(Math.hypot(got[0]! - want[0]!, got[1]! - want[1]!) * 540).toBeLessThan(1);
});
test('a walk meets a wall that leans over the water, whatever part of a step it begins with', () => {
  // (the wall comes toward the eye by 1.5 m a metre up: over one step it changes more than the ray does)
  for (let start = 0; start <= 1; start += 0.05) {
    const p: V3 = [0, -1, -4], d: V3 = [0.05, 0.62, -0.78], r = line(p, d), away = 9, s = (away - (p[1] * 1.5 - p[2])) / (d[1] * 1.5 - d[2]), want = seen([p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s]);
    const got = list(trial['overWall']!(r.from, r.way, 16, start, [0, -1.5, away, -2])); expect(got[3]).toBe(1); expect(Math.hypot(got[0]! - want[0]!, got[1]! - want[1]!) * 540).toBeLessThan(1);
  }
});
test('a ray that meets the wall behind a post takes the wall where it comes out, and not the sky', () => {
  // (the wall is 5 m off and the post hides the place where the ray meets it)
  const p: V3 = [-1.6, -0.5, -4], d: V3 = [0.6, 0.1, -0.79], r = line(p, d), s = 1 / 0.79, x = (p[0] + d[0] * s) / 5, got = list(trial['pastPost']!(r.from, r.way, 24, [x - 0.05, x + 0.05], 5));
  expect(got[3]).toBe(1); expect(got[0]!).toBeGreaterThan(x + 0.05); expect(got[0]!).toBeLessThan(x + 0.25);
});
