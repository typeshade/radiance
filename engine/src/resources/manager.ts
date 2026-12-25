// ONE resource manager for every unit kind. Each unit registers its files (bytes on the wire), its
// expected GPU bytes, its group (a residency ladder of steps) and its parent (a dependency); each time
// the view changes, the changes of need. The manager fetches what the view wants, the most wanted
// first, with a limit of files in flight; cancels what the view no longer wants; retries with back-off;
// notices a newer version of the site; keeps the streamed GPU bytes under a budget by evicting units of
// lower need; and makes no request at rest. The manager knows no unit kinds: `kind` is a label it counts
// wire bytes by (`stats().byKind`).
//
// Indexed: a unit is an integer (its registration index); the hot numbers (need, score, depth, places in
// the heaps) are typed arrays; strings only at the edge (register, setNeeds, state). Every ordered set is
// an indexed binary heap kept up to date one unit at a time:
// - the queue: units that can start now (owed, parent resident, not sleeping after a failure, the group
//   not busy), by score desc, depth asc, index asc;
// - the patience heaps (rule E): the queued units by when they became owed, and those that have waited
//   `patience` by expected bytes;
// - the victims (eviction order): wanted residents by score; residents no view wants by kept score, and
//   the same in a list by the time they left (the hold ends in that order). A pump takes victims from
//   them one at a time (O(log n) each) and puts back the ones it did not evict.
// `applyNeeds` takes only the changes; `setNeeds` (a full map) diffs against the wanted list and calls
// it. A pump with nothing changed returns at once.
//
// Rules (README "Resource model" states each with its bound):
// - a load is a run with an id unique across the manager. A run cancelled while its files come is
//   aborted (no GPU work was done); a run cancelled while its load works ends, then is unloaded at once
//   (`drained`), unless the unit is wanted again before it ends AND its reservation fits the budget then
//   (the same run goes on). One unit never has two runs. A run that throws: the manager calls
//   `freeRun(unit, run)` and counts what it had to free (`reclaimed`); bytes left after that are `leaks`.
// - a parent is resident before a child's load works. The child's files come before that: a unit of a pool starts its fetch
//   as soon as its parent is loading, so a chain of pages comes in one round trip and not in one for each page. Its load
//   waits for the parent (`#parentHere`), and it stops when the parent stops. A unit with no pool starts after its parent.
// - a unit with live children (resident or loading) is never let go (eviction, trim, shed, a finer step landing).
// - one step of a group in flight at a time; the best step that fits now goes (the target, or the finest
//   coarser step that fits); a coarser step in flight gives way to the target when the target fits.
//
// Rule D (budget). The streamed budget is min(ceiling, cap) less the ledger's other bytes, re-read each
//   pump. An out-of-memory refusal drops the cap to what is held and reserved; it stays GRACE (2 s), then
//   climbs back to the ceiling over RECOVER (16 s).
//   B2: there is no grace any more: every change of the other bytes counts at once, so the ledger stays
//   within the ceiling (B1's `shedAfter` let it pass the ceiling for up to 1000 ms). A pool
//   that may not grow under the ceiling refuses (PoolFull): the bytes it asked for count as other bytes until
//   a load lands, so the pump sheds by the rule below; the cap does not fall (no device refusal). When the budget falls below the held bytes, the
//   pump sheds: residents the least kept first, then fetching runs (cancelled), then runs whose load works
//   (doomed: their bytes leave when they end, `drainingBytes`). Bound: after a pump, budgetBytes -
//   drainingBytes <= the budget in force. A doomed run is revived (wanted again) only if its reservation
//   fits the budget, so a score change never brings bytes back above it.
// Rule E (order). Wanted units go out by score (then depth, then registration). The first unit that does
//   not fit the free fetch slots stops the list. The first wanted unit the budget refuses (no eviction it
//   may make frees enough) blocks the units behind it, with one exception: units that have been owed for
//   `patience` (8 s) start in the free bytes without eviction, the smallest first, however many blocked
//   units rank above them. When the head waits only for a hold to end, nothing skips ahead (it gets in
//   by time alone). Bound: a wanted unit that fits the free bytes and a free fetch slot starts at the
//   first pump at or after `patience` from when it became owed (the manager sets a timer for it), unless
//   patient units smaller than it take the bytes or the slots first.
// Rule F (hold). A unit that left the view keeps its last score against eviction for `hold in force` =
//   W x r ms. W, the return window, is `holdLatencies` (4) x the measured time of a run (fetch + load,
//   moving average), at least hold/4 and at most `hold` (2000; W = hold until a run has landed). r is the
//   share of recent leavers that came back within W: after each change list with leavers or returners,
//   r = 0.5 r + 0.5 x returns / max(leaves, returns). The trade: views that alternate faster than the
//   budget can hold both either split the budget (no refetch; the view shown misses the units the other
//   view keeps: in the verifier's case 25 % of wanted unit-time) or swap (each switch refetches what is
//   missing; the view shown misses its units for one run time after each switch). Chosen: keep (no
//   refetch) when a leaver comes back within 4 run times, since a swap would then be shown for less than
//   ~3 run times before it is undone; swap when it comes back later. Measured (src/resources/rules.test.ts
//   "rule F", 20 units, 15 fit, run time 150 ms, 60 s; before = the window fixed at `hold`): period 1 s:
//   25.4 % of wanted unit-time missing before and after, refetches 0 -> 10; period 3 s: 25.1 % -> 5.6 %
//   missing, refetches 0 -> 190 (5 units at each switch).
// Rule S (pools of slots). A unit with `pool` lives in one slot of a fixed pool (the cluster pages). The pool is a budget
//   of its own: its buffer is made whole, so a unit in it changes no byte of the ledger, takes no part in rule D and is
//   no victim of another unit. A slot is reserved before the fetch and given back when the unit goes or its run ends, so
//   there are never more loads and residents than slots. A full pool gives a slot only to a unit that outranks a resident
//   by the margin: the least wanted resident no resident or loading unit needs goes (units no view wants first, the
//   longest unwanted first; no hold). A unit that gets no slot waits, with no fetch and out of the queue (it blocks no
//   other unit), until the pool changes: a slot comes free, or a rank or a state in it changes. The first units of a
//   pool have their slots from their registration on. Which units to want when the view asks for more than the slots is
//   the caller's part (slots.ts).
// Damaged files: a load that throws an error with `damaged: true` (the bytes are not the ones the store wrote) is
//   fetched once more, past the caches, at once. The second time the unit is given up: it is never asked for again,
//   `stats().damaged` names it, the `damaged` callback tells the caller, and a first unit is fatal.
// Units that the picture can do without (`spare`: a texture tile, over which a coarser one lies): so many tries, then a long
//   rest, or never again when the file is not there. A fetch that is slow gives its place among the files in flight back (three times `par` at most), and from then on, or from the first
//   failure, the unit is not owed: a file that never answers holds up neither the other files nor the rest of the picture.
// Cost (rule G): see README; an admission that evicts is O(log n) per victim looked at.
import { FetchError, type ManagerOptions, type ManagerStats, type DamageRec, type FailureRec, type UnitSpec, type UnitState } from './types.ts';

type Stored = 'absent' | 'loading' | 'resident' | 'waiting' | 'evicted';

interface Group { readonly key: string; readonly steps: Unit[]; finest: number; want: number; target: number; inflight: Unit | null; ladder: boolean }

/** rule S: a pool of slots. `fixed`: its first units (their slots are always theirs); `used`: its streamed units resident or loading */
interface SlotPool { readonly name: string; readonly slots: number; fixed: number; used: number; readonly here: Set<Unit>; readonly waits: Set<Unit>; readonly owed: Set<Unit>; dirty: boolean }

interface Unit {
  readonly spec: UnitSpec;
  readonly ix: number;
  readonly div: number;
  readonly group: Group | null;
  readonly parent: Unit | null;
  /** every unit this one needs (the parent first): none of them is let go while this one is resident or loading */
  readonly needs: readonly Unit[];
  readonly pool: SlotPool | null;
  children: Unit[];
  state: Stored;
  /** the score it had when it was last wanted, and since when it is not */
  lastScore: number;
  unwantedSince: number;
  /** when the view last stopped naming it (own need to 0) */
  leftAt: number;
  owed: boolean;
  owedSince: number;
  /** bytes counted for it: real bytes when resident, the reservation while loading */
  bytes: number;
  tries: number;
  at: number;
  evictedOnce: boolean;
  /** the run of its current load; phase 1: files coming, 2: load working; doomed: cancelled in phase 2 */
  run: number;
  phase: 0 | 1 | 2;
  doomed: boolean;
  handle: unknown;
  /** children resident or loading */
  live: number;
  /** the bytes it is expected to take: its gpuBytes, then what it took the last time it was loaded */
  est: number;
  /** when its current run started */
  started: number;
  /** pool refusals since it last landed (the wait doubles with each) */
  full: number;
  /** its file was damaged once (true: the next damage gives it up); `lost`: given up */
  hurt: boolean;
  lost: boolean;
  /** its files are here and it waits for its parent to land: goes on (or sees that it was cancelled) */
  wake: (() => void) | null;
}

const NO_CHILDREN: Unit[] = [];

/** a fetch that nobody waits for any more goes on when this share of it is here: the rest costs less than to ask again */
const NEARLY = 0.8;
interface FileJob { /** the bytes that have come, where the fetcher tells, of so many */ got: number; readonly n: number; readonly p: Promise<Uint8Array>; readonly ctl: AbortController; readonly waiting: Set<Unit>; /** when it counts as slow (UnitSpec.spare) */ readonly slowAt: number }

/** a binary heap of unit indices with their places (removal and re-keying in O(log n)) */
class IxHeap {
  h: Int32Array;
  pos: Int32Array;
  n = 0;
  constructor(readonly before: (a: number, b: number) => boolean, cap = 64) { this.h = new Int32Array(cap); this.pos = new Int32Array(cap).fill(-1); }
  grow(c: number): void { const h = new Int32Array(c); h.set(this.h); this.h = h; const p = new Int32Array(c).fill(-1); p.set(this.pos); this.pos = p; }
  has(ix: number): boolean { return this.pos[ix]! >= 0; }
  top(): number { return this.h[0]!; }
  push(ix: number): void { const i = this.n++; this.#set(i, ix); this.#up(i); }
  remove(ix: number): void {
    const i = this.pos[ix]!; if (i < 0) return;
    this.pos[ix] = -1;
    const last = this.h[--this.n]!;
    if (i < this.n) { this.#set(i, last); if (!this.#up(i)) this.#down(i); }
  }
  fix(ix: number): void { const i = this.pos[ix]!; if (i >= 0 && !this.#up(i)) this.#down(i); }
  #set(i: number, ix: number): void { this.h[i] = ix; this.pos[ix] = i; }
  #up(i: number): boolean {
    const ix = this.h[i]!; let moved = false;
    while (i > 0) { const p = (i - 1) >> 1, px = this.h[p]!; if (!this.before(ix, px)) break; this.#set(i, px); i = p; moved = true; }
    this.#set(i, ix); return moved;
  }
  #down(i: number): void {
    const ix = this.h[i]!, n = this.n;
    for (;;) {
      const l = 2 * i + 1; if (l >= n) break;
      const r = l + 1, c = r < n && this.before(this.h[r]!, this.h[l]!) ? r : l;
      if (!this.before(this.h[c]!, ix)) break;
      this.#set(i, this.h[c]!); i = c;
    }
    this.#set(i, ix);
  }
}

export const timeoutOf = (n: number, par: number): number => 20000 + n * 0.008 * par;
/** out of memory: the ceiling stays at the ledger's total for GRACE ms, then climbs back to the tier's ceiling over RECOVER ms */
export const GRACE = 2000, RECOVER = 16000;
/** the share of leavers that came back: r <- (1 - A) r + A x (returns / max(leaves, returns)) per change list */
const A = 0.5;
const sane = (s0: number): number => (s0 > 0 && Number.isFinite(s0) ? s0 : s0 === Infinity ? Number.MAX_VALUE : 0);

export class ResourceManager<H = unknown> {
  readonly #o: ManagerOptions<H>;
  readonly #index = new Map<string, number>();
  readonly #u: Unit[] = [];
  readonly #groups = new Map<string, Group>();
  // hot numbers by unit index
  #own = new Float64Array(64);
  #score = new Float64Array(64);
  #depth = new Int32Array(64);
  #stamp = new Uint32Array(64);
  #wpos = new Int32Array(64).fill(-1);
  #gen = 0;
  // the wanted list (own need > 0), dense
  #wanted = new Int32Array(64);
  #wn = 0;
  // the queue (score desc, depth asc, index asc)
  readonly #rank = (a: number, b: number): boolean => {
    const sa = this.#score[a]!, sb = this.#score[b]!; if (sa !== sb) return sa > sb;
    const da = this.#depth[a]!, db = this.#depth[b]!; if (da !== db) return da < db;
    return a < b;
  };
  readonly #q = new IxHeap(this.#rank);
  /** rule S: the queue of the units of a pool, in the same order. It is its own: a unit the budget holds back does not
   *  hold up a unit that takes a slot */
  readonly #ps = new IxHeap(this.#rank);
  // rule E: queued streamed units not yet patient (by owedSince), and patient ones (by expected bytes)
  readonly #pt = new IxHeap((a, b) => { const x = this.#u[a]!.owedSince, y = this.#u[b]!.owedSince; return x !== y ? x < y : a < b; });
  readonly #pb = new IxHeap((a, b) => {
    const x = this.#u[a]!.est, y = this.#u[b]!.est; if (x !== y) return x < y;
    const sa = this.#score[a]!, sb = this.#score[b]!; return sa !== sb ? sa > sb : a < b;
  });
  // victims: wanted residents by score; residents no view wants by kept score (lastScore), and a list of
  // them by unwantedSince (the hold ends in this order: the expired ones are a prefix)
  readonly #vw = new IxHeap((a, b) => {
    const sa = this.#score[a]!, sb = this.#score[b]!; if (sa !== sb) return sa < sb;
    const ua = this.#u[a]!.unwantedSince, ub = this.#u[b]!.unwantedSince; return ua !== ub ? ua < ub : a < b;
  });
  readonly #vu = new IxHeap((a, b) => {
    const A = this.#u[a]!, B = this.#u[b]!; if (A.lastScore !== B.lastScore) return A.lastScore < B.lastScore;
    return A.unwantedSince !== B.unwantedSince ? A.unwantedSince < B.unwantedSince : a < b;
  });
  #fnext = new Int32Array(64);
  #fprev = new Int32Array(64);
  #fhead = -1;
  #ftail = -1;
  /** taken out of the victim sets by the current pass (put back by #vEnd) */
  #vx = new Uint8Array(64);
  readonly #vbuf: Unit[] = [];
  #vNow = 0;
  #vHold = 0;
  #owedCount = 0;
  readonly #sleep = new Set<Unit>();
  readonly #loading = new Set<Unit>();
  /** the units with `spare` that failed and have not come since */
  readonly #failedSpare = new Set<Unit>();
  /** their files in flight: those that may become slow, and those that are */
  readonly #timed = new Set<FileJob>();
  readonly #slow = new Set<FileJob>();
  readonly #ladders = new Set<Group>();
  #dirty = true;
  readonly #inflight = new Map<string, FileJob>();
  /** the units that hold a file: one unit, or several */
  readonly #holders = new Map<string, Unit | Unit[]>();
  readonly #held = new Map<string, Uint8Array>();
  #heldBytes = 0;
  readonly #burned = new Set<string>();
  readonly #failures = new Map<string, FailureRec>();
  readonly #byKind: Record<string, number> = {};
  #firstDone = false;
  #firstLeft = 0;
  #requests = 0;
  #wire = 0;
  #most = 0;
  #slowUnits = 0;
  #evictions = 0;
  #refetches = 0;
  #cancelled = 0;
  #drained = 0;
  #aborted = 0;
  #late = 0;
  #leaks = 0;
  #reclaimed = 0;
  #reclaimedBytes = 0;
  #refusals = 0;
  #poolFull = 0;         // loads a pool refused (PoolFull: no new chunk under the ceiling), not the device
  #poolNeed = 0;         // the bytes the last refused pool asked for: counted as external bytes until a load lands
  #deferred = 0;
  readonly #pools = new Map<string, SlotPool>();
  readonly #damaged: DamageRec[] = [];
  #runSeq = 0;
  readonly #tooLarge = new Set<Unit>();
  #used = 0;      // streamed: resident bytes + loading reservations (what the budget counts)
  #usedReal = 0;  // streamed resident bytes
  #drainBytes = 0; // reservations of doomed runs
  #gpu = 0;       // resident bytes, all
  #gpuFirst = 0;
  #high = Infinity;
  #low = Infinity;
  #whole = Infinity;
  #external = 0;
  #cap = Infinity;       // the ceiling after an out-of-memory refusal (on the ledger's total)
  #refusedAt = -Infinity;
  #extCounted = 0;       // the external bytes the budget counts (since B2 always the external bytes)
  #r = 1;                // the share of leavers that came back
  #lat = -1;             // the measured time of a run (ms, moving average)
  #prefetchAt = 0;
  #stale = false;
  #checked = -Infinity;
  #checking = false;
  #timer: unknown = null;
  #timerAt = Infinity;

  constructor(o: ManagerOptions<H>) {
    this.#o = o; this.#ceiling(o.clock.now());
    for (const [name, p] of Object.entries(o.pools ?? {})) this.#pools.set(name, { name, slots: p.slots, fixed: 0, used: 0, here: new Set(), waits: new Set(), owed: new Set(), dirty: false });
  }

  get par(): number { return this.#firstDone ? this.#o.par ?? 6 : this.#o.par0 ?? 48; }
  /** the streamed budget in force now (it falls after the device refused memory, and climbs back) */
  get high(): number { this.#ceiling(this.#o.clock.now()); return this.#high; }
  /** the hold in force now (ms) */
  get holdMs(): number { return this.#window() * this.#r; }
  /** the return window of rule F (ms) */
  #window(): number {
    const hold = this.#o.hold ?? 2000;
    if (this.#lat < 0) return hold;
    return Math.min(hold, Math.max(hold / 4, (this.#o.holdLatencies ?? 4) * this.#lat));
  }

  /** register a unit (parents first); its integer id */
  register(spec: UnitSpec): number {
    if (this.#index.has(spec.id)) throw new Error(`unit ${spec.id} is registered twice`);
    let group: Group | null = null;
    if (spec.group !== undefined) {
      group = this.#groups.get(spec.group) ?? null;
      if (!group) this.#groups.set(spec.group, (group = { key: spec.group, steps: [], finest: Infinity, want: 0, target: Infinity, inflight: null, ladder: false }));
    }
    const pix = spec.parent !== undefined ? this.#index.get(spec.parent) : undefined;
    if (spec.parent !== undefined && pix === undefined) throw new Error(`unit ${spec.id}: its parent ${spec.parent} is not registered (register parents first)`);
    const parent = pix !== undefined ? this.#u[pix]! : null;
    const needs = parent ? [parent] : [];
    for (const id of spec.needs ?? []) { const k = this.#index.get(id); if (k === undefined) throw new Error(`unit ${spec.id}: ${id}, which it needs, is not registered (register parents first)`); const d = this.#u[k]!; if (!needs.includes(d)) needs.push(d); }
    const pool = spec.pool !== undefined ? this.#pools.get(spec.pool) ?? null : null;
    if (spec.pool !== undefined && !pool) throw new Error(`unit ${spec.id}: no pool ${spec.pool}`);
    if (pool && spec.first && ++pool.fixed > pool.slots) throw new Error(`pool ${pool.name}: ${pool.fixed} first units, ${pool.slots} slots`);
    const ix = this.#u.length;
    this.#grow(ix + 1);
    const u: Unit = { spec, ix, div: spec.div ?? 1, group, parent, needs, pool, children: NO_CHILDREN, state: 'absent', lastScore: 0, unwantedSince: -Infinity, leftAt: -Infinity, owed: false, owedSince: 0, bytes: 0, tries: 0, at: 0, evictedOnce: false, run: 0, phase: 0, doomed: false, handle: undefined, live: 0, est: spec.gpuBytes, started: 0, full: 0, hurt: false, lost: false, wake: null };
    let depth = 0; for (const d of needs) depth = Math.max(depth, this.#depth[d.ix]! + 1);
    this.#depth[ix] = depth;
    this.#score[ix] = spec.first ? Infinity : 0;
    for (const d of needs) { if (d.children === NO_CHILDREN) d.children = []; d.children.push(u); }
    if (group) { group.steps.push(u); group.steps.sort((a, b) => a.div - b.div); }
    this.#index.set(spec.id, ix); this.#u.push(u);
    for (const f of spec.files) { const h = this.#holders.get(f.url); if (h === undefined) this.#holders.set(f.url, u); else if (Array.isArray(h)) h.push(u); else this.#holders.set(f.url, [h, u]); }
    if (spec.first) { this.#firstLeft++; this.#refresh(u); }
    else if (!pool) this.#maxNeed = Math.max(this.#maxNeed, spec.gpuBytes + (spec.transient ?? 0));
    return ix;
  }
  #holdersOf(url: string): readonly Unit[] { const h = this.#holders.get(url); return h === undefined ? NO_CHILDREN : Array.isArray(h) ? h : [h]; }
  #grow(n: number): void {
    if (n <= this.#own.length) return;
    const c = Math.max(n, this.#own.length * 2);
    const f64 = (a: Float64Array) => { const b = new Float64Array(c); b.set(a); return b; };
    const i32 = (a: Int32Array, fill = 0) => { const b = new Int32Array(c).fill(fill); b.set(a); return b; };
    this.#own = f64(this.#own); this.#score = f64(this.#score); this.#depth = i32(this.#depth);
    this.#wpos = i32(this.#wpos, -1); this.#wanted = i32(this.#wanted);
    this.#fnext = i32(this.#fnext, -1); this.#fprev = i32(this.#fprev, -1);
    for (const h of [this.#q, this.#ps, this.#pt, this.#pb, this.#vw, this.#vu]) h.grow(c);
    const s = new Uint32Array(c); s.set(this.#stamp); this.#stamp = s;
    const x = new Uint8Array(c); x.set(this.#vx); this.#vx = x;
  }
  /** the integer id of a unit (-1: none) */
  idOf(id: string): number { return this.#index.get(id) ?? -1; }

  /** The first picture is drawn: from now on par files in flight, not par0. */
  firstPictureDone(): void { this.#firstDone = true; this.#dirty = true; this.pump(); }

  /** Changes of need: unit `ids[k]` now has score `scores[k]` (> 0 wanted, larger first; 0 leaves the view).
   *  Units not named keep their need. Costs O(changes) (x the depth of a parent chain, x the steps of a group). */
  applyNeeds(ids: ArrayLike<number>, scores: ArrayLike<number>, count = ids.length): void {
    const now = this.#o.clock.now(), win = this.#window();
    let leaves = 0, returns = 0, changed = false;
    const groups = new Set<Group>();
    for (let k = 0; k < count; k++) {
      const ix = ids[k]!, u = this.#u[ix]; if (!u || u.spec.first) continue;
      const s = sane(scores[k]!), old = this.#own[ix]!; if (s === old) continue;
      changed = true;
      if (old > 0 && s === 0) { leaves++; u.leftAt = now; this.#unwant(ix); }
      else if (old === 0 && s > 0) { if (now - u.leftAt < win) returns++; this.#want(ix); }
      this.#own[ix] = s;
      if (u.group) groups.add(u.group); else this.#rescore(u, now);
    }
    for (const g of groups) this.#regroup(g, now);
    if (leaves || returns) this.#r = (1 - A) * this.#r + A * (returns / Math.max(leaves, returns));
    if (changed) this.#dirty = true;
  }
  #want(ix: number): void { if (this.#wpos[ix]! >= 0) return; this.#wpos[ix] = this.#wn; this.#wanted[this.#wn++] = ix; }
  #unwant(ix: number): void {
    const p = this.#wpos[ix]!; if (p < 0) return;
    const last = this.#wanted[--this.#wn]!; this.#wanted[p] = last; this.#wpos[last] = p; this.#wpos[ix] = -1;
  }

  /** The need of every streamed unit for the view of this moment: id -> score. A unit not named is not
   *  wanted. A convenience over `applyNeeds`: costs O(units named + units wanted before) to diff. */
  setNeeds(scores: ReadonlyMap<string, number>): void {
    const g = ++this.#gen, ids: number[] = [], sc: number[] = [];
    for (const [id, s0] of scores) {
      const ix = this.#index.get(id); if (ix === undefined) continue;
      this.#stamp[ix] = g; const s = sane(s0);
      if (s !== this.#own[ix]) { ids.push(ix); sc.push(s); }
    }
    for (let k = 0; k < this.#wn; k++) { const ix = this.#wanted[k]!; if (this.#stamp[ix] !== g) { ids.push(ix); sc.push(0); } }
    if (ids.length) this.applyNeeds(ids, sc);
  }

  // ---- scores: a step of a wanted group is ranked at the group's want when it is the target (the finest
  // step named), the step shown, or the coarser step the ladder has in flight; a parent at least at its
  // most wanted child's score.
  #base(u: Unit): number {
    if (u.spec.first) return Infinity;
    const g = u.group; if (!g) return this.#own[u.ix]!;
    if (g.want <= 0) return 0;
    const d = u.div;
    if (d === g.target) return g.want;
    if (u.state === 'resident' && d === g.finest) return g.want;
    if (u.state === 'loading' && g.inflight === u && g.ladder && d > g.target && d < g.finest) return g.want;
    return 0;
  }
  #rescore(u: Unit, now: number): void {
    let s = this.#base(u);
    for (const c of u.children) { const cs = this.#score[c.ix]!; if (cs > s) s = cs; }
    const old = this.#score[u.ix]!;
    if (s === old) { this.#refresh(u); return; }
    if (s === 0 && old > 0) { u.lastScore = old; u.unwantedSince = now; }
    this.#score[u.ix] = s;
    if (u.pool) this.#poolChanged(u.pool);
    if (u.state === 'resident') this.#vplace(u);
    if (s === 0) this.#cancel(u);
    else if (u.doomed && u.pool) u.doomed = false;   // it kept its slot: the run goes on
    else if (u.doomed && this.#used - this.#drainBytes + u.bytes <= this.#high) { u.doomed = false; this.#drainBytes -= u.bytes; }  // wanted again before its cancelled run ended, and it fits: the run goes on
    for (const f of u.spec.files) if (this.#held.has(f.url)) this.#recheckHeld(f.url);
    this.#refresh(u);
    for (const d of u.needs) this.#rescore(d, now);
  }
  #regroup(g: Group, now: number): void {
    let want = 0, target = Infinity, finest = Infinity;
    for (const s of g.steps) {
      const o = this.#own[s.ix]!; if (o > 0) { if (o > want) want = o; if (s.div < target) target = s.div; }
      if (s.state === 'resident' && s.div < finest) finest = s.div;
    }
    g.want = want; g.target = target; g.finest = finest;
    if (g.inflight && g.ladder && !(g.inflight.div > target && g.inflight.div < finest)) g.ladder = false;
    for (const s of g.steps) this.#rescore(s, now);
  }

  #spent(u: Unit): boolean { return u.group !== null && u.state !== 'resident' && u.div >= u.group.finest; }
  #owedNow(u: Unit): boolean { return this.#score[u.ix]! > 0 && !u.lost && (u.state === 'absent' || u.state === 'evicted' || u.state === 'waiting') && !this.#spent(u); }
  /** may u's files be asked for? Its parent is resident, or (in a pool) on its way */
  #parentReady(u: Unit): boolean { const p = u.parent; return !p || p.state === 'resident' || (u.pool !== null && p.state === 'loading' && !p.doomed); }
  /** keep the owed count, the sleepers, the queue and the patience heaps true for u */
  #refresh(u: Unit): void {
    const o = this.#owedNow(u);
    if (o !== u.owed) { if (u.pool) { if (o) u.pool.owed.add(u); else { u.pool.owed.delete(u); u.pool.waits.delete(u); } } u.owed = o; this.#owedCount += o ? 1 : -1; if (o) u.owedSince = this.#o.clock.now(); else this.#tooLarge.delete(u); this.#dirty = true; }
    const sleeping = o && u.state === 'waiting' && u.at > this.#o.clock.now();
    if (sleeping) this.#sleep.add(u); else this.#sleep.delete(u);
    const q = o && !sleeping && !this.#tooLarge.has(u) && !u.pool?.waits.has(u) && this.#parentReady(u) && !(u.group && !u.spec.first && u.group.inflight);
    const ix = u.ix;
    const Q = u.pool && !u.spec.first ? this.#ps : this.#q;
    if (q) {
      if (Q.has(ix)) Q.fix(ix); else Q.push(ix);
      if (!u.spec.first && !u.pool && !this.#pt.has(ix) && !this.#pb.has(ix)) this.#pt.push(ix);
      this.#dirty = true;
    } else {
      if (Q.has(ix)) { Q.remove(ix); this.#dirty = true; }
      this.#pt.remove(ix); this.#pb.remove(ix);
    }
  }

  // ---- the victim sets
  /** put u in the victim set it belongs to now (none unless a streamed resident) */
  #vplace(u: Unit): void {
    if (u.pool) { if (u.state === 'resident' && !u.spec.first) u.pool.here.add(u); else u.pool.here.delete(u); return; }   // rule S: no victim of rule D
    const ix = u.ix; if (this.#vx[ix]) return;
    const res = u.state === 'resident' && !u.spec.first, w = res && this.#score[ix]! > 0;
    if (!w) this.#vw.remove(ix);
    if (this.#vu.has(ix)) { this.#vu.remove(ix); this.#funlink(ix); }
    if (!res) return;
    if (w) { if (this.#vw.has(ix)) this.#vw.fix(ix); else this.#vw.push(ix); }
    else { this.#vu.push(ix); this.#flink(ix); }
  }
  #flink(ix: number): void {
    const t = this.#u[ix]!.unwantedSince;
    let p = this.#ftail;
    if (t === -Infinity) p = -1; else while (p >= 0 && this.#u[p]!.unwantedSince > t) p = this.#fprev[p]!;
    const nx = p >= 0 ? this.#fnext[p]! : this.#fhead;
    this.#fprev[ix] = p; this.#fnext[ix] = nx;
    if (p >= 0) this.#fnext[p] = ix; else this.#fhead = ix;
    if (nx >= 0) this.#fprev[nx] = ix; else this.#ftail = ix;
  }
  #funlink(ix: number): void {
    const p = this.#fprev[ix]!, nx = this.#fnext[ix]!;
    if (p >= 0) this.#fnext[p] = nx; else this.#fhead = nx;
    if (nx >= 0) this.#fprev[nx] = p; else this.#ftail = p;
    this.#fprev[ix] = this.#fnext[ix] = -1;
  }
  #vdrop(ix: number): void { this.#vw.remove(ix); if (this.#vu.has(ix)) { this.#vu.remove(ix); this.#funlink(ix); } }
  /** start a pass over the victims in eviction order: the least kept first; at an equal keep, units no
   *  view wants before wanted ones, the longest unwanted first */
  #vBegin(now: number): void { this.#vEnd(); this.#vNow = now; this.#vHold = this.holdMs; }
  /** the k-th victim of the pass (taken out of the sets as the pass reaches it) */
  #vAt(k: number): Unit | undefined {
    while (this.#vbuf.length <= k) {
      const ix = this.#vNext(); if (ix < 0) return undefined;
      this.#vx[ix] = 1; this.#vbuf.push(this.#u[ix]!);
    }
    return this.#vbuf[k];
  }
  #vNext(): number {
    const h = this.#fhead;
    if (h >= 0 && !(this.#vNow - this.#u[h]!.unwantedSince < this.#vHold)) { this.#vdrop(h); return h; }   // its hold ended: kept at 0
    const a = this.#vu.n ? this.#vu.top() : -1, b = this.#vw.n ? this.#vw.top() : -1;
    if (a < 0 && b < 0) return -1;
    const pick = b < 0 || (a >= 0 && this.#u[a]!.lastScore <= this.#score[b]!) ? a : b;
    this.#vdrop(pick); return pick;
  }
  /** end the pass: the victims not evicted go back */
  #vEnd(): void {
    if (!this.#vbuf.length) return;
    for (const u of this.#vbuf) { this.#vx[u.ix] = 0; this.#vplace(u); }
    this.#vbuf.length = 0;
  }

  state(id: string): UnitState { const u = this.#unit(id); return this.#spent(u) ? 'spent' : u.state; }
  #unit(id: string): Unit { const ix = this.#index.get(id); if (ix === undefined) throw new Error(`no unit ${id}`); return this.#u[ix]!; }
  /** the score a unit is ranked by now */
  score(id: string): number { return this.#score[this.#unit(id).ix]!; }

  /** Wanted units still to come: owed, less what the budget held back at the last pump and what never fits. */
  owed(): number { let k = 0; for (const u of this.#failedSpare) if (u.owed) k++; return Math.max(0, this.#owedCount - k - this.#deferred - this.#tooLarge.size); }
  #gone(url: string, j: FileJob): void { this.#inflight.delete(url); this.#timed.delete(j); this.#slow.delete(j); }
  /** Units the budget held back that fit the free bytes: rule E starts them when they are patient, so a view with any of
   *  them is not at rest yet. */
  toCome(): number {
    if (!this.#deferred) return 0;
    let n = 0; const free = this.#high - this.#used;
    for (const h of [this.#pt, this.#pb]) for (let i = 0; i < h.n; i++) if (this.#need(this.#u[h.h[i]!]!) <= free) n++;
    return n;
  }
  /** first units not yet resident */
  firstLeft(): number { return this.#firstLeft; }
  /** Each unit that the picture waits for: wanted or of the first picture, and not resident (for a loading screen, a few times a
   *  second: O(units)). */
  *coming(): Generator<UnitSpec> { for (const u of this.#u) if (u.state !== 'resident' && !u.lost && (u.owed || u.spec.first || u.state === 'loading')) yield u.spec; }
  /** Units still to come of any kind (every file here and loaded: 0). O(units): for tests and tools. */
  left(): number { let n = 0; for (const u of this.#u) if (u.state !== 'resident' && !this.#spent(u)) n++; return n; }
  /** the finest div resident of a group (Infinity: none) */
  finest(group: string): number { return this.#groups.get(group)?.finest ?? Infinity; }
  /** steps of a group loading now (for tests: at most one) */
  inFlightSteps(group: string): number { let n = 0; for (const s of this.#groups.get(group)?.steps ?? []) if (s.state === 'loading' && !s.spec.first) n++; return n; }

  stats(): ManagerStats {
    return { requests: this.#requests, wireBytes: this.#wire, byKind: { ...this.#byKind }, inFlight: this.#inflight.size, slow: this.#slow.size, mostInFlight: this.#most,
      gpuBytes: this.#gpu, gpuFirstBytes: this.#gpuFirst, budgetBytes: this.#used, evictions: this.#evictions, refetches: this.#refetches,
      deferred: this.#deferred, tooLarge: this.#tooLarge.size, cancelled: this.#cancelled, aborted: this.#aborted, late: this.#late, heldBytes: this.#heldBytes,
      leaks: this.#leaks, refusals: this.#refusals, poolFull: this.#poolFull, failed: [...this.#failures.values()], stale: this.#stale,
      highBytes: this.#high, externalBytes: this.#external, holdMs: this.holdMs, drained: this.#drained, drainingBytes: this.#drainBytes,
      reclaimed: this.#reclaimed, reclaimedBytes: this.#reclaimedBytes, damaged: [...this.#damaged], pools: Object.fromEntries([...this.#pools].map(([k, p]) => [k, { slots: p.slots, used: p.fixed + p.used, waits: p.waits.size }])), loadMs: this.#lat, externalGraceBytes: this.#external - this.#extCounted };
  }

  // ---- the ceiling
  /** set the budget in force: min(tier ceiling, the out-of-memory cap climbing back) less the ledger's other bytes */
  #ceiling(now: number): boolean {
    const b = this.#o.budget;
    if (!b) { this.#high = this.#low = this.#whole = Infinity; return false; }
    const C = b.high;
    let cap = C, recovering = false;
    if (this.#cap < C) {
      const t = now - this.#refusedAt - GRACE;
      cap = t > 0 ? Math.min(C, this.#cap + (C * t) / RECOVER) : this.#cap;
      if (cap >= C) this.#cap = Infinity; else recovering = true;
    }
    let ext = 0;
    if (this.#o.ledgerTotal) {
      ext = this.#o.ledgerTotal() - this.#usedReal;
      for (const u of this.#loading) if (!u.spec.first && !u.pool) ext -= this.#o.bytesOf?.(u.spec) ?? 0;
      ext = Math.max(0, ext);
    }
    ext += this.#poolNeed;
    this.#external = ext;
    // B2, the hard bound: every change of the other bytes counts at once. B1's grace (`shedAfter`) counted a rise
    // only after it had lasted 1000 ms and so let the ledger pass the ceiling (3.0x in the verifier's case, 1.055x
    // in the browser); its saving of thrown-away uploads came from that overshoot. `shedAfter` has no effect.
    this.#extCounted = ext;
    const high = Math.max(0, cap - this.#extCounted), whole = Math.max(0, C - this.#extCounted);
    if (high !== this.#high) this.#dirty = true;
    this.#high = high; this.#low = high * (b.low / b.high);
    if (whole > this.#whole) for (const u of [...this.#tooLarge]) if (this.#need(u) <= whole) { this.#tooLarge.delete(u); this.#refresh(u); }
    this.#whole = whole;
    return recovering;
  }

  /** what a load reserves: the bytes expected once it lands and what it holds only while it works */
  #need(u: Unit): number { return u.est + (u.spec.transient ?? 0); }

  get #uploadLimit(): number { return this.#o.uploads ?? Infinity; }
  #uploading = 0;
  readonly #uploadWait: { readonly u: Unit; readonly ok: (release: () => void) => void }[] = [];
  /** B2.1 (`uploadBytes`): the loads that work now and what each may put over its reservation, the largest
   *  real/expected ratio seen for each unit kind, and the largest need of a streamed unit (the bound's one upload) */
  readonly #working = new Map<Unit, number>();
  #workingBytes = 0;
  readonly #ratio = new Map<string, number>();
  #maxNeed = 0;
  /** what a working load may hold at most: its reservation scaled by the largest real/expected ratio of its kind */
  #worst(u: Unit): number { return u.spec.gpuBytes * (this.#ratio.get(u.spec.kind) ?? 1) + (u.spec.transient ?? 0); }
  /** may u work now? One load always may. With `uploadBytes`, more may while the worst case of all the loads that
   *  work stays within the largest streamed unit's need (so a shed that dooms them all, or real bytes above the
   *  reservations, passes the ceiling by at most one upload, as with one load), and only for a kind whose ratio of
   *  real to expected bytes has been seen (a kind not seen yet works alone). */
  #mayWork(u: Unit): boolean {
    if (this.#uploading === 0) return true;
    if (this.#uploading >= this.#uploadLimit) return false;
    if (!this.#o.uploadBytes || !this.#ratio.has(u.spec.kind)) return false;
    for (const w of this.#working.keys()) if (!this.#ratio.has(w.spec.kind)) return false;
    return this.#workingBytes + this.#worst(u) <= this.#maxNeed;
  }
  #enter(u: Unit): () => void {
    this.#uploading++; const b = this.#worst(u); this.#working.set(u, b); this.#workingBytes += b;
    let done = false;
    return (): void => {
      if (done) return; done = true;
      this.#uploading--; this.#working.delete(u); this.#workingBytes -= b;
      while (this.#uploadWait.length && this.#mayWork(this.#uploadWait[0]!.u)) { const w = this.#uploadWait.shift()!; w.ok(this.#enter(w.u)); }
    };
  }
  /** a slot for one load to work; the returned function gives it back (to the next waiting loads that may work) */
  #uploadSlot(u: Unit): Promise<() => void> {
    if (this.#uploadWait.length === 0 && this.#mayWork(u)) return Promise.resolve(this.#enter(u));
    return new Promise((ok) => this.#uploadWait.push({ u, ok }));
  }

  /** the end (the engine's close): no more pumps, the timer is cancelled, every fetch is aborted; a load that is
   *  working ends on its own (the engine frees what it made). */
  close(): void {
    this.#stale = true;
    if (this.#timer !== null) this.#o.clock.cancel(this.#timer); this.#timer = null;
    for (const j of this.#inflight.values()) j.ctl.abort();
    this.#inflight.clear(); this.#timed.clear(); this.#slow.clear();
  }

  /** Start what the view wants, as far as the limits allow. Call after a change of needs; it calls itself when a unit is done. */
  pump(): void {
    if (this.#stale) return;
    const now = this.#o.clock.now(), par = this.par;
    const recovering = this.#ceiling(now);
    let next = Infinity;
    for (const u of this.#sleep) { if (u.at <= now) this.#refresh(u); else next = Math.min(next, u.at); }
    for (const j of this.#timed) {
      if (j.slowAt > now) { next = Math.min(next, j.slowAt); continue; }
      this.#timed.delete(j); this.#slow.add(j); this.#dirty = true; for (const u of j.waiting) this.#o.without?.(u.spec, 'slow', 0);
    }
    if (!this.#dirty && now < this.#timerAt) return;
    this.#dirty = false;
    for (const p of this.#pools.values()) if (p.dirty) { p.dirty = false; const w = [...p.waits]; p.waits.clear(); for (const u of w) this.#refresh(u); }
    const budgeted = this.#o.budget !== undefined;
    if (budgeted && this.#used - this.#drainBytes > this.#high) this.#shed(now);
    if (budgeted) for (const g of [...this.#ladders]) this.#swapLadder(g, now, par);
    let blocked = false, holdWait = false, vAt = 0;
    this.#vBegin(now);
    for (;;) {
      const p = this.#ps.n ? this.#ps.top() : -1, q = !blocked && this.#q.n ? this.#q.top() : -1;
      if (p < 0 && q < 0) break;
      const u = this.#u[q < 0 || (p >= 0 && this.#rank(p, q)) ? p : q]!;
      if (u.pool && !u.spec.first) {
        if (!this.#fits(u, par)) break;
        if (this.#slotFor(u)) this.#start(u, false, false); else { u.pool.waits.add(u); this.#refresh(u); }
        continue;
      }
      if (budgeted && !u.spec.first && this.#need(u) > this.#whole) { this.#tooLarge.add(u); this.#refresh(u); continue; }
      if (!this.#fits(u, par)) break;
      if (u.spec.first || !budgeted) { this.#start(u, false, false); continue; }
      const r = this.#admit(u, this.#need(u), this.#score[u.ix]!, vAt, now);
      if (r.ok) { vAt = r.at; this.#start(u, false, false); continue; }
      if (r.hold < Infinity) next = Math.min(next, r.hold);
      const alt = this.#ladderStep(u, par, vAt, now);
      if (alt) { vAt = alt.at; this.#start(alt.s, false, true); continue; }
      // the head is blocked; when it waits only for a hold to end it gets in by time alone: nothing skips ahead
      blocked = true; holdWait = r.hold < Infinity;
    }
    this.#vEnd();
    if (blocked && !holdWait) next = Math.min(next, this.#patient(now, par));
    // what waits for a hold to end gets in by time alone: it is still to come, not held back
    this.#deferred = (blocked && !holdWait ? this.#q.n : 0) + this.#waitForSlots();
    if (recovering && blocked) next = Math.min(next, now + 1000);
    if (this.#o.prefetch && this.#firstDone) this.#prefetch(par);
    this.#arm(next, now);
  }

  /** rule E: behind a blocked head, the units owed for `patience` start in the free bytes (no eviction),
   *  the smallest first; the time the next unit becomes patient */
  #patient(now: number, par: number): number {
    const patience = this.#o.patience ?? 8000;
    while (this.#pt.n) { const ix = this.#pt.top(); if (now - this.#u[ix]!.owedSince < patience) break; this.#pt.remove(ix); this.#pb.push(ix); }
    while (this.#pb.n) {
      const u = this.#u[this.#pb.top()]!;
      if (this.#need(u) > this.#whole) { this.#tooLarge.add(u); this.#refresh(u); continue; }
      if (this.#used + this.#need(u) > this.#high || !this.#fits(u, par)) break;
      this.#start(u, false, false);
    }
    return this.#pt.n ? this.#u[this.#pt.top()]!.owedSince + patience : Infinity;
  }

  // ---- rule S: the pools of slots
  #poolChanged(p: SlotPool): void { p.dirty = true; this.#dirty = true; }
  /** a slot for u: a free one, or the one of the least kept resident that u outranks and nothing here needs */
  #slotFor(u: Unit): boolean {
    const p = u.pool!; if (p.fixed + p.used < p.slots) return true;
    const margin = this.#o.margin ?? 1.25, score = this.#score[u.ix]!; let v: Unit | null = null, keep = Infinity;
    for (const x of p.here) {
      if (x.live > 0) continue;
      const k = this.#score[x.ix]!; if (k * margin >= score) continue;   // what u needs ranks at least as high as u: never taken
      if (!v || k < keep || (k === keep && (x.unwantedSince < v.unwantedSince || (x.unwantedSince === v.unwantedSince && x.ix > v.ix)))) { v = x; keep = k; }
    }
    if (!v) return false;
    this.#evict(v); return true;
  }
  /** the owed units that wait for a slot, and those whose parent does */
  #waitForSlots(): number {
    let n = 0;
    for (const p of this.#pools.values()) {
      if (!p.waits.size) continue;
      const blocked = (u: Unit): boolean => p.waits.has(u) || (u.owed && u.parent !== null && u.parent.pool === p && u.parent.state !== 'resident' && u.parent.state !== 'loading' && blocked(u.parent));
      for (const u of p.owed) if (blocked(u)) n++;
    }
    return n;
  }

  #fits(u: Unit, par: number): boolean {
    let fresh = 0; for (const f of u.spec.files) if (!this.#inflight.has(f.url) && !this.#held.has(f.url)) fresh++;
    const size = this.#inflight.size - Math.min(this.#slow.size, 3 * par);   // (a slow file of a unit with `spare` gives its place back)
    return !(size + fresh > par && size > 0);
  }

  #prefetch(par: number): void {
    for (; this.#prefetchAt < this.#u.length; this.#prefetchAt++) {
      const u = this.#u[this.#prefetchAt]!;
      if (u.state !== 'absent' || this.#score[u.ix]! > 0 || this.#spent(u) || !this.#parentReady(u) || (u.group && u.group.inflight) || u.lost || (u.pool && u.pool.fixed + u.pool.used >= u.pool.slots)) continue;
      if (this.#slowUnits >= Math.max(1, par >> 1) || !this.#fits(u, par)) return;
      if (!u.pool && this.#high < Infinity && this.#used + this.#need(u) > this.#low) return;
      this.#start(u, true, false);
    }
  }

  #arm(next: number, now: number): void {
    if (next === this.#timerAt) return;
    if (this.#timer !== null) this.#o.clock.cancel(this.#timer);
    this.#timer = null; this.#timerAt = next;
    if (next < Infinity) this.#timer = this.#o.clock.later(Math.max(0, next - now) + 10, () => { this.#timer = null; this.#timerAt = Infinity; this.#dirty = true; this.pump(); });
  }

  /** the score a resident unit is kept by: its score, or for the hold in force after it left the view its last one */
  #keep(v: Unit, now: number): number { const s = this.#score[v.ix]!; return s > 0 ? s : now - v.unwantedSince < this.holdMs ? v.lastScore : 0; }
  #ancestor(v: Unit, u: Unit): boolean { for (let p = u.parent; p; p = p.parent) if (p === v) return true; return false; }

  // Admission under the budget: the unit fits, or it fits after evicting units it outranks by the margin
  // (units no view wants first, then the least wanted, then the longest unwanted). Units no view wants are
  // evicted down to the low mark once eviction is needed. A unit with live children, and the unit's own
  // ancestors, are never victims. `at`: the place in the current victim pass to go on from.
  #admit(u: Unit, need: number, score: number, at: number, now: number): { ok: boolean; at: number; hold: number } {
    if (this.#used + need <= this.#high) return { ok: true, at, hold: Infinity };
    const margin = this.#o.margin ?? 1.25, take: Unit[] = []; let free = 0, hold = Infinity, k = at;
    for (; ; k++) {
      const v = this.#vAt(k); if (!v) break;
      if (v.state !== 'resident' || v.live > 0 || v === u || (v.group && v.group === u.group) || this.#ancestor(v, u)) continue;
      const keep = this.#keep(v, now);
      if (keep * margin >= score) { if (this.#score[v.ix] === 0) hold = Math.min(hold, v.unwantedSince + this.holdMs); break; }
      if (this.#used - free + need <= this.#high && (keep > 0 || this.#used - free + need <= this.#low)) break;
      take.push(v); free += v.bytes;
    }
    if (this.#used - free + need > this.#high && u.group) {
      // a coarser step of its own group would be let go when u lands: let go of it now, if that makes room
      // (the group shows the next step down meanwhile, so the budget is not exceeded while u loads)
      for (const s of u.group.steps) if (s.state === 'resident' && !s.spec.first && s.live === 0 && s.div > u.div && !this.#ancestor(s, u)) { take.push(s); free += s.bytes; }
    }
    if (this.#used - free + need > this.#high) return { ok: false, at, hold };
    for (const v of take) this.#evict(v);
    return { ok: true, at: k, hold };
  }

  /** the target of a group does not fit: the finest coarser step, finer than the one shown, that fits now */
  #ladderStep(u: Unit, par: number, at: number, now: number): { s: Unit; at: number } | null {
    const g = u.group; if (!g || u.spec.first) return null;
    for (const s of g.steps) {
      if (s.div <= u.div || s.div >= g.finest || s.spec.first) continue;
      if (!(s.state === 'absent' || s.state === 'evicted' || (s.state === 'waiting' && s.at <= now))) continue;
      if (s.parent && s.parent.state !== 'resident') continue;
      if (this.#need(s) > this.#whole || !this.#fits(s, par)) continue;
      const r = this.#admit(s, this.#need(s), this.#score[u.ix]!, at, now);
      if (r.ok) return { s, at: r.at };
    }
    return null;
  }

  /** a coarser step in flight (still fetching) gives way to its group's target when the target fits the free bytes now */
  #swapLadder(g: Group, now: number, par: number): void {
    const p = g.inflight;
    if (!p || !g.ladder || p.phase !== 1) return;
    const t = g.steps.find((s) => s.div === g.target);
    if (!t || t.spec.first || !(t.state === 'absent' || t.state === 'evicted' || (t.state === 'waiting' && t.at <= now))) return;
    if (t.parent && t.parent.state !== 'resident') return;
    if (this.#need(t) > this.#whole || this.#used - p.bytes + this.#need(t) > this.#high) return;
    this.#cancel(p);
    if (!g.inflight && this.#fits(t, par)) this.#start(t, false, false);
  }

  #evict(v: Unit): void { this.#let(v, 'evicted'); v.evictedOnce = true; this.#evictions++; }
  /** unload a resident unit: its bytes leave the account; `bytesOf` must read 0 after */
  #let(v: Unit, to: Stored): void {
    const now = this.#o.clock.now();
    this.#o.unload(v.spec, v.handle as H); v.handle = undefined;
    this.#reclaim(v, v.run);
    const left = this.#o.bytesOf?.(v.spec) ?? 0; if (left > 0) this.#leaks++;
    if (v.pool) { if (!v.spec.first) v.pool.used--; this.#poolChanged(v.pool); }
    this.#gpu -= v.bytes; if (!v.spec.first && !v.pool) { this.#used -= v.bytes; this.#usedReal -= v.bytes; }
    v.bytes = 0; v.state = to; this.#dirty = true;
    this.#vplace(v);
    for (const c of v.children) this.#refresh(c);
    for (const d of v.needs) this.#childGone(d);
    if (v.group) this.#regroup(v.group, now);
    this.#refresh(v);
  }
  /** what a run still holds after its unload or its failure: the manager frees it (`freeRun`) and counts it */
  #reclaim(u: Unit, run: number): void {
    if (!this.#o.freeRun || !run) return;
    const b = this.#o.freeRun(u.spec, run);
    if (b > 0) { this.#reclaimed++; this.#reclaimedBytes += b; }
  }
  /** a child stopped being live: a superseded step of a ladder that was kept only for its children goes */
  #childGone(p: Unit): void {
    p.live--;
    if (p.pool && p.live === 0) this.#poolChanged(p.pool);
    if (p.live === 0 && p.group && p.state === 'resident' && !p.spec.first && p.div > p.group.finest) this.#let(p, 'absent');
  }

  /** the budget fell below what is held (more external bytes, a refusal): evict the least kept, leaves first */
  #shed(now: number): void {
    for (let pass = 0; pass < 64 && this.#used > this.#high; pass++) {
      let any = false;
      this.#vBegin(now);
      for (let k = 0; this.#used > this.#high; k++) {
        const v = this.#vAt(k); if (!v) break;
        if (v.state !== 'resident' || v.live > 0) continue;
        this.#evict(v); any = true;
      }
      this.#vEnd();
      if (!any) break;
    }
    // then loads, the least wanted first: a run still fetching is cancelled (its reservation returns at once);
    // a run whose load works is doomed: its bytes leave when it ends (`drainingBytes` until then)
    if (this.#used - this.#drainBytes > this.#high) for (const u of [...this.#loading].filter((x) => !x.spec.first && !x.pool && !x.doomed).sort((a, b) => this.#score[a.ix]! - this.#score[b.ix]!)) {
      if (this.#used - this.#drainBytes <= this.#high) break;
      if (u.live === 0) this.#cancel(u);
    }
  }

  /** Evict units no view wants until the streamed GPU bytes are at most `bytes` (memory pressure). The count evicted. */
  trim(bytes: number): number {
    let n = 0;
    this.#vEnd();
    for (let pass = 0; pass < 64; pass++) {
      let any = false;
      const list: Unit[] = [];   // units no view wants, the longest unwanted first
      for (let i = this.#fhead; i >= 0; i = this.#fnext[i]!) { const v = this.#u[i]!; if (v.live === 0) list.push(v); }
      for (const v of list) {
        if (this.#used <= bytes) return n;
        if (v.state !== 'resident' || v.live > 0 || this.#score[v.ix] !== 0) continue;
        this.#evict(v); n++; any = true;
      }
      if (!any || this.#used <= bytes) break;
    }
    return n;
  }

  /** The device refused memory: the ceiling falls to the ledger's total now, and units no view wants go down to the low mark. */
  refused(): void {
    const now = this.#o.clock.now();
    this.#refusals++;
    // the cap: what is held and reserved now (the ledger's other bytes plus the streamed bytes the budget counts)
    this.#ceiling(now);
    this.#cap = Math.min(this.#cap, Math.max(0, this.#external + this.#used)); this.#refusedAt = now;
    this.#extCounted = this.#external;
    this.#ceiling(now); this.#dirty = true;
    this.trim(this.#low);
    if (this.#used - this.#drainBytes > this.#high) this.#shed(now);   // a refusal sheds at once (no grace)
  }

  #start(u: Unit, later: boolean, ladder: boolean): void {
    const now = this.#o.clock.now();
    if (u.evictedOnce) this.#refetches++;
    const run = ++this.#runSeq;
    u.run = run; u.started = now;
    u.state = 'loading'; u.phase = 1; u.doomed = false; if (later) this.#slowUnits++;
    u.bytes = u.spec.first || u.pool ? 0 : this.#need(u); if (!u.spec.first) { if (u.pool) u.pool.used++; else this.#used += u.bytes; }
    this.#loading.add(u);
    for (const d of u.needs) d.live++;
    const g = u.group;
    if (g && !u.spec.first) { g.inflight = u; g.ladder = ladder; if (ladder) this.#ladders.add(g); this.#regroup(g, now); }
    this.#refresh(u);
    for (const c of u.children) if (c.pool) this.#refresh(c);
    const files = u.spec.files.map((f) => this.#file(f.url, f.n, u));
    this.#most = Math.max(this.#most, this.#inflight.size);
    Promise.all(files).then(async (bytes) => {
      if (u.run !== run) return;                    // cancelled while its files came: nothing was made
      // (its file is here: its place in flight goes to the next one while it waits)
      if (u.parent && u.parent.state !== 'resident') { this.#dirty = true; this.pump(); }
      while (u.parent && u.parent.state !== 'resident') { if (u.run !== run || this.#stale) return; await this.#parentHere(u); if (u.run !== run || this.#stale) return; }
      // B2: at most `uploads` loads work at once (the engine: 1), so the ledger passes the ceiling by at most
      // one upload (its real bytes above its reservation, or a doomed run's bytes until it ends)
      // B2.1: a unit of the first picture holds no streamed bytes (it is part of the fixed bytes the smallest budget
      // counts): with `uploadBytes` it does not wait for a slot
      const slot = this.#uploadLimit === Infinity || (this.#o.uploadBytes && u.spec.first) ? null : await this.#uploadSlot(u);
      try {
        if (u.run !== run || this.#stale) return;   // cancelled (or the manager closed) while it waited for the slot
        u.phase = 2;
        let h: H;
        try { h = await this.#o.load(u.spec, bytes, run); } catch (e) { this.#loadFailed(u, e, run); return; }
        this.#finish(u, h);
      } finally { slot?.(); }
    }, (e: unknown) => { if (u.run === run && u.phase === 1 && u.state === 'loading') this.#failed(u, e); })
      .finally(() => { if (later) this.#slowUnits--; this.#dirty = true; this.pump(); });
  }

  /** u's parent landed, or u was cancelled (the caller looks) */
  #parentHere(u: Unit): Promise<void> { return new Promise((ok) => { u.wake = ok; }); }
  #wake(u: Unit): void { const w = u.wake; u.wake = null; w?.(); }

  /** the run's load ended: it lands, or (cancelled meanwhile) it is unloaded at once */
  #finish(u: Unit, h: H): void {
    this.#loading.delete(u); u.phase = 0;
    if (u.doomed) {
      u.doomed = false; this.#drainBytes -= u.bytes;
      this.#o.unload(u.spec, h);
      this.#reclaim(u, u.run);
      if ((this.#o.bytesOf?.(u.spec) ?? 0) > 0) this.#leaks++;
      this.#drained++; this.#cancelled++;
      this.#release(u, u.evictedOnce ? 'evicted' : 'absent');
      return;
    }
    this.#landed(u, h);
  }
  #loadFailed(u: Unit, e: unknown, run: number): void {
    this.#loading.delete(u); u.phase = 0;
    this.#reclaim(u, run);                                        // what the throwing run left, the manager frees
    if ((this.#o.bytesOf?.(u.spec) ?? 0) > 0) this.#leaks++;   // bytes still there: a leak
    if (u.doomed) { u.doomed = false; this.#drainBytes -= u.bytes; this.#drained++; this.#cancelled++; this.#release(u, u.evictedOnce ? 'evicted' : 'absent'); return; }
    this.#failed(u, e);
  }
  /** a loading unit stops loading (cancelled, failed, drained): its reservation is returned */
  #release(u: Unit, to: Stored): void {
    const now = this.#o.clock.now();
    if (u.pool) { if (!u.spec.first) u.pool.used--; this.#poolChanged(u.pool); }
    else if (!u.spec.first) this.#used -= u.bytes;
    u.bytes = 0; u.state = to; this.#dirty = true;
    // what was fetched on its account stops too, and starts again with it
    for (const c of u.children) if (c.parent === u && c.state === 'loading') this.#cancel(c);
    for (const d of u.needs) this.#childGone(d);
    const g = u.group;
    if (g && g.inflight === u) { g.inflight = null; g.ladder = false; this.#ladders.delete(g); this.#regroup(g, now); }
    this.#refresh(u);
    for (const c of u.children) if (c.pool) this.#refresh(c);
  }

  #landed(u: Unit, h: H): void {
    this.#poolNeed = 0;   // a load landed: whatever a refused pool asked for was found
    const now = this.#o.clock.now();
    if (!u.spec.first) { const d = now - u.started; this.#lat = this.#lat < 0 ? d : 0.75 * this.#lat + 0.25 * d; }
    u.handle = h;
    const real = this.#o.bytesOf?.(u.spec) ?? u.spec.gpuBytes;
    if (u.spec.first) { this.#gpuFirst += real; this.#firstLeft--; } else if (!u.pool) { this.#used += real - u.bytes; this.#usedReal += real; }
    if (u.pool) this.#poolChanged(u.pool);
    if (!u.spec.first && u.pool) this.#ratio.set(u.spec.kind, this.#ratio.get(u.spec.kind) ?? 1);
    else if (!u.spec.first && u.spec.gpuBytes > 0) { const r = real / u.spec.gpuBytes, k = u.spec.kind; this.#ratio.set(k, Math.max(this.#ratio.get(k) ?? 1, r)); this.#maxNeed = Math.max(this.#maxNeed, real + (u.spec.transient ?? 0)); }
    u.bytes = real; u.est = real; this.#gpu += real; u.state = 'resident'; u.tries = 0; this.#failedSpare.delete(u); u.full = 0; u.hurt = false; this.#dirty = true;
    this.#vplace(u);
    for (const f of u.spec.files) { this.#failures.delete(f.url); this.#inflight.get(f.url)?.waiting.delete(u); if (this.#held.has(f.url)) this.#recheckHeld(f.url); }
    const g = u.group;
    if (g && !u.spec.first) { if (g.inflight === u) { g.inflight = null; g.ladder = false; this.#ladders.delete(g); } }
    if (g && !u.spec.first && u.div > g.finest) { this.#late++; this.#let(u, 'absent'); return; }   // a finer step is here: this one is spent
    this.#o.landed?.(u.spec, h);
    for (const c of u.children) { this.#refresh(c); this.#wake(c); }
    if (g) {
      // a finer step takes the place of the coarser ones (not the first, not one with live children)
      for (const o of g.steps) if (o !== u && o.state === 'resident' && !o.spec.first && o.div > u.div && o.live === 0) this.#let(o, 'absent');
      this.#regroup(g, now);
    }
    this.#refresh(u);
    this.#enforce(u);
  }

  /** the real bytes may exceed the reservation: evict what the landed unit outranks, the least kept first;
   *  if that is not enough, the landed unit itself goes (its expected bytes are now its real bytes, so its
   *  next admission evicts enough beforehand: no loop) */
  #enforce(landed: Unit): void {
    if (landed.pool || this.#used <= this.#high) return;
    const now = this.#o.clock.now(), s = this.#score[landed.ix]!;
    this.#vBegin(now);
    for (let k = 0; this.#used > this.#high; k++) {
      const v = this.#vAt(k); if (!v || this.#keep(v, now) >= s) break;
      if (v === landed || v.state !== 'resident' || v.live > 0) continue;
      this.#evict(v);
    }
    this.#vEnd();
    if (this.#used > this.#high && !landed.spec.first && landed.state === 'resident' && landed.live === 0) this.#evict(landed);
  }

  /** no view wants u any more: a run still fetching is cancelled and its fetches no other waiting unit
   *  needs are aborted; a run whose load works is doomed (unloaded when it ends, unless wanted again) */
  #cancel(u: Unit): void {
    if (u.state !== 'loading' || u.spec.first) return;
    if (u.phase === 2) { if (!u.doomed) { u.doomed = true; this.#drainBytes += u.bytes; } return; }
    u.run = 0; u.phase = 0; this.#cancelled++; this.#wake(u);
    this.#loading.delete(u);
    for (const f of u.spec.files) {
      const j = this.#inflight.get(f.url); if (!j) continue;
      j.waiting.delete(u);
      if (!j.waiting.size && !(u.pool && j.got > NEARLY * j.n)) { j.ctl.abort(); this.#gone(f.url, j); this.#aborted++; }
    }
    this.#release(u, u.evictedOnce ? 'evicted' : 'absent');
  }

  #file(url: string, n: number, u: Unit): Promise<Uint8Array> {
    const have = this.#inflight.get(url); if (have) { have.waiting.add(u); return have.p; }
    const kept = this.#held.get(url); if (kept) { this.#dropHeld(url); this.#keepFor(url, kept, u); return Promise.resolve(kept); }
    const reload = this.#burned.has(url), ctl = new AbortController(), kind = u.spec.kind;
    const p = this.#o.fetch(url, { progress: (got) => { job.got = got; }, timeoutMs: Math.min(timeoutOf(n, this.par), u.spec.spare?.timeoutMs ?? Infinity), reload, signal: ctl.signal }).then((b) => {
      if (ctl.signal.aborted) throw new FetchError(`${url} aborted`, url, 0);
      this.#requests++; this.#wire += b.length; this.#byKind[kind] = (this.#byKind[kind] ?? 0) + b.length;
      this.#burned.delete(url); this.#keepFor(url, b, u); return b;
    }, (e: unknown) => { if (!ctl.signal.aborted) { this.#requests++; this.#burned.add(url); } throw e; });
    const s = u.spec.spare, job: FileJob = { got: 0, n, p, ctl, waiting: new Set([u]), slowAt: s ? this.#o.clock.now() + s.slowMs : Infinity }; if (s) (u.tries ? this.#slow : this.#timed).add(job);
    this.#inflight.set(url, job);
    const drop = () => { if (this.#inflight.get(url) === job) this.#gone(url, job); };
    p.then(drop, drop);
    return p;
  }
  // a shared file's bytes are kept while another holder of it is wanted and not here (it will load them)
  #keepFor(url: string, b: Uint8Array, got: Unit): void {
    const hs = this.#holdersOf(url);
    if (hs.length > 1 && hs.some((h) => h !== got && this.#waitsFor(h, url))) { this.#held.set(url, b); this.#heldBytes += b.length; }
  }
  #waitsFor(h: Unit, url: string): boolean { return this.#score[h.ix]! > 0 && h.state !== 'resident' && !(h.state === 'loading' && this.#inflight.get(url)?.waiting.has(h)) && !this.#spent(h); }
  #recheckHeld(url: string): void { if (!this.#holdersOf(url).some((h) => this.#waitsFor(h, url))) this.#dropHeld(url); }
  #dropHeld(url: string): void { const b = this.#held.get(url); if (b) { this.#heldBytes -= b.length; this.#held.delete(url); } }

  #failed(u: Unit, e: unknown): void {
    this.#loading.delete(u); u.phase = 0;
    for (const f of u.spec.files) this.#inflight.get(f.url)?.waiting.delete(u);
    if ((e as { poolFull?: boolean } | null)?.poolFull === true) {
      // a pool could not grow under the ceiling: not the device's refusal (the cap stays) and not the files' fault.
      // The bytes it asked for count against the budget until a load lands, so the budget rule evicts (or the
      // unit waits behind the residents it does not outrank); the unit tries again soon.
      this.#poolFull++; this.#poolNeed = Math.max(this.#poolNeed, (e as { bytes?: number }).bytes ?? 0);
      // The wait doubles with each refusal (250 ms to 60 s), so a pool that stays full does not fetch without end.
      u.at = this.#o.clock.now() + Math.min(250 * 2 ** u.full++, 60000);
      this.#release(u, 'waiting'); this.#refresh(u); return;
    }
    if ((e as { damaged?: boolean } | null)?.damaged === true) { this.#hurt(u, e as Error); return; }
    if ((e as { oom?: boolean } | null)?.oom === true) {   // the device refused memory: not the files' fault
      u.at = this.#o.clock.now() + 1000;
      this.#release(u, 'waiting');
      this.refused(); this.#refresh(u); return;
    }
    const fe = e instanceof FetchError ? e : new FetchError(e instanceof Error ? e.message : String(e), u.spec.files[0]?.url ?? '', 200);
    u.tries++;
    const bad = u.spec.files.some((f) => f.url === fe.url) ? u.spec.files.filter((f) => f.url === fe.url) : u.spec.files;
    for (const f of bad) this.#burned.add(f.url);
    if (u.spec.first) {
      if (u.tries >= 3) { u.at = Infinity; this.#release(u, 'waiting'); this.#o.fatal?.(u.spec, fe); return; }
      u.at = this.#o.clock.now() + 400 * 3 ** (u.tries - 1);
    } else if (u.spec.spare && u.tries >= u.spec.spare.tries && fe.status === 404) {
      for (const f of bad) this.#failures.set(f.url, { url: f.url, unit: u.spec.id, error: fe.message, status: fe.status, tries: u.tries, againInS: -1 });
      u.lost = true; this.#failedSpare.delete(u); this.#release(u, 'absent'); this.#o.without?.(u.spec, 'failed', Infinity);
      this.#checkNewer(fe.url); return;
    } else {
      const s = u.spec.spare, rests = !!s && u.tries >= s.tries, wait = rests ? s.restMs : Math.min(2000 * 2 ** (u.tries - 1), 60000);
      if (s) { this.#failedSpare.add(u); this.#o.without?.(u.spec, 'failed', rests ? wait : 0); }
      u.at = this.#o.clock.now() + wait;
      for (const f of bad) this.#failures.set(f.url, { url: f.url, unit: u.spec.id, error: fe.message, status: fe.status, tries: u.tries, againInS: wait / 1000 });
    }
    this.#release(u, 'waiting');
    if (fe.status === 404) this.#checkNewer(fe.url);
  }

  /** the bytes of u's files are not the ones the store wrote: fetch them once more past the caches, then give u up */
  #hurt(u: Unit, e: Error): void {
    for (const f of u.spec.files) this.#burned.add(f.url);
    if (!u.hurt) { u.hurt = true; u.at = 0; this.#release(u, 'waiting'); return; }
    u.lost = true; if (u.spec.spare) { this.#failedSpare.delete(u); this.#o.without?.(u.spec, 'failed', Infinity); } this.#damaged.push({ unit: u.spec.id, url: u.spec.files[0]?.url ?? '', error: e.message });
    this.#release(u, 'absent');
    this.#o.damaged?.(u.spec, e.message);
    if (u.spec.first) this.#o.fatal?.(u.spec, new FetchError(e.message, u.spec.files[0]?.url ?? '', 200));
  }

  #checkNewer(url: string): void {
    const newer = this.#o.newer; if (!newer || this.#stale || this.#checking) return;
    const now = this.#o.clock.now(); if (now - this.#checked < 10000) return;
    this.#checking = true; this.#checked = now;
    newer(url).then((yes) => {
      this.#checking = false; if (!yes || this.#stale) return;
      this.#stale = true; if (this.#timer !== null) this.#o.clock.cancel(this.#timer); this.#timer = null; this.#o.stale?.();
    }, () => { this.#checking = false; });
  }
}
