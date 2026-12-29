// Pools: one large GPU buffer each, sub-allocated in ranges (stage B1: geometry and instances), and chunked pools made
// on demand (B2: ChunkPool, SlotPool; the fixed 64 KiB slots of PagePool for B3 cluster pages). A range is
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

/** the slot of the page pool: 64 KiB, the size of a cluster page (stage B3) */
export const PAGE = 65536;

/** the most sub-slot classes: class k cuts a slot into pieces of PAGE >> k bytes (k = 1..5: 32 KiB down to 2 KiB);
 *  a slot of class 5 holds at most 32 pieces, so one 32-bit mask says which are free */
export const PAGE_CLASSES = 5;
/** the sub-slot classes by default: three (32, 16 and 8 KiB pieces). Measured on the store's cluster pages
 *  (pool.test.ts): waste 15.3 % with whole slots only, 8.4 % with three classes, 8.6 % with five. */
export const PAGE_SUB = 3;

interface PageChunk {
  readonly buf: GPUBuffer;
  /** the free slots of the chunk, a stack (slot 0 on top when the chunk is new) */
  readonly free: Int32Array;
  nFree: number;
  /** the chunk's place in `chunks` and in its bucket (the chunks with the same number of free slots) */
  ci: number;
  bi: number;
}
/** a slot cut into pieces of one class */
interface SharedSlot { readonly c: PageChunk; readonly slot: number; readonly k: number; mask: number; used: number; li: number }
export interface PageRange { readonly buffer: GPUBuffer; readonly at: number; readonly bytes: number; readonly h: object; readonly owner: string }
/** a range of the page pool: `at` = slot x PAGE + off; `off` is a multiple of the pool's `align` inside the slot */
export interface PageSlotRange extends PageRange { readonly slot: number; readonly off: number }
export interface PageHost extends PoolHost {
  /** whether a new chunk of `bytes` may be made now (the ledger stays under the ceiling); absent: always */
  canGrow?(bytes: number): boolean;
}
export interface PagePoolStats { chunks: number; bytes: number; used: number; slack: number; smallPages: number; largePages: number; refusals: number; refusedWithRoom: number; grown: number; released: number }

/** Fixed slots of 64 KiB (B3's cluster pages) in chunks of `chunkBytes` (a whole number of slots), made on demand
 *  and let go when empty. A range is at most one slot. A range of more than half a slot takes a whole slot at offset
 *  0, so a full 65,536 B page takes exactly one slot (100 % used). With `o.sub` > 0 (default PAGE_SUB), a range of at most
 *  (PAGE >> k) bytes, rounded down to `align`, takes a piece of a slot of class k (k = 1..o.sub): the slot is cut
 *  into pieces of one size, and a 32-bit mask says which are free. Alignment holds inside the slot: `off` is a
 *  multiple of `align`, and the slot starts at a multiple of 64 KiB (a multiple of every storage and vertex offset
 *  alignment), so a reader binds the slot at `slot x PAGE` and indexes from `off`. `at` is `slot x PAGE + off`.
 *
 *  Cost: alloc and free are O(1). A whole slot comes from the fullest chunk that has a free slot (buckets of
 *  chunks by their free slots: a scan of at most slots-a-chunk buckets, then a pop), so the last chunks empty and
 *  go. A piece comes from the last slot of its class with a free piece (a list, a mask, Math.clz32). No search
 *  over ranges and no run of pages: a freed slot is a whole slot again, never a hole of odd size. A range never
 *  spans chunks: a draw binds its chunk's buffer. Each range is entered under its owner. The rest of the chunks
 *  is the pool's slack, an external amount of category `pools`, set as it changes. */
export class PagePool {
  readonly chunks: PageChunk[] = [];
  readonly slotsPer: number;
  /** buckets[f]: the chunks with f free slots (f = 0..slotsPer) */
  readonly #buckets: PageChunk[][];
  /** per class k (1..sub): the shared slots of class k with a free piece */
  readonly #open: SharedSlot[][];
  /** per class k: the bytes a piece holds (PAGE >> k rounded down to align), and the pieces a slot holds */
  readonly #piece: number[] = [0];
  readonly #count: number[] = [0];
  #live = new Map<object, { r: PageSlotRange; c: PageChunk; slot: number; s: SharedSlot | null; bit: number; n: number }>();
  #keyOf = new WeakMap<PageRange, object>();
  #used = 0;
  readonly stats: PagePoolStats = { chunks: 0, bytes: 0, used: 0, slack: 0, smallPages: 0, largePages: 0, refusals: 0, refusedWithRoom: 0, grown: 0, released: 0 };
  constructor(private readonly host: PageHost, readonly name: string, readonly chunkBytes: number, readonly usage: number, readonly category: Category,
    readonly align = 4, readonly o: { maxChunks?: number; sub?: number } = {}) {
    if (chunkBytes <= 0 || chunkBytes % PAGE) throw new Error(`pool ${name}: a chunk is a whole number of ${PAGE} B slots`);
    if (!Number.isInteger(align) || align < 1 || align > PAGE / 2) throw new Error(`pool ${name}: align ${align} is not 1..${PAGE / 2}`);
    const sub = o.sub ?? PAGE_SUB;
    if (!Number.isInteger(sub) || sub < 0 || sub > PAGE_CLASSES) throw new Error(`pool ${name}: sub ${sub} is not 0..${PAGE_CLASSES}`);
    this.slotsPer = chunkBytes / PAGE;
    this.#buckets = Array.from({ length: this.slotsPer + 1 }, () => []);
    this.#open = Array.from({ length: sub + 1 }, () => []);
    for (let k = 1; k <= sub; k++) {
      const piece = Math.floor((PAGE >> k) / align) * align;
      this.#piece.push(piece); this.#count.push(Math.min(32, piece > 0 ? Math.floor(PAGE / piece) : 0));
    }
    this.#slack();
  }
  /** the sub-slot classes in use (0: none, every range takes a whole slot) */
  get sub(): number { return this.#piece.length - 1; }
  /** the largest range a piece of a slot takes (0: no sub-allocation) */
  get small(): number { return this.#piece[1] ?? 0; }
  get used(): number { return this.#used; }
  get bytes(): number { return this.chunks.length * this.chunkBytes; }
  get live(): number { return this.#live.size; }
  #slack(): void {
    const s = this.stats; s.chunks = this.chunks.length; s.bytes = this.bytes; s.used = this.#used; s.slack = this.bytes - this.#used;
    this.host.ledger.setExternal('pool slack ' + this.name, 'pools', s.slack);
  }
  #unbucket(c: PageChunk): void {
    const b = this.#buckets[c.nFree]!, last = b.pop()!;
    if (last !== c) { b[c.bi] = last; last.bi = c.bi; }
  }
  #bucket(c: PageChunk): void { const b = this.#buckets[c.nFree]!; c.bi = b.length; b.push(c); }
  #grow(): PageChunk | null {
    if (this.o.maxChunks !== undefined && this.chunks.length >= this.o.maxChunks) return null;
    if (this.host.canGrow && !this.host.canGrow(this.chunkBytes)) return null;
    const buf = this.host.buffer(this.chunkBytes, this.usage, this.category, 'pool:' + this.name, `${this.name} chunk`, 0);
    const free = new Int32Array(this.slotsPer); for (let i = 0; i < this.slotsPer; i++) free[i] = this.slotsPer - 1 - i;
    const c: PageChunk = { buf, free, nFree: this.slotsPer, ci: this.chunks.length, bi: 0 };
    this.chunks.push(c); this.#bucket(c); this.stats.grown++;
    return c;
  }
  /** a free slot: from the fullest chunk with one, else a new chunk; null when the pool may not grow */
  #take(): { c: PageChunk; slot: number } | null {
    let c: PageChunk | null = null;
    for (let f = 1; f <= this.slotsPer && !c; f++) { const b = this.#buckets[f]!; if (b.length) c = b[b.length - 1]!; }
    if (!c) c = this.#grow();
    if (!c) return null;
    this.#unbucket(c); const slot = c.free[--c.nFree]!; this.#bucket(c);
    return { c, slot };
  }
  /** a slot back to its chunk; an empty chunk goes */
  #give(c: PageChunk, slot: number): void {
    this.#unbucket(c); c.free[c.nFree++] = slot;
    if (c.nFree < this.slotsPer) { this.#bucket(c); return; }
    const last = this.chunks.pop()!; if (last !== c) { this.chunks[c.ci] = last; last.ci = c.ci; }
    this.host.free(c.buf); this.stats.released++;
  }
  #close(s: SharedSlot): void {
    const l = this.#open[s.k]!, last = l.pop()!;
    if (last !== s) { l[s.li] = last; last.li = s.li; }
    s.li = -1;
  }
  /** the class of a range of `n` bytes: the smallest piece that holds it, 0 for a whole slot */
  #classOf(n: number): number {
    let k = 0; for (let j = 1; j < this.#piece.length; j++) if (n <= this.#piece[j]!) k = j; else break;
    return k;
  }
  /** a range of `bytes` (at most PAGE) for `owner`; throws PoolFull when the pool has no room and may not grow */
  alloc(bytes: number, owner: string): PageSlotRange {
    // alignment governs where a range starts: a range of a whole slot starts at 0 and holds up to PAGE bytes
    const A = this.align, n = Math.min(Math.max(Math.ceil(bytes / A) * A, A), PAGE);
    if (!(bytes <= PAGE)) throw new Error(`pool ${this.name}: a range of ${bytes} B is more than one ${PAGE} B slot`);
    const k = this.#classOf(n);
    let c: PageChunk, slot: number, s: SharedSlot | null = null, bit = 0;
    if (k > 0) {
      const l = this.#open[k]!;
      s = l.length ? l[l.length - 1]! : null;
      if (!s) {
        const t = this.#take(); if (!t) this.#refuse(bytes, n);
        const cnt = this.#count[k]!;
        s = { c: t!.c, slot: t!.slot, k, mask: cnt === 32 ? 0xffffffff : (1 << cnt) - 1, used: 0, li: l.length }; l.push(s); this.stats.smallPages++;
      }
      bit = 31 - Math.clz32(s.mask & -s.mask);
      s.mask = (s.mask & ~(1 << bit)) >>> 0; s.used++;
      if (s.mask === 0) this.#close(s);
      c = s.c; slot = s.slot;
    } else {
      const t = this.#take(); if (!t) this.#refuse(bytes, n);
      c = t!.c; slot = t!.slot; this.stats.largePages++;
    }
    const off = s ? bit * this.#piece[k]! : 0, at = slot * PAGE + off;
    const key = { range: this.name };
    // the range goes back to the pool however its entry leaves the ledger: free(), the owner's unload (freeOwner),
    // or the manager freeing a failed run's allocations
    const h = this.host.range(n, this.category, owner, this.name, () => this.#back(key));
    const r: PageSlotRange = { buffer: c.buf, at, slot, off, bytes: n, h, owner };
    this.#live.set(key, { r, c, slot, s, bit, n }); this.#keyOf.set(r, key);
    this.#used += n; this.#slack();
    return r;
  }
  #refuse(bytes: number, n: number): never {
    this.stats.refusals++; const free = this.bytes - this.#used; if (free >= n) this.stats.refusedWithRoom++;
    throw new PoolFull(`pool ${this.name}: no room for ${bytes} B (${this.chunks.length} chunks of ${this.chunkBytes} B, ${free} B free in pieces) and no new chunk under the ceiling`, this.name, n, free);
  }
  #back(key: object): void {
    const e = this.#live.get(key); if (!e) return;
    this.#live.delete(key);
    const s = e.s;
    if (s) {
      const wasFull = s.mask === 0;
      s.mask = (s.mask | (1 << e.bit)) >>> 0; s.used--;
      if (s.used === 0) { if (!wasFull) this.#close(s); this.stats.smallPages--; this.#give(e.c, e.slot); }
      else if (wasFull) { const l = this.#open[s.k]!; s.li = l.length; l.push(s); }
    } else { this.stats.largePages--; this.#give(e.c, e.slot); }
    this.#used -= e.n;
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
 *  `insts[slot]`), so its chunks cannot be separate buffers: the buffer is a whole number of `step` slots. When a
 *  first range comes, it is made `first` slots long at least, so that a scene's usual use needs no resize. When a
 *  range does not fit, it is made half as large again (the slots in use are copied on the GPU), or only as large as
 *  the range needs where the ceiling refuses that. A resize binds every draw again, so there have to be few. It is
 *  made smaller when it is more than twice as long as the slots in use reach, and keeps half of that as room, and
 *  `first` at least.
 *  Ranges are first fit from slot 0, so the top empties as units go; a range high in the buffer keeps it
 *  long (no compaction: stated in README). A grow the ceiling refuses throws PoolFull. Each range is entered
 *  under its owner (`bytesPer` a slot); the free slots are the pool's slack, category `pools`. */
export class SlotPool {
  readonly ranges: Ranges;
  readonly stats = { grown: 0, shrunk: 0, refusals: 0, refusedWithRoom: 0 };
  #live = new Set<SlotRange>();
  constructor(private readonly host: SlotHost, readonly name: string, readonly step: number, readonly bytesPer: number, readonly category: Category, readonly first = 0) {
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
      // grow by whole steps until the range fits at the top, and by half where the ceiling lets it
      const size = this.ranges.size, lastFree = Math.max(size - this.#topFree(), 0);
      let want = Math.max(this.#whole(lastFree + count), this.#roomy(size), this.#whole(this.first));
      if (this.host.canGrow && !this.host.canGrow((want - size) * this.bytesPer)) want = this.#whole(lastFree + count);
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
  /** the whole steps that hold n slots, and those with half of them again as room */
  #whole(n: number): number { return Math.ceil(n / this.step) * this.step; }
  #roomy(n: number): number { return this.#whole(this.#whole(n) * 1.5); }
  /** the free slots at the top of the buffer */
  #topFree(): number { return this.ranges.size - this.ranges.high; }
  #back(r: SlotRange): void {
    if (!this.#live.delete(r)) return;
    this.ranges.free(r.at, r.count);
    // an empty pool lets its buffer go; else it keeps room above the highest slot in use, and goes down only when it has that room twice over
    const keep = Math.max(this.#roomy(this.ranges.high), this.#whole(this.first)), to = this.ranges.used === 0 ? 0 : this.#roomy(keep) <= this.ranges.size ? keep : -1;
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
