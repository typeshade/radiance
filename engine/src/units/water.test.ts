// The optics of still water (shaders/lib-water.shade.ts): the shader's own functions, run on the CPU against numbers that are found another way.
// The CPU tier computes in f64, so this holds the formulas and not the rounding of a device.
// Verifies: Design 0115.2
import { expect, test } from 'bun:test';
import { shaderFns } from '../../tools/shader_cpu.ts';

type V3 = readonly [number, number, number];
interface Water { absorb: V3; scatter: V3; index: number; variance: number }
const lib = shaderFns('lib-water');
/** Clear water at 680, 550 and 440 nm, 1/m: Kw of Morel and Maritorena 2001, table 2 */
const CLEAR: V3 = [0.46543, 0.05746, 0.00885];
const SPRING: V3 = [0.02, 0.05, 0.05];
const water = (o: Partial<Water> = {}): Water => ({ absorb: CLEAR, scatter: [0, 0, 0], index: 1.33, variance: 0, ...o });
const num = (f: string, ...a: unknown[]): number => lib['Water_' + f]!(...a) as number;
const vec = (f: string, ...a: unknown[]): number[] => Array.from(lib['Water_' + f]!(...a) as number[]);
const near = (a: readonly number[], b: readonly number[], by = 1e-12): void => { expect(a.length).toBe(b.length); a.forEach((x, i) => expect(Math.abs(x - b[i]!)).toBeLessThanOrEqual(by)); };
const RAD = Math.PI / 180;
/** Fresnel by the two angles, sin^2(i - t) / sin^2(i + t) and the same with tan. The shader has the form with cosines. rise: the angle to the surface */
const fresnel = (rise: number, n = 1.33): number => { const i = Math.PI / 2 - rise, t = Math.asin(Math.sin(i) / n); return 0.5 * ((Math.sin(i - t) / Math.sin(i + t)) ** 2 + (Math.tan(i - t) / Math.tan(i + t)) ** 2); };
/** a direction: its angle over the horizon and its turn about the vertical, in degrees */
const dir = (rise: number, turn = 0): V3 => [Math.cos(rise * RAD) * Math.cos(turn * RAD), Math.sin(rise * RAD), Math.cos(rise * RAD) * Math.sin(turn * RAD)];
const UP: V3 = [0, 1, 0];

test('a flat surface mirrors the shares of the table in design record 0115', () => {
  for (const [eye, along, percent] of [[4.35, 11.4, 12], [4.35, 22.6, 32], [2.5, 14, 34], [11.5, 4, 2]] as const) {
    const share = num('mirrored', water(), eye / Math.hypot(eye, along));
    expect(share).toBeCloseTo(fresnel(Math.atan2(eye, along)), 12);
    expect(Math.round(share * 100)).toBe(percent);
  }
});
test('the mirrored share is ((n - 1) / (n + 1))^2 straight down, 1 along the surface, and falls between them', () => {
  for (const n of [1.33, 1.5]) {
    const w = water({ index: n }); let last = num('mirrored', w, 0);
    expect(last).toBeCloseTo(1, 12); expect(num('mirrored', w, 1)).toBeCloseTo(((n - 1) / (n + 1)) ** 2, 12);
    expect(num('mirrored', w, -0.5)).toBe(last);
    for (let c = 0.01; c < 1; c += 0.01) { const share = num('mirrored', w, c); expect(share).toBeLessThan(last); last = share; }
  }
});
test('the mean share with no ripple is the exact one, less than 0.061 over it and less than 0.010 under it', () => {
  let over = 0, under = 0;
  for (let c = 0.001; c < 1; c += 0.001) { const d = num('mirroredMean', water(), c) - fresnel(Math.asin(c)); over = Math.max(over, d); under = Math.min(under, d); }
  // (the form of Schlick has this error at an index of 1.33. The limits below 0.059 and above -0.009 hold the numbers of the comment in the shader)
  expect(over).toBeGreaterThan(0.059); expect(over).toBeLessThan(0.061); expect(under).toBeLessThan(-0.009); expect(under).toBeGreaterThan(-0.01);
  expect(num('mirroredMean', water(), 1)).toBeCloseTo((0.33 / 2.33) ** 2, 12); expect(num('mirroredMean', water(), 0)).toBeCloseTo(1, 3);
});
test('the mean share is within 0.05 of a sum over the ripples that the eye sees', () => {
  for (const sigma of [0.02, 0.05, 0.1, 0.2]) for (const rise of [3, 5, 10, 20, 45, 90]) {
    const eye = dir(rise), n = 120; let sum = 0, seen = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = -5 + 10 * (i + 0.5) / n, y = -5 + 10 * (j + 0.5) / n, faces = eye[1] - x * sigma * eye[0];
      if (faces <= 0) continue;
      const weight = Math.exp(-0.5 * (x * x + y * y)) * faces, c = faces / Math.sqrt(1 + sigma * sigma * (x * x + y * y));
      sum += weight * (c > 1 - 1e-9 ? (0.33 / 2.33) ** 2 : fresnel(Math.asin(c))); seen += weight;
    }
    expect(Math.abs(num('mirroredMean', water({ variance: sigma * sigma }), eye[1]) - sum / seen)).toBeLessThan(0.05);
  }
});
test('the mean share has the numbers of the published fit', () => {
  // R + (1 - R) (1 - c)^(5 exp(-2.69 s)) / (1 + 22.7 s^1.5), with R = (0.33 / 2.33)^2
  for (const [sigma, rise] of [[0.1, 10], [0.1, 20], [0.2, 10], [0.2, 20]] as const) {
    const low = (0.33 / 2.33) ** 2, want = low + (1 - low) * (1 - Math.sin(rise * RAD)) ** (5 * Math.exp(-2.69 * sigma)) / (1 + 22.7 * sigma ** 1.5);
    expect(num('mirroredMean', water({ variance: sigma * sigma }), Math.sin(rise * RAD))).toBeCloseTo(want, 9);
  }
});

test('the light that is left after 0, 1 and 2 m is that of the formula, with both what is absorbed and what is sent back', () => {
  const w = water({ scatter: SPRING });
  for (const way of [0, 1, 2]) near(vec('left', w, way), [0, 1, 2].map((k) => Math.exp(-(CLEAR[k]! + SPRING[k]!) * way)));
});
test('1 m down and 1 m up of clear water keep 39, 89 and 98 % of red, green and blue', () => {
  const down = vec('left', water(), 1);
  expect(down.map((x) => Math.round(x * x * 100))).toEqual([39, 89, 98]);
  near(vec('left', water(), 2), down.map((x) => x * x));
});

test('the light that is sent back is the sum over the way, with the way of the light down through the water', () => {
  for (const [way, view, light] of [[0.3, 0.7, 0.9], [2, 1, 0.66], [15, 0.8, 1]] as const) {
    const n = 20000, sum = [0, 0, 0];
    for (let i = 0; i < n; i++) { const l = way * (i + 0.5) / n, both = l + l * view / light; for (const k of [0, 1, 2]) sum[k]! += Math.PI * SPRING[k]! / (2 * Math.PI) * Math.exp(-(CLEAR[k]! + SPRING[k]!) * both) * way / n; }
    near(vec('sentBack', water({ scatter: SPRING }), way, view, light), sum, 1e-6);
  }
});
test('no light comes back from a way of 0 or from water that sends none back, and more comes from a longer way', () => {
  const w = water({ scatter: SPRING });
  expect(vec('sentBack', w, 0, 0.8, 0.9)).toEqual([0, 0, 0]); expect(vec('sentBack', water(), 5, 0.8, 0.9)).toEqual([0, 0, 0]);
  expect(vec('sentBack', water({ absorb: [0, 0, 0] }), 5, 0.8, 0.9)).toEqual([0, 0, 0]);
  let last = [0, 0, 0];
  for (const way of [0.01, 0.1, 0.5, 1, 3, 10, 30]) { const now = vec('sentBack', w, way, 0.8, 0.9); for (const k of [0, 1, 2]) expect(now[k]!).toBeGreaterThan(last[k]!); last = now; }
});
test('very deep water sends back half of scatter over the loss on both ways', () => {
  near(vec('sentBack', water({ scatter: SPRING }), 1e5, 0.8, 0.9), [0, 1, 2].map((k) => 0.5 * SPRING[k]! / ((CLEAR[k]! + SPRING[k]!) * (1 + 0.8 / 0.9))));
  // (water that absorbs nothing, with the sun and the eye overhead: a quarter, whatever its scatter)
  near(vec('sentBack', water({ absorb: [0, 0, 0], scatter: SPRING }), 1e5, 1, 1), [0.25, 0.25, 0.25]);
});

test('the glint over all directions to the eye is the share that the surface mirrors of the light that falls on it', () => {
  // (the shares are times pi. High suns and low ripples, where one ripple hides almost nothing from another)
  for (const [variance, rise] of [[0.001, 90], [0.001, 50], [0.004, 60]] as const) {
    const w = water({ variance }), sun = dir(rise); let sum = 0;
    const n = 500, m = 720;
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) { const up = (i + 0.5) / n, flat = Math.sqrt(1 - up * up), a = 2 * Math.PI * (j + 0.5) / m; sum += num('glint', w, UP, [flat * Math.cos(a), up, flat * Math.sin(a)], sun) * up; }
    const mirrored = sum * 2 * Math.PI / (n * m) / Math.PI;
    expect(Math.abs(mirrored / (Math.sin(rise * RAD) * fresnel(Math.min(rise, 89.999) * RAD)) - 1)).toBeLessThan(0.015);
  }
});
test('the glint is finite and not negative at each angle, and 0 for a sun that is not over the surface', () => {
  const tilted = dir(80, 30);
  let lit = 0;
  for (const variance of [0, 0.001, 0.05]) for (const normal of [UP, tilted]) for (const eye of [-20, 0, 0.001, 1, 30, 90]) for (const sun of [-90, -20, -0.001, 0, 0.001, 1, 30, 90]) for (const turn of [0, 1, 90, 180]) {
    const s = dir(sun), g = num('glint', water({ variance }), normal, dir(eye, turn), s);
    expect(Number.isFinite(g)).toBe(true); expect(g).toBeGreaterThanOrEqual(0); if (g > 0) lit++;
    if (normal === UP && sun <= 0) expect(g).toBe(0);
  }
  expect(lit).toBeGreaterThan(50);
  // (an eye and a sun in opposite directions have no direction in the middle)
  for (const [eye, sun] of [[[1, 0, 0], [-1, 0, 0]], [[0, -1, 0], [0, 1, 0]]]) expect(num('glint', water(), UP, eye, sun)).toBe(0);
});
test('with no ripple the glint has the least variance, and is never brighter than the disc of the sun in a flat mirror', () => {
  const peak = (rise: number): number => num('glint', water(), UP, dir(rise, 180), dir(rise));
  // (at 20 degrees no ripple hides another, so the peak is F / (2 v) / (4 sin(rise)))
  expect(Math.abs(peak(20) / (fresnel(20 * RAD) / (2 * 0.00002) / (4 * Math.sin(20 * RAD))) - 1)).toBeLessThan(0.001);
  for (const rise of [0.5, 2, 4]) expect(Math.abs(peak(rise) / (fresnel(rise * RAD) / 0.004675 ** 2) - 1)).toBeLessThan(1e-6);
});
test('the glint is brightest where a flat surface mirrors the sun', () => {
  const w = water({ variance: 0.002 }), at = (rise: number, turn: number): number => num('glint', w, UP, dir(rise, turn), dir(40));
  for (const [rise, turn] of [[40, 170], [40, 190], [50, 180], [32, 180], [40, 0]] as const) expect(at(rise, turn)).toBeLessThan(at(40, 180));
});
test('the glint does not change when the whole scene turns about the vertical', () => {
  const w = water({ variance: 0.01 });
  for (const [eye, sun, tilt] of [[20, 35, 90], [8, 12, 86], [60, 45, 80]] as const) {
    const at = (by: number): number => num('glint', w, dir(tilt, 40 + by), dir(eye, 170 + by), dir(sun, by)), first = at(0);
    expect(first).toBeGreaterThan(0.001);
    for (const by of [37, 90, 211]) expect(Math.abs(at(by) / first - 1)).toBeLessThan(1e-9);
  }
});
test('the glint at low angles and on a tilted surface is the formula of Bruneton with the masking of Smith as a sum', () => {
  /** What the ripples hide from a direction at `rise` over the surface: how far their slope along it goes past the slope of the ray, on the mean, over the slope of the ray */
  const hides = (rise: number, sigma: number): number => { const ray = Math.tan(rise), n = 4000, step = 10 * sigma / n; let s = 0; for (let i = 0; i < n; i++) { const over = (i + 0.5) * step, q = (ray + over) / sigma; s += over * Math.exp(-0.5 * q * q) / (sigma * Math.sqrt(2 * Math.PI)) * step; } return s / ray; };
  const angle = (a: V3, b: V3): number => Math.acos(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
  let hidden = 0;
  for (const [sigma, tilt, eye, turn, sun] of [[0.1, 90, 5, 180, 8], [0.2, 90, 3, 175, 25], [0.2, 90, 60, 90, 40], [0.2, 80, 12, 160, 10], [0.05, 88, 4, 180, 4]] as const) {
    const normal = dir(tilt, 20), e = dir(eye, turn), s = dir(sun), m = [e[0] + s[0], e[1] + s[1], e[2] + s[2]], l = Math.hypot(...m), h: V3 = [m[0]! / l, m[1]! / l, m[2]! / l];
    const lean = angle(h, normal), density = Math.exp(-0.5 * (Math.tan(lean) / sigma) ** 2) / (2 * Math.PI * sigma * sigma), up = Math.PI / 2 - angle(e, normal), high = Math.PI / 2 - angle(s, normal);
    const masking = 1 + hides(up, sigma) + hides(high, sigma); hidden = Math.max(hidden, masking);
    const want = Math.PI * fresnel(Math.PI / 2 - angle(h, e)) * density / (4 * Math.cos(lean) ** 4 * Math.sin(up) * masking);
    // (the shader has an approximation of erfc)
    expect(Math.abs(num('glint', water({ variance: sigma * sigma }), normal, e, s) / want - 1)).toBeLessThan(0.01);
  }
  expect(hidden).toBeGreaterThan(2);
});
