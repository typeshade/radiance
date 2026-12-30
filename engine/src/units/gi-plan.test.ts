// What a frame of the indirect light asks of the GPU (gi.ts, gi-work.ts, shaders/giplan.shade.ts): which blocks are filled, and with what. The engine's
// own light runs here with the kernels of its plan on the CPU (tools/gi/cpu.ts). What a block must hold comes from a reference that knows the scene
// alone (tools/gi/reference.ts), and each frame is held to the rules of the order and the work (tools/gi/rules.ts).
// Verifies: Design 0113.8
import { expect, test } from 'bun:test';
import { PassClock } from '../gpu/clock.ts';
import { Fixed } from './gi-curve.ts';
import { light } from '../../tools/gi/cpu.ts';
import { randomSpec, some } from '../../tools/gi/random_spec.ts';
import { blockAt, compare, contents, none } from '../../tools/gi/reference.ts';
import type { Did } from '../../tools/gi/did.ts';
import { CASTS, GLIDE, SPELL } from '../../tools/gi/rules.ts';
import { PAGES, random, world, type Run, type World } from '../../tools/gi/world.ts';

type Light = Awaited<ReturnType<typeof light>>;
/** the blocks hold what the reference says, and no frame broke a rule */
const right = (w: World, l: Light): void => { const d = compare(w, l.held, contents(w, l.org()), none()); expect(d.faults).toEqual([]); expect(d.full).toBe(0); expect(l.faults).toEqual([]); };
const all = (w: World): void => w.spec.pages.forEach((_, g) => w.page(g, true));

test('whatever came and went, every block holds what the scene has there', async () => {
  let shared = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const R = random(seed), w = seed % 2 ? world() : world(randomSpec(R)), l = await light(w), runs: Run[] = [], pick = (n: number): number => Math.floor(R() * n), n = w.spec.balls.length, NP = w.spec.pages.length;
    let x = 0, z = 0, y = 8;
    for (let step = 0; step < 50; step++) {
      const k = pick(10);
      if (k < 4) runs.push(w.land(some(R, n, 12)));
      else if (k === 4 && runs.length) w.drop(runs.splice(pick(runs.length), 1)[0]!);
      else if (k === 5 && runs.length) { const i = pick(runs.length), was = runs[i]!; w.drop(was); runs[i] = w.land(some(R, n, 12).slice(0, was.count), was.first); }   // (the same slots in the same frame)
      else if (k < 8) w.page(pick(NP), R() < 0.7);
      else if (k === 8) { x = (R() - 0.5) * 60; z = (R() - 0.5) * 60; }
      else y = 4 + R() * 24;
      for (let i = pick(3) ? pick(20) : 0; i > 0; i--) await l.frame(x, z, undefined, y);
    }
    all(w); await l.rest(x, z, y); expect(l.g.stats.unseen).toBe(0); expect([...l.guessed]).toEqual([]); right(w, l);
    await l.rest(16, -16); expect([...l.guessed]).toEqual([]); right(w, l);
    expect(runs.length).toBeGreaterThan(3); shared += [...l.held.values()].filter((b) => b.jobs.length).length;
  }
  expect(shared).toBeGreaterThan(80);
}, 60000);

test('each frame fills the nearest unknown blocks first, and each of them with what the scene has there', async () => {
  let fills = 0;
  for (const seed of [2, 3, 6]) {
    const R = random(seed * 31), w = world(randomSpec(R)), l = await light(w), n = w.spec.balls.length; for (let i = 0; i < 8; i++) w.land(some(R, n, 40, 60));
    w.spec.pages.forEach((_, g) => w.page(g, seed !== 3 || R() < 0.7));   // (in one of the scenes some pages are not here)
    for (let leg = 0; leg < 3; leg++) {
      const wide = leg === 2 ? 220 : 30, x = (R() - 0.5) * wide, y = 3 + R() * 20, z = (R() - 0.5) * wide;
      for (let i = 0, still = 0; i < 1500 && still < 2; i++) {
        const d = await l.frame(x, z, undefined, y); still = l.g.atRest ? still + 1 : 0; if (!d?.fills.length) continue; fills += d.fills.length; const its = new Set(d.fills.map((f) => f.block));
        expect(compare(w, new Map([...l.held].filter(([b]) => its.has(b))), contents(w, d.org, its), none()).faults).toEqual([]);
      }
      right(w, l);
    }
  }
  expect(fills).toBeGreaterThan(500);
}, 60000);

test('a run that comes or goes fills the blocks round its plants again, and no others', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 20, 20], [1, -20, 10]]); await l.rest(0, 0);
  const before = new Map(l.held), was = l.g.stats.fills; const run = w.land([[0, 2, 2]]); await l.rest(0, 0);
  const more = l.g.stats.fills - was; expect(more).toBeGreaterThan(0); expect(more).toBeLessThan(60); right(w, l);
  expect([...l.held.values()].filter((b) => b.jobs.some((s) => s.split(',')[1] === String(run.first))).length).toBeGreaterThan(1);
  w.drop(run); await l.rest(0, 0); expect(l.held).toEqual(before); expect(l.faults).toEqual([]);   // (a block in the air that lost its last plant is empty again)
});

test('pages that leave and come back into other slots fill no block again', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2], [1, -8, 6]]); await l.rest(0, 0); const { fills } = l.g.stats, before = new Map(l.held), n = PAGES.length;
  PAGES.forEach((_, g) => w.page(g, false)); await l.rest(0, 0); PAGES.forEach((_, g) => w.page(g, true, (g + 2) % n)); await l.rest(0, 0);
  expect(l.g.stats.fills).toBe(fills); expect(l.held).toEqual(before);
});

test('a run outside the volumes fills nothing, but the light goes round again for its shadow', async () => {
  const w = world(), l = await light(w); all(w); await l.rest(0, 0);
  const { fills, rounds } = l.g.stats; w.land([[1, 100, 100]]); await l.rest(0, 0);
  expect(l.g.stats.fills).toBe(fills); expect(l.g.stats.rounds).toBe(rounds + 8);
});

test('no way is traced before the coarse volume is filled, and the light shows after its ways are there', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2], [1, -20, 10]]);
  let i = 0, d = await l.frame(0, 0); for (; !d?.traces.length && i < 5000; i++) { expect(d?.rounds ?? 0).toBe(0); d = await l.frame(0, 0); }
  // (the fine volume may still wait then: at most its own 256 blocks)
  expect(d!.traces.length).toBeGreaterThan(0); expect(d!.unseen).toBeLessThanOrEqual(256); expect(l.shows()).toBe(0.25);   // (NIGH of lib-gi.shade.ts: on its way, and the draws take it above a half)
  await l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.shows()).toBe(1); expect(l.faults).toEqual([]);
});

test('a block with a model of which no page is here stays unknown until a page comes', async () => {
  const w = world(), l = await light(w); w.land([[0, 2, 2]]); await l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  all(w); await l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); right(w, l);
});

test('a colour that comes late fills the blocks of its draw again, traces the ways round them, and no other block', async () => {
  const w = world(), l = await light(w); all(w); w.mesh.tex.set(0, { color: {} }); w.land([[0, 2, 2]]); await l.rest(0, 0);
  const { fills, traces } = l.g.stats, its = [...l.held.values()].filter((b) => b.jobs.length).length; w.clusters.rock = [0.2, 0.2, 0.2]; w.land([[1, 100, 100]]); await l.rest(0, 0);
  expect(its).toBeGreaterThan(0); expect(l.g.stats.fills - fills).toBe(its); expect(its).toBeLessThan(l.held.size);
  expect(l.g.stats.traces).toBeGreaterThan(traces);
  // (and once: the colour is here now)
  const now = l.g.stats.fills; w.land([[1, 100, 100]]); await l.rest(0, 0); expect(l.g.stats.fills).toBe(now);
});

test('under a sun that moves in every frame the light takes one step a frame once the blocks are filled', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2]]); await l.rest(0, 0); let at = 0;
  const turn = async (n: number): Promise<number> => { const { rounds } = l.g.stats; for (let i = 0; i < n; i++) await l.frame(0, 0, [Math.sin(++at / 1000), Math.cos(at / 1000), 0]); return l.g.stats.rounds - rounds; };
  expect(await turn(400)).toBe(100); w.land([[0, 4, 4]]); await turn(400); expect(await turn(400)).toBe(100); expect(l.faults).toEqual([]);
});

/** the other ways in these frames: the cells that took a set, the frames in which some did, the looks for them, and the steps of the light to them */
const finer = (did: readonly Did[]): { cells: number; casts: number; looks: number; steps: number } => ({ cells: did.reduce((n, d) => n + d.cells, 0), casts: did.filter((d) => d.cells).length, looks: did.filter((d) => d.looks).length, steps: did.filter((d) => d.glides).length });
test('once the light shows, each cell that the picture reads takes its sets of other ways, then nothing runs. Another sun asks for none', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2], [1, -8, 6]]); let sun: [number, number, number] = [0, 1, 0];
  const quiet = async (): Promise<void> => { expect(l.g.atRest).toBe(true); for (let i = 0; i < 40; i++) expect(await l.frame(0, 0, sun)).toBeNull(); expect(l.faults).toEqual([]); };
  // (rules.ts holds each frame to the order and the work)
  const f = finer(await l.rest(0, 0)); await quiet(); expect(f.cells).toBeGreaterThan(1000); expect(f.steps).toBeGreaterThanOrEqual(GLIDE); expect(l.want.left).toBe(0);
  // another sun: 8 rounds, and the sets that are there hold
  sun = [0.6, 0.8, 0]; let was = l.g.stats.rounds; const none = finer(await l.rest(0, 0, 8, sun)); expect(none.cells + none.steps).toBe(0); expect(l.g.stats.rounds).toBe(was + 8); await quiet();
  // a plant that comes: only the blocks next to its blocks begin again
  was = l.g.stats.rounds; w.land([[0, -3, 5]]); const one = finer(await l.rest(0, 0, 8, sun)); await quiet(); expect(one.cells).toBeGreaterThan(0); expect(l.g.stats.rounds).toBeGreaterThanOrEqual(was + 8);
  // under a sun that moves all the time they come too
  w.land([[0, 4, 3]]); const did: Did[] = []; for (let i = 0; i < 300; i++) { const d = await l.frame(0, 0, [Math.sin(i / 1000), Math.cos(i / 1000), 0]); l.fast(); if (d) did.push(d); } expect(finer(did).cells).toBeGreaterThan(0); expect(l.want.left).toBe(0); expect(l.faults).toEqual([]);
  // `even` tells when the light was as good as 32 ways make it: before the sets
  const n = world(), m = await light(n); all(n); n.land([[0, 2, 2]]); let even = 0, k = 0; while (!m.g.atRest || k < 3) { await m.frame(0, 0); k++; if (m.g.even && !even && k > 3) even = k; } expect(even).toBeGreaterThan(7); expect(even).toBeLessThan(k - 8);
});

test('where every cell of the scene counts, and more than there are, a view ends after so much work, and nothing runs then', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2], [1, -8, 6]]); const eye = (a: number): number[] => Array.from({ length: 16 }, (_, i) => i + a);
  l.want.left = 1e9; const view = async (a: number): Promise<Did[]> => { const did: Did[] = []; for (let i = 0; !l.g.atRest || i < 20; i++) { if (i > 5000) throw new Error('it finds no rest'); const d = await l.frame(0, 0, undefined, 8, eye(a)); l.fast(); if (d) did.push(d); } return did; };
  await view(0); for (const a of [1, 2]) {
    // the picture turned once: CASTS frames with sets, their looks, the steps of the light. Each frame keeps to its room (rules.ts)
    const did = await view(a), f = finer(did); expect(f.casts).toBe(CASTS); expect(did.at(-1)!.casts).toBe(CASTS); expect(f.looks).toBeLessThanOrEqual(CASTS / SPELL + 1); expect(did.length).toBeLessThan(CASTS * (SPELL + 3) / SPELL + 2 * GLIDE + 10);
    for (let i = 0; i < 40; i++) expect(await l.frame(0, 0, undefined, 8, eye(a))).toBeNull();
    // and the numbers of the page tell of it
    const o = l.g.stats.other, spell = did.slice(did.map((d) => d.looks).lastIndexOf(true)).reduce((n, d) => n + d.cells, 0); expect([o.sets, o.frames, o.looks, o.ways, o.end]).toEqual([f.cells, f.casts, f.looks, o.cells * 32, 'frames']); expect(o.wanted - o.left).toBe(spell);
  }
  // a picture that turns in each frame gets them all the time, and no more in a frame
  for (let i = 0; i < 100; i++) await l.frame(0, 0, undefined, 8, eye(10 + i)); expect(l.g.atRest).toBe(false); expect(l.faults).toEqual([]);
  // with nothing left to look for it asks for a look now and then
  l.want.left = 0; await view(3); let some = 0; for (let i = 0; i < 160; i++) if (await l.frame(0, 0, undefined, 8, eye(200 + i))) some++; expect(some).toBeLessThan(80); expect(l.faults).toEqual([]);
});

test('a measurement gives the number of cells a frame, for as long as it runs', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2]]); await l.rest(0, 0); expect(l.g.stats.other.end).toBe('empty'); l.want.left = 1e9;
  for (const n of [16, 80, 1280]) {
    const p = l.g.probe = new Fixed(n, new PassClock(l.g.eg, 4, 'gi curve')); for (let i = 0; i < 16; i++) await l.frame(0, 0);   // (the list of the last number)
    const did: Did[] = []; for (let i = 0; i < 200; i++) did.push((await l.frame(0, 0))!); const f = finer(did); expect(f.casts).toBeGreaterThan(100); expect(did.filter((d) => d.cells && d.cells !== n)).toEqual([]); p.stop();
  }
  l.g.probe = null; l.want.left = 0; await l.rest(0, 0); expect(l.g.atRest).toBe(true); expect(l.faults).toEqual([]);
});

test('the light comes to rest after each change: pages that are missing, an eye that moves, a step of the sun, a room with something on every side', async () => {
  const w = world(), l = await light(w), R = random(5), quiet = async (x: number, z: number, y: number, sun: [number, number, number]): Promise<void> => { const did = await l.rest(x, z, y, sun); expect(did.length).toBeGreaterThan(8); expect(l.want.left).toBe(0); for (let i = 0; i < 20; i++) expect(await l.frame(x, z, sun, y)).toBeNull(); expect(l.faults).toEqual([]); };
  // no page of the second model, then a part of them, then all
  w.page(0, true); w.page(1, true); w.land([[0, 2, 2], [1, -8, 6], [1, 9, -3]]); await quiet(0, 0, 8, [0, 1, 0]); expect(l.g.stats.unseen).toBeGreaterThan(0); w.page(2, true); await quiet(0, 0, 8, [0, 1, 0]); all(w); await quiet(0, 0, 8, [0, 1, 0]);
  await quiet(9, -5, 8, [0, 1, 0]); await quiet(9, -5, 8, [0.6, 0.8, 0]);
  w.land(Array.from({ length: 300 }, () => [Math.floor(R() * 2), 200 / 3 + R() * 30, (R() - 0.5) * 30] as const)); await quiet(81, 0, 3, [0.6, 0.8, 0]);
}, 30000);

test('an image that comes while the light is at rest wakes it', async () => {
  const w = world(), l = await light(w); all(w); w.clusters.draws[1]!.mat = 5; w.mesh.tex.set(0, { color: {} }); w.land([[1, 2, 2]]); await l.rest(0, 0);
  const { fills, traces } = l.g.stats; w.mesh.tex.set(5, { color: {} }); await l.frame(0, 0); expect(l.g.atRest).toBe(false);
  await l.rest(0, 0); expect(l.g.stats.fills).toBeGreaterThan(fills); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('the ways that met a block that left the volume are traced again, also when only sky comes in', async () => {
  const w = world(), l = await light(w); all(w); w.land([[1, 2, 2]]); await l.rest(0, 0);
  const { traces } = l.g.stats; await l.rest(0, 0, 14); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('a run outside the fine volume has the ways of both traced again, first those next to its blocks', async () => {
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2]]); await l.rest(0, 0);
  w.land([[0, 40, 0]]); const did = await l.rest(0, 0), fills = did.flatMap((d) => d.fills.map((f) => f.block)), first = did.find((d) => d.traces.length)!; expect(fills.length).toBeGreaterThan(0); expect(fills.every((b) => b > 255)).toBe(true);
  const at = (b: number): number[] => blockAt(first.org[1]!, b & 255); for (const b of first.traces) expect(fills.some((f) => f >> 8 === b >> 8 && at(f).every((x, a) => Math.abs(x - at(b)[a]!) < 2))).toBe(true);
  expect(did.some((d) => d.traces.some((b) => b < 256))).toBe(true); expect(l.faults).toEqual([]);
});

test('the ways that were traced while a block of the sky was unknown are traced again', async () => {
  // (the eye rises 7 frames after it went aside: ways are traced in the frame in which the sky comes in, before it is known)
  const w = world(), l = await light(w); all(w); w.land([[0, 2, 2], [1, -8, 6]]); await l.rest(0, 0, 4);
  for (let i = 0; i < 7; i++) await l.frame(4, 0, undefined, 4);
  await l.rest(4, 0, 8); expect([...l.guessed]).toEqual([]); expect(l.faults).toEqual([]);
});

test('a first page that comes after a colour, and brings only blocks of the sky, has the ways traced again', async () => {
  // (a tree outside the volume whose ball alone reaches into it, high above the ground)
  const s = world().spec, w = world({ ...s, balls: [s.balls[0]!, [0, 24, 0, 9]], draws: [{ mat: 0 }, { mat: 1 }, { mat: 1 }] }), l = await light(w), page = (g: number): void => w.page(g, true);
  [0, 1].forEach(page); w.land([[1, 70, 2]]); await l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  w.mesh.tex.set(0, { color: {} }); w.land([[0, 126, 126]]); await l.rest(0, 0);
  const { traces } = l.g.stats; w.mesh.tex.set(1, { color: {} }); page(2); await l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.g.stats.traces).toBeGreaterThan(traces);
});
