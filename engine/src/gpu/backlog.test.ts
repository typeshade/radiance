import { expect, test } from 'bun:test';
import { Backlog } from './backlog.ts';

test('the time of a job runs from the end of the one before it', () => {
  let t = 0; const b = new Backlog(() => t); expect(b.running()).toBeNull(); expect(b.behind).toBe(0);
  const a = b.add('frame'), c = b.add('encode'); t = 100; expect(b.behind).toBe(100); expect(b.running()).toEqual({ name: 'frame', ms: 100, next: ['encode'] });
  a(); t = 400; expect(b.running()).toEqual({ name: 'encode', ms: 300, next: [] }); expect(b.behind).toBe(400);
  c(); expect(b.jobs).toBe(0); expect(b.longest).toEqual({ name: 'encode', ms: 300 });
});
test('a later job that is reported first ends those before it, once', () => {
  let t = 0; const b = new Backlog(() => t), a = b.add('a'), c = b.add('c'); t = 50; c(); expect(b.jobs).toBe(0); expect(b.longest).toEqual({ name: 'a', ms: 50 }); a(); c(); expect(b.jobs).toBe(0);
});
