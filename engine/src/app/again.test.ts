import { expect, test } from 'bun:test';
import { again, keep, type Again } from './again.ts';

const a: Again = { at: '?view=deep', pos: [1, 2, 3], yaw: 0.5, pitch: -0.1, note: 'GPU lost at 334 MB' };
const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
test('the place and the reason come back to the same address, and to no other', () => {
  const s = store(); expect(again(s, a.at)).toBeNull(); expect(keep(s, a)).toBe(true); expect(again(s, a.at)).toEqual(a); expect(again(s, '?view=glade')).toBeNull();
});
test('nothing to keep it in, or a damaged word: no second load', () => {
  expect(keep(null, a)).toBe(false); expect(keep({ getItem: () => null, setItem: () => { throw new Error('full'); } }, a)).toBe(false);
  for (const v of ['{', '{"at":"?view=deep"}', '{"at":"?view=deep","pos":[1,2,null],"yaw":0,"pitch":0}']) expect(again({ getItem: () => v, setItem: () => {} }, a.at)).toBeNull();
});
