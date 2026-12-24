// One account: the manager's budget reads the allocator's ledger (bytesOf), unload really frees, and an
// out-of-memory refusal of the device lowers the budget and trims. The device here is a fake allocator
// with a hard memory size; loads allocate real bytes that differ from the units' estimates.
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { UnitSpec } from './types.ts';
import { Allocator } from '../gpu/allocator.ts';

function fakeDevice(capacity: number) {
  const alloc = new Allocator();
  /** allocate like the engine's texture(): entered at once, refused afterwards when the device is full */
  const texture = (owner: string, bytes: number) => {
    const h = { owner };
    alloc.add(h, bytes, 'images', owner, 'tex', () => {});
    if (alloc.ledger.total > capacity) alloc.refuse(h, `out of memory (${owner})`);
  };
  return { alloc, texture };
}

const rnd = (() => { let s = 7; return () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32); })();

test('the budget is the ledger: never above the high mark at any step of a random path; unload frees every byte', async () => {
  const dev = fakeDevice(Infinity), high = 2000, clock = new FakeClock(), net = new FakeNet(); net.auto = true;
  const real = new Map<string, number>();
  const m = new ResourceManager({
    fetch: net.fetch, clock, budget: { high, low: 1600 },
    load: async (u) => { dev.texture(u.id, real.get(u.id)!); dev.alloc.takeRefusal(); },
    unload: (u) => { dev.alloc.freeOwner(u.id); },
    bytesOf: (u) => dev.alloc.bytesOf(u.id),
  });
  const specs: UnitSpec[] = [];
  for (let i = 0; i < 60; i++) {
    const s: UnitSpec = i % 3 === 0 ? { id: 'g' + i, kind: 'image-step', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 300, group: 'G' + (i % 12), div: 1 + (i % 4) }
      : { id: 'u' + i, kind: 'lod', files: [{ url: 'f' + i, n: 1 }], gpuBytes: 100 + (i % 5) * 50 };
    specs.push(s); m.register(s); real.set(s.id, Math.round(s.gpuBytes * (0.8 + 0.4 * rnd())));
  }
  m.firstPictureDone();
  let worst = 0;
  for (let step = 0; step < 200; step++) {
    const want = new Map<string, number>();
    for (const s of specs) if (rnd() < 0.25) want.set(s.id, 1 + Math.floor(rnd() * 20));
    m.setNeeds(want); m.pump();
    for (let k = 0; k < 4; k++) { await settle(); await clock.advance(100); }
    const ledger = dev.alloc.ledger.total, st = m.stats();
    worst = Math.max(worst, ledger);
    expect(ledger).toBeLessThanOrEqual(high);
    expect(st.gpuBytes).toBe(ledger);                       // the manager counts what the allocator holds
    expect(st.budgetBytes).toBeLessThanOrEqual(high);
  }
  const st = m.stats();
  console.log(`random path: 200 steps, worst ledger ${worst} B of ${high}; evictions ${st.evictions}, cancelled ${st.cancelled}, late ${st.late}, leaks ${st.leaks}`);
  expect(st.leaks).toBe(0);
  expect(st.evictions).toBeGreaterThan(0);
  m.setNeeds(new Map()); m.trim(0);
  expect(dev.alloc.ledger.total).toBe(0);                  // every unload freed its bytes
});

test('an out-of-memory refusal lowers the budget to what is held and trims units no view wants', async () => {
  const dev = fakeDevice(1000), clock = new FakeClock(), net = new FakeNet(); net.auto = true;
  const m = new ResourceManager({
    fetch: net.fetch, clock, budget: { high: 5000, low: 4000 },
    load: async (u) => { dev.texture(u.id, u.gpuBytes); dev.alloc.takeRefusal(); },
    unload: (u) => { dev.alloc.freeOwner(u.id); }, bytesOf: (u) => dev.alloc.bytesOf(u.id),
  });
  for (const id of ['a', 'b', 'c', 'd']) m.register({ id, kind: 'lod', files: [{ url: id, n: 1 }], gpuBytes: 400 });
  m.firstPictureDone();
  m.setNeeds(new Map([['a', 5], ['b', 4]])); m.pump(); await settle(); await settle();
  expect(m.state('a')).toBe('resident'); expect(m.state('b')).toBe('resident');
  m.setNeeds(new Map([['a', 5], ['c', 9]])); m.pump(); await settle(); await settle();
  // c does not fit the device (800 + 400 > 1000): refused; the budget falls to 800 and b (unwanted) is trimmed
  expect(m.stats().refusals).toBe(1);
  expect(m.high).toBe(800);
  expect(m.state('b')).toBe('evicted');
  expect(dev.alloc.ledger.refusals).toBe(1);
  await clock.advance(1100); await settle(); await settle();
  expect(m.state('c')).toBe('resident');                  // after the trim it fits
  expect(dev.alloc.ledger.total).toBeLessThanOrEqual(800);
});
