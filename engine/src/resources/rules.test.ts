// Rules D, E, F and the loader-side free (stage B1 items b-e), after the verifier's cases
// (out/ver_engine3/adv3.test.ts): each prints its figures and asserts the bound the manager states.
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, settle } from './testing.ts';
import { FetchError, type Fetcher, type ManagerOptions, type UnitSpec } from './types.ts';
import { Allocator } from '../gpu/allocator.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}`, n: 1 }], gpuBytes: 100, ...o });
/** a network answering each request `lat` ms of the fake clock after it was asked */
const slowNet = (clock: FakeClock, lat: number): { fetch: Fetcher; log: string[] } => {
  const log: string[] = [];
  const fetch: Fetcher = (url, o) => new Promise((res, rej) => {
    log.push(url);
    const t = clock.later(lat, () => res(new Uint8Array(10)));
    o.signal.addEventListener('abort', () => { clock.cancel(t); rej(new FetchError('aborted', url, 0)); });
  });
  return { fetch, log };
};
const delay = (clock: FakeClock, ms: number) => new Promise<void>((r) => clock.later(ms, r));

// ---- rule E: a fitting unit behind 10^4 units the budget refuses
test('rule E: a wanted unit that fits the free bytes starts after patience, behind 10,000 blocked units', async () => {
  const clock = new FakeClock(), net = slowNet(clock, 5);
  const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, budget: { high: 1000, low: 1000 }, load: () => {}, unload: () => {} });
  m.register(unit('R', { gpuBytes: 900 }));
  const B = 10000;
  for (let i = 0; i < B; i++) m.register(unit('big' + i, { gpuBytes: 300 }));
  m.register(unit('X', { gpuBytes: 50 }));
  m.firstPictureDone();
  m.setNeeds(new Map([['R', 100]])); m.pump(); await clock.advance(100);
  const n = new Map<string, number>([['R', 100], ['X', 1]]); for (let i = 0; i < B; i++) n.set('big' + i, 50);
  const owedAt = clock.t;
  let t = performance.now(); m.setNeeds(n); m.pump(); const first = performance.now() - t;
  expect(m.state('X')).toBe('absent');
  let startedAt = -1;
  for (let k = 0; k < 200 && startedAt < 0; k++) { await clock.advance(50); if (m.state('X') !== 'absent') startedAt = clock.t; }
  t = performance.now(); m.applyNeeds([], []); m.pump(); const standing = performance.now() - t;
  await clock.advance(100);
  console.log(`rule E: X (50 B, score 1) behind ${B} blocked units (300 B, score 50): started ${startedAt - owedAt} ms after it was owed (patience 8000), now ${m.state('X')}; deferred ${m.stats().deferred}; first pump ${first.toFixed(1)} ms, standing pump ${standing.toFixed(3)} ms`);
  expect(m.state('X')).toBe('resident');
  expect(startedAt - owedAt).toBeLessThanOrEqual(8000 + 100);   // patience + the timer's slack + one step of this loop
  expect(m.state('big0')).toBe('absent');                         // the blocked ones still wait (strict order otherwise)
}, 60000);

test('rule E: patient units start the smallest first, as far as the free bytes go', async () => {
  const clock = new FakeClock(), net = slowNet(clock, 5);
  const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, budget: { high: 1000, low: 1000 }, load: () => {}, unload: () => {} });
  m.register(unit('R', { gpuBytes: 850 }));
  m.register(unit('H', { gpuBytes: 500 }));
  for (const [id, b] of [['s60', 60], ['s40', 40], ['s100', 100], ['s30', 30]] as const) m.register(unit(id, { gpuBytes: b }));
  m.firstPictureDone();
  m.setNeeds(new Map([['R', 100]])); m.pump(); await clock.advance(100);
  m.setNeeds(new Map([['R', 100], ['H', 90], ['s60', 5], ['s40', 4], ['s100', 3], ['s30', 2]])); m.pump();
  await clock.advance(9000);
  const st = ['s30', 's40', 's60', 's100'].map((id) => `${id}:${m.state(id)}`);
  console.log('rule E smallest first, 150 B free:', st.join(' '));
  expect(m.state('s30')).toBe('resident'); expect(m.state('s40')).toBe('resident'); expect(m.state('s60')).toBe('resident');
  expect(m.state('s100')).toBe('absent'); expect(m.state('H')).toBe('absent');
});

// ---- the loader-side free: a loader that throws after allocating
test('a loader that throws after allocating leaves 0 bytes: the manager frees the run (freeRun) and counts it', async () => {
  const clock = new FakeClock(), net = slowNet(clock, 10), alloc = new Allocator();
  let throwNext = true;
  const m = new ResourceManager<object>({
    fetch: net.fetch, clock, par: 6, budget: { high: 1000, low: 900 }, ledgerTotal: () => alloc.ledger.total,
    load: async (u, _b, run) => {
      const a = alloc.withRun(run);
      const h = a.add({ part: 1 }, 60, 'images', u.id, 'part 1', () => {});
      await delay(clock, 20);
      a.add({ part: 2 }, 40, 'images', u.id, 'part 2', () => {});
      if (throwNext) { throwNext = false; throw new Error('decode failed after allocating'); }   // breaks the old contract: frees nothing
      return h;
    },
    unload: (u) => { alloc.freeOwner(u.id); },
    freeRun: (_u, run) => alloc.freeRun(run),
    bytesOf: (u) => alloc.bytesOf(u.id),
  });
  m.register(unit('x'));
  m.firstPictureDone();
  m.applyNeeds([m.idOf('x')], [5]); m.pump();
  await clock.advance(100);
  const st = m.stats();
  console.log(`throwing loader: state ${m.state('x')}, ledger ${alloc.ledger.total} B, reclaimed ${st.reclaimed} runs (${st.reclaimedBytes} B), leaks ${st.leaks}, external ${st.externalBytes}`);
  expect(alloc.ledger.total).toBe(0); expect(st.leaks).toBe(0); expect(st.reclaimed).toBe(1); expect(st.reclaimedBytes).toBe(100);
  expect(m.state('x')).toBe('waiting');
  await clock.advance(3000);
  expect(m.state('x')).toBe('resident'); expect(alloc.ledger.total).toBe(100);
  m.applyNeeds([m.idOf('x')], [0]); m.trim(0);
  expect(alloc.ledger.total).toBe(0); expect(m.stats().reclaimed).toBe(1);   // a clean unload has nothing left to reclaim
});

// ---- rule D: a short dip of the budget, and the doomed run
interface Swing { thrown: number; loads: number; drained: number; evictions: number; worstLedger: number; overMs: number; violations: number }
async function swing(o: Partial<ManagerOptions<{ b: number }>>): Promise<Swing> {
  const clock = new FakeClock(), net = slowNet(clock, 20);
  const HIGH = 2000; let realBytes = 0, ext = 0, loads = 0, worstLedger = 0, overMs = 0, violations = 0;
  const own = new Map<string, number>();
  const m = new ResourceManager<{ b: number }>({
    fetch: net.fetch, clock, par: 6, par0: 6, budget: { high: HIGH, low: HIGH * 0.8 }, ledgerTotal: () => realBytes + ext,
    load: async (u) => { loads++; realBytes += u.gpuBytes; own.set(u.id, u.gpuBytes); await delay(clock, 200); return { b: u.gpuBytes }; },
    unload: (u, h) => { realBytes -= h.b; own.delete(u.id); },
    bytesOf: (u) => own.get(u.id) ?? 0,
    ...o,
  });
  const N = 2000; for (let i = 0; i < N; i++) m.register(unit('w' + i));
  m.firstPictureDone();
  // the bound of rule D: after a pump, budgetBytes - drainingBytes <= the budget in force
  const look = () => { const st = m.stats(); if (st.budgetBytes - st.drainingBytes > m.high) violations++; };
  let at = 0; const W = 12;
  for (let step = 0; step < 600; step++) {
    const ids: number[] = [], sc: number[] = [];
    if (step > 0) for (let k = 0; k < 2; k++) { ids.push(at + k); sc.push(0); }
    at += 2; for (let k = 0; k < W; k++) { ids.push(at + k); sc.push(100 - k); }
    m.applyNeeds(ids, sc); m.pump(); look();
    if (step % 7 === 0) { ext = step % 14 === 0 ? 1200 : 0; m.pump(); look(); }   // the budget swings every 350 ms
    await clock.advance(50);
    worstLedger = Math.max(worstLedger, realBytes + ext); if (realBytes + ext > HIGH) overMs += 50;
  }
  const st = m.stats();
  return { thrown: st.drained / loads, loads, drained: st.drained, evictions: st.evictions, worstLedger, overMs, violations };
}

// B2 changed this case. B1 asserted that the grace (`shedAfter: 1000`) cut thrown-away uploads 43.6 % -> 0.8 %;
// that saving came from letting the ledger pass the ceiling (3,200 B against 2,000 B for 15 of 30 s), which the
// budget as a hard bound forbids (stage B2, step 2). The grace is gone (`shedAfter` has no effect): both runs
// must now keep the ledger within the ceiling at every sample, and they behave the same.
test('rule D: a 350 ms swing of the budget: the ledger stays within the ceiling, shedAfter has no effect (B2)', async () => {
  const a = await swing({}), b = await swing({ shedAfter: 1000 });
  const f = (s: Swing) => `thrown away ${(100 * s.thrown).toFixed(1)} % of ${s.loads} uploads (drained ${s.drained}), evictions ${s.evictions}, worst ledger total ${s.worstLedger} B of the 2000 B ceiling, time above the ceiling ${s.overMs} of 30000 ms`;
  console.log(`rule D swing, shedAfter 0   : ${f(a)}`);
  console.log(`rule D swing, shedAfter 1000: ${f(b)}`);
  expect(a.violations).toBe(0); expect(b.violations).toBe(0);
  expect(a.worstLedger).toBeLessThanOrEqual(2000); expect(b.worstLedger).toBeLessThanOrEqual(2000);
  expect(a.overMs).toBe(0); expect(b.overMs).toBe(0);
  expect(b.thrown).toBe(a.thrown);
}, 60000);

// B2: was "a budget that stays low is shed after the grace" (B1 kept 800 B resident beside 500 B of other bytes
// under a 1000 B ceiling for 1 s). The bound forbids that: the fall of the budget is shed at once.
test('rule D: a budget that falls is shed at once (B2: no grace)', async () => {
  const clock = new FakeClock(), net = slowNet(clock, 10);
  let ext = 0, held = 0;
  const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, budget: { high: 1000, low: 900 }, ledgerTotal: () => ext + held, shedAfter: 1000, load: (u) => { held += u.gpuBytes; }, unload: (u) => { held -= u.gpuBytes; } });
  for (let i = 0; i < 8; i++) m.register(unit('a' + i));
  m.firstPictureDone();
  m.setNeeds(new Map([...Array(8).keys()].map((i) => ['a' + i, 10 - i]))); m.pump(); await clock.advance(100);
  expect(m.stats().gpuBytes).toBe(800);
  ext = 500; m.pump();
  expect(m.stats().externalGraceBytes).toBe(0);      // nothing waits: the 500 B count at once
  expect(m.stats().gpuBytes + ext).toBeLessThanOrEqual(1000);
  await clock.advance(1100);
  const st = m.stats();
  console.log(`budget low at once (shedAfter 1000 has no effect): resident ${st.gpuBytes} B, high ${m.high}, evictions ${st.evictions}`);
  expect(st.budgetBytes).toBeLessThanOrEqual(m.high); expect(m.state('a0')).toBe('resident'); expect(m.state('a7')).toBe('evicted');
});

test('rule D: a run doomed by a shed is not revived by a score change while it does not fit', async () => {
  const clock = new FakeClock(); let ext = 0;
  const gates: (() => void)[] = [];
  const fetch: Fetcher = () => Promise.resolve(new Uint8Array(1));
  const own = new Map<string, number>();
  const m = new ResourceManager<void>({
    fetch, clock, par: 6, budget: { high: 1000, low: 900 }, ledgerTotal: () => ext + [...own.values()].reduce((a, b) => a + b, 0),
    load: (u) => new Promise<void>((r) => gates.push(() => { own.set(u.id, u.gpuBytes); r(); })),
    unload: (u) => { own.delete(u.id); }, bytesOf: (u) => own.get(u.id) ?? 0,
  });
  m.register(unit('a', { gpuBytes: 600 }));
  m.firstPictureDone();
  const A = m.idOf('a');
  m.applyNeeds([A], [5]); m.pump(); await settle();            // files here, its load works
  ext = 800; m.pump();                                            // the budget falls to 200: the run is doomed
  let st = m.stats();
  expect(st.drainingBytes).toBe(600);
  m.applyNeeds([A], [9]); m.pump();                               // a score change: the old code revived it here
  st = m.stats();
  console.log(`after the score change: budget ${st.budgetBytes}, draining ${st.drainingBytes}, high ${m.high}`);
  expect(st.budgetBytes - st.drainingBytes).toBeLessThanOrEqual(m.high);
  for (const g of gates) g(); await settle();
  expect(m.state('a')).toBe('absent'); expect(m.stats().drained).toBe(1);
  // the budget comes back: wanted, it loads again; and a doomed run that fits is revived (the same run goes on)
  ext = 0; m.pump(); await settle(); for (const g of gates.splice(0)) g(); await settle();
  expect(m.state('a')).toBe('resident');
});

// ---- rule F: two views alternating faster than the hold (the verifier's case), before (holdLatencies
// Infinity: the return window is the whole hold, as before B1) and after (the default)
for (const P of [1000, 3000]) test(`rule F: two views alternating, period ${P} ms: wanted unit-time not resident, before and after`, async () => {
  const run = async (holdLatencies: number | undefined) => {
    const clock = new FakeClock(), net = slowNet(clock, 100);
    const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, budget: { high: 1500, low: 1500 }, load: () => delay(clock, 50), unload: () => {}, ...(holdLatencies !== undefined ? { holdLatencies } : {}) });
    for (let i = 0; i < 20; i++) m.register(unit('v' + i));
    m.firstPictureDone();
    const view = (b: boolean) => { const ids: number[] = [], sc: number[] = []; for (let i = 0; i < 20; i++) { ids.push(i); sc.push((i < 10) === b ? 10 : 0); } return { ids, sc }; };
    let cur = true, notRes = 0, samples = 0;
    for (let t = 0; t < 60000; t += 50) {
      if (t % (P / 2) === 0) { const v = view(cur); m.applyNeeds(v.ids, v.sc); m.pump(); cur = !cur; }
      await clock.advance(50);
      const shown = !cur; for (let i = 0; i < 20; i++) if ((i < 10) === shown) { samples++; if (m.state('v' + i) !== 'resident') notRes++; }
    }
    const st = m.stats();
    return { miss: notRes / samples, requests: st.requests, refetches: st.refetches, hold: m.holdMs, loadMs: st.loadMs ?? -1 };
  };
  const before = await run(Infinity), after = await run(undefined);
  const f = (x: Awaited<ReturnType<typeof run>>) => `wanted-not-resident ${(100 * x.miss).toFixed(1)} % of unit-time, requests ${x.requests} (20 units), refetches ${x.refetches}, hold now ${x.hold.toFixed(0)} ms, run time ${x.loadMs.toFixed(0)} ms`;
  console.log(`rule F period ${P} before: ${f(before)}`);
  console.log(`rule F period ${P} after : ${f(after)}`);
  if (P === 1000) { expect(after.miss).toBeLessThan(0.3); expect(after.refetches).toBeLessThanOrEqual(20); }   // keep: no steady thrash
  else expect(after.miss).toBeLessThan(0.1);                                                                    // swap: the view shown is there
}, 60000);
