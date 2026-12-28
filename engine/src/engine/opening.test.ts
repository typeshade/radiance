// The opening list (engine/opening.ts): a hint that may be wrong or missing, and files that come once.
import { describe, expect, test } from 'bun:test';
import { browserFetch } from '../resources/fetch.ts';
import { Ahead, inTime, openingWants, readOpening, type OpeningDoc } from './opening.ts';

const doc: OpeningDoc = { format: 'engine-opening/1', views: { a: { height: 900, units: [['page:x:1', 1.5], ['page:x:0', 40], ['tile:x:0', 0.25], ['page:x:2', 0.5]] }, 'a@tall': { height: 1800, units: [['page:x:0', 9]] } } };

describe('the list', () => {
  test('is read, and anything else opens the scene without one', () => {
    expect(readOpening(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
    for (const bad of [null, 3, {}, { ...doc, format: 'x' }, { ...doc, views: { a: { height: 0, units: [] } } }, { ...doc, views: { a: { height: 9, units: [['x']] } } }]) expect(readOpening(bad)).toBeNull();
  });
  test('asks for the most wanted first, and nothing for a view it does not know', () => {
    expect(openingWants(doc, 'a', [1600, 900]).map((x) => x[0])).toEqual(['page:x:0', 'page:x:1', 'page:x:2', 'tile:x:0']);
    expect(openingWants(doc, 'b', [1600, 900])).toEqual([]); expect(openingWants(null, 'a', [1600, 900])).toEqual([]);
  });
  test('asks a smaller picture for fewer pages: those whose error it still shows', () => {
    expect(openingWants(doc, 'a', [800, 450]).map((x) => x[0])).toEqual(['page:x:0', 'tile:x:0']);
    expect(openingWants(doc, 'a', [3200, 1800]).map((x) => x[1])).toEqual([40, 1.5, 0.5, 0.25]);
  });
});

test('a picture higher than wide has a list of its own, or none', () => {
  expect(openingWants(doc, 'a', [824, 1800])).toEqual([['page:x:0', 9]]);
  expect(openingWants({ ...doc, views: { a: doc.views['a']! } }, 'a', [824, 1800])).toEqual([]);
});

test('files come ahead at most `par` at once, each is given once, and one not begun is left to its reader', async () => {
  const asked: string[] = [], ends = new Map<string, (b: Uint8Array) => void>(), fails = new Map<string, (e: Error) => void>();
  const a = new Ahead(['1', '2', '2', '3', '4'], 2, (u) => { asked.push(u); return new Promise((ok, bad) => { ends.set(u, ok); fails.set(u, bad); }); });
  expect(asked).toEqual(['1', '2']); expect(a.take('4')).toBeNull();
  const one = a.take('1')!; ends.get('1')!(new Uint8Array([7])); expect((await one)[0]).toBe(7); expect(a.take('1')).toBeNull();
  await Promise.resolve(); expect(asked).toEqual(['1', '2', '3']);
  fails.get('3')!(new Error('no')); await new Promise((ok) => setTimeout(ok, 0)); expect(a.take('3')).toBeNull(); expect(asked).toEqual(['1', '2', '3']); expect(a.open).toBe(1);
  a.close(); expect(a.take('2')).toBeNull();
});

test('at the end what nobody took stops; what was taken goes on, and stops with its reader', async () => {
  const stopped: string[] = [], ends = new Map<string, (b: Uint8Array) => void>();
  const a = new Ahead(['1', '2', '3'], 3, (u, signal) => new Promise((ok, bad) => { ends.set(u, ok); signal.addEventListener('abort', () => { stopped.push(u); bad(new Error('aborted')); }); }));
  const reader = new AbortController(), one = a.take('1', reader.signal)!; one.catch(() => undefined); ends.get('2')!(new Uint8Array(1)); await Promise.resolve();
  a.close(5); expect(stopped).toEqual([]); expect(a.take('2')).not.toBeNull(); await new Promise((ok) => setTimeout(ok, 15)); expect(stopped).toEqual(['3']); expect(a.take('3')).toBeNull();
  reader.abort(); expect(stopped).toEqual(['3', '1']);
  const again = new Ahead(['4'], 1, (u, signal) => new Promise((_, bad) => signal.addEventListener('abort', () => { stopped.push(u); bad(new Error('aborted')); })));
  again.close(5000); again.close(5000); expect(stopped).toEqual(['3', '1']); again.close(); expect(stopped).toEqual(['3', '1', '4']);
});

test('a list that does not come is not waited for', async () => {
  expect(await inTime(Promise.resolve(3), 20)).toBe(3); const t = performance.now(); expect(await inTime(new Promise<number>(() => {}), 20)).toBeNull(); expect(performance.now() - t).toBeLessThan(500);
});

test('a fetch that was stopped before it began asks for nothing', async () => {
  const real = globalThis.fetch, stop = new AbortController(); let asked = 0; globalThis.fetch = (() => { asked++; return Promise.resolve(new Response('x')); }) as unknown as typeof fetch;
  try { stop.abort(); await expect(browserFetch('u', { timeoutMs: 0, reload: false, signal: stop.signal })).rejects.toThrow('aborted'); expect(asked).toBe(0); } finally { globalThis.fetch = real; }
});
