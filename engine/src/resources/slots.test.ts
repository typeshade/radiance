// Rule S (manager.ts) and the slot plan (slots.ts), without a GPU: a pool of N slots, a view that wants M > N pages.
import { describe, expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { SlotPlan, slotCount, slotsOf } from './slots.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { UnitSpec } from './types.ts';

const rng = (seed: number) => () => ((seed = (seed * 48271) % 2147483647) / 2147483647);

/** A pool's world: page p0 is the root, page k depends on `deps[k]` (smaller indices), the loads are counted. */
function world(o: { slots: number; deps: number[][]; par?: number; extra?: UnitSpec[]; budget?: { high: number; low: number } }) {
  const clock = new FakeClock(), net = new FakeNet(), here = new Set<string>(); let most = 0, loads = 0;
  const id = (k: number) => 'p' + k;
  const m = new ResourceManager<string>({ fetch: net.fetch, clock, par: o.par ?? 6, pools: { pages: { slots: o.slots } }, ...(o.budget ? { budget: o.budget } : {}),
    load: (u) => { loads++; if (u.pool) { here.add(u.id); most = Math.max(most, here.size); } return u.id; }, unload: (u) => { here.delete(u.id); } });
  o.deps.forEach((d, k) => m.register({ id: id(k), kind: 'page', files: [{ url: 'u/' + id(k), n: 1 }], gpuBytes: 100, pool: 'pages', ...(d.length ? { parent: id(d[0]!), needs: d.map(id) } : { first: true }) }));
  for (const u of o.extra ?? []) m.register(u);
  const pool = () => m.stats().pools!['pages']!;
  return { clock, net, m, here, id, pool, most: () => most, loads: () => loads,
    async start(): Promise<void> { m.pump(); await net.answerAll(); m.firstPictureDone(); await settle(); },
    /** answer everything, let the time go on, until nothing happens any more */
    async rest(): Promise<void> { for (let i = 0; i < 400; i++) { const n = net.log.length; await net.answerAll(); m.pump(); await clock.advance(50); if (net.log.length === n && !net.open.length) return; } throw new Error('it does not come to rest'); },
    /** the requests of the next `ms` with the view held */
    async still(ms: number): Promise<number> { const n = net.log.length; for (let t = 0; t < ms; t += 250) { m.pump(); await net.answerAll(); await clock.advance(250); } return net.log.length - n; } };
}
const flat = (n: number): number[][] => Array.from({ length: n }, (_, k) => (k ? [0] : []));

describe('rule S: a pool is a budget of its own', () => {
  test('M > N wanted pages: the N - 1 most wanted come, the rest waits with no fetch, 0 requests at rest', async () => {
    const w = world({ slots: 5, deps: flat(30) }); await w.start();
    w.m.setNeeds(new Map(Array.from({ length: 29 }, (_, i) => [w.id(i + 1), 100 - i] as [string, number]))); w.m.pump(); await w.rest();
    expect([...w.here].sort()).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    expect(w.net.log.length).toBe(5);
    expect(await w.still(120000)).toBe(0);
    expect(w.m.stats().poolFull).toBe(0); expect(w.m.owed()).toBe(0); expect(w.pool()).toEqual({ slots: 5, used: 5, waits: 25 });
  });
  test('a page that outranks a resident by the margin takes its slot; one that does not waits', async () => {
    const w = world({ slots: 3, deps: flat(6) }); await w.start();
    w.m.setNeeds(new Map([['p1', 10], ['p2', 20]])); w.m.pump(); await w.rest();
    w.m.setNeeds(new Map([['p1', 10], ['p2', 20], ['p3', 12]])); w.m.pump(); await w.rest();
    expect(w.m.state('p3')).toBe('absent'); expect(w.net.log.some((x) => x.url === 'u/p3')).toBe(false);
    w.m.setNeeds(new Map([['p1', 10], ['p2', 20], ['p3', 13]])); w.m.pump(); await w.rest();
    expect(w.m.state('p3')).toBe('resident'); expect(w.m.state('p1')).toBe('evicted'); expect(w.m.state('p2')).toBe('resident');
    expect(await w.still(60000)).toBe(0);
  });
  test('a page that waits starts when the ranking changes, and when a resident leaves the view', async () => {
    const w = world({ slots: 2, deps: flat(4) }); await w.start();
    w.m.setNeeds(new Map([['p1', 10], ['p2', 9]])); w.m.pump(); await w.rest();
    expect(w.m.state('p2')).toBe('absent');
    w.m.applyNeeds([w.m.idOf('p1')], [5]); w.m.pump(); await w.rest();
    expect(w.m.state('p2')).toBe('resident'); expect(w.m.state('p1')).toBe('evicted');
    w.m.setNeeds(new Map([['p3', 1]])); w.m.pump(); await w.rest();
    expect(w.m.state('p3')).toBe('resident');
  });
  test('the slot is reserved before the fetch: never more loads and residents than slots, however many files may fly', async () => {
    const w = world({ slots: 4, deps: flat(40), par: 48 }); await w.start();
    w.m.setNeeds(new Map(Array.from({ length: 39 }, (_, i) => [w.id(i + 1), 50] as [string, number]))); w.m.pump();
    expect(w.net.open.length).toBe(3); expect(w.pool().used).toBe(4);
    // the camera turns while they fly: the slots go over, the old fetches are aborted
    w.m.setNeeds(new Map([['p20', 9], ['p21', 9], ['p22', 9], ['p23', 9]])); w.m.pump();
    expect(w.net.open.map((r) => r.url).sort()).toEqual(['u/p20', 'u/p21', 'u/p22']); expect(w.net.aborted.length).toBe(3);
    await w.rest(); expect(w.most()).toBe(4);
  });
  test('a page others need stays while they are resident, also when it is not their parent; the root never leaves', async () => {
    const w = world({ slots: 4, deps: [[], [0], [0], [1, 2], [0], [0], [0]] }); await w.start();
    w.m.setNeeds(new Map([['p3', 10]])); w.m.pump(); await w.rest();
    // p1 and p2 rank with p3 (its needs)
    w.m.setNeeds(new Map([['p1', 10], ['p2', 10], ['p3', 10]])); w.m.pump(); await w.rest();
    expect(w.here).toEqual(new Set(['p0', 'p1', 'p2', 'p3']));
    w.m.setNeeds(new Map([['p4', 1]])); w.m.pump(); await w.rest();
    expect(w.here).toEqual(new Set(['p0', 'p1', 'p2', 'p4']));   // the leaf went first
    w.m.setNeeds(new Map([['p4', 1], ['p5', 1], ['p6', 1]])); w.m.pump(); await w.rest();
    expect(w.here).toEqual(new Set(['p0', 'p4', 'p5', 'p6']));
  });
  test('a full pool blocks no other unit, and its pages take nothing of the byte budget', async () => {
    const w = world({ slots: 2, deps: flat(5), budget: { high: 100, low: 90 }, extra: [{ id: 'mesh', kind: 'm', files: [{ url: 'u/mesh', n: 1 }], gpuBytes: 100 }] }); await w.start();
    w.m.setNeeds(new Map([['p1', 90], ['p2', 80], ['p3', 70], ['mesh', 1]])); w.m.pump(); await w.rest();
    expect(w.m.state('mesh')).toBe('resident'); expect(w.m.state('p1')).toBe('resident'); expect(w.m.stats().budgetBytes).toBe(100); expect(w.m.owed()).toBe(0);
  });
  test('a unit the byte budget holds back does not hold up the pages behind it', async () => {
    const w = world({ slots: 4, deps: flat(4), budget: { high: 100, low: 90 }, extra: [{ id: 'r', kind: 'm', files: [{ url: 'u/r', n: 1 }], gpuBytes: 80 }, { id: 'big', kind: 'm', files: [{ url: 'u/big', n: 1 }], gpuBytes: 60 }] }); await w.start();
    w.m.setNeeds(new Map([['r', 100]])); w.m.pump(); await w.rest();
    w.m.setNeeds(new Map([['r', 100], ['big', 90], ['p1', 5], ['p2', 4], ['p3', 3]])); w.m.pump(); await w.rest();
    expect(w.m.state('big')).toBe('absent'); expect([...w.here].sort()).toEqual(['p0', 'p1', 'p2', 'p3']); expect(w.m.owed()).toBe(0); expect(w.m.toCome()).toBe(0);
  });
  test('a unit held back that fits the free bytes is still to come, so the view is not at rest before it is here', async () => {
    const w = world({ slots: 1, deps: flat(1), budget: { high: 100, low: 90 }, extra: [{ id: 'r', kind: 'm', files: [{ url: 'u/r', n: 1 }], gpuBytes: 80 }, { id: 'big', kind: 'm', files: [{ url: 'u/big', n: 1 }], gpuBytes: 60 }, { id: 'small', kind: 'm', files: [{ url: 'u/small', n: 1 }], gpuBytes: 10 }] }); await w.start();
    w.m.setNeeds(new Map([['r', 100]])); w.m.pump(); await w.rest();
    w.m.setNeeds(new Map([['r', 100], ['big', 90], ['small', 5]])); w.m.pump(); await w.rest();
    expect(w.m.owed()).toBe(0); expect(w.m.toCome()).toBe(1); expect(w.m.state('small')).toBe('absent');
    await w.clock.advance(9000); await w.net.answerAll(); await w.rest();
    expect(w.m.state('small')).toBe('resident'); expect(w.m.toCome()).toBe(0); expect(await w.still(60000)).toBe(0);
  });
  test('more first units than slots, and a unit of a pool there is not, are refused by name', () => {
    expect(() => world({ slots: 1, deps: [[], []] })).toThrow('pool pages: 2 first units, 1 slots');
    const m = new ResourceManager({ fetch: new FakeNet().fetch, clock: new FakeClock(), load: () => 0, unload: () => undefined });
    expect(() => m.register({ id: 'a', kind: 'k', files: [], gpuBytes: 1, pool: 'x' })).toThrow('unit a: no pool x');
  });
  test('random orders and a camera that never stands still: the invariants hold at every step, then rest', async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = rng(seed * 7919), M = 60, slots = 2 + Math.floor(rnd() * 20), deps: number[][] = [[]];
      for (let k = 1; k < M; k++) deps.push([...new Set(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => Math.floor(rnd() * k)))]);
      const w = world({ slots, deps, par: 1 + Math.floor(rnd() * 12) }); await w.start();
      for (let step = 0; step < 120; step++) {
        const needs = new Map<string, number>(); for (let k = 1; k < M; k++) if (rnd() < 0.5) needs.set(w.id(k), 1 + rnd() * 50);
        w.m.setNeeds(needs); w.m.pump();
        for (const r of [...w.net.open]) if (rnd() < 0.6) { if (rnd() < 0.05) r.fail(503); else r.ok(); }
        await settle(); if (rnd() < 0.3) await w.clock.advance(rnd() * 400);
        const p = w.pool(); expect(p.used).toBeLessThanOrEqual(slots); expect(w.here.size).toBeLessThanOrEqual(p.used); expect(w.here.has('p0')).toBe(true); expect(w.net.open.length).toBeLessThanOrEqual(slots);
        for (const k of w.here) { const d = deps[Number(k.slice(1))]!; if (d.length) expect(w.here.has('p' + d[0])).toBe(true); }
      }
      await w.clock.advance(120000); await w.rest(); expect(await w.still(60000)).toBe(0); expect(w.m.owed()).toBe(0); expect(w.m.stats().leaks).toBe(0);
    }
  });
});

describe('a chain of pages (each the parent of the next)', () => {
  const chain = (n: number, par = 32) => {
    const clock = new FakeClock(), net = new FakeNet(), loads: string[] = [], units = Array.from({ length: n }, (_, k) => 'p' + k);
    const m = new ResourceManager<string>({ fetch: net.fetch, clock, par, pools: { pages: { slots: n } }, load: (u) => { loads.push(u.id); return u.id; }, unload: () => undefined });
    units.forEach((id, k) => m.register({ id, kind: 'page', files: [{ url: id, n: 100 }], gpuBytes: 1, pool: 'pages', ...(k ? { parent: 'p' + (k - 1) } : { first: true }) }));
    const answer = async (id: string, status = 0) => { const r = net.open.find((x) => x.url === id)!; if (status) r.fail(status); else r.ok(); await settle(); };
    return { clock, net, m, loads, answer, async go(ids: string[]) { m.pump(); await answer('p0'); m.firstPictureDone(); m.setNeeds(new Map(ids.map((id) => [id, 5]))); m.pump(); } };
  };
  test('its files are all asked for in one pump, and the pages load parents first, whatever the order they come in', async () => {
    const w = chain(9); await w.go(['p8']);
    expect(w.net.open.map((r) => r.url)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']);
    for (const id of ['p8', 'p3', 'p5', 'p2', 'p7', 'p6', 'p4']) { await w.answer(id); expect(w.loads).toEqual(['p0']); expect(w.m.state(id)).toBe('loading'); }
    await w.answer('p1'); expect(w.loads).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']); expect(w.m.state('p8')).toBe('resident'); expect(w.net.log.length).toBe(9);
  });
  test('the places in flight hold for it: the parents go first', async () => {
    const w = chain(9, 3); await w.go(['p8']); expect(w.net.open.map((r) => r.url)).toEqual(['p1', 'p2', 'p3']);
    await w.answer('p2'); expect(w.net.open.map((r) => r.url)).toEqual(['p1', 'p3', 'p4']);
  });
  test('no view wants it any more: every fetch is aborted, and a page that waited for its parent with its file gives its slot back', async () => {
    const w = chain(5); await w.go(['p4']); await w.answer('p3'); w.m.setNeeds(new Map()); w.m.pump(); await settle();
    expect(w.net.open).toEqual([]); expect(w.m.stats().pools!['pages']!.used).toBe(1); for (const k of [1, 2, 3, 4]) expect(w.m.state('p' + k)).toBe('absent'); expect(w.m.stats().leaks).toBe(0);
  });
  test('its parent fails: it stops, and both come when the parent comes', async () => {
    const w = chain(3); await w.go(['p2']); await w.answer('p2'); await w.answer('p1', 503); expect(w.m.state('p2')).toBe('absent'); expect(w.m.stats().pools!['pages']!.used).toBe(1);
    await w.clock.advance(5000); for (let n = 0; n < 4 && w.net.open.length; n++) await w.answer(w.net.open[0]!.url);
    expect(w.m.state('p2')).toBe('resident'); expect(w.loads).toEqual(['p0', 'p1', 'p2']);
  });
});

describe('a plan with a look ahead', () => {
  const plan = (slots: number) => new SlotPlan({ deps: [[], [0], [0], [0], [3]], roots: [0], slots });
  test('what comes next takes the room that is left, with the pages it needs', () => {
    const p = plan(4); p.update([0, 9, 0, 0, 0], 0, [0, 0, 0, 0, 2]); expect([...p.score]).toEqual([9, 9, 0, 2, 2]); expect(p.leftOut).toBe(0);
  });
  test('it never leaves out a page that the view wants, and goes before one that the view wanted a moment ago', () => {
    const p = plan(3); p.update([0, 9, 8, 0, 0], 0, [0, 0, 0, 50, 50]); expect([...p.score]).toEqual([9, 9, 8, 0, 0]);
    p.update([0, 9, 0, 0, 0], 100, [0, 0, 0, 2, 0]); expect([...p.score]).toEqual([9, 9, 0, 2, 0]);
  });
});

describe('what the view left', () => {
  test('a page still to come goes soon after its last want, one that is here stays while there is room', () => {
    const p = new SlotPlan({ deps: [[], [0], [0]], roots: [0], slots: 3, grace: 150 }), here = (g: number) => g < 2; p.update([0, 9, 8], 0, null, here);
    p.update([0, 0, 0], 100, null, here); expect([...p.score].map((x) => x > 0)).toEqual([true, true, true]);   // (a want that flickers)
    p.update([0, 0, 0], 200, null, here); expect([...p.score].map((x) => x > 0)).toEqual([true, true, false]); p.update([0, 0, 0], 2100, null, here); expect(p.score[1]).toBe(0);
  });
  test('the same for a page of the way ahead', () => {
    const p = new SlotPlan({ deps: [[], [0]], roots: [0], slots: 2, grace: 150 }), none = () => false; p.update([0, 0], 0, [0, 3], none); p.update([0, 0], 100, [0, 0], none); expect(p.score[1]).toBeGreaterThan(0); p.update([0, 0], 200, [0, 0], none); expect(p.score[1]).toBe(0);
  });
  const flat = async (par: number) => {
    const clock = new FakeClock(), net = new FakeNet(), told = new Map<string, (n: number) => void>();
    const m = new ResourceManager<string>({ fetch: (u, o) => { if (o.progress) told.set(u, o.progress); return net.fetch(u, o); }, clock, par, pools: { pages: { slots: 9 } }, unload: () => undefined, load: (u) => u.id });
    for (let k = 0; k < 9; k++) m.register({ id: `p${k}`, kind: 'page', files: [{ url: `p${k}`, n: 100 }], gpuBytes: 1, pool: 'pages', ...(k ? { parent: 'p0' } : { first: true }) });
    m.pump(); net.open[0]!.ok(); await settle(); m.firstPictureDone();
    const want = async (w: Record<string, number>) => { m.setNeeds(new Map(Object.entries(w))); m.pump(); await settle(); };
    return { m, net, told, want, open: () => net.open.map((r) => r.url).sort() };
  };
  test('a fetch with most of its bytes here is let finish, another stops', async () => {
    const w = await flat(4); await w.want({ p1: 5, p2: 5 }); w.told.get('p1')!(90); w.told.get('p2')!(50); await w.want({});
    expect(w.net.aborted).toEqual(['p2']); expect(w.open()).toEqual(['p1']); expect(w.m.state('p1')).toBe('absent');
    await w.want({ p1: 5 }); expect(w.net.log.filter((x) => x.url === 'p1').length).toBe(1); w.net.open[0]!.ok(); await settle(); expect(w.m.state('p1')).toBe('resident');   // (wanted again: it takes the one on its way)
  });
});

describe('damaged files', () => {
  const setup = (bad: (url: string, reload: boolean) => boolean) => {
    const clock = new FakeClock(), net = new FakeNet(), told: string[] = [], fatal: string[] = []; net.auto = true;
    const m = new ResourceManager<string>({ fetch: net.fetch, clock, pools: { pages: { slots: 4 } }, unload: () => undefined, damaged: (u, e) => { told.push(u.id + ' ' + e); }, fatal: (u, e) => { fatal.push(u.id + ' ' + e.message); },
      load: (u) => { const last = net.log.filter((x) => x.url === u.files[0]!.url).at(-1)!; if (bad(last.url, last.reload)) throw Object.assign(new Error(last.url + ': the checksum is 1, the index names 2'), { damaged: true }); return u.id; } });
    m.register({ id: 'p0', kind: 'page', files: [{ url: 'p0', n: 1 }], gpuBytes: 1, pool: 'pages', first: true }); m.register({ id: 'p1', kind: 'page', files: [{ url: 'p1', n: 1 }], gpuBytes: 1, pool: 'pages', parent: 'p0' }); m.register({ id: 'p2', kind: 'page', files: [{ url: 'p2', n: 1 }], gpuBytes: 1, pool: 'pages', parent: 'p1' });
    return { clock, net, m, told, fatal, async go() { m.pump(); await settle(); m.firstPictureDone(); m.setNeeds(new Map([['p1', 5], ['p2', 4]])); m.pump(); await settle(); await clock.advance(600000); } };
  };
  test('damage of the cached copy: fetched once more past the cache, and it lands', async () => {
    const w = setup((u, reload) => u === 'p1' && !reload); await w.go();
    expect(w.net.log.filter((x) => x.url === 'p1')).toEqual([{ url: 'p1', reload: false }, { url: 'p1', reload: true }]);
    expect(w.m.state('p2')).toBe('resident'); expect(w.told).toEqual([]); expect(w.m.stats().damaged).toEqual([]);
  });
  test('damage of the stored file: two fetches, then the page is given up, named, and its parent stays', async () => {
    const w = setup((u) => u === 'p1'); await w.go();
    expect(w.net.log.filter((x) => x.url === 'p1').length).toBe(2);
    // (p2's file comes with its parent's, once for each of its tries; it is never loaded)
    expect(w.net.log.filter((x) => x.url === 'p2').length).toBeLessThanOrEqual(2); expect(w.m.state('p2')).toBe('absent');
    expect(w.m.state('p0')).toBe('resident'); expect(w.told).toEqual(['p1 p1: the checksum is 1, the index names 2']);
    expect(w.m.stats().damaged).toEqual([{ unit: 'p1', url: 'p1', error: 'p1: the checksum is 1, the index names 2' }]); expect(w.fatal).toEqual([]);
  });
  test('a damaged root is fatal, with its name', async () => {
    const w = setup((u) => u === 'p0'); await w.go();
    expect(w.fatal).toEqual(['p0 p0: the checksum is 1, the index names 2']); expect(w.net.log.length).toBe(2);
  });
});

/** a random page graph whose errors fall from a page to what depends on it (the builder's monotone errors) */
function graph(n: number, rnd: () => number): { deps: number[][]; err: Float64Array } {
  const deps: number[][] = [[]], err = new Float64Array(n); err[0] = Infinity;
  for (let k = 1; k < n; k++) { const d = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => Math.floor(Math.max(0, k - 25) + rnd() * Math.min(k, 25))))]; deps.push(d); err[k] = Math.min(400, Math.max(...d.map((x) => Math.min(err[x]!, 400)))) * (0.6 + 0.39 * rnd()); }
  return { deps, err };
}
/** what the GPU cut reports at distance z: the wants of the pages one of whose coarser pages is here */
const report = (g: { deps: number[][]; err: Float64Array }, z: number, held: (k: number) => boolean): Float64Array => Float64Array.from(g.err, (e, k) => (k && e / z > 1 && g.deps[k]!.some(held) ? e / z : 0));

describe('the slot plan', () => {
  test('keeps the most wanted closed set that fits; the threshold is the largest want left out', () => {
    const p = new SlotPlan({ deps: [[], [0], [0], [1, 2], [0]], roots: [0], slots: 4 });
    p.update([0, 0, 0, 9, 3], 0);
    expect([...p.score]).toEqual([9, 9, 9, 9, 0]); expect(p.threshold).toBe(3); expect(p.leftOut).toBe(1); expect(p.size).toBe(4);
    p.update([0, 0, 0, 2, 3], 1); expect([...p.score]).toEqual([3, 0, 0, 0, 3]); expect(p.threshold).toBe(2);
  });
  test('room again: the threshold goes back to 1 and everything wanted is in', () => {
    const p = new SlotPlan({ deps: flat(9), roots: [0], slots: 5 });
    p.update([0, 9, 8, 7, 6, 5, 4, 3, 2], 0); expect(p.threshold).toBe(5); expect(p.leftOut).toBe(4);
    p.update([0, 9, 8, 7, 0, 0, 0, 0, 0], 100); expect(p.threshold).toBe(1); expect(p.leftOut).toBe(0); expect(p.score[4]).toBe(0.5);   // held while there is room
    p.update([0, 9, 8, 7, 0, 0, 0, 0, 0], 5000); expect(p.score[4]).toBe(0);
  });
  test('two pages of nearly equal want do not take the slot in turn', () => {
    const p = new SlotPlan({ deps: flat(3), roots: [0], slots: 2 }); p.update([0, 5, 4.9], 0);
    for (let i = 1; i < 50; i++) { p.update([0, 5 - (i % 2) * 0.3, 4.9], i); expect(p.score[1]).toBeGreaterThan(0); expect(p.score[2]).toBe(0); }
  });
  test('a lost page and what needs it are left out; the rest takes the slots', () => {
    const p = new SlotPlan({ deps: [[], [0], [1], [0]], roots: [0], slots: 3 }); p.lose(1); p.update([0, 9, 8, 2], 0);
    expect([...p.score]).toEqual([2, 0, 0, 2]); expect(p.threshold).toBe(9);
  });
  test('a scene asks for the slots of a desktop; the smaller tiers take their share', () => {
    expect([slotsOf('desktop'), slotsOf('laptop'), slotsOf('phone')]).toEqual([512, 256, 512]);
    expect([slotsOf('desktop', 1536), slotsOf('laptop', 1536), slotsOf('phone', 1536), slotsOf('phone', 1)]).toEqual([1536, 768, 384, 1]);
  });
  test('refuses fewer slots than roots; slotCount holds the roots and no more slots than pages', () => {
    expect(() => new SlotPlan({ deps: [[], []], roots: [0, 1], slots: 1 })).toThrow('a pool of 1 slots does not hold its 2 root units');
    expect([slotCount(512, 3, 114), slotCount(128, 200, 650), slotCount(256, 46, 1000), slotCount(1, 1, 0)]).toEqual([114, 200, 256, 1]);
  });

  // the whole loop, as the engine runs it: the cut reports the pages one level past what is here, the plan chooses, the
  // manager fetches
  const run = async (seed: number, slots: number, steps: number) => {
    const rnd = rng(seed), g = graph(300, rnd), w = world({ slots, deps: g.deps, par: 6 }); await w.start();
    const plan = new SlotPlan({ deps: g.deps, roots: [0], slots });
    const usable = () => { const u = g.deps.map((_, k) => w.here.has(w.id(k))); for (let k = 0; k < u.length; k++) if (u[k] && g.deps[k]!.some((d) => !u[d])) u[k] = false; return u; };
    const pump = (z: number) => { const u = usable(); plan.update(report(g, z, (k) => u[k]!), w.clock.now()); const out = new Map<string, number>(); plan.score.forEach((s, k) => { if (s > 0) out.set(w.id(k), Math.min(s, 1e3)); }); w.m.setNeeds(out); w.m.pump(); };
    const checks = () => { expect(plan.size).toBeLessThanOrEqual(slots); expect(w.pool().used).toBeLessThanOrEqual(slots); expect(w.pool().waits).toBe(0); plan.score.forEach((s, k) => { if (s > 0) for (const d of g.deps[k]!) expect(plan.score[d]).toBeGreaterThanOrEqual(s); }); };
    let z = 1;
    for (let i = 0; i < steps; i++) { z = Math.max(0.5, z * (0.8 + 0.45 * rnd())); pump(z); checks(); for (const r of [...w.net.open]) if (rnd() < 0.5) r.ok(); await settle(); await w.clock.advance(30); }
    // the camera stands: count the pumps until nothing moves, then hold
    let n = w.net.log.length, quiet = 0, rounds = 0;
    while (quiet < 5) { pump(z); checks(); await w.net.answerAll(); await w.clock.advance(250); if (w.net.log.length === n) quiet++; else quiet = 0; n = w.net.log.length; if (++rounds > 200) throw new Error('it does not settle'); }
    const at = [...w.here].sort(); for (let i = 0; i < 100; i++) { pump(z); await w.net.answerAll(); await w.clock.advance(250); }
    expect(w.net.log.length).toBe(n); expect([...w.here].sort()).toEqual(at); expect(w.m.owed()).toBe(0);
    return { g, w, plan, z, rounds };
  };
  test('at rest after a moving camera: 0 requests, a closed set, the same picture; any pool size down to the root', async () => {
    for (const slots of [1, 2, 3, 7, 20, 60, 150, 300]) for (let seed = 1; seed <= 6; seed++) await run(seed * 101, slots, 60);
  });
  test('from rest the set is the cut at the threshold: no page left out would show a larger error', async () => {
    for (const slots of [10, 40, 100]) for (let seed = 1; seed <= 6; seed++) {
      const { g, w, plan, z } = await run(seed * 977, slots, 0);
      const left = g.err.reduce((m, e, k) => (k && e / z > 1 && !w.here.has(w.id(k)) ? Math.max(m, e / z) : m), 1);
      expect(left).toBeLessThanOrEqual(plan.threshold + 1e-9);
    }
  });
  test('a smaller pool gives a higher threshold, without a step back', async () => {
    const t: number[] = []; for (const slots of [1, 5, 20, 60, 120, 300]) t.push((await run(4242, slots, 0)).plan.threshold);
    for (let i = 1; i < t.length; i++) expect(t[i]!).toBeLessThanOrEqual(t[i - 1]!);
    expect(t.at(-1)).toBe(1);
  });
});
