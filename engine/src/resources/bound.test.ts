// Stage B2, step 2: the budget is a hard bound. The fourth verifier's worst case for B1's grace
// (out/ver_engine4/v4.test.ts, "rule D: shedAfter 1000 with an external that rises for 900 ms and falls for
// 100 ms"): B1 let the ledger reach 3.0x the ceiling there. The invariant now, at every sample: the ledger holds
// at most max(ceiling, the other bytes) plus one upload in flight (the streamed units add nothing above the
// ceiling but the unit whose load works; the other bytes alone may exceed it: they are not the manager's).
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock } from './testing.ts';
import { FetchError, type Fetcher, type UnitSpec } from './types.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}`, n: 1 }], gpuBytes: 100, ...o });
const slowNet = (clock: FakeClock, lat: number): { fetch: Fetcher } => ({
  fetch: (url, o) => new Promise((res, rej) => { const t = clock.later(lat, () => res(new Uint8Array(10))); o.signal.addEventListener('abort', () => { clock.cancel(t); rej(new FetchError('aborted', url, 0)); }); }),
});

for (const ext0 of [4000, 1500]) test(`bound: other bytes ${ext0} B for 900 of every 1000 ms, ceiling 2000 B (v4 case; shedAfter 1000 has no effect)`, async () => {
  const clock = new FakeClock(), net = slowNet(clock, 20);
  const HIGH = 2000, UNIT = 100; let real = 0, ext = 0, worstExcess = -Infinity, worst = 0, samples = 0;
  const own = new Map<string, number>();
  const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, budget: { high: HIGH, low: HIGH * 0.9 }, ledgerTotal: () => real + ext, shedAfter: 1000,
    load: (u) => { real += u.gpuBytes; own.set(u.id, u.gpuBytes); }, unload: (u) => { real -= own.get(u.id) ?? 0; own.delete(u.id); }, bytesOf: (u) => own.get(u.id) ?? 0 });
  for (let i = 0; i < 40; i++) m.register(unit('a' + i, { gpuBytes: UNIT }));
  m.firstPictureDone();
  m.setNeeds(new Map([...Array(40).keys()].map((i) => ['a' + i, 100 - i]))); m.pump();
  for (let t = 0; t < 30000; t += 50) {
    ext = (t % 1000) < 900 ? ext0 : 0; m.pump();
    // a sample after the pump and after time passes (loads land in between)
    for (const _ of [0, 1]) { samples++; worst = Math.max(worst, real + ext); worstExcess = Math.max(worstExcess, real + ext - Math.max(HIGH, ext)); if (_ === 0) await clock.advance(50); }
  }
  console.log(`bound, other bytes ${ext0} B 90 % of the time: worst ledger ${worst} B (${(worst / HIGH).toFixed(2)}x the ${HIGH} B ceiling; B1 6000 B = 3.0x for 4000), worst excess over max(ceiling, other bytes) ${worstExcess} B over ${samples} samples (one upload: ${UNIT} B); streamed resident at end ${real} B`);
  expect(worstExcess).toBeLessThanOrEqual(UNIT);
});
