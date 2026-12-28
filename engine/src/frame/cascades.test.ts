import { expect, test } from 'bun:test';
import { ANGLE, BACK, CascadeTurns, PHONE_TURNS, SUNNED } from './cascades.ts';
import { farMap, FRAME_DEFAULTS, frameValues, SUN, ZD } from './uniforms.ts';
import { planesOf } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

const cam = (o: Partial<Camera> = {}): Camera => ({ pos: [0, 2, 0], yaw: 0, pitch: 0, fov: Math.PI / 3, eye: 2, aspect: 16 / 9, height: 1080, ...o });
const mats = (k: number): Float32Array[] => [0, 1].map((c) => new Float32Array(16).fill(k * 10 + c));

test('the near cascade is drawn in every frame, so its shadows move as often as what throws them, and the far one in its turn', () => {
  const t = new CascadeTurns(), seen: string[] = [];
  for (let n = 0; n < 9; n++) { const r = t.step(cam(), mats(n), SUN); seen.push(r.redraw.map(Number).join('')); expect(r.maps[0]![0]).toBe(n * 10); }
  expect(seen).toEqual(['11', '11', '10', '10', '10', '11', '10', '10', '10']);
});
test('on a phone the first frame draws both cascades, then each in its turn, and a map keeps its matrix', () => {
  const t = new CascadeTurns(PHONE_TURNS), seen: string[] = [];
  for (let n = 0; n < 9; n++) { const r = t.step(cam(), mats(n), SUN); seen.push(r.redraw.map(Number).join('')); if (n === 3) expect([r.maps[0]![0], r.maps[1]![0]]).toEqual([20, 11]); }
  expect(seen).toEqual(['11', '01', '10', '00', '10', '01', '10', '00', '10']);
});
test('a turn, a step or another lens past the wider picture draws both at once', () => {
  for (const o of [{ yaw: 0.2 }, { pitch: 0.2 }, { pos: [3, 2, 0] as const }, { fov: 0.5 }]) {
    const t = new CascadeTurns(PHONE_TURNS); for (let n = 0; n < 3; n++) t.step(cam(), mats(n), SUN);
    expect(t.step(cam(o), mats(3), SUN).redraw).toEqual([true, true]);
  }
});
test('the wider picture holds the picture of every camera that does not draw a map again', () => {
  const far = 30, pl = planesOf(CascadeTurns.wide(cam(), far)), t = Math.tan(Math.PI / 6);
  expect(ANGLE).toBeGreaterThan(0.09); expect(BACK).toBeGreaterThan(0);
  for (const yaw of [-0.06, 0, 0.06]) for (const pitch of [-0.06, 0, 0.06]) for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]] as const) for (const d of [0.2, 5, 20]) for (const step of [-0.4, 0, 0.4]) {
    const f = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], r = [Math.cos(yaw), 0, Math.sin(yaw)], u = [r[1]! * f[2]! - r[2]! * f[1]!, r[2]! * f[0]! - r[0]! * f[2]!, r[0]! * f[1]! - r[1]! * f[0]!];
    const p = [0, 1, 2].map((i) => [0, 2, 0][i]! + (i === 0 ? step : 0) + d * (f[i]! + r[i]! * x * t * 16 / 9 + u[i]! * y * t));
    for (const q of pl) expect(q[0] * p[0]! + q[1] * p[1]! + q[2] * p[2]! + q[3]).toBeGreaterThanOrEqual(-1e-3);
  }
});
test('a sun that jumps draws both maps at once, a sun that crawls keeps their turns', () => {
  const at = (deg: number): number[] => { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [SUN[0]! * c + SUN[2]! * s, SUN[1]!, SUN[2]! * c - SUN[0]! * s]; };
  const run = (degAt: (n: number) => number): string => { const t = new CascadeTurns(PHONE_TURNS); let o = ''; for (let n = 0; n < 12; n++) o += t.step(cam(), mats(n), at(degAt(n))).redraw.map(Number).join('') + ' '; return o; };
  expect(run((n) => (n < 7 ? 0 : 20)).split(' ')[7]).toBe('11');   // (frame 7 is no map's turn)
  expect(run((n) => n * 0.6 / 60)).toBe(run(() => 0));             // 0.6 degrees a second at 60 frames a second
  // no map is ever more than SUNNED behind the sun
  for (const rate of [0.02, 0.07, 0.3]) { const t = new CascadeTurns(PHONE_TURNS), drawn = [0, 0]; for (let n = 0; n < 40; n++) { const r = t.step(cam(), mats(n), at(n * rate)).redraw; [0, 1].forEach((c) => { if (r[c]) drawn[c] = n; expect((n - drawn[c]!) * rate * Math.PI / 180 * Math.hypot(SUN[0]!, SUN[2]!)).toBeLessThanOrEqual(SUNNED * 1.0001); }); } }
});
test('the casters of a map are chosen for every point the shaders ask of it', () => {
  let asked = 0, past = 0;
  for (const sun of [SUN, [0.35, 0.74, 0.57], [-0.58, 0.743, -0.33], [0.94, 0.17, 0.3], [0, 0.03, -1]]) for (const [yaw, pitch] of [[0, 0], [2.1, -0.3], [4, -0.9]] as const) {
    const c = cam({ pos: [30, 60, -20], yaw, pitch }), v = frameValues(c, 1920, 1080, 0, 0, FRAME_DEFAULTS, { size: 512, heightMin: 0, grid: 257, groundDetail: 1, sun });
    const clip = (m: ArrayLike<number>, p: readonly number[]): number[] => [0, 1, 2, 3].map((r) => m[r]! * p[0]! + m[4 + r]! * p[1]! + m[8 + r]! * p[2]! + m[12 + r]!);
    const pl = CascadeTurns.reach(FRAME_DEFAULTS, v.far).map((r) => planesOf(CascadeTurns.wide(c, r))), b = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], r = [Math.cos(yaw), 0, Math.sin(yaw)], u = [-r[2]! * b[1]!, r[2]! * b[0]! - r[0]! * b[2]!, r[0]! * b[1]!];
    for (let d = 1; d < 460; d += 7) for (const x of [-1, -0.5, 0, 0.5, 1]) for (const y of [-1, 0, 1]) {
      const t = Math.tan(c.fov / 2), p = [0, 1, 2].map((i) => c.pos[i]! + d * (b[i]! + r[i]! * x * t * 16 / 9 + u[i]! * y * t));
      // mesh.shade.ts sunShadow: the near map up to the split, past it the far one, wherever the point is inside it
      const far = Math.hypot(...p.map((q, i) => q - c.pos[i]!)) > FRAME_DEFAULTS.split ? 1 : 0, q = clip(v.sets[0]!['shadow' + far] as Float32Array, p);
      if (Math.abs(q[0]!) >= 1 || Math.abs(q[1]!) >= 1 || q[2]! >= 1 || q[2]! < 0) continue;   // (nearer the sun than the map: lit, whatever the map holds)
      asked++; if (d > FRAME_DEFAULTS.shadowFar + 2) past++;
      for (const w of pl[far]!) expect(w[0] * p[0]! + w[1] * p[1]! + w[2] * p[2]! + w[3]).toBeGreaterThanOrEqual(-1e-3);
    }
  }
  expect(asked).toBeGreaterThan(1000); expect(past).toBeGreaterThan(20);   // (points past shadowFar metres are asked for too)
});
test('over a small scene the far map stands still and holds all of it', () => {
  for (const sun of [SUN, [-0.319, 0.913, 0.256], [0.94, 0.17, 0.3]]) {
    const of = (pos: [number, number, number], size: number) => frameValues(cam({ pos }), 1920, 1080, 0, 0, FRAME_DEFAULTS, { size, heightMin: 0, grid: 257, groundDetail: 1, sun }), a = of([0, 2, 11], 72), m = a.sets[0]!['shadow1'] as Float32Array, b = of([30, 5, -20], 72).sets[0]!['shadow1'] as Float32Array;
    expect(a.texel[2]!).toBeLessThan(0.06); expect(of([0, 2, 11], 420).texel[2]!).toBeCloseTo(2 * 190 / 2048, 9);
    for (const k of [0, 1, 4, 5, 8, 9, 12, 13]) expect(b[k]!).toBeCloseTo(m[k]!, 6);
    for (const x of [-36, 36]) for (const y of [0, 20]) for (const z of [-36, 36]) for (const r of [0, 1]) expect(Math.abs(m[r]! * x + m[4 + r]! * y + m[8 + r]! * z + m[12 + r]!)).toBeLessThan(1);
  }
});
test('the far map goes round an eye near the ground, and lies on the ground under an eye high up', () => {
  const size = 420, heightMin = -8, F = FRAME_DEFAULTS.shadowFar, at = (x: number, up: number, z: number) => farMap(FRAME_DEFAULTS, { size, heightMin }, [x, up, z], up);
  for (const up of [1.7, 3.5, 10]) expect(at(-150, up, -90)).toEqual({ half: F, mid: [-150, up, -90], off: 0 });   // (the forest from the ground is as it was)
  const halves = new Set<number>(); let was = 0;
  for (let up = 0; up <= 420; up += 0.5) { const { half } = at(-150, up, -150); halves.add(half); expect(half).toBeGreaterThanOrEqual(was); expect(half / Math.max(was, F)).toBeLessThan(2 ** 0.25 + 1e-6); was = half; }
  expect(halves.size).toBeLessThanOrEqual(5); expect(was).toBeCloseTo(0.8 * size, 6);
  // whatever the height: a place of the map within F of the eye's foot is in it, and from high up every place of the map is
  for (const sun of [SUN, [0.5219, 0.7488, 0.4085], [-0.319, 0.913, 0.256]]) for (const up of [2, 40, 60, 83, 110, 150, 300, 420]) for (const [x, z] of [[-150, -150], [0, 0], [200, -200], [90, 200]] as const) {
    const m = frameValues(cam({ pos: [x, up, z], eye: up }), 1920, 1080, 0, 0, FRAME_DEFAULTS, { size, heightMin, grid: 257, groundDetail: 1, sun }).sets[0]!['shadow1'] as Float32Array;
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) for (const y of [-8, 25]) {
      const p = [(i / 8 - 0.5) * size, y, (j / 8 - 0.5) * size]; if (up < 150 && Math.hypot(p[0]! - x, y - Math.min(up, 10), p[2]! - z) > F - 1) continue;
      const c = [0, 1, 2].map((r) => m[r]! * p[0]! + m[4 + r]! * p[1]! + m[8 + r]! * p[2]! + m[12 + r]!); expect(Math.max(Math.abs(c[0]!), Math.abs(c[1]!))).toBeLessThan(1); expect(c[2]!).toBeGreaterThan(0); expect(c[2]!).toBeLessThan(1);
    }
  }
  // a map larger than the depth is made for grows as far as MOST and stays round the eye
  const big = farMap(FRAME_DEFAULTS, { size: 4000, heightMin: 0 }, [900, 400, 0], 400); expect(big.half).toBe(340); expect(big.mid[0]).toBe(900); expect(ZD).toBeGreaterThan(big.half * 0.7);
});
