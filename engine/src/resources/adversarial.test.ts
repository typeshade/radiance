// The verifier's adversarial cases A-G (out/ver_engine/adv.test.ts), each turned into an assertion of
// the behaviour the redesigned manager must have; plus the ladder, the parent rule and cancellation.
import { describe, expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { ManagerOptions, UnitSpec } from './types.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}.bin`, n: 1000 }], gpuBytes: 100, ...o });
function setup(o: Partial<ManagerOptions> = {}) {
  const clock = new FakeClock(), net = new FakeNet(), loaded: string[] = [], unloaded: string[] = [];
  const m = new ResourceManager({ fetch: net.fetch, clock, load: (u) => { loaded.push(u.id); }, unload: (u) => { unloaded.push(u.id); }, ...o });
  return { m, clock, net, loaded, unloaded };
}
const needs = (o: Record<string, number>) => new Map(Object.entries(o));

describe('verifier cases', () => {
  test('A: after the finest step is evicted, a middle step loads again (the ladder goes down)', async () => {
    const { m, net } = setup({ budget: { high: 1100, low: 1000 } });
    m.register(unit('first', { first: true, group: 'g', div: 8 }));
    m.register(unit('s4', { group: 'g', div: 4 }));
    m.register(unit('full', { group: 'g', div: 1, gpuBytes: 1000 }));
    m.register(unit('other', { gpuBytes: 1000 }));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ s4: 3 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ full: 3 })); m.pump(); await net.answerAll();
    expect(m.state('s4')).toBe('spent');
    m.setNeeds(needs({ other: 50 })); m.pump(); await net.answerAll();
    expect(m.state('full')).toBe('evicted');
    expect(m.finest('g')).toBe(8);
    m.setNeeds(needs({ other: 50, s4: 10 })); m.pump(); await net.answerAll();
    expect(m.state('s4')).toBe('resident');
    expect(m.stats().budgetBytes).toBe(1100);
  });

  test('B: one step of a group is asked for at a time: a coarser step in flight is cancelled when a finer one becomes the target', async () => {
    const { m, net } = setup();
    m.register(unit('first', { first: true, group: 'g', div: 8 }));
    m.register(unit('s4', { group: 'g', div: 4 }));
    m.register(unit('full', { group: 'g', div: 1 }));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ s4: 3 })); m.pump();
    m.setNeeds(needs({ s4: 3, full: 5 })); m.pump();       // the finest step named is the target
    expect(net.aborted).toEqual(['u/s4.bin']);
    expect(net.open.map((r) => r.url)).toEqual(['u/full.bin']);
    await net.answerAll();
    expect(m.state('s4')).toBe('spent'); expect(m.state('full')).toBe('resident');
    expect(m.stats().gpuBytes - m.stats().gpuFirstBytes).toBe(100);
  });

  test('B2 (stage A3, rule C): a coarser step the ladder has in flight gives way to the target once the target fits; one step in flight', async () => {
    const { m, net, unloaded } = setup({ budget: { high: 300, low: 300 } });
    m.register(unit('first', { first: true, group: 'g', div: 8 }));
    m.register(unit('s4', { group: 'g', div: 4 }));
    m.register(unit('full', { group: 'g', div: 1, gpuBytes: 200 }));
    m.register(unit('o', { gpuBytes: 200 }));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ o: 9 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ o: 9, full: 10 })); m.pump();       // full does not fit (o is kept by the margin): the ladder sends s4
    expect(net.open.map((r) => r.url)).toEqual(['u/s4.bin']);
    expect(m.inFlightSteps('g')).toBe(1);
    m.setNeeds(needs({ full: 10 })); m.trim(0); m.pump();  // o leaves and is trimmed: full fits, s4 (still fetching) gives way
    expect(net.aborted).toEqual(['u/s4.bin']);
    expect(net.open.map((r) => r.url)).toEqual(['u/full.bin']);
    expect(m.inFlightSteps('g')).toBe(1);
    await net.answerAll();
    expect(m.state('s4')).toBe('spent'); expect(m.state('full')).toBe('resident'); expect(unloaded).toEqual(['o']); expect(m.stats().late).toBe(0);
    expect(m.stats().budgetBytes).toBe(200);
  });

  test('C: under the budget, a less wanted smaller unit does not jump ahead of a deferred more wanted one', async () => {
    const { m, net } = setup({ budget: { high: 300, low: 250 } });
    m.register(unit('a', { gpuBytes: 200 })); m.register(unit('big', { gpuBytes: 200 })); m.register(unit('small', { gpuBytes: 100 }));
    m.firstPictureDone();
    m.setNeeds(needs({ a: 10 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ a: 10, big: 9, small: 1 })); m.pump(); await net.answerAll();
    expect(m.state('big')).toBe('absent'); expect(m.state('small')).toBe('absent');
    expect(m.stats().deferred).toBe(2);
    expect(m.owed()).toBe(0);
  });

  test('D: a unit that leaves the view while loading is cancelled; its fetch is aborted and frees its reservation', async () => {
    const { m, net } = setup({ budget: { high: 300, low: 250 } });
    for (const id of ['a', 'b', 'c']) m.register(unit(id, { gpuBytes: 150 }));
    m.firstPictureDone();
    m.setNeeds(needs({ a: 10, b: 9 })); m.pump();
    expect(m.stats().budgetBytes).toBe(300);
    m.setNeeds(needs({ c: 10 })); m.pump();
    expect(net.aborted.sort()).toEqual(['u/a.bin', 'u/b.bin']);
    expect(net.open.map((r) => r.url)).toEqual(['u/c.bin']);
    await net.answerAll();
    expect(m.state('a')).toBe('absent'); expect(m.state('b')).toBe('absent'); expect(m.state('c')).toBe('resident');
    expect(m.stats().cancelled).toBe(2); expect(m.stats().aborted).toBe(2);
    expect(m.stats().requests).toBe(1);   // aborted fetches are not counted as requests
    expect(m.stats().budgetBytes).toBe(150);
  });

  test('E: alternating views at an equal need do not thrash (hold: the unit just left keeps its score 2 s)', async () => {
    const { m, net, clock } = setup({ budget: { high: 100, low: 100 } });
    m.register(unit('a')); m.register(unit('b'));
    m.firstPictureDone();
    for (let i = 0; i < 10; i++) { m.setNeeds(needs(i % 2 ? { b: 10 } : { a: 10 })); m.pump(); await net.answerAll(); await clock.advance(250); }
    expect(net.log.length).toBe(1); expect(m.stats().evictions).toBe(0); expect(m.stats().refetches).toBe(0);
    // the limit, stated: b is not shown while the views alternate faster than the hold; once a view stands, it comes
    m.setNeeds(needs({ b: 10 })); m.pump(); await clock.advance(2100); await net.answerAll();
    expect(m.state('b')).toBe('resident'); expect(m.stats().evictions).toBe(1);
  });

  test('F: a wanted unit bigger than the whole budget is reported (tooLarge), never fetched', async () => {
    const { m, net } = setup({ budget: { high: 100, low: 50 } });
    m.register(unit('huge', { gpuBytes: 500 })); m.register(unit('ok'));
    m.firstPictureDone();
    m.setNeeds(needs({ huge: 10, ok: 1 })); m.pump(); await net.answerAll();
    expect(m.state('huge')).toBe('absent'); expect(m.stats().tooLarge).toBe(1);
    expect(m.state('ok')).toBe('resident');   // it does not block the list: it can never fit
    expect(net.log.map((r) => r.url)).toEqual(['u/ok.bin']);
  });

  test('G: a shared file is kept only while another holder of it is wanted and not here', async () => {
    const { m, net } = setup({ budget: { high: 200, low: 200 } });
    const sh = { url: 'u/shared', n: 10 };
    m.register(unit('a', { files: [sh] })); m.register(unit('b', { files: [sh] })); m.register(unit('x'));
    m.firstPictureDone(); m.setNeeds(needs({ a: 1 })); m.pump(); await net.answerAll();
    expect(m.stats().heldBytes).toBe(0);                     // b never wanted: nothing kept
    // b wanted but deferred by the budget (x holds it): the bytes are kept for b; when b leaves the view, dropped
    m.setNeeds(needs({ x: 5 })); m.pump(); await net.answerAll();
    m.trim(0);
    m.setNeeds(needs({ x: 5, a: 4, b: 4 })); m.pump(); await net.answerAll();
    expect(m.state('a')).toBe('resident'); expect(m.state('b')).toBe('absent');
    expect(m.stats().heldBytes).toBe(100);
    m.setNeeds(needs({ x: 5, a: 4 })); m.pump();
    expect(m.stats().heldBytes).toBe(0);
    expect(net.log.filter((r) => r.url === 'u/shared').length).toBe(2);
  });
});

describe('ladder, parents, budget order', () => {
  test('a group that does not fit at the wanted step takes the finest coarser step that fits', async () => {
    const { m, net } = setup({ budget: { high: 500, low: 400 } });
    m.register(unit('f', { first: true, group: 'g', div: 8 }));
    m.register(unit('g4', { group: 'g', div: 4, gpuBytes: 300 }));
    m.register(unit('g2', { group: 'g', div: 2, gpuBytes: 1200 }));   // too large for the budget
    m.register(unit('g1', { group: 'g', div: 1, gpuBytes: 400 }));
    m.register(unit('o', { gpuBytes: 200 }));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ o: 100 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ o: 100, g1: 50 })); m.pump(); await net.answerAll();
    expect(m.state('g1')).toBe('absent'); expect(m.state('g4')).toBe('resident'); expect(m.finest('g')).toBe(4);
    expect(m.stats().budgetBytes).toBe(500);
    // o leaves the view and is trimmed: the group climbs to the wanted step, and the coarser one is let go
    m.setNeeds(needs({ g1: 50 })); m.trim(0); m.pump(); await net.answerAll();
    expect(m.state('g1')).toBe('resident'); expect(m.state('g4')).toBe('spent'); expect(m.stats().budgetBytes).toBe(400);
  });

  test('a child waits for its parent; a parent with a live child is not evicted; the parent is wanted as its child', async () => {
    const { m, net } = setup({ budget: { high: 300, low: 300 } });
    m.register(unit('p')); m.register(unit('c', { parent: 'p' })); m.register(unit('z'));
    m.firstPictureDone();
    m.setNeeds(needs({ c: 7 })); m.pump();
    expect(net.open.map((r) => r.url)).toEqual(['u/p.bin']);
    expect(m.score('p')).toBe(7);
    await net.answerAll();
    expect(m.state('p')).toBe('resident'); expect(m.state('c')).toBe('resident');
    // z outranks both: c (no live children) goes first, p stays while c is live
    m.setNeeds(needs({ z: 100 })); m.pump(); await net.answerAll();
    expect(m.state('z')).toBe('resident');
    expect(m.stats().budgetBytes).toBeLessThanOrEqual(300);
  });

  test('wanted units go out strictly by score under the budget', async () => {
    const { m, net } = setup({ budget: { high: 300, low: 300 }, par: 1 });
    for (const id of ['a', 'b', 'c', 'd', 'e']) m.register(unit(id));
    m.firstPictureDone();
    m.setNeeds(needs({ a: 1, b: 5, c: 3, d: 4, e: 2 })); m.pump();
    for (let i = 0; i < 5; i++) { net.open[0]?.ok(); await settle(); }
    expect(net.log.map((r) => r.url)).toEqual(['u/b.bin', 'u/d.bin', 'u/c.bin']);
    expect(m.stats().deferred).toBe(2);
  });
});
