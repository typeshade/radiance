// The manager's cost at 16k and 100k units. Requirement (stage A3, G): with the change-list API
// (`applyNeeds`), a standing view costs <= 1 ms per update and a view that changes 2 % of its units
// <= 3 ms per update (applyNeeds + pump) at 100k units; the first ranking is stated. The full-map
// wrapper (`setNeeds`, which diffs) is timed too. Modes after the verifier (out/ver_engine2/scale2.test.ts):
// groups of 4 steps; a budget that refuses (the head blocked each pump); children waiting on parents.
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';

const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;

// par 6 is the page's limit of files in flight; par 1e9 (the verifier's) starts or aborts a fetch for every changed unit at once
for (const par of [6, 1e9]) for (const N of [16000, 100000]) for (const mode of ['groups', 'budget-refuses', 'children-wait'] as const) test(`cost with ${N} units, ${mode}, par ${par}`, () => {
  const clock = new FakeClock(), net = new FakeNet();
  const high = mode === 'budget-refuses' ? 50 : 1e12;
  const m = new ResourceManager({ fetch: net.fetch, clock, par, load: () => {}, unload: () => {}, budget: { high, low: high * 0.9 } });
  const ids: number[] = [];
  if (mode === 'children-wait') {
    for (let i = 0; i < N / 4; i++) m.register({ id: 'p' + i, kind: 'lod', files: [{ url: 'pf' + i, n: 1 }], gpuBytes: 1 });
    for (let i = 0; i < N - N / 4; i++) ids.push(m.register({ id: 'u' + i, kind: 'lod', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 1, parent: 'p' + (i % (N / 4)) }));
  } else for (let i = 0; i < N; i++) ids.push(m.register({ id: 'u' + i, kind: 'lod', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 1, group: 'g' + (i >> 2), div: 1 << (i & 3) }));
  m.firstPictureDone();
  // the view: every third unit, scores 1..7
  const vi: number[] = [], vs: number[] = [];
  for (let k = 0; k < ids.length; k += 3) { vi.push(ids[k]!); vs.push(1 + (k % 7)); }
  let t = performance.now(); m.applyNeeds(vi, vs); m.pump(); const first = performance.now() - t;
  // a standing view: no change
  const stand: number[] = [];
  for (let k = 0; k < 20; k++) { t = performance.now(); m.applyNeeds([], []); m.pump(); stand.push(performance.now() - t); }
  // a moving view: 2 % of the wanted units change each update (1 % leave, 1 % enter elsewhere)
  const moving: number[] = [];
  let wanted = new Set(vi);
  for (let k = 0; k < 10; k++) {
    const ci: number[] = [], cs: number[] = [];
    let c = 0;
    for (const ix of wanted) { if (c++ % 100 === k % 100) { ci.push(ix); cs.push(0); const pos = mode === "children-wait" ? ix - N / 4 : ix, n = ids[(pos + 1 + k) % ids.length]!; if (!wanted.has(n)) { ci.push(n); cs.push(5); } } }
    t = performance.now(); m.applyNeeds(ci, cs); m.pump(); moving.push(performance.now() - t);
    const w2 = new Set(wanted); for (let j = 0; j < ci.length; j++) { if (cs[j]! > 0) w2.add(ci[j]!); else w2.delete(ci[j]!); } wanted = w2;
  }
  // the full-map wrapper, standing and moving
  const full = new Map<string, number>(); for (const ix of wanted) full.set(mode === 'children-wait' ? 'u' + (ix - N / 4) : 'u' + ix, 5);
  m.setNeeds(full); m.pump();
  const wrapStand: number[] = [];
  for (let k = 0; k < 10; k++) { t = performance.now(); m.setNeeds(full); m.pump(); wrapStand.push(performance.now() - t); }
  const st = m.stats();
  console.log(`${mode} N=${N} par=${par}: first ranking ${first.toFixed(1)} ms; applyNeeds+pump standing ${median(stand).toFixed(3)} ms (max ${Math.max(...stand).toFixed(3)}), 2 % changed ${median(moving).toFixed(2)} ms (max ${Math.max(...moving).toFixed(2)}); setNeeds (full map, diffed)+pump standing ${median(wrapStand).toFixed(2)} ms; deferred ${st.deferred} inflight ${st.inFlight}`);
  if (N === 100000 && par === 6) { expect(median(stand)).toBeLessThanOrEqual(1); expect(median(moving)).toBeLessThanOrEqual(3); }
}, 60000);

// One admission that evicts, with R units that have really landed (instant network, the budget full):
// the victim sets give the least kept resident in O(log n) (B1 item a: was a full sort, 7.8-12 ms at 100k).
// Target <= 0.1 ms per admission at 100k residents (median of 20).
for (const R of [20000, 100000]) test(`one admission that evicts, ${R} landed residents`, async () => {
  const clock = new FakeClock(), net = new FakeNet(); net.auto = true;
  const N = R + 100;
  const m = new ResourceManager({ fetch: net.fetch, clock, par: 1e9, par0: 1e9, load: () => {}, unload: () => {}, budget: { high: R, low: R } });
  for (let i = 0; i < N; i++) m.register({ id: 'u' + i, kind: 'lod', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 1 });
  m.firstPictureDone();
  const ids: number[] = [], sc: number[] = []; for (let i = 0; i < R; i++) { ids.push(i); sc.push(1 + (i % 50)); }
  m.applyNeeds(ids, sc); m.pump(); for (let k = 0; k < 50; k++) await settle();
  expect(m.stats().gpuBytes).toBe(R);
  // half of them leave the view (residents no view wants, some still held)
  const gone: number[] = [], z: number[] = []; for (let i = 0; i < R; i += 2) { gone.push(i); z.push(0); }
  m.applyNeeds(gone, z); m.pump(); await clock.advance(5000);
  const ts: number[] = [];
  for (let k = 0; k < 20; k++) { const t = performance.now(); m.applyNeeds([R + k], [1000]); m.pump(); ts.push(performance.now() - t); await settle(); }
  const st = m.stats();
  console.log(`${R} landed residents: one admission that evicts: median ${median(ts).toFixed(3)} ms, max ${Math.max(...ts).toFixed(3)} ms; evictions ${st.evictions}, resident ${st.gpuBytes}`);
  expect(st.evictions).toBe(20);
  if (R === 100000) expect(median(ts)).toBeLessThanOrEqual(0.1);
}, 120000);

// The manager's own heap per unit (B1 item g; the verifier's method, out/ver_engine3/scale3.test.ts: Bun's
// heap after a full GC, before and after registering 100k units; the specs and their strings included).
test('the manager heap at 100k units', () => {
  // the project's own types of Bun and process (types/) name neither gc nor memoryUsage
  const rt = globalThis as unknown as { Bun: { gc(full: boolean): void }; process: { memoryUsage(): { heapUsed: number } } };
  const heap = () => { rt.Bun.gc(true); return rt.process.memoryUsage().heapUsed; };
  const h0 = heap();
  const m = new ResourceManager({ fetch: new FakeNet().fetch, clock: new FakeClock(), load: () => {}, unload: () => {} });
  for (let i = 0; i < 100000; i++) m.register({ id: 'u' + i, kind: 'lod', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 1, ...(i >= 25000 ? { parent: 'u' + (i % 25000) } : {}) });
  const h1 = heap();
  console.log(`manager heap at 100k units (specs included): ${((h1 - h0) / 1e6).toFixed(1)} MB, ${((h1 - h0) / 1e5).toFixed(0)} B/unit`);
  expect(m.idOf('u99999')).toBe(99999);
});
