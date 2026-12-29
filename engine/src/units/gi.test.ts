import { expect, test } from 'bun:test';
import { follow } from './gi-focus.ts';
import { Pace } from './gi-pace.ts';

test('a volume follows the eye in whole blocks, and a small step back does not move it back', () => {
  expect(follow(null, 0.1, 8)).toBe(-4);
  expect(follow(-4, 0.7, 8)).toBe(-4);
  expect(follow(-4, 0.8, 8)).toBe(-3);
  expect(follow(-3, 0.45, 8)).toBe(-3);   // (on the way back it moves at another place: no fill to and fro)
  expect(follow(-3, 40.2, 8)).toBe(36);
});

test('the work of a frame shrinks at once after a slow frame and comes back slowly', () => {
  const p = new Pace(); expect(p.room).toBe(0.5);
  p.seen(1, 0.5); expect(p.room).toBeCloseTo(0.85, 5);        // 2 ms a unit
  p.seen(2, 0.5); expect(p.room).toBeCloseTo(0.425, 5);       // 4 ms a unit: half as much
  p.seen(1, 0.5); expect(p.room).toBeGreaterThan(0.425); expect(p.room).toBeLessThan(0.47);
  p.seen(9, 0.1); expect(p.room).toBeLessThan(0.52);          // (hardly any work: it says nothing)
  for (let i = 0; i < 200; i++) p.seen(0.5, 0.5); expect(p.room).toBeCloseTo(1.7, 2);   // 1 ms a unit
  for (let i = 0; i < 200; i++) p.seen(0.1, 0.5); expect(p.room).toBe(3);
  p.seen(50, 1); expect(p.room).toBe(0.25);                   // (some work goes on whatever it takes)
});
