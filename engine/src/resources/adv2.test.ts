// Verifier 2 adversarial cases against engine/src/resources/manager.ts (A2). Each test asserts the
// behaviour the README claims; a failing test is a finding.
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { ManagerOptions, UnitSpec } from './types.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}.bin`, n: 1000 }], gpuBytes: 100, ...o });
const needs = (o: Record<string, number>) => new Map(Object.entries(o));

/** a fake ledger: load enters bytes under the unit id (real = realOf(id) ?? gpuBytes), unload frees */
function setup(o: Partial<ManagerOptions> = {}, realOf: (id: string) => number | undefined = () => undefined, loadGate?: () => Promise<void>) {
  const clock = new FakeClock(), net = new FakeNet(), ledger = new Map<string, number>();
  const log: string[] = [];
  const m = new ResourceManager({
    fetch: net.fetch, clock,
    load: async (u) => { if (loadGate) await loadGate(); ledger.set(u.id, realOf(u.id) ?? u.gpuBytes); log.push('load ' + u.id); },
    unload: (u) => { ledger.delete(u.id); log.push('unload ' + u.id); },
    bytesOf: (u) => ledger.get(u.id) ?? 0,
    ...o,
  });
  return { m, clock, net, ledger, log };
}

test('1 orphan: a coarser group step that is a parent is let go when a finer step lands, though its child is resident', async () => {
  const { m, net } = setup();
  m.register(unit('first', { first: true, group: 'g', div: 8 }));
  m.register(unit('p4', { group: 'g', div: 4 }));
  m.register(unit('p1', { group: 'g', div: 1 }));
  m.register(unit('child', { parent: 'p4' }));
  m.pump(); await net.answerAll(); m.firstPictureDone();
  m.setNeeds(needs({ p4: 3, child: 3 })); m.pump(); await net.answerAll(); m.pump(); await net.answerAll();
  expect(m.state('child')).toBe('resident');
  m.setNeeds(needs({ p4: 3, child: 3, p1: 5 })); m.pump(); await net.answerAll();
  // claim: a parent is not evicted while a child is resident
  expect({ child: m.state('child'), parent: m.state('p4') }).toEqual({ child: 'resident', parent: 'resident' });
});

test('2 ladder: under a refusing budget the ladder starts more than one coarser step across pumps', async () => {
  const { m, net, log } = setup({ budget: { high: 1000, low: 900 } });
  m.register(unit('first', { first: true, group: 'g', div: 16 }));
  m.register(unit('s8', { group: 'g', div: 8, gpuBytes: 50 }));
  m.register(unit('s4', { group: 'g', div: 4, gpuBytes: 100 }));
  m.register(unit('s2', { group: 'g', div: 2, gpuBytes: 300 }));
  m.register(unit('s1', { group: 'g', div: 1, gpuBytes: 900 }));
  m.register(unit('o', { gpuBytes: 500 }));
  m.pump(); await net.answerAll(); m.firstPictureDone();
  m.setNeeds(needs({ o: 10 })); m.pump(); await net.answerAll();
  m.setNeeds(needs({ o: 10, s1: 11 })); m.pump();         // s1 refused (o kept by margin): ladder sends s2
  const first = net.open.map((r) => r.url);
  m.pump(); m.pump();                                      // e.g. the frame loop pumps again
  const after = net.open.map((r) => r.url);
  await net.answerAll();
  console.log('ladder first', first, 'after', after, 'log', log.join(','), 'stats', m.stats().late);
  expect(after).toEqual(first);                            // one step of a group at a time
});

test('3 cancel during an async load: the bytes the load allocated are not left in the ledger', async () => {
  let release!: () => void; const gate = () => new Promise<void>((r) => { release = r; });
  const { m, net, ledger } = setup({}, () => undefined, gate);
  m.register(unit('a', { gpuBytes: 100 }));
  m.firstPictureDone();
  m.setNeeds(needs({ a: 5 })); m.pump();
  net.open[0]!.ok(); await settle();                       // bytes arrived; load (decode/upload) in progress
  m.setNeeds(needs({})); m.pump();                         // the view moves away: load cancelled
  release(); await settle(); await settle();
  const st = m.stats();
  console.log('ledger after cancel', [...ledger], 'manager gpu', st.gpuBytes, 'budget', st.budgetBytes, 'state', m.state('a'));
  expect(ledger.get('a') ?? 0).toBe(m.stats().gpuBytes);   // ledger == manager account
});

test('3b cancel during load then wanted again: two loads overlap, the account stays equal', async () => {
  const gates: (() => void)[] = []; const gate = () => new Promise<void>((r) => { gates.push(r); });
  const { m, net, ledger } = setup({}, () => undefined, gate);
  m.register(unit('a', { gpuBytes: 100 }));
  m.firstPictureDone();
  m.setNeeds(needs({ a: 5 })); m.pump(); net.open[0]!.ok(); await settle();
  m.setNeeds(needs({})); m.pump();
  m.setNeeds(needs({ a: 5 })); m.pump(); await net.answerAll(); await settle();
  for (const g of gates) g(); await settle(); await settle();
  expect(m.state('a')).toBe('resident');
  expect(ledger.get('a') ?? 0).toBe(m.stats().gpuBytes);
});

test('4 strict order: one unit that never fits while the view stands blocks every unit behind it for good', async () => {
  const { m, net, clock } = setup({ budget: { high: 1000, low: 900 } });
  m.register(unit('y', { gpuBytes: 900 }));
  m.register(unit('x', { gpuBytes: 500 }));
  for (let i = 0; i < 5; i++) m.register(unit('z' + i, { gpuBytes: 10 }));
  m.firstPictureDone();
  m.setNeeds(needs({ y: 9 })); m.pump(); await net.answerAll();
  m.setNeeds(needs({ y: 9, x: 10, z0: 5, z1: 5, z2: 5, z3: 5, z4: 5 })); m.pump(); await net.answerAll();
  await clock.advance(60000); m.pump(); await net.answerAll();
  const z = [0, 1, 2, 3, 4].map((i) => m.state('z' + i));
  console.log('after 60 s: x', m.state('x'), 'z', z, 'deferred', m.stats().deferred, 'free bytes', 1000 - m.stats().budgetBytes);
  expect(z.filter((s) => s === 'resident').length).toBe(5); // 100 B free and 50 B wanted: report if starved
});

test('5 moving camera: units entering at the score of units just left wait the full hold (2 s) under a full budget', async () => {
  const { m, net, clock } = setup({ budget: { high: 1000, low: 900 } });
  const N = 40; for (let i = 0; i < N; i++) m.register(unit('c' + i, { gpuBytes: 100 }));
  m.firstPictureDone();
  // a window of 10 units moves by 1 unit every 250 ms (each unit in view 2.5 s)
  const inView = (k: number) => { const o: Record<string, number> = {}; for (let i = k; i < k + 10; i++) o['c' + (i % N)] = 5; return o; };
  let shownLate = 0, poses = 0;
  for (let k = 0; k < 30; k++) {
    m.setNeeds(needs(inView(k))); m.pump(); await net.answerAll();
    await clock.advance(250); await net.answerAll();
    const missing = Object.keys(inView(k)).filter((id) => m.state(id) !== 'resident').length;
    shownLate += missing; poses++;
  }
  console.log('moving camera: mean units in view not resident per pose', (shownLate / poses).toFixed(2), 'evictions', m.stats().evictions);
  expect(shownLate / poses).toBeLessThan(1);
});

test('6 repeated OOM: the budget only falls; with nothing held it falls to 0 and nothing is ever fetched again', async () => {
  const { m, net, clock } = setup({ budget: { high: 1000, low: 900 } });
  m.register(unit('a', { gpuBytes: 100 }));
  m.register(unit('b', { gpuBytes: 100 }));
  m.firstPictureDone();
  m.setNeeds(needs({ a: 5 })); m.pump(); await net.answerAll();
  m.setNeeds(needs({})); m.refused(); m.refused();
  console.log('high after 2 refusals with a unit no view wants', m.high);
  await clock.advance(600000);
  m.setNeeds(needs({ b: 5 })); m.pump(); await net.answerAll();
  console.log('b after 10 min', m.state('b'), 'tooLarge', m.stats().tooLarge);
  expect(m.state('b')).toBe('resident');
});

test('7 random path with ladders, parents, real bytes != expected: invariants at every step', async () => {
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const real = new Map<string, number>();
  const H = 2000;
  const { m, net, ledger, clock } = setup({ budget: { high: H, low: 1800 } }, (id) => real.get(id));
  const ids: string[] = [];
  for (let gI = 0; gI < 6; gI++) {
    m.register(unit(`g${gI}f`, { first: true, group: 'g' + gI, div: 16, gpuBytes: 10 }));
    for (const d of [8, 4, 2, 1]) { const id = `g${gI}d${d}`; m.register(unit(id, { group: 'g' + gI, div: d, gpuBytes: 1600 / d / d * 4 })); ids.push(id); real.set(id, Math.round(1600 / d / d * 4 * (0.8 + rnd() * 0.5))); }
  }
  for (let i = 0; i < 10; i++) { const p = `p${i}`; m.register(unit(p, { gpuBytes: 80 })); ids.push(p); for (let c = 0; c < 3; c++) { const cid = `p${i}c${c}`; m.register(unit(cid, { parent: p, gpuBytes: 60 })); ids.push(cid); m.register(unit(cid + 'x', { parent: cid, gpuBytes: 40 })); ids.push(cid + 'x'); } }
  m.pump(); await net.answerAll(); m.firstPictureDone();
  const bad: string[] = [];
  const firstBytes = 60;
  for (let step = 0; step < 300; step++) {
    const o: Record<string, number> = {};
    for (const id of ids) if (rnd() < 0.15) o[id] = 1 + Math.floor(rnd() * 20);
    m.setNeeds(needs(o)); m.pump();
    // answer some of the open requests, fail a few
    for (const r of [...net.open]) { const x = rnd(); if (x < 0.6) r.ok(); else if (x < 0.65) r.fail(500); }
    await settle(); await settle();
    if (rnd() < 0.03) m.refused();
    await clock.advance(Math.floor(rnd() * 700));
    const st = m.stats();
    let led = 0; for (const [, b] of ledger) led += b;
    if (led !== st.gpuBytes) bad.push(`${step}: ledger ${led} != manager ${st.gpuBytes}`);
    if (st.budgetBytes > m.high) bad.push(`${step}: budget ${st.budgetBytes} > high ${m.high}`);
    if (led - firstBytes > m.high) bad.push(`${step}: ledger streamed ${led - firstBytes} > high ${m.high}`);
    for (const id of ids) if (id.includes('c') && m.state(id) === 'resident') { const p = id.endsWith('x') ? id.slice(0, -1) : id.split('c')[0]!; if (m.state(p) !== 'resident') bad.push(`${step}: ${id} resident, parent ${p} ${m.state(p)}`); }
    if (st.leaks) bad.push(`${step}: leaks ${st.leaks}`);
  }
  console.log('random path: high', m.high, 'stats', JSON.stringify({ ...m.stats(), failed: m.stats().failed.length }), 'violations', bad.length, bad.slice(0, 8));
  expect(bad).toEqual([]);
});
