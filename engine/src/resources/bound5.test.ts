// The fifth verifier's out/ver_engine5/vt5/bound5.test.ts, run twice: with one load at a time and (B2.1) with up to four loads
// that work while their worst case fits one upload (uploadBytes). Verifier 5: adversarial cases on the hard bound (claim 2). Sample the ledger at every step, also between a
// change of the other bytes and the next pump. Report worst excess over max(ceiling, other bytes).
import { expect, test } from 'bun:test';
import { ResourceManager } from './manager.ts';
import { FakeClock } from './testing.ts';
import { FetchError, type Fetcher, type UnitSpec } from './types.ts';

const unit = (id: string, o: Partial<UnitSpec> = {}): UnitSpec => ({ id, kind: 'lod', files: [{ url: `u/${id}`, n: 1 }], gpuBytes: 100, ...o });
const slowNet = (clock: FakeClock, lat: number): { fetch: Fetcher } => ({
  fetch: (url, o) => new Promise((res, rej) => { const t = clock.later(lat, () => res(new Uint8Array(10))); o.signal.addEventListener('abort', () => { clock.cancel(t); rej(new FetchError('aborted', url, 0)); }); }),
});
let UP: { uploads: number; uploadBytes?: boolean } = { uploads: 1 };
let seed = 11; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

function run(name: string, o: { n: number; est: (i: number) => number; real: (i: number) => number; transient?: (i: number) => number; ext: (t: number) => number; loadMs: number; high: number; moveEvery?: number; steps?: number }) {
  const clock = new FakeClock(), net = slowNet(clock, 30);
  let working = 0, mostWorking = 0, real = 0, ext = 0, worstExcess = -Infinity, worstPre = -Infinity, samples = 0, over = 0, scratch = 0;
  const own = new Map<string, number>(); const specs: UnitSpec[] = [];
  const m = new ResourceManager<void>({ fetch: net.fetch, clock, par: 6, ...UP, budget: { high: o.high, low: o.high * 0.9 }, ledgerTotal: () => real + ext + scratch,
    load: async (u) => { const i = Number(u.id.slice(1)); const tr = o.transient?.(i) ?? 0; scratch += tr; working++; mostWorking = Math.max(mostWorking, working); await clock.advance(0); await new Promise<void>((r) => clock.later(o.loadMs, r)); const b = o.real(i); real += b; own.set(u.id, b); scratch -= tr; working--; },
    unload: (u) => { real -= own.get(u.id) ?? 0; own.delete(u.id); }, bytesOf: (u) => own.get(u.id) ?? 0 });
  for (let i = 0; i < o.n; i++) { const s = unit('a' + i, { gpuBytes: o.est(i), ...(o.transient ? { transient: o.transient(i) } : {}) }); specs.push(s); m.register(s); }
  m.firstPictureDone();
  const want = (k: number) => new Map(specs.filter((_, i) => ((i + k) % 3) !== 0 || rnd() < 0.3).map((s, i) => [s.id, 1 + ((i * 7 + k) % 50)] as [string, number]));
  m.setNeeds(want(0)); m.pump();
  const steps = o.steps ?? 1500;
  return (async () => {
    for (let s = 0; s < steps; s++) {
      const t = s * 20;
      ext = o.ext(t);
      // sample BEFORE the pump: the change of other bytes has not been seen yet
      samples++; worstPre = Math.max(worstPre, real + ext + scratch - Math.max(o.high, ext));
      if (o.moveEvery && s % o.moveEvery === 0) m.setNeeds(want(s));
      m.pump();
      samples++; const x = real + ext + scratch - Math.max(o.high, ext); worstExcess = Math.max(worstExcess, x); if (x > 0) over++;
      await clock.advance(20);
      samples++; const y = real + ext + scratch - Math.max(o.high, ext); worstExcess = Math.max(worstExcess, y); if (y > 0) over++;
    }
    const maxUnit = Math.max(...specs.map((_, i) => o.real(i) + (o.transient?.(i) ?? 0)));
    console.log(`${name}: samples ${samples}, after-pump samples over max(ceiling, ext): ${over}, worst excess after pump ${worstExcess} B, worst before pump ${worstPre} B, largest unit+scratch ${maxUnit} B, ceiling ${o.high} B, most loads at once ${mostWorking}, stats ${JSON.stringify({ poolFull: (m.stats() as any).poolFull, evictions: m.stats().evictions, leaks: m.stats().leaks })}`);
    return { worstExcess, maxUnit, mostWorking };
  })();
}

for (const up of [{ uploads: 1 }, { uploads: 4, uploadBytes: true }]) {
  const tag = up.uploads === 1 ? '(one load)' : '(uploadBytes, 4)';
test(tag + ' ' + 'A external swings randomly (0..1.2x ceiling), honest estimates', async () => {
  UP = up; seed = 11;
  const r = await run('A', { n: 60, est: () => 100, real: () => 100, ext: () => Math.floor(rnd() * 2400), loadMs: 40, high: 2000, moveEvery: 25 });
  expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
});
test(tag + ' ' + 'B real bytes 3x the estimate (est 100, real 300)', async () => {
  UP = up; seed = 11;
  const r = await run('B', { n: 60, est: () => 100, real: () => 300, ext: (t) => (t % 1000 < 500 ? 800 : 0), loadMs: 40, high: 2000, moveEvery: 25 });
  expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
});
test(tag + ' ' + 'C one large unit near the bound (1800 of 2000) plus small ones, scratch 600', async () => {
  UP = up; seed = 11;
  const r = await run('C', { n: 40, est: (i) => (i === 0 ? 1800 : 40), real: (i) => (i === 0 ? 1800 : 40), transient: (i) => (i === 0 ? 600 : 10), ext: (t) => (t % 700 < 300 ? 150 : 0), loadMs: 60, high: 2000, moveEvery: 15 });
  expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
});
test(tag + ' ' + 'D many small units (400 x 7 B), fast camera', async () => {
  UP = up; seed = 11;
  const r = await run('D', { n: 400, est: () => 7, real: () => 7, ext: (t) => 500 + (t % 300), loadMs: 5, high: 2000, moveEvery: 3 });
  expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
});
test(tag + ' ' + 'E estimate lies wildly: est 10, real 1500 (one unit can push the ledger 1490 B over)', async () => {
  UP = up; seed = 11;
  const r = await run('E', { n: 30, est: () => 10, real: (i) => (i % 5 === 0 ? 1500 : 10), ext: () => 0, loadMs: 40, high: 2000, moveEvery: 50 });
  expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
});
  test(tag + ' F (B2.1) mixed sizes: one 1200 B unit with scratch 400, the rest 30-90 B; the other bytes swing', async () => {
    UP = up; seed = 11;
    const r = await run('F', { n: 80, est: (i) => (i === 0 ? 1200 : 30 + (i % 7) * 10), real: (i) => (i === 0 ? 1200 : 30 + (i % 7) * 10), transient: (i) => (i === 0 ? 400 : 5), ext: (t) => (t % 900 < 400 ? 600 : 100), loadMs: 60, high: 2000, moveEvery: 10 });
    expect(r.worstExcess).toBeLessThanOrEqual(r.maxUnit);
    if (up.uploads > 1) expect(r.mostWorking).toBeGreaterThan(1);
  });
}
