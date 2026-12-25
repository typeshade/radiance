import { expect, test } from 'bun:test';
import { Backlog, Pace } from './backlog.ts';

test('the time of a job runs from the end of the one before it', () => {
  let t = 0; const b = new Backlog(() => t); expect(b.running()).toBeNull(); expect(b.behind).toBe(0);
  const a = b.add('frame'), c = b.add('encode'); t = 100; expect(b.behind).toBe(100); expect(b.running()).toEqual({ name: 'frame', ms: 100, next: ['encode'] });
  a(); t = 400; expect(b.running()).toEqual({ name: 'encode', ms: 300, next: [] }); expect(b.behind).toBe(400);
  c(); expect(b.jobs).toBe(0); expect(b.longest).toEqual({ name: 'encode', ms: 300, from: 0, compiling: 0 });
});
test('a later job that is reported first ends those before it, once', () => {
  let t = 0; const b = new Backlog(() => t), a = b.add('a'), c = b.add('c'); t = 50; c(); expect(b.jobs).toBe(0); expect(b.longest).toEqual({ name: 'a', ms: 50, from: 0, compiling: 0 }); a(); c(); expect(b.jobs).toBe(0);
});
test('the line for the failed state names what ran and what was done last', () => {
  let t = 0, made = 70; const b = new Backlog(() => t, () => [made, 79]), a = b.add('mips'); made = 79; b.add('frame'); t = 40; a(); t = 3040;
  expect(b.report()).toBe('running frame 3000 ms at 0.0 s, queued 0, now 3.0 s, behind 3040 ms, pipelines 79/79, longest mips 40 ms at 0.0 s (compiling 9), most behind 40 ms, most queued 2, last mips 40 ms at 0.0 s (compiling 9)');
});
test('paced loads: four at a time, in their order, and each waits once while the queue is behind', async () => {
  let t = 0, waits = 0; const b = new Backlog(() => t), began: number[] = [], ends: (() => void)[] = [], never = () => new Promise<void>(() => undefined);
  const p = new Pace(b, async () => { waits++; }, never), tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const all = [0, 1, 2, 3, 4, 5].map((i) => p.run(() => { began.push(i); return new Promise<number>((ok) => { ends[i] = () => ok(i); }); }));
  await tick(); expect(began).toEqual([0, 1, 2, 3]); expect(waits).toBe(0);
  b.add('frame'); t = 300; ends[2]!(); await tick(); expect(began).toEqual([0, 1, 2, 3, 4]); expect(waits).toBe(1);
  for (const e of ends) e(); await tick(); ends[5]!(); expect(await Promise.all(all)).toEqual([0, 1, 2, 3, 4, 5]);
});
test('paced loads: one that fails, or that waits for a later one, does not hold the rest', async () => {
  const p = new Pace(new Backlog(() => 0), async () => undefined, async () => undefined); let go = () => {}; const first = new Promise<void>((ok) => { go = ok; });
  const w = [0, 1, 2, 3].map(() => p.run(() => first)), bad = p.run(async () => { throw new Error('damaged'); }).catch((e: Error) => e.message), last = p.run(async () => { go(); });
  await Promise.all([...w, last]); expect(await bad).toBe('damaged');
});
