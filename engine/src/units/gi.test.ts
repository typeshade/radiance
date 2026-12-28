import { expect, test } from 'bun:test';
import { follow, Pace, placeOf } from './gi.ts';
import { stood, turn } from './standing.ts';

test('a volume follows the eye in whole blocks, and a small step back does not move it back', () => {
  expect(follow(null, 0.1, 8)).toBe(-4);
  expect(follow(-4, 0.7, 8)).toBe(-4);
  expect(follow(-4, 0.8, 8)).toBe(-3);
  expect(follow(-3, 0.45, 8)).toBe(-3);   // (on the way back it moves at another place: no fill to and fro)
  expect(follow(-3, 40.2, 8)).toBe(36);
});

test('the blocks of a volume have places of their own wherever it stands, and a block keeps its place', () => {
  for (const [X, Y, Z] of [[0, 0, 0], [-5, -3, 7], [101, 2, -63]] as const) {
    const seen = new Set<number>();
    for (let z = Z; z < Z + 8; z++) for (let y = Y; y < Y + 4; y++) for (let x = X; x < X + 8; x++) { const p = placeOf(x, y, z); expect(p).toBeGreaterThanOrEqual(0); expect(p).toBeLessThan(256); seen.add(p); }
    expect(seen.size).toBe(256);
  }
  expect(placeOf(-1, -1, -1)).toBe(placeOf(7, 3, 7));
});

test('a part instance stands where its own move and then the move of its plant bring it', () => {
  const unit = (a: number, b: number, c: number, d: number): [number, number, number, number] => { const l = Math.hypot(a, b, c, d); return [a / l, b / l, c / l, d / l]; };
  const move = (o: { p: readonly number[]; s: number; m: Float64Array }, v: readonly number[]): number[] => [0, 1, 2].map((r) => o.p[r]! + o.s * (o.m[3 * r]! * v[0]! + o.m[3 * r + 1]! * v[1]! + o.m[3 * r + 2]! * v[2]!));
  const q = unit(0.3, -0.5, 0.2, 0.8), k = unit(-0.7, 0.1, 0.4, 0.2), at = [1, -2, 3, 0.5, ...k], plant = { p: [10, 1, -4], s: 1.5, m: turn(...q) }, part = { p: at, s: 0.5, m: turn(...k) };
  const both = stood([10, 1, -4], 1.5, q, at); expect(both.s).toBe(0.75);
  for (const v of [[0, 0, 0], [1, 2, 3], [-2, 0.5, 1]]) { const a = move(both, v), b = move(plant, move(part, v)); for (const r of [0, 1, 2]) expect(a[r]!).toBeCloseTo(b[r]!, 9); }
});

test('the work of a frame shrinks at once after a slow frame and comes back slowly', () => {
  const p = new Pace(); expect(p.room).toBe(0.5);
  p.seen(1, 0.5); expect(p.room).toBeCloseTo(0.85, 5);        // 2 ms a unit
  p.seen(2, 0.5); expect(p.room).toBeCloseTo(0.425, 5);       // 4 ms a unit: half as much
  p.seen(1, 0.5); expect(p.room).toBeGreaterThan(0.425); expect(p.room).toBeLessThan(0.52);
  p.seen(9, 0.1); expect(p.room).toBeLessThan(0.52);          // (hardly any work: it says nothing)
  for (let i = 0; i < 200; i++) p.seen(0.5, 0.5); expect(p.room).toBeCloseTo(1.7, 2);   // 1 ms a unit
  for (let i = 0; i < 200; i++) p.seen(0.1, 0.5); expect(p.room).toBe(3);
  p.seen(50, 1); expect(p.room).toBe(0.25);                   // (some work goes on whatever it takes)
});
