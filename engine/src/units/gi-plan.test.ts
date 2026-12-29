// What a frame of the indirect light asks of the GPU (gi.ts plan, record), on a stand-in for the device: which blocks are filled, and with what.
import { expect, test } from 'bun:test';
import { light, PAGES, random, world } from '../../tools/gi/world.ts';
import type { InstanceRun } from './meshes.ts';

const SEEDS = 6;

test('whatever came and went, every block holds what a light that starts now puts there', async () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const R = random(seed), w = world(), l = await light(w), runs: InstanceRun[] = [], pick = (n: number): number => Math.floor(R() * n);
    const some = () => { const X = (R() - 0.5) * 160, Z = (R() - 0.5) * 160; return Array.from({ length: 1 + pick(12) }, () => [pick(2), X + (R() - 0.5) * 40, Z + (R() - 0.5) * 40] as const); };
    let x = 0, z = 0, y = 8;
    for (let step = 0; step < 120; step++) {
      const k = pick(10);
      if (k < 4) runs.push(w.land(some()));
      else if (k === 4 && runs.length) w.drop(runs.splice(pick(runs.length), 1)[0]!);
      else if (k === 5 && runs.length) { const i = pick(runs.length), was = runs[i]!; w.drop(was); runs[i] = w.land(some().slice(0, was.count), was.first); }   // (the same slots in the same frame)
      else if (k < 8) w.page(pick(PAGES.length), R() < 0.7);
      else if (k === 8) { x = (R() - 0.5) * 60; z = (R() - 0.5) * 60; }
      else y = 4 + R() * 24;
      for (let i = pick(3) ? pick(40) : 0; i > 0; i--) l.frame(x, z, undefined, y);
    }
    PAGES.forEach((_, g) => w.page(g, true));
    // (an eye on a corner of the blocks: both lights have their volumes at one place)
    const fresh = await light(w); // (all pages are here: every block is known, and no way of the fine volume was traced before that)
    l.rest(x, z, y); expect(l.g.stats.unseen).toBe(0); expect([...l.guessed]).toEqual([]); l.rest(16, -16); fresh.rest(16, -16); expect([...l.guessed]).toEqual([]);
    expect(runs.length).toBeGreaterThan(3); expect([...fresh.held.values()].filter((b) => b.length > 1).length).toBeGreaterThan(20);
    expect([...l.held].sort((a, b) => a[0] - b[0])).toEqual([...fresh.held].sort((a, b) => a[0] - b[0]));
  }
});

test('a run that comes or goes fills the blocks round its plants again, and no others', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 20, 20], [1, -20, 10]]); l.rest(0, 0);
  const before = new Map(l.held), all = l.g.stats.fills; const run = w.land([[0, 2, 2]]); l.rest(0, 0);
  const more = l.g.stats.fills - all; expect(more).toBeGreaterThan(0); expect(more).toBeLessThan(60);
  expect([...l.held.values()].filter((b) => b.some((s) => s.split(',')[1] === String(run.first))).length).toBeGreaterThan(1);
  w.drop(run); l.rest(0, 0); expect(l.held).toEqual(before);   // (a block in the air that lost its last plant is empty again)
});

test('a run outside the volumes fills nothing, but the light goes round again for its shadow', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); l.rest(0, 0);
  const { fills, rounds } = l.g.stats; w.land([[1, 100, 100]]); l.rest(0, 0);
  expect(l.g.stats.fills).toBe(fills); expect(l.g.stats.rounds).toBe(rounds + 8);
});

test('no way is traced before the coarse volume is filled, and the light shows after its ways are there', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2], [1, -20, 10]]);
  let i = 0; for (; !l.g.stats.traces && i < 5000; i++) { l.frame(0, 0); if (!l.g.stats.traces) expect(l.g.stats.rounds).toBe(0); }
  // (the fine volume may still wait then: at most its own 256 blocks)
  expect(l.g.stats.traces).toBeGreaterThan(0); expect(l.g.stats.unseen).toBeLessThanOrEqual(256); expect(l.g.values.gi[0]).toBe(0.25);   // (NIGH of lib-gi.shade.ts: on its way, and the draws take it above a half)
  l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.g.values.gi[0]).toBe(1);
});

test('a block with a model of which no page is here stays unknown until a page comes', async () => {
  const w = world(), l = await light(w); w.land([[0, 2, 2]]); l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  PAGES.forEach((_, g) => w.page(g, true)); l.rest(0, 0); expect(l.g.stats.unseen).toBe(0);
});

test('a colour that comes late fills the blocks of its draw again, traces the ways round them, and no other block', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.mesh.tex.set(0, { color: {} }); w.land([[0, 2, 2]]); l.rest(0, 0);
  const { fills, traces } = l.g.stats, its = [...l.held.values()].filter((b) => b.length > 1).length; w.clusters.rock = [0.2, 0.2, 0.2]; w.land([[1, 100, 100]]); l.rest(0, 0);
  expect(its).toBeGreaterThan(0); expect(l.g.stats.fills - fills).toBe(its); expect(its).toBeLessThan(l.held.size);
  expect(l.g.stats.traces).toBeGreaterThan(traces);
  // (and once: the colour is here now)
  const now = l.g.stats.fills; w.land([[1, 100, 100]]); l.rest(0, 0); expect(l.g.stats.fills).toBe(now);
});

test('under a sun that moves in every frame the light takes one step a frame once the blocks are filled', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2]]); l.rest(0, 0);
  const turn = (n: number): number => { const { rounds } = l.g.stats; for (let i = 0; i < n; i++) l.frame(0, 0, [Math.sin(++at / 1000), Math.cos(at / 1000), 0]); return l.g.stats.rounds - rounds; }; let at = 0;
  expect(turn(400)).toBe(100); w.land([[0, 4, 4]]); turn(400); expect(turn(400)).toBe(100);
});


test('an image that comes while the light is at rest wakes it', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.clusters.draws[1]!.mat = 5; w.mesh.tex.set(0, { color: {} }); w.land([[1, 2, 2]]); l.rest(0, 0);
  const { fills, traces } = l.g.stats; w.mesh.tex.set(5, { color: {} }); l.frame(0, 0); expect(l.g.atRest).toBe(false);
  l.rest(0, 0); expect(l.g.stats.fills).toBeGreaterThan(fills); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('the ways that met a block that left the volume are traced again, also when only sky comes in', async () => {
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[1, 2, 2]]); l.rest(0, 0);
  const { traces } = l.g.stats; l.rest(0, 0, 14); expect(l.g.stats.traces).toBeGreaterThan(traces);
});

test('the ways that were traced while a block of the sky was unknown are traced again', async () => {
  // (the eye rises 7 frames after it went aside: ways are traced in the frame in which the sky comes in, before it is known)
  const w = world(), l = await light(w); PAGES.forEach((_, g) => w.page(g, true)); w.land([[0, 2, 2], [1, -8, 6]]); l.rest(0, 0, 4);
  for (let i = 0; i < 7; i++) l.frame(4, 0, undefined, 4);
  l.rest(4, 0, 8); expect([...l.guessed]).toEqual([]);
});

test('a first page that comes after a colour, and brings only blocks of the sky, has the ways traced again', async () => {
  // (a tree outside the volume whose ball alone reaches into it, high above the ground)
  const w = world(), l = await light(w), page = (g: number): void => w.page(g, true); w.mesh.info[1]!.sphere = [0, 24, 0, 9]; w.clusters.draws = [{ mat: 0 }, { mat: 1 }, { mat: 1 }];
  [0, 1].forEach(page); w.land([[1, 70, 2]]); l.rest(0, 0); expect(l.g.stats.unseen).toBeGreaterThan(0);
  w.mesh.tex.set(0, { color: {} }); w.land([[0, 126, 126]]); l.rest(0, 0);
  const { traces } = l.g.stats; w.mesh.tex.set(1, { color: {} }); page(2); l.rest(0, 0); expect(l.g.stats.unseen).toBe(0); expect(l.g.stats.traces).toBeGreaterThan(traces);
});
