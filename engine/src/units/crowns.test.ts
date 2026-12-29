// The part of the crown map that a frame makes (units/crowns.ts). What the map holds is checked by tools/sun.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { CROWN, pictureIn } from './crowns.ts';

/** the near map of a light straight down, `half` metres to each side of (x, z): world -> clip, by columns */
const down = (half: number, x: number, z: number): number[] => [1 / half, 0, 0, 0, 0, 0, -0.01, 0, 0, -1 / half, 0, 0, -x / half, z / half, 0.5, 1];
const part = () => ({ first: [0, 0], groups: [0, 0] });

test('it holds the eye and all that the picture shows so far off, in whole groups, and no more than a group and a texel beside', () => {
  const out = part(), half = 32, far = 20;
  // looks along x, 45 degrees to each side: from the eye at the middle to 20 m ahead and 20 m to each side
  pictureIn(out, down(half, 5, -3), [5, 1.7, -3], [0, 0, 1], [0, 1, 0], [1, 0, 0], far);
  const metre = CROWN / (2 * half), want = [[CROWN / 2, CROWN / 2 + far * metre], [CROWN / 2 - far * metre, CROWN / 2 + far * metre]];
  for (const k of [0, 1]) {
    const from = out.first[k]!, to = from + out.groups[k]! * 8;
    expect(from % 8).toBe(0); expect(from).toBeLessThan(want[k]![0]!); expect(from).toBeGreaterThan(want[k]![0]! - 10); expect(to).toBeGreaterThan(want[k]![1]!); expect(to).toBeLessThan(want[k]![1]! + 10);
  }
});

test('it stays in the map, and is empty where the picture lies past it', () => {
  const out = part();
  pictureIn(out, down(32, 0, 0), [0, 1.7, 0], [0, 0, 5], [0, 5, 0], [1, 0, 0], 300);
  for (const k of [0, 1]) { expect(out.first[k]).toBeGreaterThanOrEqual(0); expect(out.first[k]! + out.groups[k]! * 8).toBe(CROWN); }
  pictureIn(out, down(32, 0, 0), [100, 1.7, 0], [0, 0, 1], [0, 1, 0], [1, 0, 0], 30);
  expect(out.groups[0]).toBe(0);
});
