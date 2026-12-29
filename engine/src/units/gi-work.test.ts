// The plan of the indirect light on the GPU: the arithmetic of its shader, run on the CPU against a reference (tools/gi/reference.ts), the tables, and
// what a kernel binds. gi-plan.test.ts runs the whole chain on the CPU, and tools/gi/run.cjs proof runs it on a device.
// Verifies: Design 0113.8
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../../tools/env.ts';
import { placeOf, pointOf, stood, turn, type V3 } from '../../tools/gi/reference.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';
import { follow } from './gi-focus.ts';
import { AT, GROUPS, ORDER, ROOM, SHAPES, SIZE, tablesOf, type GiScene } from './gi-work.ts';

const lib = shaderFns('lib-giplan');
const call = <T>(f: string, ...a: unknown[]): T => lib[f]!(...a) as T;
let state = 7; const rnd = (): number => (state = state * 48271 % 2147483647) / 2147483647, span = (a: number, b: number): number => a + (b - a) * rnd(), whole = (a: number, b: number): number => Math.floor(span(a, b));
const quat = (): [number, number, number, number] => { const v = [span(-1, 1), span(-1, 1), span(-1, 1), span(-1, 1)], l = Math.hypot(...v); return v.map((x) => x / l) as [number, number, number, number]; };
const v3 = (r: number): V3 => [span(-r, r), span(-r, r), span(-r, r)];
interface Stand { p: ArrayLike<number>; q: { xyzw: ArrayLike<number> } }

test('the volumes follow the eye, as gi-look.ts looks for them, and a block has the place of the reference', () => {
  for (let i = 0; i < 3000; i++) {
    const e = span(-60, 60), n = i & 1 ? 8 : 4, was = Math.round(e - n / 2) + whole(-2, 3), had = i % 5 !== 0;
    expect(call<number>('follow', was, had, e, n)).toBe(follow(had ? was : null, e, n) + 0);
    const c = [whole(-50, 50), whole(-50, 50), whole(-50, 50)]; expect(call<number>('placeOf', c)).toBe(placeOf(c[0]!, c[1]!, c[2]!));
  }
});
test('the block at a place is the one of the volume that has this place', () => {
  for (const org of [[0, 0, 0], [-5, -3, 7], [101, 2, -63]]) {
    const seen = new Set<string>();
    for (let k = 0; k < 256; k++) { const c = [...call<ArrayLike<number>>('blockAt', org, k) as number[]]; expect(call<number>('placeOf', c)).toBe(k); expect(call<boolean>('isInside', org, c)).toBe(true); seen.add(c.join()); }
    expect(seen.size).toBe(256);
  }
  expect(call<boolean>('isInside', [0, 0, 0], [8, 0, 0])).toBe(false); expect(call<boolean>('isInside', [0, 0, 0], [0, 4, 0])).toBe(false); expect(call<boolean>('isInside', [0, 0, 0], [0, 0, -1])).toBe(false);
  expect(call<boolean>('keptAny', [0, 0, 0], [7, -3, 7])).toBe(true); for (const to of [[8, 0, 0], [0, 4, 0], [0, 0, -8]]) expect(call<boolean>('keptAny', [0, 0, 0], to)).toBe(false);
});
test('a part instance stands where the reference stands it, and a box and a ball touch a block as they do there', () => {
  let hits = 0;
  for (let i = 0; i < 4000; i++) {
    const p = v3(20), s = span(0.3, 2), q = quat(), at = [...v3(3), span(0.3, 1), ...quat()], want = stood(p, s, q, at);
    const S = call<Stand>('partOf', { p: [...p, s], q: { xyzw: q } }, at.slice(0, 4), at.slice(4)), m = turn(...[...S.q.xyzw as number[]] as [number, number, number, number]);
    for (const k of [0, 1, 2]) expect(S.p[k]!).toBeCloseTo(want.p[k]!, 9); expect(S.p[3]!).toBeCloseTo(want.s, 9); for (let k = 0; k < 9; k++) expect(m[k]!).toBeCloseTo(want.m[k]!, 9);
    // the box: how far its middle and its half sides reach along each axis
    const mid = v3(2), half = v3(1.5).map(Math.abs) as V3, size = i & 1 ? 4 : 16, lo = [0, 1, 2].map((k) => Math.floor(want.p[k]! / size + span(-1, 1)) * size); let out = false;
    for (const r of [0, 1, 2]) { const [a, b, e] = [want.m[3 * r]!, want.m[3 * r + 1]!, want.m[3 * r + 2]!], c = want.p[r]! + want.s * (a * mid[0] + b * mid[1] + e * mid[2]), h = want.s * (Math.abs(a) * half[0] + Math.abs(b) * half[1] + Math.abs(e) * half[2]); if (c + h < lo[r]! || c - h > lo[r]! + size) out = true; }
    expect(call<boolean>('boxMeets', call('boxOf', S, mid, half), lo, size)).toBe(!out); if (!out) hits++;
    const ball = call<ArrayLike<number>>('ballOf', S, [...mid, 1]), c = [0, 1, 2].map((r) => want.p[r]! + want.s * (want.m[3 * r]! * mid[0] + want.m[3 * r + 1]! * mid[1] + want.m[3 * r + 2]! * mid[2])), R = want.s + 0.1;
    let d = 0; for (const r of [0, 1, 2]) d += Math.max(lo[r]! - c[r]!, c[r]! - lo[r]! - size, 0) ** 2;
    expect(call<boolean>('ballMeets', ball, lo, size)).toBe(d <= R * R);
    // the blocks that are looked at hold each one that the ball touches
    const org = lo.map((x) => x / size - 2), a = call<number[]>('lowBlock', org, [0, 1, 2].map((r) => ball[r]! - ball[3]!), size), z = call<number[]>('highBlock', org, [0, 1, 2].map((r) => ball[r]! + ball[3]!), size);
    if (d <= R * R) for (const r of [0, 1, 2]) { expect(a[r]!).toBeLessThanOrEqual(lo[r]! / size); expect(z[r]!).toBeGreaterThanOrEqual(Math.min(lo[r]! / size, org[r]! + [7, 3, 7][r]!)); }
  }
  expect(hits).toBeGreaterThan(400); expect(hits).toBeLessThan(3600);
});
test('the reference stands a part instance where its own move and then the move of its plant bring it', () => {
  const q = quat(), k = quat(), at = [1, -2, 3, 0.5, ...k], plant = { p: [10, 1, -4] as V3, s: 1.5, m: turn(...q) }, both = stood(plant.p, plant.s, q, at); expect(both.s).toBe(0.75);
  for (const v of [[0, 0, 0], [1, 2, 3], [-2, 0.5, 1]]) { const a = pointOf(both, v), b = pointOf(plant, pointOf({ p: [1, -2, 3], s: 0.5, m: turn(...k) }, v)); for (const r of [0, 1, 2]) expect(a[r]!).toBeCloseTo(b[r]!, 9); }
});
test('a cluster is in the cut when its parent is too coarse and nothing finer is here, and it lacks as much as its error is too large', () => {
  const T = 0.125;
  for (const mesh of [false, true]) for (const flags of [0, 1, 2, 3, 16, 17, 19]) for (const own of [0.05, 0.125, 0.4]) for (const up of [0.1, 0.125, 2]) for (const finer of [false, true]) {
    const last = (flags & 16) !== 0, not = (up <= T && !(mesh && flags & 2)) || ((own > T || (mesh && flags & 1)) && !last && finer);
    expect(call<boolean>('inCut', own, up, (flags << 24) >>> 0, finer, T, mesh)).toBe(!not);
    const lack = call<number>('lackOf', own, (flags << 24) >>> 0, [1, 2, 3], T, mesh); expect(lack).toBe(own > T && !last ? Math.ceil((own / T - 1) * 6 * 256) : mesh && flags & 1 && !last ? 1 : 0);
  }
  expect(call<number>('lackOf', 0.1251, 0, [0.001, 0.001, 0.001], T, false)).toBe(1);
});
test('the word of a plant changes with each thing that it is made of', () => {
  const p = [1, 2, 3, 1.5], q = [0, 0.6, 0, 0.8], seen = new Set([call<number>('keyOf', 5, 0, p, q), call<number>('keyOf', 6, 0, p, q), call<number>('keyOf', 5, 1, p, q)]);
  for (let k = 0; k < 4; k++) { const a = [...p], b = [...q]; a[k]! += 0.01; b[k]! += 0.01; seen.add(call<number>('keyOf', 5, 0, a, q)); seen.add(call<number>('keyOf', 5, 0, p, b)); }
  expect(seen.size).toBe(11);
  // of 40,000 words of clusters two are the same about once in five runs
  const w = new Set<number>(); for (let id = 0; id < 20000; id++) for (const draw of [2, 3]) w.add(call<number>('clusterKey', 77, id, draw)); expect(w.size).toBeGreaterThan(39997);
});
test('a block is filled again for what came, what went and what is finer, and not for a page that left', () => {
  const had = { who: 9, blank: 0, what: 100, lack: 50, count: 6, pale: 1 }, anew = (now: Partial<typeof had>, was: Partial<typeof had> = {}): boolean => call<boolean>('isAnew', { ...had, ...was }, { ...had, ...now });
  expect(anew({})).toBe(false);
  expect(anew({ who: 8 })).toBe(true); expect(anew({ who: 8, what: 7, lack: 900, count: 1 })).toBe(true);   // (a plant went, whatever the pages)
  expect(anew({ what: 101, lack: 20 })).toBe(true); expect(anew({ what: 101, lack: 0, count: 2 })).toBe(true);
  expect(anew({ what: 101, lack: 51, count: 9 })).toBe(false); expect(anew({ what: 101, count: 5 })).toBe(false); expect(anew({ what: 101, count: 7 })).toBe(true);
  expect(anew({ blank: 1, what: 0, lack: 0, count: 0, pale: 0 })).toBe(false); expect(anew({ blank: 0 }, { blank: 1 })).toBe(true);
});

const scene: GiScene = {
  models: [{ mi: 4, asset: 1, parts: [0, 2], drawBase: 0, asm: null }, { mi: 1, asset: 0, parts: [0], drawBase: 3, asm: { first: 1, count: 3 } }], pages: [2, 3], base: [0, 2], draws: 5,
  parts: (() => { const p = new Float32Array(64); [[0, 1], [-1, 1], [0.5, 1], [-1, 1]].forEach(([err, part], i) => { p[16 * i + 12] = err!; p[16 * i + 13] = part!; }); return p; })(),
  balls: [undefined, [0, 1, 0, 2], undefined, undefined, [0, 0, 0, 5]], size: 256, voxel: 0.25, ratio: 4, mesh: false };
test('the tables name each page of each model, the shape of each draw, and the part instances with no aggregate', () => {
  const T = tablesOf(scene), t = [...T.table], F = new Float32Array(T.shapes), U = new Uint32Array(T.shapes), W = SIZE.shape / 4;
  expect(T.tour).toBe(5); expect(t.slice(0, 20)).toEqual([0, 2, 0, 2, 0, 3, 0, 2, 0, 4, 0, 2, 1, 0, 3, 0, 1, 1, 3, 0]);
  expect(t[T.at.model + 4]).toBe(1); expect(t[T.at.model + 1]).toBe(2); expect(t[T.at.model]).toBe(0);
  expect(t.slice(T.at.model + 1024, T.at.model + 1028)).toEqual([0, 0, 0, 2]); expect(t.slice(T.at.draw, T.at.draw + 5)).toEqual([1, 0, 1, 2, 3]); expect(t.slice(T.at.loose)).toEqual([1, 2, 3, 2]);
  expect(T.count).toBe(3); expect([...F.slice(W, W + 4)]).toEqual([0, 1, 0, 2]); expect(F[2 * W + 3]).toBe(-1); expect([U[2 * W + 22], U[2 * W + 23], U[23]]).toEqual([1, 1, 0]);
  expect(() => tablesOf({ ...scene, models: [{ ...scene.models[1]!, parts: [1] }] })).toThrow('its own and a library part');
});

const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const file = ENGINE + '/shaders/giplan.shade.ts', text = readFileSync(file, 'utf8');
interface Layout { readonly size?: number; readonly stride?: number; readonly fields?: { readonly name: string; readonly offset: number }[] }
const made = compile(text, { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
test('the kernels compile, none binds more than eight storage buffers, and the unit knows their sizes', () => {
  expect(made.diagnostics.filter((d) => d.category === 'error').map((d) => d.message)).toEqual([]);
  const pack = packModule(made.module) as unknown as { bindings: { name: string; layout?: Layout }[]; entries: { name: string; bindings: { name: string }[] }[] }, layout = (n: string): Layout => pack.bindings.find((b) => b.name === n)!.layout!;
  const most = Object.fromEntries(pack.entries.map((e) => [e.name, e.bindings.filter((b) => b.name !== 'ask' && b.name !== 'heightTex').length]));
  expect(most).toEqual({ follow: 3, cutCount: 5, cutStart: 3, cutFill: 6, enclose: 3, stand: 3, reach: 7, reachParts: 8, mark: 8, choose: 8, list: 8, next: 3 });
  expect([layout('ask').size, layout('light').size, layout('shapes').stride, layout('forms').stride, layout('blocksW').stride, layout('giW').size]).toEqual([SIZE.ask, SIZE.light, SIZE.shape, SIZE.shape, SIZE.block, SIZE.place]);
  // (what the CPU reads back)
  const at = Object.fromEntries(layout('light').fields!.map((f) => [f.name, f.offset / 4])); for (const [n, k] of Object.entries(AT)) expect([n, at[n]]).toEqual([n, k]);
});
test('the unit and the shader agree on the lists and on where the groups of a kernel lie', () => {
  const number = (n: string): number => Number(new RegExp(`const ${n}: u32 = (\\d+);`).exec(text)![1]);
  expect([number('CUTS'), number('ITEMS'), number('CROWDS'), number('JOBS'), number('SHAPES')]).toEqual([ROOM.cuts, ROOM.items, ROOM.crowds, ROOM.jobs, SHAPES]);
  const at = { cutCount: 'CUT', cutFill: 'CUT', cutStart: 'ONCE', enclose: 'ENCLOSE', stand: 'STAND', reach: 'REACH', reachParts: 'PARTS', mark: 'MARK', list: 'LIST' } as Record<string, string>;
  for (const [n, k] of ORDER) if (k !== undefined) expect([n, k]).toEqual([n, number('GO_' + at[n]!) as never]); else expect(at[n]).toBeUndefined();
  for (const [n, k] of Object.entries(GROUPS)) expect([n, k]).toEqual([n, number('GO_' + n.toUpperCase()) as never]);
});
