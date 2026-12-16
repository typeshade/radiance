// Pools: one large GPU buffer each, sub-allocated in ranges (stage B1: geometry and instances). A range is
// entered in the ledger under the unit that holds it (its owner), so a unit's bytes are its ranges; the part of
// the buffer no range holds is the pool's slack, an external amount of category `pools`. The ledger's total
// is the buffer's size either way. A freed range is reused (first fit, neighbours merged). A pool that has
// no room refuses with an out-of-memory error: the resource manager lowers its budget and evicts.
import type { Category } from './ledger.ts';
import { OutOfMemory } from './allocator.ts';

/** First-fit ranges over [0, size), in units of `align` bytes. Pure. */
export class Ranges {
  #free: [number, number][];   // sorted [start, end) of free space
  #used = 0;
  #high = 0;
  #size: number;
  constructor(size: number, readonly align = 4) { this.#size = size; this.#free = size > 0 ? [[0, size]] : []; }
  get size(): number { return this.#size; }
  /** make the space `size` long (B2: a slot pool grows and shrinks in steps); a shrink keeps every range in use */
  resize(size: number): void {
    if (size === this.#size) return;
    if (size < this.#high) throw new Error(`ranges: cannot shrink to ${size} below the high mark ${this.#high}`);
    const last = this.#free[this.#free.length - 1];
    if (size > this.#size) { if (last && last[1] === this.#size) last[1] = size; else this.#free.push([this.#size, size]); }
    else if (last && last[1] === this.#size) { if (size > last[0]) last[1] = size; else this.#free.pop(); }
    this.#size = size;
  }
  get used(): number { return this.#used; }
  /** the end of the highest range in use (a kernel over the pool runs to here) */
  get high(): number { return this.#high; }
  get freeRuns(): number { return this.#free.length; }
  alloc(bytes: number): number | null {
    const n = Math.max(Math.ceil(bytes / this.align) * this.align, this.align);
    for (let i = 0; i < this.#free.length; i++) {
      const f = this.#free[i]!;
      if (f[1] - f[0] >= n) { const at = f[0]; f[0] += n; if (f[0] === f[1]) this.#free.splice(i, 1); this.#used += n; this.#high = Math.max(this.#high, at + n); return at; }
    }
    return null;
  }
  free(at: number, bytes: number): void {
    const n = Math.max(Math.ceil(bytes / this.align) * this.align, this.align), end = at + n;
    let i = 0; while (i < this.#free.length && this.#free[i]![0] < at) i++;
    const prev = this.#free[i - 1], next = this.#free[i];
    if ((prev && prev[1] > at) || (next && next[0] < end)) throw new Error(`range ${at}+${n} is not in use`);
    if (prev && prev[1] === at) { prev[1] = end; if (next && next[0] === end) { prev[1] = next[1]; this.#free.splice(i, 1); } }
    else if (next && next[0] === end) next[0] = at;
    else this.#free.splice(i, 0, [at, end]);
    this.#used -= n;
    const last = this.#free[this.#free.length - 1];
    if (last && last[1] === this.size && last[0] < this.#high) this.#high = last[0];
    else if (this.#used === 0) this.#high = 0;
  }
}

export interface PoolHost {
  buffer(size: number, usage: number, category: Category, owner: string, label?: string, counted?: number): GPUBuffer;
  range(bytes: number, category: Category, owner: string, label?: string, onFree?: () => void): object;
  free(h: object): void;
  readonly ledger: { setExternal(key: string, category: Category, bytes: number): void };
}
export interface PoolRange { readonly at: number; readonly bytes: number; readonly h: object; readonly owner: string }

/** A pool could not give a range: it is full (its chunks hold no room and it may not grow under the ceiling, or
 *  it is at its chunk limit). Not the device's out-of-memory: the manager evicts by its normal rule and the unit
 *  tries again. `free`: the bytes the pool's chunks hold no range in (room scattered in pieces when >= bytes). */
export class PoolFull extends Error {
  readonly poolFull = true;
  constructor(message: string, readonly pool: string, readonly bytes: number, readonly free: number) { super(message); }
}

/** the page of the page pools: 64 KiB, the size of a B3 cluster page */
export const PAGE = 65536;

interface Chunk {
  readonly buf: GPUBuffer;
  /** per page: 0 free, 1 part of a large range, 2 a page shared by small ranges */
  readonly pages: Uint8Array;
  /** the small pages: their ranges (offsets inside the page) */
  readonly small: Map<number, Ranges>;
  freePages: number;
  live: number;
}
export interface PageRange { readonly buffer: GPUBuffer; readonly at: number; readonly bytes: number; readonly h: object; readonly owner: string }
export interface PageHost extends PoolHost {
  /** whether a new chunk of `bytes` may be made now (the ledger stays under the ceiling); absent: always */
  canGrow?(bytes: number): boolean;
}
export interface PagePoolStats { chunks: number; bytes: number; used: number; slack: number; smallPages: number; largePages: number; refusals: number; refusedWithRoom: number; grown: number; released: number }

/** Fixed-size chunks (`chunkBytes`, a whole number of 64 KiB pages), made on demand and let go when empty.
 *  A range of at most `small` bytes shares a page with other small ranges (first fit inside the page); a larger
 *  one takes whole contiguous pages of one chunk. So a freed range leaves whole pages or room in a shared page,
 *  never a hole of odd size between pages, and a chunk holds B3's cluster pages unchanged. The chunks are tried
 *  in the order they were made (the first ones fill, the last ones empty and go). A range never spans chunks:
 *  a draw binds its chunk's buffer. Each range is entered under its owner; the rest of the chunks is the pool's
 *  slack, an external amount of category `pools` set as it changes. */
export class PagePool {
  readonly chunks: Chunk[] = [];
  readonly pagesPer: number;
  #live = new Map<object, { r: PageRange; c: Chunk; page: number; pages: number; small: boolean; off: number; n: number }>();
  #used = 0;
  readonly stats: PagePoolStats = { chunks: 0, bytes: 0, used: 0, slack: 0, smallPages: 0, largePages: 0, refusals: 0, refusedWithRoom: 0, grown: 0, released: 0 };
  constructor(private readonly host: PageHost, readonly name: string, readonly chunkBytes: number, readonly usage: number, readonly category: Category,
    readonly align = 4, readonly o: { maxChunks?: number; small?: number } = {}) {
    if (chunkBytes % PAGE) throw new Error(`pool ${name}: a chunk is a whole number of ${PAGE} B pages`);
    this.pagesPer = chunkBytes / PAGE;
    this.#slack();
  }
  get small(): number { return this.o.small ?? PAGE - this.align; }
  get used(): number { return this.#used; }
  get bytes(): number { return this.chunks.length * this.chunkBytes; }
  get live(): number { return this.#live.size; }
  #slack(): void {
    const s = this.stats; s.chunks = this.chunks.length; s.bytes = this.bytes; s.used = this.#used; s.slack = this.bytes - this.#used;
    this.host.ledger.setExternal('pool slack ' + this.name, 'pools', s.slack);
  }
  #grow(): Chunk | null {
    if (this.o.maxChunks !== undefined && this.chunks.length >= this.o.maxChunks) return null;
    if (this.host.canGrow && !this.host.canGrow(this.chunkBytes)) return null;
    const buf = this.host.buffer(this.chunkBytes, this.usage, this.category, 'pool:' + this.name, `${this.name} chunk`, 0);
    const c: Chunk = { buf, pages: new Uint8Array(this.pagesPer), small: new Map(), freePages: this.pagesPer, live: 0 };
    this.chunks.push(c); this.stats.grown++;
    return c;
  }
  #release(c: Chunk): void {
    const i = this.chunks.indexOf(c); if (i < 0) return;
    this.chunks.splice(i, 1); this.host.free(c.buf); this.stats.released++;
  }
  /** contiguous free pages of a chunk, first fit */
  #run(c: Chunk, k: number): number {
    if (c.freePages < k) return -1;
    for (let p = 0, run = 0; p < this.pagesPer; p++) { run = c.pages[p] === 0 ? run + 1 : 0; if (run === k) return p - k + 1; }
    return -1;
  }
  /** a free page for sharing, from the top of the chunk down (shared pages gather at the top, runs of whole pages stay free below) */
  #top(c: Chunk): number {
    if (!c.freePages) return -1;
    for (let p = this.pagesPer - 1; p >= 0; p--) if (c.pages[p] === 0) return p;
    return -1;
  }
  /** a range of `bytes` for `owner`; throws PoolFull when the pool has no room and may not grow */
  alloc(bytes: number, owner: string): PageRange {
    const A = this.align, n = Math.max(Math.ceil(bytes / A) * A, A);
    if (n > this.chunkBytes - A) throw new Error(`pool ${this.name}: a range of ${bytes} B does not fit a chunk of ${this.chunkBytes} B`);
    let c: Chunk | null = null, page = -1, pages = 0, off = 0; const small = n <= this.small;
    if (small) {
      // a shared page with room, else a free page made shared
      for (const ch of this.chunks) {
        for (const [p, r] of ch.small) { if (r.size - r.used < n) continue; const at = r.alloc(n); if (at !== null) { c = ch; page = p; off = at; break; } }
        if (c) break;
      }
      if (!c) {
        for (const ch of this.chunks) { const p = this.#top(ch); if (p >= 0) { c = ch; page = p; break; } }
        if (!c) { c = this.#grow(); page = this.pagesPer - 1; }
        if (c) {
          const base = page * PAGE, pad = (A - (base % A)) % A, r = new Ranges(PAGE - pad - ((PAGE - pad) % A), A);
          c.pages[page] = 2; c.freePages--; c.small.set(page, r); this.stats.smallPages++;
          off = r.alloc(n)!;
        }
      }
      pages = 1;
    } else {
      // whole pages: room for the range after its start is aligned
      for (const ch of this.chunks) { const k = Math.ceil((n + A) / PAGE), p = this.#run(ch, k); if (p >= 0) { c = ch; page = p; pages = k; break; } }
      if (!c) { pages = Math.ceil((n + A) / PAGE); c = this.#grow(); page = 0; }
      if (c) { for (let p = page; p < page + pages; p++) c.pages[p] = 1; c.freePages -= pages; this.stats.largePages += pages; }
    }
    if (!c) {
      this.stats.refusals++; const free = this.bytes - this.#used; if (free >= n) this.stats.refusedWithRoom++;
      throw new PoolFull(`pool ${this.name}: no room for ${bytes} B (${this.chunks.length} chunks of ${this.chunkBytes} B, ${free} B free in pieces) and no new chunk under the ceiling`, this.name, n, free);
    }
    const base = page * PAGE, pad = (A - (base % A)) % A, at = base + pad + (small ? off : 0);
    const key = { range: this.name };
    // the range goes back to the pool however its entry leaves the ledger: free(), the owner's unload (freeOwner),
    // or the manager freeing a failed run's allocations
    const h = this.host.range(n, this.category, owner, this.name, () => this.#back(key));
    const r: PageRange = { buffer: c.buf, at, bytes: n, h, owner };
    this.#live.set(key, { r, c, page, pages, small, off, n }); this.#keyOf.set(r, key);
    c.live++; this.#used += n; this.#slack();
    return r;
  }
  #keyOf = new WeakMap<PageRange, object>();
  #back(key: object): void {
    const e = this.#live.get(key); if (!e) return;
    this.#live.delete(key);
    const c = e.c;
    if (e.small) {
      const r = c.small.get(e.page)!; r.free(e.off, e.n);
      if (r.used === 0) { c.small.delete(e.page); c.pages[e.page] = 0; c.freePages++; this.stats.smallPages--; }
    } else { for (let p = e.page; p < e.page + e.pages; p++) c.pages[p] = 0; c.freePages += e.pages; this.stats.largePages -= e.pages; }
    c.live--; this.#used -= e.n;
    if (c.live === 0) this.#release(c);
    this.#slack();
  }
  free(r: PageRange): void { const k = this.#keyOf.get(r); if (k && this.#live.has(k)) this.host.free(r.h); }
  has(r: PageRange): boolean { const k = this.#keyOf.get(r); return !!k && this.#live.has(k); }
}

export class Pool {
  readonly buffer: GPUBuffer;
  readonly ranges: Ranges;
  #live = new Set<PoolRange>();
  constructor(private readonly host: PoolHost, readonly name: string, size: number, usage: number, readonly category: Category, align = 4) {
    this.buffer = host.buffer(size, usage, category, 'pool:' + name, name, 0);
    this.ranges = new Ranges(Math.max(Math.ceil(size / 4) * 4, 16), align);
    this.#slack();
  }
  #slack(): void { this.host.ledger.setExternal('pool slack ' + this.name, 'pools', this.ranges.size - this.ranges.used); }
  /** a range of `bytes` for `owner`; throws OutOfMemory when the pool has no room */
  alloc(bytes: number, owner: string): PoolRange {
    const at = this.ranges.alloc(bytes);
    if (at === null) throw new OutOfMemory(`pool ${this.name}: no room for ${bytes} B (${this.ranges.used} of ${this.ranges.size} B used, ${this.ranges.freeRuns} free runs)`);
    const n = Math.max(Math.ceil(bytes / this.ranges.align) * this.ranges.align, this.ranges.align);
    // the range goes back to the pool however its entry leaves the ledger: Pool.free, the owner's unload
    // (freeOwner), or the manager freeing a failed run's allocations
    const r: PoolRange = { at, bytes: n, owner, h: this.host.range(n, this.category, owner, this.name, () => { if (this.#live.delete(r)) { this.ranges.free(at, n); this.#slack(); } }) };
    this.#live.add(r); this.#slack(); return r;
  }
  free(r: PoolRange): void { if (this.#live.has(r)) this.host.free(r.h); }
  has(r: PoolRange): boolean { return this.#live.has(r); }
  get live(): number { return this.#live.size; }
}

export interface SlotHost {
  /** whether the slot buffers may take `bytes` more now (the ledger stays under the ceiling); absent: always */
  canGrow?(bytes: number): boolean;
  /** make the slot buffers `slots` long, keeping slots [0, keep) (a GPU copy) */
  resize(slots: number, keep: number): void;
  range(bytes: number, category: Category, owner: string, label?: string, onFree?: () => void): object;
  free(h: object): void;
  readonly ledger: { setExternal(key: string, category: Category, bytes: number): void };
}
export interface SlotRange { readonly at: number; readonly count: number; readonly bytes: number; readonly h: object; readonly owner: string }

/** Slots of one buffer that a kernel indexes as a whole (the instances: the culling kernel and the draws read
 *  `insts[slot]`), so its chunks cannot be separate buffers: the buffer is a whole number of `step` slots, made
 *  `step` larger when a range does not fit (the slots in use are copied on the GPU) and `step` smaller when its
 *  top two steps hold no slot in use (one empty step is kept, so a unit coming and going does not resize it each
 *  time). Ranges are first fit from slot 0, so the top empties as units go; a range high in the buffer keeps it
 *  long (no compaction: stated in README). A grow the ceiling refuses throws PoolFull. Each range is entered
 *  under its owner (`bytesPer` a slot); the free slots are the pool's slack, category `pools`. */
export class SlotPool {
  readonly ranges: Ranges;
  readonly stats = { grown: 0, shrunk: 0, refusals: 0, refusedWithRoom: 0 };
  #live = new Set<SlotRange>();
  constructor(private readonly host: SlotHost, readonly name: string, readonly step: number, readonly bytesPer: number, readonly category: Category) {
    this.ranges = new Ranges(0, 1); this.#slack();
  }
  get slots(): number { return this.ranges.size; }
  get bytes(): number { return this.ranges.size * this.bytesPer; }
  get live(): number { return this.#live.size; }
  /** the end of the highest slot in use (the culling kernel runs to here) */
  get high(): number { return this.ranges.high; }
  #slack(): void { this.host.ledger.setExternal('pool slack ' + this.name, 'pools', (this.ranges.size - this.ranges.used) * this.bytesPer); }
  alloc(count: number, owner: string): SlotRange {
    let at = this.ranges.alloc(count);
    if (at === null) {
      // grow by whole steps until the range fits at the top
      const size = this.ranges.size, lastFree = Math.max(size - this.#topFree(), 0);
      const want = Math.ceil((lastFree + count) / this.step) * this.step;
      if (this.host.canGrow && !this.host.canGrow((want - size) * this.bytesPer)) {
        this.stats.refusals++; const free = size - this.ranges.used; if (free >= count) this.stats.refusedWithRoom++;
        throw new PoolFull(`pool ${this.name}: no room for ${count} slots (${size} slots, ${free} free in pieces) and no ${want - size} more under the ceiling`, this.name, count * this.bytesPer, free * this.bytesPer);
      }
      this.host.resize(want, this.ranges.high); this.ranges.resize(want); this.stats.grown++;
      at = this.ranges.alloc(count)!;
    }
    const r: SlotRange = { at, count, bytes: count * this.bytesPer, owner, h: this.host.range(count * this.bytesPer, this.category, owner, this.name, () => this.#back(r)) };
    this.#live.add(r); this.#slack(); return r;
  }
  /** the free slots at the top of the buffer */
  #topFree(): number { return this.ranges.size - this.ranges.high; }
  #back(r: SlotRange): void {
    if (!this.#live.delete(r)) return;
    this.ranges.free(r.at, r.count);
    const keep = Math.ceil(this.ranges.high / this.step) * this.step + this.step;
    // an empty pool lets its buffer go; else it keeps one empty step above the highest slot in use
    const to = this.ranges.used === 0 ? 0 : keep + this.step <= this.ranges.size ? keep : -1;
    if (to >= 0 && to < this.ranges.size) { this.host.resize(to, this.ranges.high); this.ranges.resize(to); this.stats.shrunk++; }
    this.#slack();
  }
  free(r: SlotRange): void { if (this.#live.has(r)) this.host.free(r.h); }
}

/** Fixed-size chunks (`chunkBytes`) made on demand and let go when empty, each a first-fit range space (B1's
 *  ranges, one per chunk; neighbours merged). A range never spans chunks; the chunks are tried in the order they
 *  were made. Same host, owners, slack and PoolFull as PagePool; what differs is the layout inside a chunk:
 *  ranges of any size side by side (no page rounding), so less is lost inside a chunk, and holes of odd size can
 *  form between ranges (measured against PagePool in pool.test.ts). A 64 KiB cluster page is a range of 64 KiB. */
export class ChunkPool {
  readonly chunks: { readonly buf: GPUBuffer; readonly ranges: Ranges; live: number }[] = [];
  readonly stats: PagePoolStats = { chunks: 0, bytes: 0, used: 0, slack: 0, smallPages: 0, largePages: 0, refusals: 0, refusedWithRoom: 0, grown: 0, released: 0 };
  #live = new Map<object, { r: PageRange; c: ChunkPool['chunks'][number]; n: number }>();
  #keyOf = new WeakMap<PageRange, object>();
  #used = 0;
  constructor(private readonly host: PageHost, readonly name: string, readonly chunkBytes: number, readonly usage: number, readonly category: Category, readonly align = 4, readonly o: { maxChunks?: number } = {}) { this.#slack(); }
  get used(): number { return this.#used; }
  get bytes(): number { return this.chunks.length * this.chunkBytes; }
  get live(): number { return this.#live.size; }
  #slack(): void {
    const s = this.stats; s.chunks = this.chunks.length; s.bytes = this.bytes; s.used = this.#used; s.slack = this.bytes - this.#used;
    this.host.ledger.setExternal('pool slack ' + this.name, 'pools', s.slack);
  }
  alloc(bytes: number, owner: string): PageRange {
    const A = this.align, n = Math.max(Math.ceil(bytes / A) * A, A);
    if (n > this.chunkBytes) throw new Error(`pool ${this.name}: a range of ${bytes} B does not fit a chunk of ${this.chunkBytes} B`);
    let c: ChunkPool['chunks'][number] | null = null, at: number | null = null;
    for (const ch of this.chunks) { if (ch.ranges.size - ch.ranges.used < n) continue; at = ch.ranges.alloc(n); if (at !== null) { c = ch; break; } }
    if (!c && (this.o.maxChunks === undefined || this.chunks.length < this.o.maxChunks) && (!this.host.canGrow || this.host.canGrow(this.chunkBytes))) {
      c = { buf: this.host.buffer(this.chunkBytes, this.usage, this.category, 'pool:' + this.name, `${this.name} chunk`, 0), ranges: new Ranges(this.chunkBytes - (this.chunkBytes % A), A), live: 0 };
      this.chunks.push(c); this.stats.grown++; at = c.ranges.alloc(n);
    }
    if (!c || at === null) {
      this.stats.refusals++; const free = this.bytes - this.#used; if (free >= n) this.stats.refusedWithRoom++;
      throw new PoolFull(`pool ${this.name}: no room for ${bytes} B (${this.chunks.length} chunks of ${this.chunkBytes} B, ${free} B free in pieces) and no new chunk under the ceiling`, this.name, n, free);
    }
    const key = { range: this.name }, h = this.host.range(n, this.category, owner, this.name, () => this.#back(key));
    const r: PageRange = { buffer: c.buf, at, bytes: n, h, owner };
    this.#live.set(key, { r, c, n }); this.#keyOf.set(r, key); c.live++; this.#used += n; this.#slack();
    return r;
  }
  #back(key: object): void {
    const e = this.#live.get(key); if (!e) return;
    this.#live.delete(key); e.c.ranges.free(e.r.at, e.n); e.c.live--; this.#used -= e.n;
    if (e.c.live === 0) { const i = this.chunks.indexOf(e.c); if (i >= 0) { this.chunks.splice(i, 1); this.host.free(e.c.buf); this.stats.released++; } }
    this.#slack();
  }
  free(r: PageRange): void { const k = this.#keyOf.get(r); if (k && this.#live.has(k)) this.host.free(r.h); }
  has(r: PageRange): boolean { const k = this.#keyOf.get(r); return !!k && this.#live.has(k); }
}
