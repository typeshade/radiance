import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, Ranges, PagePool, ChunkPool, SlotPool, PoolFull, PAGE, type PageRange, type PageSlotRange, type SlotRange } from './pool.ts';
import { Allocator } from './allocator.ts';
import { Ledger } from './ledger.ts';

test('ranges: first fit, reuse, neighbours merged, high mark follows', () => {
  const r = new Ranges(100, 4);
  const a = r.alloc(10)!, b = r.alloc(20)!, c = r.alloc(30)!;
  expect([a, b, c]).toEqual([0, 12, 32]);
  expect(r.high).toBe(64);
  r.free(b, 20); expect(r.alloc(8)).toBe(12);          // reuse of a freed range
  expect(r.alloc(80)).toBeNull();                      // no room
  r.free(c, 30); expect(r.high).toBe(20);             // the top range went: the high mark comes down
  r.free(a, 10); r.free(12, 8); expect(r.used).toBe(0); expect(r.freeRuns).toBe(1); expect(r.high).toBe(0);
  expect(() => r.free(0, 4)).toThrow();               // a range not in use
});

test('ranges: random alloc/free keeps the books', () => {
  const r = new Ranges(1 << 16, 16), live: [number, number][] = []; let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 20000; i++) {
    if (live.length && rnd() < 0.45) { const [at, n] = live.splice(Math.floor(rnd() * live.length), 1)[0]!; r.free(at, n); }
    else { const n = 1 + Math.floor(rnd() * 2000), at = r.alloc(n); if (at !== null) { for (const [a2, n2] of live) expect(at + Math.ceil(n / 16) * 16 <= a2 || a2 + Math.ceil(n2 / 16) * 16 <= at).toBe(true); live.push([at, n]); } }
    expect(r.used).toBe(live.reduce((s, [, n]) => s + Math.ceil(n / 16) * 16, 0));
  }
});

test('pool: the ledger holds the buffer size; ranges under their owners; freeOwner returns the range', () => {
  const alloc = new Allocator(new Ledger(Infinity)), L = alloc.ledger;
  const host = {
    ledger: L,
    buffer: (size: number, _u: number, cat: 'geometry', owner: string, label = '', counted = size) => alloc.add({ size } as unknown as GPUBuffer, counted, cat, owner, label, () => {}),
    range: (bytes: number, cat: 'geometry', owner: string, label = '', onFree: () => void = () => {}) => alloc.add({ r: 1 }, bytes, cat, owner, label, onFree),
    free: (h: object) => alloc.free(h),
  };
  const p = new Pool(host, 'geo', 1000, 0, 'geometry');
  expect(L.total).toBe(1000);
  const a = p.alloc(100, 'unit:a'); p.alloc(200, 'unit:b');
  expect(L.total).toBe(1000); expect(alloc.bytesOf('unit:a')).toBe(100); expect(alloc.bytesOf('unit:b')).toBe(200);
  alloc.freeOwner('unit:b'); expect(p.ranges.used).toBe(100); expect(L.total).toBe(1000);
  p.free(a); expect(p.ranges.used).toBe(0); expect(p.live).toBe(0); expect(L.total).toBe(1000);
  expect(() => { p.alloc(600, 'x'); p.alloc(600, 'y'); }).toThrow(/no room/);
});

// ---- stage B2: page pools (fixed-size chunks made on demand, let go when empty)
const pageHost = (ceiling: number) => {
  const alloc = new Allocator(new Ledger(Infinity)), L = alloc.ledger;
  let bufs = 0;
  return {
    alloc, L, get bufs() { return bufs; },
    ledger: L,
    canGrow: (bytes: number) => L.total + bytes <= ceiling,
    buffer: (size: number, _u: number, cat: 'geometry', owner: string, label = '', counted = size) => { bufs++; return alloc.add({ size } as unknown as GPUBuffer, counted, cat, owner, label, () => { bufs--; }); },
    range: (bytes: number, cat: 'geometry', owner: string, label = '', onFree: () => void = () => {}) => alloc.add({ r: 1 }, bytes, cat, owner, label, onFree),
    free: (h: object) => alloc.free(h),
  };
};

test('page pool: a full page takes one slot, chunks on demand, ranges under owners, slack external, an empty chunk goes, pool-full is not out-of-memory', () => {
  const host = pageHost(2 * 4 * PAGE), p = new PagePool(host, 'v', 4 * PAGE, 0, 'geometry', 12, { sub: 0 });
  expect(host.L.total).toBe(0); expect(p.chunks.length).toBe(0);
  const a = p.alloc(65532, 'u:a');
  expect(p.chunks.length).toBe(1); expect(host.L.total).toBe(4 * PAGE); expect(host.alloc.bytesOf('u:a')).toBe(65532);
  expect([a.slot, a.off, a.at]).toEqual([0, 0, 0]);
  const more = [p.alloc(PAGE, 'u:b'), p.alloc(PAGE, 'u:b'), p.alloc(PAGE, 'u:b')];     // four full pages: one chunk, 100 % used
  expect(more.map((r) => r.at)).toEqual([PAGE, 2 * PAGE, 3 * PAGE]); expect(p.chunks.length).toBe(1);
  const c = p.alloc(100, 'u:c'); expect(p.chunks.length).toBe(2);   // no sub-allocation: a small page takes a whole slot
  expect(() => p.alloc(PAGE + 1, 'u:x')).toThrow(/more than one 65536 B slot/);
  for (let i = 0; i < 3; i++) p.alloc(PAGE, 'u:d');
  let err: unknown = null; try { p.alloc(PAGE, 'u:e'); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(PoolFull); expect((err as { oom?: boolean }).oom).toBeUndefined();
  expect(host.L.total).toBe(2 * 4 * PAGE); expect(p.stats.refusals).toBe(1); expect(p.stats.refusedWithRoom).toBe(0);
  host.alloc.freeOwner('u:d'); expect(p.chunks.length).toBe(2);
  p.free(c); expect(p.chunks.length).toBe(1); expect(host.L.total).toBe(4 * PAGE);
  host.alloc.freeOwner('u:b'); p.free(a); expect(p.chunks.length).toBe(0); expect(host.L.total).toBe(0); expect(host.bufs).toBe(0);
  expect(p.live).toBe(0); expect(p.stats.largePages).toBe(0);
});

test('page pool with sub-allocation: small pages share a slot by class, offsets aligned inside the slot', () => {
  const host = pageHost(Infinity), p = new PagePool(host, 'v', 4 * PAGE, 0, 'geometry', 12, { sub: 5 });
  expect(p.small).toBe(32760);   // 32 KiB rounded down to 12
  const r = Array.from({ length: 32 }, () => p.alloc(1000, 'u:s'));   // class 5: 2040 B pieces, 32 a slot
  expect(new Set(r.map((x) => x.slot)).size).toBe(1); expect(p.stats.smallPages).toBe(1);
  expect(r.map((x) => x.off).sort((x, y) => x - y)).toEqual(Array.from({ length: 32 }, (_, i) => i * 2040));
  for (const x of r) expect(x.off % 12).toBe(0);
  const h = p.alloc(32760, 'u:h'), h2 = p.alloc(32760, 'u:h');   // class 1: two halves of one slot
  expect(h.slot).toBe(h2.slot); expect(h.slot).not.toBe(r[0]!.slot); expect(p.stats.smallPages).toBe(2);
  const w = p.alloc(32772, 'u:w'); expect(w.off).toBe(0); expect(p.stats.largePages).toBe(1);   // more than half: a whole slot
  p.free(r[5]!); const again = p.alloc(10, 'u:t'); expect([again.slot, again.off]).toEqual([r[5]!.slot, r[5]!.off]);   // the freed piece is reused
  host.alloc.freeOwner('u:s'); host.alloc.freeOwner('u:t'); host.alloc.freeOwner('u:h'); p.free(w);
  expect(p.chunks.length).toBe(0); expect(host.L.total).toBe(0); expect(p.stats.smallPages).toBe(0);
});

test('page pool: random alloc/free keeps the books (no two ranges meet, used and slack add up)', () => {
  for (const sub of [0, 5]) {
    const host = pageHost(16 * 4 * PAGE), p = new PagePool(host, 'v', 4 * PAGE, 0, 'geometry', 12, { sub });
    let seed = 5; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const live: PageSlotRange[] = [];
    for (let i = 0; i < 20000; i++) {
      if (live.length && rnd() < 0.45) { const j = Math.floor(rnd() * live.length), x = live[j]!; live[j] = live[live.length - 1]!; live.pop(); p.free(x); }
      else { try { live.push(p.alloc(1 + Math.floor(rnd() * PAGE), 'u' + i)); } catch (e) { if (!(e instanceof PoolFull)) throw e; } }
      if (i % 500 === 0) {
        const by = new Map<GPUBuffer, PageSlotRange[]>(); for (const x of live) by.set(x.buffer, [...(by.get(x.buffer) ?? []), x]);
        for (const xs of by.values()) { xs.sort((a, b) => a.at - b.at); for (let k = 1; k < xs.length; k++) expect(xs[k - 1]!.at + xs[k - 1]!.bytes).toBeLessThanOrEqual(xs[k]!.at); }
        for (const x of live) { expect(x.off % 12).toBe(0); expect(x.off + x.bytes).toBeLessThanOrEqual(PAGE); expect(x.at).toBe(x.slot * PAGE + x.off); }
      }
      expect(p.used).toBe(live.reduce((s, x) => s + x.bytes, 0)); expect(host.L.total).toBe(p.bytes);
    }
    for (const x of live) p.free(x);
    expect(p.chunks.length).toBe(0); expect(host.L.total).toBe(0);
  }
});

// Item B2.1-4: the pool for B3's cluster pages. The size distribution is the store's: each mesh LOD file's GPU bytes
// (vertices 12 B + indices 4 B; src/store/fixtures/lod_bytes.json, 193 files, from D:/poc/forest/site's catalog) cut
// into 64 KiB cluster pages: 759 pages, 566 full (74.6 %), 193 tails, 89 of them <= 32 KiB. A page is drawn at
// random from that list. 10^5 operations under a 48 MiB ceiling, 4 MiB chunks: alloc 60 %, free 40 % (and always
// free above 85 % of the ceiling). Waste: the chunks' bytes no range holds over the chunks' bytes, sampled while
// the ranges hold more than half the ceiling. Cost: the clock (performance.now, in ns) around each alloc and free (a host that only
// keeps the callback, so the pool's own work is timed).
const PAGES = (() => {
  const files = (JSON.parse(readFileSync(join(import.meta.dir, '../store/fixtures/lod_bytes.json'), 'utf8')) as { files: number[] }).files, out: number[] = [];
  for (const b of files) { for (let i = 0; i < Math.floor(b / PAGE); i++) out.push(PAGE); if (b % PAGE) out.push(b % PAGE); }
  return out;
})();
/** a clock in nanoseconds (performance.now is fractional in Bun) */
const nowNs = (): number => Math.round(performance.now() * 1e6);
const pct = (a: number[], q: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]!; };
function pageChurn(kind: 'slots' | 'chunks', sub: number) {
  const CEIL = 48 << 20, CHUNK = 4 << 20;
  let seed = 11; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  let pool: PagePool | ChunkPool | null = null;
  const host = {
    ledger: { setExternal() {} }, canGrow: (b: number) => pool!.bytes + b <= CEIL,
    buffer: () => ({}) as GPUBuffer, range: (_n: number, _c: unknown, _o: string, _l?: string, onFree?: () => void) => ({ onFree }), free: (h: object) => { (h as { onFree?: () => void }).onFree?.(); },
  };
  pool = kind === 'slots' ? new PagePool(host, 'v', CHUNK, 0, 'geometry', 4, { sub }) : new ChunkPool(host, 'v', CHUNK, 0, 'geometry', 4);
  const live: PageRange[] = [], tAlloc: number[] = [], tFree: number[] = [];
  let refused = 0, withRoom = 0, wasteSum = 0, wasteN = 0, worst = 0, maxBytes = 0, ops = 0;
  for (let i = 0; i < 100000; i++) {
    if (live.length && (rnd() < 0.4 || pool.used > CEIL * 0.85)) {
      const j = Math.floor(rnd() * live.length), x = live[j]!; live[j] = live[live.length - 1]!; live.pop();
      const t0 = nowNs(); pool.free(x); tFree.push(nowNs() - t0);
    } else {
      const n = PAGES[Math.floor(rnd() * PAGES.length)]!; ops++;
      const t0 = nowNs();
      try { const r = pool.alloc(n, 'u'); tAlloc.push(nowNs() - t0); live.push(r); } catch (e) { if (!(e instanceof PoolFull)) throw e; refused++; if (e.free >= e.bytes) withRoom++; }
    }
    maxBytes = Math.max(maxBytes, pool.bytes);
    if (pool.used > CEIL / 2) { const w = (pool.bytes - pool.used) / pool.bytes; wasteSum += w; wasteN++; worst = Math.max(worst, w); }
  }
  for (const x of live) pool.free(x);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / Math.max(a.length, 1);
  return { ops, refused, withRoom, mean: wasteSum / Math.max(wasteN, 1), worst, maxBytes, left: pool.bytes, grown: pool.stats.grown, released: pool.stats.released,
    allocNs: mean(tAlloc), allocP99: pct(tAlloc, 0.99), freeNs: mean(tFree), freeP99: pct(tFree, 0.99) };
}

test('page pool churn on the store\'s cluster pages: whole slots against sub-allocation and the chunk pool', () => {
  const full = PAGES.filter((n) => n === PAGE).length;
  console.log(`cluster pages of the store: ${PAGES.length} (${full} full, ${PAGES.length - full} tails; tails <= 32 KiB ${PAGES.filter((n) => n <= 32768).length}, median tail ${pct(PAGES.filter((n) => n < PAGE), 0.5)} B)`);
  const R: Record<string, ReturnType<typeof pageChurn>> = { 'slots, no sub-allocation': pageChurn('slots', 0), 'slots + sub-allocation 1 class (32 KiB)': pageChurn('slots', 1), 'slots + sub-allocation 3 classes (to 8 KiB)': pageChurn('slots', 3), 'slots + sub-allocation 5 classes (to 2 KiB)': pageChurn('slots', 5), 'chunk pool (first fit)': pageChurn('chunks', 0) };
  for (const [k, r] of Object.entries(R)) console.log(`${k}: ${r.ops} allocs, refused ${r.refused} (${r.withRoom} with room), waste while > half full mean ${(100 * r.mean).toFixed(1)} % worst ${(100 * r.worst).toFixed(1)} %, chunks max ${(r.maxBytes / 1048576).toFixed(0)} MiB made ${r.grown} let go ${r.released}; alloc ${r.allocNs.toFixed(0)} ns mean, p99 ${r.allocP99} ns; free ${r.freeNs.toFixed(0)} ns mean, p99 ${r.freeP99} ns`);
  for (const r of Object.values(R)) { expect(r.left).toBe(0); expect(r.released).toBe(r.grown); expect(r.maxBytes).toBeLessThanOrEqual(48 << 20); }
  const whole = R['slots, no sub-allocation']!, sub = R['slots + sub-allocation 5 classes (to 2 KiB)']!;
  // whole slots: the waste is the tails' rounding up to a slot, and no refusal with room beyond what that rounding holds
  expect(whole.mean).toBeLessThan(0.2); expect(sub.mean).toBeLessThanOrEqual(whole.mean);
}, 120000);

// The B2 churn of the chunk pool (the layout the meshes use): 10^5 allocations and frees of mixed sizes (the store's
// LOD sizes: median 5 kB, 90 % under 64 kB, largest 465 kB) under a ceiling. Wasted fraction: the chunks' bytes no
// range holds over the chunks' bytes, sampled while the pool is more than half full. A refusal with enough free
// space: the chunks held >= the request free, in pieces, and the pool may not grow (fragmentation). Against B1's
// one buffer of first-fit ranges of the same size.
test('chunk pool churn: 10^5 alloc/free of mixed sizes, waste and refusals with room', () => {
  const CEIL = 48 << 20, CHUNK = 4 << 20;
  const run = (kind: 'ranges' | 'chunks') => {
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const size = () => { const k = rnd(); return k < 0.6 ? 256 + Math.floor(rnd() * 16000) : k < 0.9 ? 16000 + Math.floor(rnd() * 48000) : 64000 + Math.floor(rnd() * 420000); };
    const host = pageHost(CEIL), pool = new ChunkPool(host, 'v', CHUNK, 0, 'geometry', 12), flat = new Ranges(CEIL, 12);
    const live: { r?: PageRange; at?: number; n: number }[] = [];
    let refused = 0, withRoom = 0, wasteSum = 0, wasteN = 0, worst = 0, ops = 0, maxTotal = 0;
    for (let i = 0; i < 100000; i++) {
      const used = kind !== 'ranges' ? pool.used : flat.used;
      if (live.length && (rnd() < 0.4 || used > CEIL * 0.85)) {
        const j = Math.floor(rnd() * live.length), x = live[j]!; live[j] = live[live.length - 1]!; live.pop();
        if (x.r) pool.free(x.r); else flat.free(x.at!, x.n);
      } else {
        const n = size(); ops++;
        if (kind !== 'ranges') { try { live.push({ r: pool.alloc(n, 'u' + i), n }); } catch (e) { if (!(e instanceof PoolFull)) throw e; refused++; if (e.free >= e.bytes) withRoom++; } }
        else { const at = flat.alloc(n); if (at === null) { refused++; if (CEIL - flat.used >= n) withRoom++; } else live.push({ at, n }); }
      }
      if (kind !== 'ranges') {
        maxTotal = Math.max(maxTotal, host.L.total);
        if (pool.used > CEIL / 2) { const w = (pool.bytes - pool.used) / pool.bytes; wasteSum += w; wasteN++; worst = Math.max(worst, w); }
      } else if (flat.used > CEIL / 2) { const w = (flat.high - flat.used) / flat.high; wasteSum += w; wasteN++; worst = Math.max(worst, w); }
    }
    for (const x of live) if (x.r) pool.free(x.r);
    return { refused, withRoom, ops, mean: wasteSum / Math.max(wasteN, 1), worst, maxTotal, left: host.L.total, chunks: pool.stats.grown, released: pool.stats.released };
  };
  const F = run('ranges'), K = run('chunks');
  console.log(`chunk pool (first fit inside each 4 MiB chunk): ${K.ops} allocs, refused ${K.refused} (${K.withRoom} with enough free space), waste while > half full mean ${(100 * K.mean).toFixed(1)} % worst ${(100 * K.worst).toFixed(1)} %, ledger max ${(K.maxTotal / 1048576).toFixed(1)} MiB, chunks made ${K.chunks} let go ${K.released}, ledger after all freed ${K.left} B`);
  console.log(`B1 first-fit ranges in one 48 MiB buffer, same sequence of sizes: ${F.ops} allocs, refused ${F.refused} (${F.withRoom} with enough free space), holes below the high mark mean ${(100 * F.mean).toFixed(1)} % worst ${(100 * F.worst).toFixed(1)} %`);
  // first fit inside fixed chunks; refusals with room within 2x of one buffer's
  expect(K.maxTotal).toBeLessThanOrEqual(CEIL); expect(K.left).toBe(0); expect(K.released).toBe(K.chunks);
  expect(K.withRoom).toBeLessThanOrEqual(2 * F.withRoom); expect(K.mean).toBeLessThan(0.25);
}, 120000);


const slotPool = (step: number, ceiling: number, first = 0) => {
  const sizes: number[] = []; let slots = 0;
  const host = { ledger: { setExternal() {} }, canGrow: (bytes: number) => slots + bytes <= ceiling, resize: (n: number) => { sizes.push(slots = n); },
    range: (_n: number, _c: unknown, _o: string, _l?: string, onFree?: () => void) => ({ onFree }), free: (h: object) => { (h as { onFree?: () => void }).onFree?.(); } };
  return { pool: new SlotPool(host, 'instances', step, 1, 'instances', first), sizes };
};
test('slot pool: it grows by half, so few resizes, and by what it needs under a low ceiling', () => {
  const a = slotPool(100, Infinity); for (let i = 0; i < 40; i++) a.pool.alloc(50, 'u' + i);
  expect(a.sizes).toEqual([100, 200, 300, 500, 800, 1200, 1800, 2700]);
  const b = slotPool(100, 1000); for (let i = 0; i < 20; i++) b.pool.alloc(50, 'u' + i);
  expect(b.sizes).toEqual([100, 200, 300, 500, 800, 900, 1000]);
  expect(() => b.pool.alloc(50, 'u')).toThrow(PoolFull);
});
test('slot pool: the first buffer has the room it was told of, where the ceiling lets it', () => {
  const a = slotPool(100, Infinity, 750), first = a.pool.alloc(50, 'a'); const more = a.pool.alloc(700, 'b'); expect(a.sizes).toEqual([800]);
  a.pool.free(more); expect(a.sizes).toEqual([800]); a.pool.free(first); expect(a.sizes).toEqual([800, 0]);
  const b = slotPool(100, 300, 750); b.pool.alloc(50, 'a'); expect(b.sizes).toEqual([100]);
});
test('slot pool: a run that comes and goes at the edge resizes it once, and it gets smaller when most of it is empty', () => {
  const { pool, sizes } = slotPool(100, Infinity), live = [pool.alloc(800, 'a')]; expect(sizes).toEqual([800]);
  for (let i = 0; i < 10; i++) pool.free(pool.alloc(50, 'b'));
  expect(sizes).toEqual([800, 1200]);
  live.push(pool.alloc(400, 'c')); pool.free(live[0]!); expect(sizes.length).toBe(2);   // (a run high in the buffer keeps it long)
  const low = pool.alloc(100, 'd'); pool.free(live[1]!); expect(sizes).toEqual([800, 1200, 200]);
  pool.free(low); expect(sizes[3]).toBe(0);
});

// The instance slot pool (B2): one buffer the kernels index, grown and shrunk in steps. Churn of 10^5 runs of
// placement squares' sizes (50 to 3,000 instances) under a ceiling; the slots in use are never moved.
test('slot pool churn: 10^5 alloc/free of instance runs, resizes, waste, refusals with room', () => {
  const STEP = 32768, PER = 56, CEIL = 24 * STEP * PER;
  const alloc = new Allocator(new Ledger(Infinity)), L = alloc.ledger; let bufBytes = 0, resizes = 0, maxTotal = 0;
  const host = {
    ledger: L, canGrow: (bytes: number) => L.total + bytes <= CEIL,   // the ledger holds the ranges and the slack: the buffer
    resize: (slots: number, keep: number) => { expect(keep).toBeLessThanOrEqual(slots); bufBytes = slots * PER; resizes++; },
    range: (bytes: number, cat: 'instances', owner: string, label = '', onFree: () => void = () => {}) => alloc.add({ r: 1 }, bytes, cat, owner, label, onFree),
    free: (h: object) => alloc.free(h),
  };
  const pool = new SlotPool(host, 'instances', STEP, PER, 'instances');
  let seed = 3; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const live: SlotRange[] = []; let refused = 0, withRoom = 0, ops = 0, wasteSum = 0, wasteN = 0;
  for (let i = 0; i < 100000; i++) {
    if (live.length && (rnd() < 0.45 || pool.ranges.used * PER > CEIL * 0.8)) { const j = Math.floor(rnd() * live.length), r = live[j]!; live[j] = live[live.length - 1]!; live.pop(); pool.free(r); }
    else { const n = 50 + Math.floor(rnd() * 2950); ops++; try { live.push(pool.alloc(n, 'u' + i)); } catch (e) { if (!(e instanceof PoolFull)) throw e; refused++; if (e.free >= e.bytes) withRoom++; } }
    maxTotal = Math.max(maxTotal, L.total); expect(L.total).toBe(bufBytes);
    if (pool.slots && pool.ranges.used > pool.slots / 2) { wasteSum += (pool.slots - pool.ranges.used) / pool.slots; wasteN++; }
  }
  console.log(`slot pool churn (10^5 ops, ceiling ${(CEIL / 1048576).toFixed(1)} MiB, step ${STEP} slots of ${PER} B): ${ops} allocs, refused ${refused} (${withRoom} with enough free slots), free slots while > half full mean ${(100 * wasteSum / Math.max(wasteN, 1)).toFixed(1)} %, resizes ${resizes} (grown ${pool.stats.grown}, shrunk ${pool.stats.shrunk}), ledger max ${(maxTotal / 1048576).toFixed(1)} MiB`);
  for (const r of live) pool.free(r);
  expect(pool.slots).toBe(0); expect(bufBytes).toBe(0); expect(L.total).toBe(0);
  expect(maxTotal).toBeLessThanOrEqual(CEIL + STEP * PER);
}, 120000);

// The page pool at B3's scale: 10^5 cluster pages live (6.1 GiB of slots, no GPU memory: the host makes no buffer),
// then 10^5 operations of churn at that size. Alloc and free stay O(1): the cost per operation does not grow with the
// pages held (against the 48 MiB churn above).
test('page pool at 10^5 live cluster pages: the cost per operation stays flat', () => {
  let pool: PagePool | null = null;
  const host = { ledger: { setExternal() {} }, buffer: () => ({}) as GPUBuffer, range: (_n: number, _c: unknown, _o: string, _l?: string, onFree?: () => void) => ({ onFree }), free: (h: object) => { (h as { onFree?: () => void }).onFree?.(); } };
  pool = new PagePool(host, 'clusters', 4 << 20, 0, 'geometry', 4);
  let seed = 13; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const live: PageRange[] = [], t: number[] = [];
  for (let i = 0; i < 100000; i++) live.push(pool.alloc(PAGES[Math.floor(rnd() * PAGES.length)]!, 'u'));
  for (let i = 0; i < 100000; i++) {
    const t0 = nowNs();
    if (rnd() < 0.5) { const j = Math.floor(rnd() * live.length), x = live[j]!; live[j] = live[live.length - 1]!; live.pop(); pool.free(x); }
    else live.push(pool.alloc(PAGES[Math.floor(rnd() * PAGES.length)]!, 'u'));
    t.push(nowNs() - t0);
  }
  const mean = t.reduce((s, v) => s + v, 0) / t.length;
  console.log(`page pool, ${live.length} pages live in ${pool.chunks.length} chunks of 4 MiB: an operation ${mean.toFixed(0)} ns mean, p99 ${pct(t, 0.99)} ns; waste ${(100 * (pool.bytes - pool.used) / pool.bytes).toFixed(1)} %`);
  expect(mean).toBeLessThan(20000);
  for (const x of live) pool.free(x);
  expect(pool.chunks.length).toBe(0);
}, 120000);
