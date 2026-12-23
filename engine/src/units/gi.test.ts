import { expect, test } from 'bun:test';
import { follow, placeOf } from './gi.ts';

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
