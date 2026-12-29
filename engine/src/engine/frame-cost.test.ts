// The code of a frame makes nothing and has no loop over the scene (docs/design/0113-the-structure-of-the-renderer.md, section 11, rule 4).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FRAME, frameCost, HELD } from '../../tools/scan/frame_cost.ts';

// Verifies: Design 0113.11
test('the code of a frame makes no more, and loops no more, than the list allows: it only shrinks', () => {
  // other counts, but no larger sums: bun tools/scan/frame_cost.ts writes the new counts
  expect(frameCost(FRAME)).toEqual(JSON.parse(readFileSync(HELD, 'utf8')));
}, 60_000);

const of = (main: string, more: Record<string, string> = {}) => frameCost([['src/x.ts', 'frame']], { 'src/x.ts': main, ...more })['src/x.ts'] ?? { made: 0, loops: 0 };

test('the scan sees what a frame makes', () => {
  expect(of('export function frame(a: number) { return a + 1; }')).toEqual({ made: 0, loops: 0 });
  expect(of('export function frame() { return new Float32Array(4); }').made).toBe(1);
  expect(of('export function frame() { return { a: [1, 2] }; }').made).toBe(2);
  expect(of('export function frame(l: number[]) { return l.slice(1); }').made).toBe(1);
}, 60_000);

test('the scan tells a loop of a fixed number from one that follows the scene', () => {
  expect(of('const N = 4; export function frame() { let s = 0; for (let i = 0; i < N; i++) s += i; for (let i = 0; i < 2; i++) s += i; return s; }').loops).toBe(0);
  expect(of('export function frame(l: number[]) { let s = 0; for (let i = 0; i < l.length; i++) s += l[i]!; for (const x of l) s += x; l.forEach((x) => { s += x; }); return s; }').loops).toBe(3);
}, 60_000);

test('the scan follows a function, a method, a getter, a constructor and another file, each once', () => {
  const src = "import { far } from './y.ts'; class A { #b = 0; constructor() { this.#b = [1].length; } get v() { return [this.#b]; } m() { return [1]; } } const a = new A(); const near = () => [1];\nexport function frame() { near(); near(); far(); a.m(); return a.v; } export const start = () => [1, [2]];";
  const got = frameCost([['src/x.ts', 'frame']], { 'src/x.ts': src, 'src/y.ts': 'export const far = () => [1];' });
  expect(got).toEqual({ 'src/x.ts': { made: 3, loops: 0 }, 'src/y.ts': { made: 1, loops: 0 } });
  expect(of('class A { b: number; constructor() { this.b = [1].length; } } export const frame = () => new A();').made).toBe(2);
}, 60_000);
