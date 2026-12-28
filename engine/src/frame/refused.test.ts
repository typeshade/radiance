import { expect, test } from 'bun:test';
import { Refusals, isRefusal, wordsOf } from './refused.ts';

const no = (m: string) => new Error(`The frame did not validate: ${m}`);
test('the words of an error hold its message, also where the stack does not', () => {
  const safari = new Error('no'); safari.stack = 'submit@a.js:1:2'; expect(wordsOf(safari)).toBe('no\nsubmit@a.js:1:2');
  const chrome = new Error('no'); chrome.stack = 'Error: no\n    at submit'; expect(wordsOf(chrome)).toBe(chrome.stack); expect(wordsOf('x')).toBe('x');
});
test('the parts are left out in turn until a frame passes', () => {
  const left: string[] = [], r = new Refusals([['bundles', () => { left.push('b'); }], ['air', () => { left.push('a'); }]]);
  expect(r.line(true)).toBe(''); expect(r.next(new Error('other'), 0)).toBe(false); expect(r.next(no('x'), 500)).toBe(false);
  expect(r.next(no('bad draw'), 0, ['bad buffer'])).toBe(true); expect(left).toEqual(['b']); expect(r.line(false)).toBe('refused: bad draw | bad buffer, without bundles: ?'); expect(r.line(true)).toBe('refused: bad draw | bad buffer, without bundles: ok');
  expect(r.next(no('bad draw'), 1)).toBe(true); expect(left).toEqual(['b', 'a']);
  expect(r.next(no('bad draw'), 2)).toBe(false); expect(r.line(false)).toBe('refused: bad draw | bad buffer, without bundles: bad draw, without air: same'); expect(isRefusal(null)).toBe(false);
});
