// Randomized invariant test (stage A3, H): 2,500 steps of a random view over parent chains three deep,
// residency ladders, units whose real bytes differ from the expected, loads that work in several awaited
// parts (so a cancel can come at any point of the async path), loads that fail half way, out-of-memory
// refusals in loads and from outside, and an external part of the ledger (targets) that changes. After
// every pump and after every settle the invariants hold:
// - the manager's resident bytes == the ledger bytes of the owners it calls resident; an owner it does
//   not call resident or loading holds 0 bytes (no leaked handle)
// - the streamed bytes the budget counts (less runs cancelled while their load works) are never above the budget in force after a pump
// - no orphan: a resident or loading unit's parent is resident
// - one owner never holds two runs' handles; a resident unit holds exactly one landed handle
// - at most one step of a group in flight
// At the end, with no view, every streamed handle is unloaded and the ledger holds only the first units
// and the external part.
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { UnitSpec } from './types.ts';
import { Allocator, OutOfMemory } from '../gpu/allocator.ts';

test('random path, 2,500 steps: invariants at every step', async () => {
  let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const clock = new FakeClock(), net = new FakeNet(), alloc = new Allocator();
  const CEIL = 6000;
  const ext = { h: { ext: 1 }, bytes: 0 };
  const setExternal = (b: number) => { alloc.free(ext.h); ext.bytes = b; if (b) alloc.add(ext.h, b, 'targets', 'frame', 'targets', () => {}); };
  setExternal(500);
  // the loader: a handle per run, allocated in parts with awaits between; one owner, one live handle
  interface Handle { owner: string; parts: object[]; landed: boolean }
  const live = new Map<string, Handle[]>();
  const real = new Map<string, number>();
  const bad: string[] = [];
  let failNext = 0, oomNext = 0, loads = 0, drainedHandles = 0;
  const specs: UnitSpec[] = [], groups: string[] = [];
  const m = new ResourceManager<Handle>({
    fetch: net.fetch, clock, par: 6, budget: { high: CEIL, low: CEIL * 0.85 }, ledgerTotal: () => alloc.ledger.total,
    load: async (u, _bytes, run) => {
      loads++;
      const hs = live.get(u.id) ?? [];
      if (hs.length) bad.push(`load ${u.id} run ${run}: the owner already holds ${hs.length} handle(s)`);
      const h: Handle = { owner: u.id, parts: [], landed: false }; hs.push(h); live.set(u.id, hs);
      const total = real.get(u.id) ?? u.gpuBytes, parts = 1 + Math.floor(rnd() * 3);
      const freeAll = () => { for (const p of h.parts) alloc.free(p); h.parts = []; live.set(u.id, (live.get(u.id) ?? []).filter((x) => x !== h)); };
      for (let i = 0; i < parts; i++) {
        const p = { part: i }; alloc.add(p, Math.round(total / parts), 'images', u.id, 'part', () => {}); h.parts.push(p);
        await settle();                                         // the async path: a cancel may come here
        if (failNext > 0 && rnd() < 0.5) { failNext--; freeAll(); throw new Error('decode failed'); }
        if (oomNext > 0 && rnd() < 0.5) { oomNext--; freeAll(); throw new OutOfMemory('device refused'); }
      }
      return h;
    },
    landed: (u, h) => { if (h.owner !== u.id) bad.push(`landed ${u.id} with ${h.owner}'s handle`); h.landed = true; },
    unload: (u, h) => {
      if (!h) { bad.push(`unload ${u.id} without a handle`); return; }
      if (!h.landed) drainedHandles++;
      for (const p of h.parts) alloc.free(p); h.parts = [];
      live.set(u.id, (live.get(u.id) ?? []).filter((x) => x !== h));
    },
    bytesOf: (u) => alloc.bytesOf(u.id),
  });
  const add = (s: UnitSpec) => { specs.push(s); m.register(s); if (!s.first) real.set(s.id, Math.max(1, Math.round(s.gpuBytes * (0.6 + rnd() * 0.9)))); };
  // 8 ladders: a first step (div 16) and four streamed steps; the div-4 step of each is the parent of a chain
  for (let g = 0; g < 8; g++) {
    groups.push('G' + g);
    add({ id: `G${g}f`, kind: 'image-step', files: [{ url: `G${g}f`, n: 1 }], gpuBytes: 10, first: true, group: 'G' + g, div: 16 });
    for (const d of [8, 4, 2, 1]) add({ id: `G${g}d${d}`, kind: 'image-step', files: [{ url: `G${g}d${d}`, n: 1 }], gpuBytes: Math.round(1200 / (d * d)) + 20, group: 'G' + g, div: d });
    add({ id: `G${g}c`, kind: 'lod', files: [{ url: `G${g}c`, n: 1 }], gpuBytes: 60, parent: `G${g}d4` });
  }
  // 15 chains three deep: root -> 2 children -> 2 grandchildren each; some share a file
  for (let r = 0; r < 15; r++) {
    add({ id: `R${r}`, kind: 'lod', files: [{ url: `R${r}`, n: 1 }], gpuBytes: 150 });
    for (let c = 0; c < 2; c++) {
      add({ id: `R${r}c${c}`, kind: 'lod', files: [{ url: `R${r}c${c}`, n: 1 }], gpuBytes: 90, parent: `R${r}` });
      for (let x = 0; x < 2; x++) add({ id: `R${r}c${c}x${x}`, kind: 'lod', files: [{ url: `R${r}c${c}x${x}`, n: 1 }, ...(x ? [{ url: `S${r % 4}`, n: 1 }] : [])], gpuBytes: 50, parent: `R${r}c${c}` });
    }
  }
  // plain units of every size, one larger than the whole ceiling
  for (let i = 0; i < 20; i++) add({ id: `P${i}`, kind: 'lod', files: [{ url: `P${i}`, n: 1 }], gpuBytes: 40 + Math.floor(rnd() * 400) });
  add({ id: 'HUGE', kind: 'lod', files: [{ url: 'HUGE', n: 1 }], gpuBytes: CEIL * 2 });
  const streamed = specs.filter((s) => !s.first);
  const firstIds = new Set(specs.filter((s) => s.first).map((s) => s.id));
  m.pump(); await net.answerAll(); m.firstPictureDone();

  let checks = 0;
  const check = (at: string, afterPump: boolean) => {
    checks++;
    const st = m.stats();
    let residentLedger = 0;
    for (const s of specs) {
      const state = m.state(s.id), b = alloc.bytesOf(s.id), hs = live.get(s.id) ?? [];
      if (state === 'resident') { residentLedger += b; if (hs.length !== 1 || !hs[0]!.landed) bad.push(`${at}: ${s.id} resident with ${hs.length} handle(s)`); }
      else if (state !== 'loading' && (b !== 0 || hs.length)) bad.push(`${at}: ${s.id} ${state} holds ${b} B, ${hs.length} handle(s)`);
      if (hs.length > 1) bad.push(`${at}: ${s.id} holds ${hs.length} handles`);
      if ((state === 'resident' || state === 'loading') && s.parent && m.state(s.parent) !== 'resident') bad.push(`${at}: orphan ${s.id} (${state}), parent ${s.parent} ${m.state(s.parent)}`);
    }
    if (residentLedger !== st.gpuBytes) bad.push(`${at}: ledger of resident owners ${residentLedger} != manager ${st.gpuBytes}`);
    // after a pump: the bytes the budget counts, less runs cancelled while their load works (they end and are unloaded), are within the budget
    if (afterPump && st.budgetBytes - st.drainingBytes > m.high) bad.push(`${at}: budget ${st.budgetBytes} (draining ${st.drainingBytes}) > high ${m.high}`);
    for (const g of groups) if (m.inFlightSteps(g) > 1) bad.push(`${at}: ${g} has ${m.inFlightSteps(g)} steps in flight`);
    if (st.leaks) bad.push(`${at}: leaks ${st.leaks}`);
  };

  const STEPS = 2500;
  for (let step = 0; step < STEPS; step++) {
    // a view: mostly the last one with some changes (a moving camera), sometimes a jump
    const o = new Map<string, number>();
    const jump = rnd() < 0.05;
    for (const s of streamed) if (rnd() < (jump ? 0.3 : 0.12)) o.set(s.id, 1 + Math.floor(rnd() * 20));
    m.setNeeds(o); m.pump(); check(`${step} pump`, true);
    // the network: answer some, fail a few, leave the rest open; loads fail or meet OOM now and then
    if (rnd() < 0.05) failNext++;
    if (rnd() < 0.03) oomNext++;
    for (const r of [...net.open]) { const x = rnd(); if (x < 0.55) r.ok(); else if (x < 0.6) r.fail(rnd() < 0.5 ? 500 : 0); }
    // a cancel at a random point of the async path: settle a random number of microtask rounds, then change the view
    const k = Math.floor(rnd() * 4);
    for (let i = 0; i < k; i++) await Promise.resolve();
    if (rnd() < 0.3) { const o2 = new Map(o); for (const id of [...o2.keys()]) if (rnd() < 0.5) o2.delete(id); m.setNeeds(o2); m.pump(); check(`${step} cancel`, true); }
    await settle();
    check(`${step} settle`, false);
    if (rnd() < 0.02) { m.refused(); check(`${step} refused`, false); }
    if (rnd() < 0.03) { setExternal(Math.floor(rnd() * 2000)); m.pump(); check(`${step} external`, true); }
    await clock.advance(Math.floor(rnd() * 600));
    check(`${step} time`, false);
    if (bad.length > 20) break;
  }
  // the end: no view; everything lands or is cancelled; trim all
  m.setNeeds(new Map()); m.pump(); await net.answerAll(); for (let i = 0; i < 10; i++) await settle();
  m.trim(0); await clock.advance(5000); await net.answerAll(); for (let i = 0; i < 10; i++) await settle(); m.trim(0);
  check('end', false);
  const st = m.stats();
  let firstLedger = 0; for (const id of firstIds) firstLedger += alloc.bytesOf(id);
  const streamedHandles = [...live.entries()].filter(([id, hs]) => !firstIds.has(id) && hs.length);
  console.log(`invariants: ${STEPS} steps, ${checks} checks, ${loads} loads, evictions ${st.evictions}, cancelled ${st.cancelled} (drained after load ${st.drained}, handles unloaded unlanded ${drainedHandles}), aborted ${st.aborted}, refusals ${st.refusals}, late ${st.late}, failed now ${st.failed.length}, tooLarge ${st.tooLarge}, high ${m.high}; violations ${bad.length}`, bad.slice(0, 10));
  expect(bad).toEqual([]);
  expect(streamedHandles).toEqual([]);
  expect(alloc.ledger.total).toBe(firstLedger + ext.bytes);
  expect(st.drained).toBeGreaterThan(0);          // the test did reach a cancel inside a load
  expect(st.refusals).toBeGreaterThan(0);
  expect(st.evictions).toBeGreaterThan(0);
}, 120000);
