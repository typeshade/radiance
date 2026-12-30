// A mean that a kernel took of an empty image is taken again (units/means.ts).
// Verifies: Design 0113.8
import { expect, test } from 'bun:test';
import type { Buf } from '../gpu/handles.ts';
import type { Commands } from '../gpu/work.ts';
import { AGAIN, Means, TRIES } from './means.ts';

/** a stand-in for the device: the images of `empty` are read as empty. A read-back comes `slow` frames late */
function device(slow = 0) {
  const back = new Float32Array(4 * 8), empty = new Set<string>(), takes: [frame: number, key: string][] = []; let late: (() => void)[][] = [], frame = 0;
  const eg = { buffer: () => ({}), work: { read: (_b: Buf, take: (x: ArrayBuffer) => void) => new Promise<void>((ok) => { (late[slow] ??= []).push(() => { take(back.buffer); ok(); }); }) } } as unknown as ConstructorParameters<typeof Means>[0];
  const means = new Means<string>(eg, 'test', 8); let now = '';
  const work = { copy: (_f: Buf, _a: number, _t: Buf, at: number) => { back[at / 4 + 3] = empty.has(now) ? 0 : 1; } } as unknown as Commands;
  /** a frame in which these materials have images */
  const run = async (keys: readonly string[], n = 1): Promise<void> => { for (let i = 0; i < n; i++) { frame++; means.begin(); for (const k of keys) if (means.wants(k)) { now = k; takes.push([frame, k]); means.ask(work, k, {} as Buf, 0); } means.afterSubmit(); const come = late[0] ?? []; late = late.slice(1); for (const f of come) f(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); } };
  return { means, empty, takes, run };
}

test('a mean that is there is taken once', async () => { const d = device(); await d.run(['a', 'b'], 500); expect(d.takes).toEqual([[1, 'a'], [1, 'b']]); expect(d.means.repeats).toBe(0); });
test('a mean of an empty image is taken again until the image is there, and the others are not', async () => {
  const d = device(); d.empty.add('b'); await d.run(['a', 'b'], AGAIN + 5); expect(d.takes.filter(([, k]) => k === 'b').length).toBe(2);
  d.empty.clear(); await d.run(['a', 'b'], 1000); expect(d.takes.filter(([, k]) => k === 'b').length).toBe(3); expect(d.takes.filter(([, k]) => k === 'a').length).toBe(1); expect(d.means.repeats).toBe(2);
});
test('an image that stays empty is asked for a bounded number of times', async () => { const d = device(); d.empty.add('a'); await d.run(['a'], AGAIN * 2 ** (TRIES + 1)); expect(d.takes.length).toBe(TRIES); });
test('an image that comes while the last means are on their way is not forgotten', async () => { const d = device(3); await d.run(['a']); await d.run(['a', 'b'], 10); expect(d.takes.map(([, k]) => k)).toEqual(['a', 'b']); });
test('a frame says that a mean is wanted only when one is', async () => {
  const d = device(); d.empty.add('a'); await d.run(['a']); let n = 0; for (let i = 0; i < AGAIN - 1; i++) if (d.means.begin()) n++; expect(n).toBe(0); expect(d.means.begin()).toBe(true); expect(d.means.begin()).toBe(false);
});
