import { describe, expect, test } from 'bun:test';
import { clusterBoxes } from '../store/cluster-box.ts';
import { pyramidBytes, pyramidSize } from './pyramid.ts';

/** a page of one cluster record: its data words from word 20 (byte 80) */
function page(w13: number, data: readonly number[], w12 = 0): Uint32Array {
  const w = new Uint32Array(20 + data.length); w[1] = 1; w[4 + 11] = 80; w[4 + 12] = w12; w[4 + 13] = w13 >>> 0; w.set(data, 20);
  return w;
}
const xy = (x: number, y: number): number => (x | (y << 16)) >>> 0;
const near = (a: ArrayLike<number>, b: readonly number[]): void => { expect(a.length).toBe(b.length); b.forEach((v, i) => expect(a[i]!).toBeCloseTo(v, 4)); };

describe('clusterBoxes', () => {
  test('a triangle cluster: the box of its vertices, in metres of the asset (the normal bits do not count)', () => {
    const p = page(2 | (1 << 8), [xy(0, 100), 40 | (0xffff << 16), 0, xy(200, 300), 80, 0]);
    near(clusterBoxes(p, [1, 2, 3], 0.01), [2, 4, 3.6, 0, 1, 1, 0.2, 0]);
  });
  test('a voxel cluster: a brick is four voxels a side from its corner', () => {
    // an edge of 2 steps (1 << 1): a brick is 8 steps wide
    const p = page(1 | (1 << 8) | (1 << 24), [xy(10, 20), 30, 1, 0]);
    near(clusterBoxes(p, [0, 0, 0], 1), [14, 24, 34, 0, 4, 4, 4, 0]);
  });
  test('a card cluster: a card reaches its half diagonal from its centre, whatever way it faces', () => {
    // half sides 255 / 255 squared times 3 m: the diagonal is 3 sqrt 2
    const f = new Uint32Array(new Float32Array([3]).buffer)[0]!, d = 3 * Math.SQRT2;
    near(clusterBoxes(page(1 | (8 << 24), [xy(5, 6), 7 | (0xffff << 16), 0, 0, 0, 0], f), [0, 0, 0], 1), [5, 6, 7, 0, d, d, d, 0]);
  });
});

describe('the depth pyramid', () => {
  test('level 0 is a power of two a side, not over the picture, and its bytes count every level', () => {
    expect(pyramidSize(1920, 1080)).toEqual([1024, 1024]);
    expect(pyramidSize(1024, 511)).toEqual([1024, 256]);
    expect(pyramidBytes(4, 2)).toBe((4 * 2 + 2 * 1 + 1) * 4);
  });
});
