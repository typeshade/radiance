// The local exposure over an edge between shade and sun (shaders/lib-local.shade.ts): the shader's own functions, run here on plain numbers.
import { expect, test } from 'bun:test';

// the shading language's names that the module calls
Object.assign(globalThis, { min: Math.min, max: Math.max, abs: Math.abs, exp: Math.exp, f32: (x: number) => x, clamp: (x: number, a: number, b: number) => Math.min(Math.max(x, a), b), select: (no: number, yes: number, is: boolean) => is ? yes : no });
type Numbers = (...a: number[]) => number;
const lib = await import('../../shaders/lib-local.shade.ts' as string) as { nearby: Numbers; change: Numbers; level(v: number[], n: number[]): number[] };

interface Look { readonly con: number; readonly shade: number; readonly light: number; readonly detail: number; readonly dim: number }
const MID = -2.7, LOW = 2.4, HIGH = 1.5;   // units/post.ts tune
/** the grid's 16 layers over a list of lights (stops), as `cells` fills them and `soften` reads them */
function layers(px: readonly number[]): { n: number[]; around: number[] } {
  const sum = new Array<number>(17).fill(0), n = new Array<number>(17).fill(0);
  for (const l of px) { const k = Math.floor(l), f = l - k; n[k]! += (1 - f) / px.length; sum[k]! += (1 - f) * l / px.length; n[k + 1]! += f / px.length; sum[k + 1]! += f * l / px.length; }
  const smear = (a: readonly number[], k: number) => { let s = 0; for (let j = Math.max(k - 4, 0); j <= Math.min(k + 4, 15); j++) s += a[j]! * lib.nearby(j - k); return s; };
  const N = Array.from({ length: 16 }, (_, k) => smear(n, k)); return { n: N, around: N.map((w, k) => (smear(sum, k) + k * 1e-4) / (w + 1e-4)) };
}
const changes = (px: readonly number[], o: Look, held = true): number[] => { const { n, around } = layers(px), v = around.map((a, k) => lib.change(k, a, o.dim, MID, LOW, HIGH, o.con, o.shade, o.light, o.detail)); return held ? lib.level(v, n) : v; };
const shown = (l: number, v: readonly number[]): number => { const k = Math.min(Math.floor(l), 14), f = l - k; return l + v[k]! * (1 - f) + v[k + 1]! * f; };
/** a place that shade and sun share, each with some grain, and a soft edge between them */
const edge = (at: number, apart: number, sunny: number): number[] => {
  const px: number[] = []; for (let i = 0; i < 400; i++) { const sun = i < 400 * sunny, grain = 0.5 * Math.sin(i * 12.9898); px.push(Math.min(14.9, (sun ? at + apart : at) + grain)); }
  for (let i = 1; i < 12; i++) px.push(at + apart * i / 12); return px;
};
/** how far the picture falls while the light rises, from the darkest pixel to the brightest (stops) */
const falls = (px: readonly number[], v: readonly number[]): number => { const a = Math.min(...px), b = Math.max(...px); let top = -99, most = 0; for (let l = a; l <= b; l += 0.02) { const y = shown(l, v); top = Math.max(top, y); most = Math.max(most, top - y); } return most; };

test('over an edge between shade and sun no brighter light comes out darker', () => {
  let worst = 0, before = 0, n = 0;
  for (const dim of [0, 0.5, 1]) for (const con of [0, 0.4]) for (const shade of [0, 0.3, 0.6, 0.85, 0.95]) for (const light of [0, 0.6, 0.95]) for (const detail of [0.8, 1, 1.15, 1.4, 1.5])
    for (let apart = 1; apart <= 8; apart++) for (const at of [3, 4.5, 6]) for (const sunny of [0.1, 0.5, 0.9]) { const px = edge(at, apart, sunny), o = { con, shade, light, detail, dim }; worst = Math.max(worst, falls(px, changes(px, o))); if (n++ % 7 === 0) before = Math.max(before, falls(px, changes(px, o, false))); }
  expect(before).toBeGreaterThan(2);   // (what it did without the hold)
  expect(worst).toBeLessThan(1e-3);
});

test('a place of one light keeps its change and its grain, and the shade and the sun of an edge keep theirs within a tenth of a stop', () => {
  const o = { con: 0, shade: 0.95, light: 0.95, detail: 1.4, dim: 1 };
  for (let at = 2; at <= 13; at++) { const px = edge(at, 0, 0.5), a = changes(px, o), b = changes(px, o, false); for (let l = at - 0.5; l <= at + 0.5; l += 0.1) expect(Math.abs(shown(l, a) - shown(l, b))).toBeLessThan(0.02); }
  for (const apart of [4, 6, 8]) { const px = edge(5, apart, 0.5), a = changes(px, o), b = changes(px, o, false); for (const l of [5, 5 + apart]) expect(Math.abs(shown(l, a) - shown(l, b))).toBeLessThan(0.1); }
});
