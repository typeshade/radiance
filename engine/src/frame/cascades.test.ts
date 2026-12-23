import { expect, test } from 'bun:test';
import { ANGLE, BACK, CascadeTurns } from './cascades.ts';
import { planesOf } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

const cam = (o: Partial<Camera> = {}): Camera => ({ pos: [0, 2, 0], yaw: 0, pitch: 0, fov: Math.PI / 3, eye: 2, aspect: 16 / 9, height: 1080, ...o });
const mats = (k: number): Float32Array[] => [0, 1].map((c) => new Float32Array(16).fill(k * 10 + c));

test('the first frame draws both cascades, then each in its turn, and a map keeps its matrix', () => {
  const t = new CascadeTurns(), seen: string[] = [];
  for (let n = 0; n < 9; n++) { const r = t.step(cam(), mats(n)); seen.push(r.redraw.map(Number).join('')); if (n === 3) expect([r.maps[0]![0], r.maps[1]![0]]).toEqual([20, 11]); }
  expect(seen).toEqual(['11', '01', '10', '00', '10', '01', '10', '00', '10']);
});
test('a turn, a step or another lens past the wider picture draws both at once', () => {
  for (const o of [{ yaw: 0.2 }, { pitch: 0.2 }, { pos: [3, 2, 0] as const }, { fov: 0.5 }]) {
    const t = new CascadeTurns(); for (let n = 0; n < 3; n++) t.step(cam(), mats(n));
    expect(t.step(cam(o), mats(3)).redraw).toEqual([true, true]);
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
