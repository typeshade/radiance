import { expect, test } from 'bun:test';
import { Pool, Ranges, PagePool, ChunkPool, SlotPool, PoolFull, PAGE, type PageRange, type SlotRange } from './pool.ts';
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

test('page pool: chunks on demand, ranges under owners, slack external, an empty chunk goes, pool-full is not out-of-memory', () => {
  const host = pageHost(2 * 4 * PAGE), p = new PagePool(host, 'v', 4 * PAGE, 0, 'geometry', 12);
  expect(host.L.total).toBe(0); expect(p.chunks.length).toBe(0);
  const a = p.alloc(100, 'u:a');
  expect(p.chunks.length).toBe(1); expect(host.L.total).toBe(4 * PAGE); expect(host.alloc.bytesOf('u:a')).toBe(108);
  expect(a.at % 12).toBe(0);
  const b = p.alloc(3 * PAGE, 'u:b');     // 3 pages + alignment: 4 pages do not fit beside the shared page: a second chunk
  expect(b.at % 12).toBe(0); expect(p.chunks.length).toBe(2);
  const c = p.alloc(2 * PAGE, 'u:c'); expect(p.chunks.length).toBe(2);   // 3 pages: the free pages of the first chunk
  let err: unknown = null; try { p.alloc(3 * PAGE, 'u:d'); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(PoolFull); expect((err as { oom?: boolean }).oom).toBeUndefined();
  expect(host.L.total).toBe(2 * 4 * PAGE); expect(p.stats.refusals).toBe(1); expect(p.stats.refusedWithRoom).toBe(0);
  host.alloc.freeOwner('u:b'); expect(p.chunks.length).toBe(1); expect(host.L.total).toBe(4 * PAGE);
  p.free(a); p.free(c); expect(p.chunks.length).toBe(0); expect(host.L.total).toBe(0); expect(host.bufs).toBe(0);
  expect(p.live).toBe(0);
});

// The churn test: 10^5 allocations and frees of mixed sizes (the store's LOD sizes: median 5 kB, 90 % under 64 kB,
// largest 465 kB) under a ceiling. Wasted fraction: the chunks' bytes no range holds over the chunks' bytes, sampled
// while the pool is more than half full. A refusal with enough free space: the chunks held >= the request free, in
// pieces, and the pool may not grow (fragmentation). Against B1's one buffer of first-fit ranges of the same size.
test('page pool churn: 10^5 alloc/free of mixed sizes, waste and refusals with room', () => {
  const CEIL = 48 << 20, CHUNK = 4 << 20;
  const run = (kind: 'pages' | 'ranges' | 'chunks') => {
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const size = () => { const k = rnd(); return k < 0.6 ? 256 + Math.floor(rnd() * 16000) : k < 0.9 ? 16000 + Math.floor(rnd() * 48000) : 64000 + Math.floor(rnd() * 420000); };
    const host = pageHost(CEIL), pool = kind === 'chunks' ? new ChunkPool(host, 'v', CHUNK, 0, 'geometry', 12) : new PagePool(host, 'v', CHUNK, 0, 'geometry', 12), flat = new Ranges(CEIL, 12);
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
  const P = run('pages'), F = run('ranges'), K = run('chunks');
  console.log(`chunk pool (first fit inside each 4 MiB chunk), same sequence: ${K.ops} allocs, refused ${K.refused} (${K.withRoom} with enough free space), waste while > half full mean ${(100 * K.mean).toFixed(1)} % worst ${(100 * K.worst).toFixed(1)} %, ledger max ${(K.maxTotal / 1048576).toFixed(1)} MiB, chunks made ${K.chunks} let go ${K.released}, ledger after all freed ${K.left} B`);
  console.log(`page pool churn (10^5 ops, ceiling 48 MiB, chunk 4 MiB, page 64 KiB): ${P.ops} allocs, refused ${P.refused} (${P.withRoom} with enough free space), waste while > half full mean ${(100 * P.mean).toFixed(1)} % worst ${(100 * P.worst).toFixed(1)} %, ledger max ${(P.maxTotal / 1048576).toFixed(1)} MiB, chunks made ${P.chunks} let go ${P.released}, ledger after all freed ${P.left} B`);
  console.log(`B1 first-fit ranges in one 48 MiB buffer, same sequence of sizes: ${F.ops} allocs, refused ${F.refused} (${F.withRoom} with enough free space), holes below the high mark mean ${(100 * F.mean).toFixed(1)} % worst ${(100 * F.worst).toFixed(1)} %`);
  expect(P.maxTotal).toBeLessThanOrEqual(CEIL);
  expect(P.left).toBe(0);
  expect(P.released).toBe(P.chunks);
  expect(P.mean).toBeLessThan(0.25);
  // the layout the meshes use (B2): first fit inside fixed chunks; refusals with room within 2x of one buffer's
  expect(K.maxTotal).toBeLessThanOrEqual(CEIL); expect(K.left).toBe(0); expect(K.released).toBe(K.chunks);
  expect(K.withRoom).toBeLessThanOrEqual(2 * F.withRoom); expect(K.mean).toBeLessThan(0.25);
}, 120000);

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
