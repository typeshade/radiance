// Where the volumes of the indirect light lie for an eye that rises (gi-focus.ts).
import { describe, expect, test } from 'bun:test';
import { FAR, LOW, lookedAt } from './gi-focus.ts';

const flat = (): number => 3, at = (pos: readonly number[], yaw: number, pitch: number, ground: (x: number, z: number) => number = flat): Float64Array => { const o = new Float64Array(3); lookedAt(o, pos, pos[1]! - ground(pos[0]!, pos[2]!), yaw, pitch, ground); return o; };
const far = (a: ArrayLike<number>, b: ArrayLike<number>): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

describe('the place that the volumes lie round', () => {
  test('is the eye near the ground, whatever way it looks', () => {
    for (const up of [-2, 0.4, 1.7, LOW]) for (const pitch of [-1.5, -0.3, 0, 1]) expect([...at([5, 3 + up, -8], 1, pitch)]).toEqual([5, 3 + up, -8]);
  });
  test('stays within the reach of the coarse volume over the ground from every height, and holds what is under the eye', () => {
    // (the volume moves when its middle is more than 0.75 block off, and lies 0.8 block higher than its place)
    const hill = (x: number, z: number): number => 20 * Math.sin(x / 30) + 0.2 * z, lowest = (0.8 - 2 + 0.75) * 16;
    for (const up of [8, 20, 45, 75, 400]) for (const pitch of [-1.57, -1.2, -0.85, -0.2, 0.3]) {
      const x = 12, z = 40, p = at([x, hill(x, z) + up, z], 0.7, pitch, hill);
      expect(p[1]! + lowest).toBeLessThan(hill(p[0]!, p[2]!)); expect(Math.hypot(p[0]! - x, p[2]! - z)).toBeLessThanOrEqual(FAR + 1e-9);
    }
  });
  test('stands still while an eye comes down toward the point it looks at', () => {
    const yaw = 0.7, pitch = -1.2, from = 75, p0 = at([0, 3 + from, 0], yaw, pitch);
    for (const up of [60, 45, 30, 24, 12, LOW]) { const s = (from - up) / Math.tan(-pitch); expect(far(at([Math.sin(yaw) * s, 3 + up, -Math.cos(yaw) * s], yaw, pitch), p0)).toBeLessThan(1e-9); }
  });
  test('goes from the eye to the ground in view without a step', () => {
    for (const pitch of [-1.57, -1.571, -0.85, -0.2, 0, 1]) { let was = at([0, 3, 0], 0, pitch); for (let up = 0.05; up < 90; up += 0.05) { const p = at([0, 3 + up, 0], 0, pitch); expect(far(p, was)).toBeLessThan(0.4); was = p; } }
  });
});
