// The resource manager's contract. Pure: the fetch, the clock and the GPU work come in from outside,
// so the manager is tested without a GPU and without a network.
export interface UnitFile {
  readonly url: string;
  /** bytes stored (on the wire, before any HTTP compression) */
  readonly n: number;
}

export interface UnitSpec {
  readonly id: string;
  /** a label the manager only counts by (`stats().byKind`: wire bytes by the kind of the unit that asked) */
  readonly kind: string;
  readonly files: readonly UnitFile[];
  /** the GPU bytes the unit is expected to hold once loaded: reserved while it loads; once loaded
   *  the manager counts the bytes the allocator entered for it (`bytesOf`) */
  readonly gpuBytes: number;
  /** a unit of the first picture: fetched before anything else (par0), three tries, never evicted */
  readonly first?: boolean;
  /** a residency ladder: the units of one group are steps of one thing (an image at 1/8, 1/4, ... the
   *  full size); the finest resident step is shown. A step no finer than the finest resident one is
   *  spent (never fetched while that one stays); when a finer step lands the coarser ones are let go
   *  (not the first: it stays). After an eviction the group steps down to the finest step still
   *  resident, and the steps between become wanted again. */
  readonly group?: string;
  /** the unit's step in its group: 1/div of the full size each way (smaller is finer) */
  readonly div?: number;
  /** a unit that must be resident before this one is loaded (a cluster page's parent page). A unit without a pool is
   *  not fetched before that either, a unit of a pool is fetched as soon as its parent is loading. A parent
   *  is not evicted while one of its children is resident or loading, and is wanted at least as much
   *  as its most wanted child */
  readonly parent?: string;
  /** the other units it needs (a cluster page depends on several): each ranks at least as high as this one and is not let
   *  go while this one is resident or loading. Only `parent` holds back its start. Registered before it. */
  readonly needs?: readonly string[];
  /** the pool of slots it lives in (`ManagerOptions.pools`): one slot, reserved before the fetch; its bytes are the
   *  pool's, not the budget's (rule S) */
  readonly pool?: string;
  /** B2: the bytes its load holds only while it works (an image's encode scratch), above gpuBytes: reserved with
   *  it while it loads, so the ledger stays inside the ceiling during the load; given back when it lands */
  readonly transient?: number;
  /** a unit that the picture can do without, because something coarser stands in its place (a texture tile). After `tries`
   *  fetches a file that is not there (404) is given up for good, and one that did not answer rests for `restMs`. A fetch ends after `timeoutMs`. After `slowMs` it holds no place among the files in flight, so
   *  that a file that never answers holds up no other. From then on, or from its first failure, it counts as answered: `owed` leaves it out */
  readonly spare?: { readonly tries: number; readonly slowMs: number; readonly timeoutMs: number; readonly restMs: number };
}

/** `spent`: a finer step of its group is resident; `evicted`: let go of by the budget (absent again) */
export type UnitState = 'absent' | 'loading' | 'resident' | 'waiting' | 'evicted' | 'spent';

export class FetchError extends Error {
  constructor(message: string, readonly url: string, readonly status: number) { super(message); }
}

/** The bytes of a file. `reload`: ask past the browser's cache (after a failure). `signal`: aborted when
 *  no unit that waits on the file is wanted any more. `progress`: told the bytes that have come so far, and all of
 *  them where the answer says it (a fetcher may leave it out). Rejects with FetchError. */
export type Fetcher = (url: string, o: { readonly timeoutMs: number; readonly reload: boolean; readonly signal: AbortSignal; readonly progress?: (bytes: number, all?: number) => void }) => Promise<Uint8Array>;

export interface Clock {
  now(): number;
  later(ms: number, fn: () => void): unknown;
  cancel(timer: unknown): void;
}

export interface ManagerOptions<H = unknown> {
  readonly fetch: Fetcher;
  readonly clock: Clock;
  /** files in flight at most after the first picture (default 6) */
  readonly par?: number;
  /** files in flight at most before the first picture (default 48) */
  readonly par0?: number;
  /** loads that may work at once (B2; default no limit). The engine passes 1: the ledger then passes the ceiling
   *  by at most one upload (the real bytes of the load that works above its reservation). */
  readonly uploads?: number;
  /** B2.1: with `uploads` > 1, more than one load works only while the worst case of the loads that work (each
   *  reservation scaled by the largest real/expected ratio seen for its kind) stays within the largest streamed
   *  unit's need, so the bound stays one upload; a kind not seen land yet works alone. The first picture's units
   *  take no slot. Default false: `uploads` is a plain count. */
  readonly uploadBytes?: boolean;
  /** The GPU memory ceiling. `high`: the bytes the device may hold for everything the ledger counts;
   *  the streamed units get `high` minus the ledger's other bytes (`ledgerTotal`, re-read each pump).
   *  Above it a unit is admitted only by evicting units of lower need; units no view wants are evicted
   *  down to `low` (the same fraction of the streamed budget). Omitted: no budget. */
  readonly budget?: { readonly high: number; readonly low: number };
  /** rule S: pools of equal slots by name. A unit with `pool` takes one slot of it and no bytes of the budget. */
  readonly pools?: Readonly<Record<string, { readonly slots: number }>>;
  /** a unit was given up: its file was damaged twice, the second time fetched past the caches */
  readonly damaged?: (unit: UnitSpec, error: string) => void;
  /** a unit with `spare` counts as answered from now on, though it has not come: its fetch is slow, or it failed. `rest`: it is not asked for again for so many ms (Infinity: never) */
  readonly without?: (unit: UnitSpec, why: 'slow' | 'failed', rest: number) => void;
  /** the ledger's total bytes now (every category); omitted: the manager's own bytes are all there is */
  readonly ledgerTotal?: () => number;
  /** a unit evicts another only when its score exceeds the other's by this factor (default 1.25) */
  readonly margin?: number;
  /** the longest time (ms) a unit that left the view keeps its last score against eviction (default 2000);
   *  the hold in force is this times the share of recent leavers that came back (see README) */
  readonly hold?: number;
  /** ms a wanted unit waits behind a blocked one before it may start in free bytes (default 8000) */
  readonly patience?: number;
  /** no effect (kept for compatibility): the skip-ahead looks at the units that have waited `patience`,
   *  smallest first, however many rank above them (rule E) */
  readonly skipAhead?: number;
  /** a return counts (rule F) when a leaver is named again within this many measured load times
   *  (fetch + load of a run), at least hold/4 and at most hold (default 4) */
  readonly holdLatencies?: number;
  /** no effect since B2 (the budget is a hard bound): B1's grace, the ms a rise of the ledger's other bytes had to
   *  last before it counted against the streamed budget, let the ledger pass the ceiling */
  readonly shedAfter?: number;
  /** fetch every unit after the wanted ones (prefetch=1); default false: what no view wants is not fetched */
  readonly prefetch?: boolean;
  /** decode and upload one run of a unit; returns the handle of what it made (given back to `unload`).
   *  `run` is unique across the manager (a loader may tag its allocations with it: `Allocator.withRun`).
   *  A throw counts as a failure of the unit's files (an error with `oom: true` is the device refusing
   *  memory: the ceiling falls, and the unit waits; one with `damaged: true` says that the bytes are not the store's: `damaged` above); a load that throws must have freed what it made, unless `freeRun` is given.
   *  The page shows nothing of a run before `landed`. */
  readonly load: (unit: UnitSpec, bytes: readonly Uint8Array[], run: number) => Promise<H> | H;
  /** a run became resident: the page may draw its handle from now on */
  readonly landed?: (unit: UnitSpec, handle: H) => void;
  /** let go of what one run made (evicted, replaced by a finer step, or a run that ended after it was cancelled) */
  readonly unload: (unit: UnitSpec, handle: H) => void;
  /** let go of what run `run` of the unit still holds (the allocator's `freeRun`); the bytes freed. Called
   *  when a load throws and after each unload: a loader that throws without freeing leaks nothing
   *  (`stats().reclaimed`). Omitted: a load that throws must have freed what it made. */
  readonly freeRun?: (unit: UnitSpec, run: number) => number;
  /** the GPU bytes the allocator holds for a unit now (the ledger's account of its owner); omitted: `gpuBytes` */
  readonly bytesOf?: (unit: UnitSpec) => number;
  /** whether a newer version of the site took away the file (asked after a 404, at most every 10 s) */
  readonly newer?: (url: string) => Promise<boolean>;
  /** a unit of the first picture failed three times: the page has nothing to draw */
  readonly fatal?: (unit: UnitSpec, e: FetchError) => void;
  readonly stale?: () => void;
}

export interface FailureRec { readonly url: string; readonly unit: string; readonly error: string; readonly status: number | null; readonly tries: number; /** the seconds to the next try, -1: none, it was given up */ readonly againInS: number }

/** a unit given up because its file is damaged */
export interface DamageRec { readonly unit: string; readonly url: string; readonly error: string }

export interface ManagerStats {
  readonly requests: number;
  readonly wireBytes: number;
  readonly byKind: Readonly<Record<string, number>>;
  readonly inFlight: number;
  /** those of them that the picture does not wait for (UnitSpec.spare) */
  readonly slow: number;
  readonly mostInFlight: number;
  /** GPU bytes of resident units (the allocator's account), first units included */
  readonly gpuBytes: number;
  readonly gpuFirstBytes: number;
  /** streamed bytes the budget counts: resident streamed units plus the reservations of loading ones */
  readonly budgetBytes: number;
  readonly evictions: number;
  /** fetches of a unit that had been evicted before: the thrash count */
  readonly refetches: number;
  /** wanted units held back by the budget at the last pump (the first refused one and every one after it) */
  readonly deferred: number;
  /** wanted units larger than the whole budget: never fetched */
  readonly tooLarge: number;
  /** loads cancelled because no view wanted the unit any more */
  readonly cancelled: number;
  /** fetches aborted with them */
  readonly aborted: number;
  /** coarser steps that landed after a finer one and were let go at once */
  readonly late: number;
  /** bytes of shared files kept for a unit that will load them */
  readonly heldBytes: number;
  /** units whose unload left bytes in the allocator's account */
  readonly leaks: number;
  /** out-of-memory refusals met in loads */
  readonly refusals: number;
  /** loads a pool refused (PoolFull: no new chunk under the ceiling; the budget rule evicts, the cap stays) */
  readonly poolFull: number;
  readonly failed: readonly FailureRec[];
  /** units given up: their files were damaged, also when fetched past the caches */
  readonly damaged?: readonly DamageRec[];
  /** rule S: per pool its slots, the slots held (resident, loading, or kept for a first unit) and the units that wait for one */
  readonly pools?: Readonly<Record<string, { readonly slots: number; readonly used: number; readonly waits: number }>>;
  readonly stale: boolean;
  /** the streamed budget in force (ceiling, after an out-of-memory drop and its recovery, less the ledger's other bytes) */
  readonly highBytes: number;
  /** the ledger's bytes that are not the manager's streamed units, read at the last pump */
  readonly externalBytes: number;
  /** the hold in force (ms) */
  readonly holdMs: number;
  /** runs that ended after their unit was cancelled, and were unloaded */
  readonly drained: number;
  /** reservations of runs cancelled while their load works (counted in budgetBytes until they end) */
  readonly drainingBytes: number;
  /** runs whose leftovers the manager freed itself (`freeRun` returned > 0), and the bytes */
  readonly reclaimed?: number;
  readonly reclaimedBytes?: number;
  /** the measured time of a run, start to landing (ms, moving average; -1: none yet) */
  readonly loadMs?: number;
  /** the ledger's other bytes not counted yet against the budget (a rise inside the `shedAfter` grace) */
  readonly externalGraceBytes?: number;
}
