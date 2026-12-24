// The weather over the rocks: the uniform that the shader reads, the bytes of the noise, and the rules of `weather`.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkScene, LIMITS, type WeatherDoc } from '../store/contract.ts';
import { noiseBytes, weatherValues, wordsBefore } from './weather.ts';

const place = { at: [1, 2, 3], size: [2, 1, 4], color: [0.4, 0.25, 0.13] } as const;
const painting = { file: { p: 'a.webp', n: 100 }, at: [1, 2, 3], yaw: 0, size: [4, 2], depth: 2 } as const;

test('the uniform: what is absent is not there', () => {
  const v = weatherValues({}, 2, 72, true);
  expect(v['dust']).toEqual([[0, 1, 0, 0.5]]); expect(v['foot']).toEqual([[0, 72, 1, 0]]); expect(v['drip']![0]![3]).toBe(0); expect(v['count']).toEqual([[0, 0, 1, 0]]);
  expect(v['at']).toEqual([]); expect(v['artAt']).toBeUndefined();
});

test('the uniform: a place, with its defaults, and which layer of the ground gives the sand its colour', () => {
  const v = weatherValues({ dust: { amount: 0.4, pale: 3 }, places: [place, { ...place, strength: 0.5, streaks: 1, damp: 0.2 }] }, 1, 72, false, 2);
  expect(v['at']).toEqual([[1, 2, 3, 1], [1, 2, 3, 0.5]]); expect(v['inv']).toEqual([[0.5, 1, 0.25, 0], [0.5, 1, 0.25, 1]]); expect(v['colour']!.map((c) => c[3])).toEqual([0, 0.2]);
  expect(v['count']).toEqual([[2, 0, 3, 2]]); expect(v['dust']).toEqual([[0.4, 1, 0.5, 1]]);
});

test('the uniform: a painting shows when its picture is there, and its axes turn as a view does', () => {
  expect(weatherValues({ painting }, 1, 72, false)['count']![0]![1]).toBe(0);
  const v = weatherValues({ painting }, 1, 72, true); expect(v['count']![0]![1]).toBe(1);
  expect(v['artX']![0]!.map((x) => x + 0)).toEqual([0.25, 0, 0, 0]); expect(v['artY']).toEqual([[0, 0.5, 0, 0]]); expect(v['artZ']![0]!.map((x) => x + 0)).toEqual([0, 0, 1, 0.5]);
  // a quarter turn to the right: the viewer looks along +x, so the right of the picture is +z and the wall looks to -x
  const q = weatherValues({ painting: { ...painting, yaw: Math.PI / 2 } }, 1, 72, true);
  expect(q['artX']![0]![2]).toBeCloseTo(0.25, 12); expect(q['artZ']![0]![0]).toBeCloseTo(-1, 12);
});

test('the noise: its levels lie one after another, each in rows of 64 words', () => {
  expect([0, 1, 2, 3].map(wordsBefore)).toEqual([0, 64 ** 3, 64 ** 3 + 64 * 32 * 32, 64 ** 3 + 64 * 32 * 32 + 64 * 16 * 16]);
  expect(noiseBytes()).toBe([64, 32, 16, 8, 4].reduce((s, n) => s + n ** 3 * 4, 0));
});

test('the rules of weather', () => {
  // (the other parts of this document are not whole: only the lines on the weather are read)
  const of = (weather: unknown): string => checkScene({ format: 'engine-scene/1', weather }).filter((x) => x.startsWith('weather')).join();
  const whole: WeatherDoc = { dust: { amount: 0.5, ragged: 1, film: 0.4, pale: 3.4 }, foot: { height: 0.25, ragged: 1, damp: 0.6 }, drips: { amount: 0.4, color: [0.1, 0.08, 0.06] }, places: [place], relief: { col: [0.9, 0.2, 0.6] }, painting };
  expect(of({})).toBe(''); expect(of(whole)).toBe('');
  expect(of([])).toContain('an object'); expect(of({ dust: {} })).toContain('weather.dust.amount: missing'); expect(of({ dust: { amount: 2 } })).toContain('weather.dust.amount: 0 to 1, not 2');
  expect(of({ rain: 1 })).toContain('weather.rain: not a field of the weather'); expect(of({ foot: { height: 0.2, tall: 1 } })).toContain('weather.foot.tall: not a field of it');
  expect(of({ drips: { amount: 0.4, color: [1, 2] } })).toContain('weather.drips.color'); expect(of({ places: Array.from({ length: LIMITS.weatherPlaces + 1 }, () => place) })).toContain('at most 12');
  expect(of({ places: [{ ...place, size: [0, 1, 1] }] })).toContain('weather.places[0].size'); expect(of({ relief: { col: [1, 1, 3] } })).toContain('weather.relief.col'); expect(of({ painting: { ...painting, file: 'a.webp' } })).toContain('weather.painting.file');
  // the schema names the same fields
  const s = (JSON.parse(readFileSync(join(import.meta.dir, '../../docs/scene.schema.json'), 'utf8')) as { properties: { weather: { properties: Record<string, { properties?: object; items?: { properties: object } }> } } }).properties.weather.properties;
  expect(Object.keys(s).sort()).toEqual(Object.keys(whole).sort());
  for (const k of ['dust', 'foot', 'drips'] as const) expect(Object.keys(s[k]!.properties!).sort()).toEqual(Object.keys(whole[k]!).sort());
  expect(Object.keys(s['places']!.items!.properties).sort()).toEqual([...Object.keys(place), 'damp', 'streaks', 'strength'].sort());
  expect(Object.keys(s['painting']!.properties!).sort()).toEqual([...Object.keys(painting), 'strength', 'worn'].sort());
});
