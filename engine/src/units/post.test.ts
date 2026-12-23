import { describe, expect, test } from 'bun:test';
import { basis, mul, perspective, viewMatrix } from '../scene/math.ts';
import { clipOf, glowSizes, halton, invert4, isCut, lightFormat, mul4, postBytes, sceneFormats, shiftOf, type Shot } from './post.ts';

const shot = (o: { pos?: [number, number, number]; yaw?: number; pitch?: number; fov?: number; time?: number; sun?: number[] } = {}): Shot => {
  const b = basis(o.yaw ?? 0.4, o.pitch ?? -0.1), eye = o.pos ?? [12, 3, -40], fov = o.fov ?? Math.PI / 3;
  return { clip: clipOf(b.r, b.u, b.f, eye, fov, 16 / 9), eye, dir: b.f, fov, time: o.time ?? 1, sun: o.sun ?? [0, 1, 0] };
};
const at = (m: ArrayLike<number>, p: readonly number[]): number[] => { const o = [0, 1, 2, 3].map((r) => m[r]! * p[0]! + m[4 + r]! * p[1]! + m[8 + r]! * p[2]! + m[12 + r]! * (p[3] ?? 1)); return [o[0]! / o[3]!, o[1]! / o[3]!, o[2]! / o[3]!]; };

describe('the temporal filter\'s numbers (units/post.ts)', () => {
  test('shifts a frame by less than half a pixel, evenly over eight frames', () => {
    const s = Array.from({ length: 8 }, (_, i) => shiftOf(i));
    for (const [x, y] of s) { expect(Math.abs(x)).toBeLessThan(0.5); expect(Math.abs(y)).toBeLessThan(0.5); }
    expect(new Set(s.map(([x]) => Math.floor((x + 0.5) * 8))).size).toBe(8);   // one in each eighth of the pixel
    expect(shiftOf(8)).toEqual(shiftOf(0)); expect(shiftOf(8, 2)).not.toEqual(shiftOf(0, 2));   // an enlarged picture has more places
    expect([halton(1, 2), halton(2, 2), halton(3, 2), halton(1, 3)]).toEqual([0.5, 0.25, 0.75, 1 / 3]);
  });
  test('has the camera\'s own clip space, and finds a still point where the last frame drew it', () => {
    const a = shot(), b = shot({ pos: [12.02, 3, -40.01], yaw: 0.41 }), B = basis(0.4, -0.1);
    const m = mul(perspective(Math.PI / 3, 16 / 9, 0.15, 3000), viewMatrix([12, 3, -40], B));
    a.clip.forEach((x, i) => expect(x).toBeCloseTo(m[i]!, 3));
    const back = mul4(a.clip, invert4(b.clip));
    for (const p of [[13, 2.5, -45], [30, 9, -90], [200, 60, -900]]) { const was = at(a.clip, p), got = at(back, at(b.clip, p)); expect(got[0]).toBeCloseTo(was[0]!, 6); expect(got[1]).toBeCloseTo(was[1]!, 6); }
  });
  test('drops the history on a cut, a set clock and a sun that jumps, and keeps it for a walk', () => {
    const a = shot();
    expect(isCut(a, shot({ pos: [12.1, 3, -40], yaw: 0.45, time: 1.02 }))).toBe(false);
    expect(isCut(a, shot({ sun: [0.001, 1, 0] }))).toBe(false);
    for (const o of [{ pos: [18, 3, -40] as [number, number, number] }, { yaw: 1.4 }, { fov: 0.5 }, { time: 7 }, { sun: [0.6, 0.8, 0] }]) expect(isCut(a, shot(o))).toBe(true);
  });
  test('holds eight bytes a pixel of the screen and the bloom\'s third of a byte, and draws light in four where the device can', () => {
    const px = 1920 * 1080, glow = postBytes(1920, 1080, 'none') - px * 4;
    expect(postBytes(1920, 1080, 'taa') - postBytes(1920, 1080, 'none')).toBe(px * 4); expect(glow / px).toBeGreaterThan(0.32); expect(glow / px).toBeLessThan(0.34);
    expect(glowSizes(1920, 1080)).toEqual([[480, 270], [240, 135], [120, 67], [60, 33], [30, 16]]); expect(glowSizes(3, 2)[4]).toEqual([1, 1]);
    expect(sceneFormats('taa', { rg11b10: true })).toEqual(['rg11b10ufloat', 'rg16float']); expect(lightFormat({ rg11b10: false })).toBe('rgba16float');
  });
});
