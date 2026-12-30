// The near shadow maps of the last four frames: which map a frame draws, and which maps the shaders read.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { TIERS } from './graph.ts';
import { NearMaps, OLD, SAME_SUN, STEPS, edgeOf, fourMaps } from './near-maps.ts';
import { MOVED, SUNNED, TURNED } from './cascades.ts';
import { FRAME_DEFAULTS, frameValues, SUN } from './uniforms.ts';
import { basis } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

const cam = (o: Partial<Camera> = {}): Camera => ({ pos: [0, 2, 0], yaw: 0, pitch: 0, fov: Math.PI / 3, eye: 2, aspect: 16 / 9, height: 1080, ...o });
/** a frame: its number is each value of the matrix. So a place lies (x + y + z + 1) times the difference of two numbers from its place in the newest map */
const SIZE = 2; let newest = 0, by = 1;
const frame = (m: NearMaps, n: number, o: Partial<Camera> = {}, sun: readonly number[] = SUN, time = n / 60): void => { const c = cam(o), b = basis(c.yaw, c.pitch); newest = n; by = c.pos[0] + c.pos[1] + c.pos[2] + 1; m.begin(true); m.drawn(new Float32Array(16).fill(n), c, b.f, b.u, sun, time); };
const read = (m: NearMaps): number[] => [m.values.near0, m.values.near1, m.values.near2, m.values.near3].map((v) => Math.round(newest + v[0]! / by));
const layersOf = (m: NearMaps): number[] => [m.values.near0, m.values.near1, m.values.near2, m.values.near3].map((v) => v[3]!);

test('each frame draws over the oldest map, and four frames later all four are read, each from its layer. The far map keeps layer 1', () => {
  const m = new NearMaps(true, SIZE), layers: number[] = [];
  for (let n = 1; n <= 9; n++) { frame(m, n); layers.push(m.layer); expect(m.read).toBe(Math.min(n, 4)); if (n >= 4) expect([...read(m)].sort()).toEqual([n - 3, n - 2, n - 1, n]); }
  expect(new Set(layers)).toEqual(new Set([0, 2, 3, 4])); expect(layers.slice(0, 4)).toEqual(layers.slice(4, 8)); expect(layersOf(m)).toEqual([0, 2, 3, 4]);
});
test('until then, and in the frame of a jump, the newest map stands in for each that does not serve', () => {
  const m = new NearMaps(true, SIZE); frame(m, 1); expect(read(m)).toEqual([1, 1, 1, 1]); expect(layersOf(m)).toEqual([m.layer, m.layer, m.layer, m.layer]);
  for (const o of [{ yaw: TURNED * 1.1 }, { pitch: -TURNED * 1.1 }, { pos: [MOVED * 1.1, 2, 0] as [number, number, number] }, { fov: 0.5 }]) {
    const j = new NearMaps(true, SIZE); for (let n = 1; n <= 6; n++) frame(j, n); frame(j, 7, o); expect(read(j)).toEqual([7, 7, 7, 7]); frame(j, 8, o); expect(j.read).toBe(2); expect(Math.min(...read(j))).toBe(7);
  }
  const s = new NearMaps(true, SIZE), a = SUNNED * 3; for (let n = 1; n <= 6; n++) frame(s, n); frame(s, 7, {}, [SUN[0]! * Math.cos(a) + SUN[2]! * Math.sin(a), SUN[1]!, SUN[2]! * Math.cos(a) - SUN[0]! * Math.sin(a)]); expect(s.read).toBe(1);
  const t = new NearMaps(true, SIZE); for (let n = 1; n <= 6; n++) frame(t, n); frame(t, 7, {}, SUN, 6 / 60 + OLD * 1.1); expect(t.read).toBe(1);
});
test('a map that was out of the picture once stays out until it is drawn again', () => {
  const m = new NearMaps(true, SIZE); for (let n = 1; n <= 6; n++) frame(m, n); frame(m, 7, { yaw: 0.2 }); frame(m, 8); expect([...new Set(read(m))]).toEqual([8]);
});
test('in a quick turn a map is read only while the wider picture it was drawn for holds the picture of now', () => {
  for (const speed of [1, 3, 6]) { const m = new NearMaps(true, SIZE); for (let n = 1; n <= 40; n++) { const yaw = (k: number): number => speed * Math.min(Math.max(k - 10, 0), 20) / 60; frame(m, n, { yaw: yaw(n) }); for (const k of read(m)) expect(Math.abs(yaw(n) - yaw(k))).toBeLessThanOrEqual(TURNED + 1e-9); } expect(m.read).toBe(4); }
});
test('a desktop takes the cone where a mesh has a crown, and the history where none has. An edge that is asked for wins', () => {
  const mesh = (cover?: number) => ({ params: cover === undefined ? {} : { cover } }), rocks = [mesh(0), mesh()], trees = [mesh(0), mesh(0.5)];
  const by = (meshes: typeof rocks): string[] => TIERS.map((t) => edgeOf(t, meshes)); expect(TIERS.map((t) => t.name)).toEqual(['desktop', 'laptop', 'phone']);
  expect(by(trees)).toEqual(['rays', 'soft', 'narrow']); expect(by(rocks)).toEqual(['history', 'soft', 'narrow']); expect(by([])).toEqual(['history', 'soft', 'narrow']);
  expect(edgeOf(TIERS[0]!, rocks, 'rays')).toBe('rays'); expect(edgeOf(TIERS[0]!, trees, 'narrow')).toBe('narrow');
});
test('the texture has the layers for four maps only where the soft edge may be drawn', () => {
  const desktop = { name: 'desktop' }, phone = { name: 'phone' };
  expect([fourMaps(desktop, 'rays'), fourMaps(desktop, 'history'), fourMaps(desktop, 'soft'), fourMaps(desktop, 'narrow'), fourMaps(desktop, 'narrow', true)]).toEqual([true, true, true, false, true]);
  expect([fourMaps(phone, 'rays'), fourMaps(phone, 'history'), fourMaps(phone, 'soft'), fourMaps(phone, 'narrow', true)]).toEqual([false, false, false, false]);
});
test('one map, in the first layer, for the narrow filter and for a texture of two layers', () => {
  const a = new NearMaps(true, SIZE), b = new NearMaps(false, SIZE), at = cam(), v = basis(0, 0);
  for (let n = 1; n <= 5; n++) { frame(a, n); frame(b, n); expect([b.layer, b.step, b.read]).toEqual([0, STEPS[0]!, 1]); }
  newest = 9; a.begin(false); a.drawn(new Float32Array(16).fill(9), at, v.f, v.u, SUN, 0); expect(read(a)).toEqual([9, 9, 9, 9]); expect([a.layer, a.step]).toEqual([0, STEPS[0]!]);
});
test('the texels of the four maps lie half a texel beside each other, and stand still over the ground while the eye moves', () => {
  const at = (step: readonly [number, number], x: number): number[] => { const m = frameValues(cam({ pos: [x, 2, 0.3] }), 1920, 1080, 0, 0, { ...FRAME_DEFAULTS, step }, { size: 512, heightMin: 0, grid: 257, groundDetail: 1 }).sets[0]!['shadow0'] as Float32Array; return [12, 13].map((i) => { const t = m[i]! * 1024; return t - Math.floor(t); }); };
  const near = (a: number, b: number): number => { const d = Math.abs(a - b) % 1; return Math.min(d, 1 - d); };
  for (const s of STEPS) { const a = at(s, 0), o = at(STEPS[0]!, 0); for (const k of [0, 1]) { expect(near(near(a[k]!, o[k]!), s[k]!)).toBeLessThan(0.002); for (const x of [0.013, 1.7, 5.21]) expect(near(at(s, x)[k]!, a[k]!)).toBeLessThan(0.002); } }
});
test('a place lies in each map where the matrix of that map puts it: anywhere while the sun stands still, and within half a texel at 30 m while it goes on', () => {
  const size = 2048, m = new NearMaps(true, size), vps: Float32Array[] = [], scene = { size: 512, heightMin: 0, grid: 257, groundDetail: 1 };
  const clip = (a: ArrayLike<number>, p: readonly number[]): number[] => [0, 1, 2].map((i) => a[i]! * p[0]! + a[4 + i]! * p[1]! + a[8 + i]! * p[2]! + a[12 + i]!);
  for (const [turn, most] of [[0, 0.02], [SAME_SUN / 3.1, 0.55]] as const) {
    for (let n = 0; n < 8; n++) {
      const c = cam({ pos: [3 + n * 0.1, 2, -7] }), w = basis(c.yaw, c.pitch), a = turn * n, sun = [SUN[0]! * Math.cos(a) + SUN[2]! * Math.sin(a), SUN[1]!, SUN[2]! * Math.cos(a) - SUN[0]! * Math.sin(a)];
      m.begin(true); const at = STEPS.indexOf(m.step); vps[at] = Float32Array.from(frameValues(c, 1920, 1080, 0, 0, { ...FRAME_DEFAULTS, step: m.step }, { ...scene, sun }).sets[0]!['shadow0'] as Float32Array); m.drawn(vps[at]!, c, w.f, w.u, sun, n / 60);
      if (n < 5) continue; expect(m.read).toBe(4);
      for (const p of [[3, 0, -7], [20, 0, 8], [-15, 6, -25]]) [m.values.near0, m.values.near1, m.values.near2, m.values.near3].forEach((v, k) => { const o = clip(vps[k]!, p), b = clip(vps[at]!, p); expect(Math.abs(b[0]! * size / 2 + v[0]! - o[0]! * size / 2)).toBeLessThan(most); expect(Math.abs(-b[1]! * size / 2 + v[1]! + o[1]! * size / 2)).toBeLessThan(most); expect(Math.abs(b[2]! + v[2]! - o[2]!) * 520).toBeLessThan(0.02); });
    }
  }
});
