import { expect, test } from 'bun:test';
import { modelAt, standOf } from './stand.ts';
import type { Scene } from '../store/types.ts';

const scene = (lean: number, size = 100) => ({ size, height: { n: 5, min: 0, max: 40 }, modelParams: [{}, { smin: 1, smax: 3, lean, sink: 0.5 }] }) as unknown as Scene;
const word = (x: number, z: number, turn: number, size: number) => Uint32Array.of((x | (z << 14)) >>> 0, (1 | (turn << 10) | (size << 18)) >>> 0);
const up = (q: readonly number[]) => [2 * (q[0]! * q[1]! - q[2]! * q[3]!), 1 - 2 * (q[0]! ** 2 + q[2]! ** 2), 2 * (q[1]! * q[2]! + q[0]! * q[3]!)];
test('a plant on flat ground: its place, size and turn, sunk by its size', () => {
  const s = standOf(word(0, 16383, 64, 127), 0, scene(1), new Uint16Array(25)); expect(modelAt(word(0, 0, 0, 0), 0)).toBe(1);
  expect(s.p[0]).toBeCloseTo(-50, 5); expect(s.p[2]).toBeCloseTo(50, 5); expect(s.p[1]).toBeCloseTo(-1.5, 5); expect(s.s).toBeCloseTo(3, 5); up(s.q).forEach((v, k) => expect(v).toBeCloseTo(k === 1 ? 1 : 0, 5)); expect(s.q[1]).toBeCloseTo(Math.sin(Math.PI * 64 / 256), 5);
});
test('on a slope it leans with the ground by its share', () => {
  const h = new Uint16Array(25).map((_, i) => (i % 5) * 16383), whole = up(standOf(word(8192, 8192, 40, 0), 0, scene(1), h).q), none = up(standOf(word(8192, 8192, 40, 0), 0, scene(0), h).q);
  expect(none[1]).toBeCloseTo(1, 5); const slope = 40 / 100, l = Math.hypot(1, slope); expect(whole[1]!).toBeCloseTo(1 / l, 2); expect(Math.abs(whole[0]!)).toBeCloseTo(slope / l, 2); expect(whole[0]!).toBeLessThan(0); expect(Math.hypot(...standOf(word(8192, 8192, 40, 0), 0, scene(1), h).q)).toBeCloseTo(1, 6);
});
