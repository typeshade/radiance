import { expect, test } from 'bun:test';
import type { LoadRow, LoadView } from '../engine/loading.ts';
import { panelOf } from './loading.ts';

const row = (o: Partial<LoadRow>): LoadRow => ({ name: 'geometry', state: 'busy', bytes: null, items: null, upload: 0, missing: 0, ms: null, ...o });
const view = (rows: LoadRow[], o: Partial<LoadView> = {}): LoadView => ({ ms: 12340, rows, rate: null, left: null, frames: 0, memory: null, about: '', failed: null, ...o });

test('a line has what is here, the total and what still goes to the GPU', () => {
  const l = panelOf(view([row({ bytes: [3.1e6, 8.44e6] }), row({ name: 'shaders', items: [12, 93] }), row({ name: 'textures', bytes: [2e7, 2e7], upload: 4 }), row({ name: 'terrain', state: 'done', bytes: [231e3, 231e3], ms: 1210 }), row({ name: 'gpu' })]), false).lines;
  expect(l.map((x) => [x.label, x.value, x.time, x.share])).toEqual([['geometry', '3.10 / 8.44 MB', '', 3.1 / 8.44], ['shaders', '12 / 93', '', 12 / 93], ['textures', '20.0 MB  upload 4', '', 1], ['terrain', '0.23 MB', '1.2 s', 1], ['GPU device', '', '', null]]);
});
test('the head has a time left only where there is one', () => {
  expect(panelOf(view([]), true).head).toBe('로딩  12.3 s');
  expect(panelOf(view([], { rate: 2.5e6, left: 5800, memory: { total: 252e6, peak: 3e8, ceiling: 32e7, parts: [] } }), true).head).toBe('로딩  12.3 s  2.50 MB/s  다운로드 남음 5.8 s');
});
test('a failure names the row, the reason and the memory by part', () => {
  const p = panelOf(view([row({ name: 'gpu', state: 'failed' })], { failed: { row: 'gpu', reason: 'the GPU device is lost (unknown: )' }, about: 'apple 1170x2532 phone', frames: 2, memory: { total: 311e6, peak: 357e6, ceiling: 46e7, parts: [['images', 109e6], ['targets', 66.4e6]] } }), false);
  expect(p.failed).toBe(true); expect(p.head).toBe('FAILED  GPU device  12.3 s  apple 1170x2532 phone');
  expect(p.note).toBe('the GPU device is lost (unknown: )\nGPU 311 MB  peak 357  budget 460  frames 2\nimages\u00a0109.0  targets\u00a066.4');
});
test('the device row has the GPU bytes in use', () => {
  expect(panelOf(view([row({ name: 'gpu', state: 'done', ms: 900 })], { memory: { total: 252e6, peak: 3e8, ceiling: 32e7, parts: [] } }), true).lines[0]).toEqual({ label: 'GPU 장치', value: '252 MB', time: '0.9 s', share: 1, state: 'done' });
});
