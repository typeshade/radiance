import { expect, test } from 'bun:test';
import { byCell, packRuns, RUN, RUN_LOOSE } from './clusters.ts';

test('the runs of a model hold each part instance once, at most RUN of one cell and RUN_LOOSE without a cell', () => {
  const cells = [0, 1, 2].map((k) => ({ sphere: [k, 0, 0, 1 + k], err: 0.04 * (k + 1) }));
  const inst = Array.from({ length: 77 }, (_, i) => ({ p: [i, 0, 0], s: 1, q: [0, 0, 0, 1], part: 2, cell: i % 9 === 0 ? 0xffffff : i % 3 }));
  const d = byCell({ inst, cells } as never), r = packRuns(d, 100), n = r.length / 8, seen: number[] = [];
  for (let k = 0; k < n; k++) {
    const [x, , , rad, err, first, many] = r.slice(k * 8, k * 8 + 8) as unknown as number[];
    expect(many!).toBeGreaterThan(0); expect(many!).toBeLessThanOrEqual(err! < 0 ? RUN_LOOSE : RUN);
    for (let i = first!; i < first! + many!; i++) { seen.push(i); const c = d.inst[i - 100]!.cell; if (err! < 0) expect(c).toBe(0xffffff); else { expect(x!).toBe(c); expect(rad!).toBe(1 + c); expect(err!).toBeCloseTo(0.04 * (c + 1), 6); } }
  }
  expect(seen).toEqual(Array.from({ length: 77 }, (_, i) => 100 + i));
});
