// A mean that a kernel took of an empty image is taken again (units/means.ts).
// Verifies: Design 0113.8
import { expect, test } from 'bun:test';
import type { Buf } from '../gpu/handles.ts';
import type { Commands } from '../gpu/work.ts';
import { AGAIN, Means, TRIES } from './means.ts';

test('a mean of an empty image is taken again until the image is there, a bounded number of times, and the others are taken once', async () => {
  const back = new Float32Array(4 * 8), empty = new Set(['late', 'black']), taken: Record<string, number> = { there: 0, late: 0, black: 0 }; let now = '';
  const read = async (_b: Buf, take: (x: ArrayBuffer) => void): Promise<void> => { take(back.buffer); };
  const means = new Means<string>({ buffer: () => ({}), work: { read } } as unknown as ConstructorParameters<typeof Means>[0], 'test', 8);
  const work = { copy: (_f: Buf, _a: number, _t: Buf, at: number) => { back[at / 4 + 3] = empty.has(now) ? 0 : 1; } } as unknown as Commands;
  const frames = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++) { if (means.begin() || !i) for (const k in taken) if (means.wants(k)) { now = k; taken[k]!++; means.ask(work, k, {} as Buf, 0); } means.afterSubmit(); for (let j = 0; j < 4; j++) await Promise.resolve(); }
  };
  await frames(1); expect(taken).toEqual({ there: 1, late: 1, black: 1 }); await frames(2 * AGAIN); expect(taken['late']).toBe(2);
  empty.delete('late'); await frames(AGAIN * 2 ** (TRIES + 1)); expect(taken).toEqual({ there: 1, late: 3, black: TRIES });
});
