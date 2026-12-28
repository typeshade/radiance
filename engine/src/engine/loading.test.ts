import { expect, test } from 'bun:test';
import { LoadLog, RATE_MS, type Coming } from './loading.ts';

const at = () => { const c = { t: 0, log: null as unknown as LoadLog }; c.log = new LoadLog(() => c.t); return c; };
const row = (l: LoadLog, n: string) => l.read().rows.find((r) => r.name === n);
/** the named fields of v are these */
const has = (v: object | undefined, want: Readonly<Record<string, unknown>>): void => { const all = new Map(Object.entries(v ?? {})); expect(Object.fromEntries(Object.keys(want).map((k) => [k, all.get(k)]))).toEqual(want); };

test('the bytes of what is to come: files on their way, files not begun, a shared file once', () => {
  const c = at(), l = c.log, f = l.file('a', 'geometry', 1000); f.got(400);
  l.coming = () => [{ row: 'geometry', files: [{ url: 'a', n: 1000 }, { url: 'b', n: 500 }] }, { row: 'geometry', files: [{ url: 'b', n: 500 }] }];
  has(row(l, 'geometry'), { state: 'busy', bytes: [400, 1500], upload: 0, ms: null });
  // the view no longer wants b: it leaves the total
  l.coming = () => [{ row: 'geometry', files: [{ url: 'a', n: 1000 }] }];
  expect(row(l, 'geometry')!.bytes).toEqual([400, 1000]);
  // a fetch that was stopped is forgotten, one that failed is named and is still to come
  f.end(null, false); expect(row(l, 'geometry')!.bytes).toEqual([0, 1000]);
  l.file('a', 'geometry', 1000).end(null); has(row(l, 'geometry'), { bytes: [0, 1000], missing: 1 });
});

test('a row with all its bytes is not done before its units are on the GPU', () => {
  const c = at(), l = c.log; let left: Coming[] = [{ row: 'textures', files: [{ url: 'a', n: 10 }] }]; l.coming = () => left;
  const f = l.file('a', 'textures', 10); c.t = 100; f.end(10); l.opened = true;
  has(row(l, 'textures'), { state: 'busy', bytes: [10, 10], upload: 1 });
  left = []; has(row(l, 'textures'), { state: 'done', upload: 0, ms: 100 });
});

test('the time left is the rest of the bytes at the measured rate, and none when that is not known', () => {
  const c = at(), l = c.log, f = l.file('a', 'terrain', 10000);
  has(l.read(), { rate: null, left: null });
  c.t = 1000; f.got(2000); expect(l.read().left).toBeNull();   // the scene has not said yet what is to come
  l.coming = () => [{ row: 'terrain', files: [{ url: 'a', n: 10000 }] }];
  has(l.read(), { rate: 2000, left: 4000 });
  // only the last seconds count
  for (let k = 1; k <= 20; k++) { c.t = 1000 + k * 200; f.got(2000 + k * 100); l.read(); }
  const v = l.read(); expect(v.rate!).toBeCloseTo(500, -1); expect(v.ms).toBeGreaterThan(RATE_MS);
  f.end(10000); l.coming = () => []; has(l.read(), { rate: null, left: null });
});

test('an answer without its length: the bytes here, no total and no time', () => {
  const c = at(), l = c.log, f = l.file('programs.json', 'scene', null); c.t = 1000; f.got(500);
  has(row(l, 'scene'), { bytes: [500, null], items: [0, 1] });
  f.got(600, 900); expect(row(l, 'scene')!.bytes).toEqual([600, 900]);
});

test('pipelines count while the bytes are all here, and the row takes its time', () => {
  const c = at(), l = c.log; let made = 0; l.pipelines = () => [made, 3];
  c.t = 50; has(row(l, 'shaders'), { state: 'busy', items: [0, 3], bytes: null });
  c.t = 950; made = 3; l.opened = true; l.read();
  has(row(l, 'shaders'), { state: 'done', items: [3, 3], ms: 900 });
  expect(l.read().rows.map((r) => r.name)).toEqual(['shaders']);   // what this scene does not have is left out once it is open
});

test('the first failure stays with everything as it stood, at the row of the file that did not come', () => {
  const c = at(), l = c.log; l.memory = () => ({ total: 300, peak: 400, ceiling: 500, parts: [['images', 200], ['shadow', 100]] });
  l.file('x/h.bin', 'terrain', 10).end(null); l.file('y', 'geometry', 10); c.t = 700;
  l.fail('first:height: x/h.bin 404'); c.t = 9000; l.memory = () => ({ total: 0, peak: 400, ceiling: 500, parts: [] }); l.fail('later', 'gpu');
  const v = l.read(); has(v, { ms: 700, left: null, failed: { row: 'terrain', reason: 'first:height: x/h.bin 404' } });
  expect(v.memory!.total).toBe(300); expect(v.rows.find((r) => r.name === 'terrain')!.state).toBe('failed');
});
