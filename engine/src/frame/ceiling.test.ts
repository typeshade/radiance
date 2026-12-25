import { describe, expect, test } from 'bun:test';
import { Governor, MS_PER_M, type FrameLoad } from './ceiling.ts';

const CEIL = { geometry: 25, ms: 250 }, cost = (l: FrameLoad) => (l.triangles * MS_PER_M.triangles + l.voxels * MS_PER_M.voxels) / 1e6;
/** a view that draws `t` triangles and `v` voxels and wants `p` pages at the bound 1, less by a power of the factor */
const view = (t: number, v: number, p: number, slots = 512) => (k: number): FrameLoad => { const pages = Math.round(p * k ** -0.8); return { triangles: t * k ** -1.6, voxels: v * k ** -1.2, pages: Math.min(pages, slots), leftOut: Math.max(0, pages - slots), slots, ms: 16 }; };
/** frames of a view, each read back `late` frames after it was drawn */
const run = (g: Governor, see: (k: number) => FrameLoad, frames: number, late = 3, at = 0): number[] => {
  const drew: FrameLoad[] = [], out: number[] = [];
  for (let i = 0; i < frames; i++) { drew.push(see(g.factor)); if (i >= late) g.read(drew[i - late]!, at + i - late, at + i); out.push(g.factor); }
  return out;
};

describe('the frame ceiling', () => {
  test('a tier without ceilings keeps the bound as it is, whatever it draws', () => {
    const g = new Governor(null); for (const k of run(g, view(50e6, 500e6, 5000), 200)) expect(k).toBe(1);
  });
  test('a view under every ceiling keeps the bound as it is', () => {
    const g = new Governor(CEIL); for (const k of run(g, view(0.9e6, 0.9e6, 500), 200)) expect(k).toBe(1);
  });
  test('triangles, voxels and pages past a ceiling: the bound rises until all are under it, and then stands still', () => {
    for (const [t, v, p] of [[5.8e6, 1e6, 100], [0.4e6, 13e6, 100], [0.4e6, 1e6, 900], [3e6, 9e6, 700]] as const) {
      const g = new Governor(CEIL), see = view(t, v, p), f = run(g, see, 400), l = see(g.factor);
      expect(cost(l)).toBeLessThanOrEqual(CEIL.geometry); expect(l.leftOut).toBe(0);
      expect(new Set(f.slice(200)).size).toBe(1); expect(g.load).toBeGreaterThan(0.6);
    }
  });
  test('the camera goes to a light view: the bound is back at 1', () => {
    const g = new Governor(CEIL); run(g, view(4e6, 9e6, 900), 300); expect(g.factor).toBeGreaterThan(2);
    run(g, view(0.3e6, 0.3e6, 60), 600, 3, 300); expect(g.factor).toBe(1);
  });
  test('frames of a quarter of a second and more raise the bound, however little they draw, up to its largest value', () => {
    const g = new Governor(CEIL); run(g, () => ({ triangles: 1, voxels: 1, pages: 1, leftOut: 0, slots: 512, ms: 1500 }), 400); expect(g.factor).toBe(8);
  });
});
