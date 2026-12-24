import { describe, expect, test } from 'bun:test';
import { ResourceManager, timeoutOf } from './manager.ts';
import { FakeClock, FakeNet, settle } from './testing.ts';
import type { ManagerOptions, UnitSpec } from './types.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}.bin`, n: 1000 }], gpuBytes: 100, ...o });

function setup(o: Partial<ManagerOptions> = {}) {
  const clock = new FakeClock(), net = new FakeNet(), loaded: string[] = [], unloaded: string[] = [];
  const m = new ResourceManager({ fetch: net.fetch, clock, load: (u) => { loaded.push(u.id); }, unload: (u) => { unloaded.push(u.id); }, ...o });
  return { m, clock, net, loaded, unloaded };
}
const needs = (o: Record<string, number>) => new Map(Object.entries(o));

describe('queue order and limits', () => {
  test('wanted units go out by score, and nothing no view wants is fetched', async () => {
    const { m, net } = setup({ par: 2 });
    for (const id of ['a', 'b', 'c', 'd']) m.register(unit(id));
    m.firstPictureDone();
    m.setNeeds(needs({ b: 5, c: 9, d: 1 })); m.pump();
    expect(net.open.map((r) => r.url)).toEqual(['u/c.bin', 'u/b.bin']);
    await net.answerAll();
    expect(net.log.map((r) => r.url)).toEqual(['u/c.bin', 'u/b.bin', 'u/d.bin']);
    expect(m.state('a')).toBe('absent');
    expect(m.owed()).toBe(0);
  });

  test('par0 before the first picture, par after; first units before streamed ones', async () => {
    const { m, net } = setup({ par: 2, par0: 5 });
    for (let i = 0; i < 6; i++) m.register(unit('f' + i, { first: true }));
    m.register(unit('s'));
    m.setNeeds(needs({ s: 100 })); m.pump();
    expect(net.open.length).toBe(5);
    expect(net.open.every((r) => r.url.startsWith('u/f'))).toBe(true);
    await net.answerAll();
    m.firstPictureDone();
    expect(m.stats().mostInFlight).toBeLessThanOrEqual(5);
    expect(m.state('s')).toBe('resident');
  });

  test('a unit whose files do not fit the free slots stops the list', () => {
    const { m, net } = setup({ par: 3 });
    m.register(unit('big', { files: [1, 2, 3].map((i) => ({ url: `u/big${i}`, n: 10 })) }));
    m.register(unit('small'));
    m.register(unit('one'));
    m.firstPictureDone();
    m.setNeeds(needs({ one: 10, big: 5, small: 1 })); m.pump();
    // one is out; big needs 3 slots with 2 free: it waits, and small does not jump ahead
    expect(net.open.map((r) => r.url)).toEqual(['u/one.bin']);
  });

  test('prefetch units take at most half of par', () => {
    const { m, net } = setup({ par: 6, prefetch: true });
    for (let i = 0; i < 10; i++) m.register(unit('p' + i));
    m.firstPictureDone(); m.setNeeds(needs({})); m.pump();
    expect(net.open.length).toBe(3);
  });

  test('a file two units hold is asked for once', async () => {
    const { m, net } = setup();
    const shared = { url: 'u/shared', n: 10 };
    m.register(unit('a', { files: [shared, { url: 'u/a', n: 1 }] }));
    m.register(unit('b', { files: [shared] }));
    m.firstPictureDone(); m.setNeeds(needs({ a: 2, b: 1 })); m.pump();
    await net.answerAll();
    expect(net.log.filter((r) => r.url === 'u/shared').length).toBe(1);
    expect(m.state('a')).toBe('resident'); expect(m.state('b')).toBe('resident');
  });

  test('the time-out scales with par', () => {
    expect(timeoutOf(1e6, 6)).toBe(20000 + 48000);
    const { m, net } = setup({ par: 6 });
    m.register(unit('a', { files: [{ url: 'u/a', n: 1e6 }] })); m.firstPictureDone(); m.setNeeds(needs({ a: 1 })); m.pump();
    expect(net.open[0]!.timeoutMs).toBe(68000);
  });
});

describe('rest', () => {
  test('0 requests at rest: a standing view asks for nothing more', async () => {
    const { m, net, clock } = setup();
    for (let i = 0; i < 20; i++) m.register(unit('u' + i));
    m.firstPictureDone();
    const view = needs(Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['u' + i, 20 - i])));
    m.setNeeds(view); m.pump(); await net.answerAll();
    const before = net.log.length;
    for (let f = 0; f < 240; f++) { m.setNeeds(view); m.pump(); await clock.advance(250); }
    expect(net.log.length).toBe(before);
    expect(clock.pending()).toBe(0);
  });
});

describe('retries', () => {
  test('a streamed unit that fails waits 2 s, 4 s ... and is asked past the cache', async () => {
    const { m, net, clock } = setup();
    m.register(unit('a')); m.firstPictureDone(); m.setNeeds(needs({ a: 1 })); m.pump();
    net.open[0]!.fail(503); await settle();
    expect(m.state('a')).toBe('waiting');
    expect(m.stats().failed[0]!.againInS).toBe(2);
    await clock.advance(1500); expect(net.open.length).toBe(0);
    await clock.advance(600); expect(net.open.length).toBe(1);
    expect(net.open[0]!.reload).toBe(true);
    net.open[0]!.fail(503); await settle();
    expect(m.stats().failed[0]!.againInS).toBe(4);
    await clock.advance(4100); net.open[0]!.ok(); await settle();
    expect(m.state('a')).toBe('resident');
    expect(m.stats().failed.length).toBe(0);
  });

  test('a first unit gets three tries 400 ms and 1200 ms apart, then is fatal', async () => {
    let fatal = '';
    const { m, net, clock } = setup({ fatal: (u) => { fatal = u.id; } });
    m.register(unit('f', { first: true })); m.pump();
    net.open[0]!.fail(0); await settle();
    await clock.advance(410); expect(net.open.length).toBe(1);
    net.open[0]!.fail(0); await settle();
    await clock.advance(1000); expect(net.open.length).toBe(0);
    await clock.advance(300); expect(net.open.length).toBe(1);
    net.open[0]!.fail(0); await settle();
    expect(fatal).toBe('f');
    await clock.advance(60000); expect(net.open.length).toBe(0);
  });

  test('a work failure (decode) counts as a failure of the unit', async () => {
    let n = 0;
    const { m, net, clock } = setup({ load: () => { if (n++ === 0) throw new Error('does not inflate'); } });
    m.register(unit('a')); m.firstPictureDone(); m.setNeeds(needs({ a: 1 })); m.pump();
    await net.answerAll();
    expect(m.state('a')).toBe('waiting');
    await clock.advance(2100); await net.answerAll();
    expect(m.state('a')).toBe('resident');
  });
});

describe('stale catalog', () => {
  test('a 404 of a file a newer site no longer names stops every request', async () => {
    let stale = false, asked = 0;
    const { m, net, clock } = setup({ newer: async () => { asked++; return true; }, stale: () => { stale = true; } });
    m.register(unit('a')); m.register(unit('b'));
    m.firstPictureDone(); m.setNeeds(needs({ a: 2 })); m.pump();
    net.open[0]!.fail(404); await settle();
    expect(stale).toBe(true); expect(asked).toBe(1);
    m.setNeeds(needs({ a: 2, b: 1 })); m.pump(); await clock.advance(120000);
    expect(net.log.length).toBe(1);
    expect(m.stats().stale).toBe(true);
  });

  test('a 404 the site still names goes on trying, and asks newer at most every 10 s', async () => {
    let asked = 0;
    const { m, net, clock } = setup({ newer: async () => { asked++; return false; } });
    net.auto = true; net.failWith = () => 404;
    m.register(unit('a')); m.firstPictureDone(); m.setNeeds(needs({ a: 1 })); m.pump(); await settle();
    await clock.advance(2100); await clock.advance(4100); await clock.advance(8100);
    expect(net.log.length).toBe(4);
    expect(asked).toBe(2);
  });
});

describe('groups', () => {
  test('a step no finer than the loaded one is spent; a finer one replaces the coarser', async () => {
    const { m, net, unloaded } = setup();
    m.register(unit('first', { first: true, group: 'g', div: 8 }));
    m.register(unit('s4', { group: 'g', div: 4 }));
    m.register(unit('full', { group: 'g', div: 1 }));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ s4: 3 })); m.pump(); await net.answerAll();
    expect(m.state('s4')).toBe('resident');
    m.setNeeds(needs({ full: 3 })); m.pump(); await net.answerAll();
    expect(m.state('full')).toBe('resident'); expect(m.state('s4')).toBe('spent'); expect(unloaded).toEqual(['s4']);
    m.setNeeds(needs({ s4: 9 })); m.pump();
    expect(net.open.length).toBe(0);
    expect(m.state('first')).toBe('resident');
  });
});

describe('budget', () => {
  test('eviction keeps the streamed GPU bytes under the budget, the least wanted first', async () => {
    const { m, net, unloaded } = setup({ budget: { high: 300, low: 200 } });
    for (const id of ['a', 'b', 'c', 'd']) m.register(unit(id));
    m.firstPictureDone();
    m.setNeeds(needs({ a: 10, b: 9, c: 8 })); m.pump(); await net.answerAll();
    expect(m.stats().gpuBytes).toBe(300);
    m.setNeeds(needs({ a: 10, b: 9, d: 20 })); m.pump(); await net.answerAll();
    // c is no longer wanted: evicted down to the low mark (one unit) before d comes
    expect(unloaded).toEqual(['c']);
    expect(m.state('d')).toBe('resident');
    expect(m.stats().gpuBytes).toBeLessThanOrEqual(300);
  });

  test('a unit is not admitted by evicting one that is wanted about as much (margin)', async () => {
    const { m, net } = setup({ budget: { high: 200, low: 100 } });
    for (const id of ['a', 'b', 'c']) m.register(unit(id));
    m.firstPictureDone();
    m.setNeeds(needs({ a: 10, b: 9 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ a: 10, b: 9, c: 11 })); m.pump(); await settle();
    expect(m.state('c')).toBe('absent');
    expect(m.stats().deferred).toBe(1);
    expect(m.owed()).toBe(0);
    m.setNeeds(needs({ a: 10, b: 9, c: 30 })); m.pump(); await net.answerAll();
    expect(m.state('c')).toBe('resident'); expect(m.state('b')).toBe('evicted');
  });

  test('no thrash in a standing view that wants more than the budget holds', async () => {
    const { m, net, clock } = setup({ budget: { high: 500, low: 400 } });
    for (let i = 0; i < 10; i++) m.register(unit('u' + i));
    m.firstPictureDone();
    const view = needs(Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['u' + i, 100 - 5 * i])));
    m.setNeeds(view); m.pump(); await net.answerAll();
    const before = net.log.length;
    for (let f = 0; f < 100; f++) { m.setNeeds(view); m.pump(); await clock.advance(250); await net.answerAll(); }
    expect(before).toBe(5);
    expect(net.log.length).toBe(before);
    expect(m.stats().evictions).toBe(0); expect(m.stats().refetches).toBe(0);
    for (let i = 0; i < 5; i++) expect(m.state('u' + i)).toBe('resident');
  });

  test('first units are never evicted and do not count against the budget', async () => {
    const { m, net } = setup({ budget: { high: 100, low: 100 } });
    m.register(unit('f', { first: true, gpuBytes: 5000 })); m.register(unit('a'));
    m.pump(); await net.answerAll(); m.firstPictureDone();
    m.setNeeds(needs({ a: 1 })); m.pump(); await net.answerAll();
    expect(m.state('a')).toBe('resident'); expect(m.state('f')).toBe('resident');
    expect(m.trim(0)).toBe(0);
  });

  test('trim evicts only units no view wants', async () => {
    const { m, net } = setup();
    for (const id of ['a', 'b']) m.register(unit(id));
    m.firstPictureDone(); m.setNeeds(needs({ a: 1, b: 1 })); m.pump(); await net.answerAll();
    m.setNeeds(needs({ a: 1 }));
    expect(m.trim(0)).toBe(1); expect(m.state('b')).toBe('evicted'); expect(m.state('a')).toBe('resident');
  });
});

describe('a unit that the picture can do without (spare)', () => {
  const spare = { tries: 3, slowMs: 2000, timeoutMs: 8000, restMs: 120000 }, tile = (id: string) => unit(id, { kind: 'tile', pool: 'p', spare });
  test('a file that is not there: owed until its first failure, three tries, then given up and never asked for again', async () => {
    const said: string[] = [], { m, net, clock } = setup({ pools: { p: { slots: 4 } }, without: (u, why, rest) => { said.push(`${u.id} ${why} ${rest}`); } });
    for (const id of ['a', 'b']) m.register(tile(id));
    m.firstPictureDone(); net.auto = true; net.failWith = (url) => (url.includes('/a') ? 404 : 0);
    m.setNeeds(needs({ a: 9, b: 1 })); expect(m.owed()).toBe(2); m.pump(); await settle();
    expect(m.owed()).toBe(0); expect(m.state('b')).toBe('resident'); expect(said).toEqual(['a failed 0']);
    await clock.advance(600000); m.setNeeds(needs({})); m.setNeeds(needs({ a: 9, b: 1 })); m.pump(); await settle();
    expect(net.log.filter((r) => r.url === 'u/a.bin').length).toBe(3); expect(said).toEqual(['a failed 0', 'a failed 0', 'a failed Infinity']); expect(m.owed()).toBe(0);
    expect(m.stats().failed.map((f) => [f.unit, f.tries, f.againInS])).toEqual([['a', 3, -1]]);
  });
  test('a server that does not answer for a while: three tries, a rest, and the file comes when it is back', async () => {
    const { m, net, clock } = setup({ pools: { p: { slots: 4 } } }); m.register(tile('a')); m.firstPictureDone(); net.auto = true; net.failWith = () => 503;
    m.setNeeds(needs({ a: 1 })); m.pump(); await settle(); await clock.advance(100000); expect(net.log.length).toBe(3); expect(m.owed()).toBe(0); expect(m.stats().failed[0]!.againInS).toBe(120);
    net.failWith = () => 0; await clock.advance(30000); expect(net.log.length).toBe(4); expect(m.state('a')).toBe('resident'); expect(m.stats().failed).toEqual([]);
  });
  test('files that never answer do not hold up the others, and end after their time', async () => {
    const said: string[] = [], { m, net, clock } = setup({ par: 2, pools: { p: { slots: 40 } }, without: (u, why) => { said.push(`${u.id} ${why}`); } });
    const dead = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5'], good = ['g0', 'g1', 'g2'];
    for (const id of [...dead, ...good]) m.register(tile(id));
    m.firstPictureDone(); m.setNeeds(needs(Object.fromEntries([...dead.map((d) => [d, 9]), ...good.map((g) => [g, 1])]))); m.pump(); await settle();
    const answer = async () => { for (const r of [...net.open]) if (r.url.includes('/g')) r.ok(); else expect(r.timeoutMs).toBe(8000); await settle(); };
    expect(net.open.length).toBe(2); await answer(); expect(good.some((g) => m.state(g) === 'resident')).toBe(false);
    // 2 s later the two are slow, and two more go out in their place; after three rounds the good ones come
    for (let t = 0; t < 7; t++) { await clock.advance(1000); m.pump(); await settle(); await answer(); }
    expect(good.map((g) => m.state(g))).toEqual(['resident', 'resident', 'resident']); expect(m.owed()).toBe(0);
    const st = m.stats(); expect(st.inFlight).toBe(6); expect(st.slow).toBe(6); expect(said).toEqual(dead.map((d) => `${d} slow`));
    // a unit without `spare` waits as before
    m.register(unit('n')); m.setNeeds(needs({ n: 1 })); m.pump(); await settle(); await clock.advance(5000); expect(m.stats().inFlight - m.stats().slow).toBe(1);
  });
});
