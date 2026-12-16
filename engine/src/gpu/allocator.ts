// The account of GPU allocations: every handle the engine makes is entered in the ledger with its bytes,
// category and owner, and leaves it when freed. Pure (no WebGPU): gpu/device.ts drives it with the real
// device, tests with a fake one.
//
// Runs. An allocation may carry the id of the load run that made it (`add(..., run)`, or the scope
// `withRun(run).add(...)` that an async loader keeps across its awaits). `freeRun(run)` lets go of
// what that run still holds: the resource manager calls it when a load throws (and after an unload),
// so a loader that throws without freeing leaves nothing in the account.
import { Ledger, type Allocation, type Category } from './ledger.ts';

/** an allocation the device refused */
export class OutOfMemory extends Error { readonly oom = true; }

/** what `withRun` gives a loader: `add` enters the allocation under the run */
export interface RunScope<H extends object> {
  readonly run: number;
  add<T extends H>(h: T, bytes: number, category: Category, owner: string, label: string, free: (h: H) => void): T;
}

interface Held<H> { readonly a: Allocation; readonly free: (h: H) => void; readonly run: number }

/** The account of allocations: pure (no WebGPU), so a test drives it with a fake backend. */
export class Allocator<H extends object = object> {
  readonly ledger: Ledger;
  readonly #held = new Map<H, Held<H>>();
  readonly #byOwner = new Map<string, Set<H>>();
  readonly #byRun = new Map<number, Set<H>>();
  readonly #refusedHandlers: ((bytes: number) => void)[] = [];
  #refusedSince: string | null = null;
  constructor(ledger = new Ledger()) { this.ledger = ledger; }

  /** make `h` and enter its bytes; `free` lets go of it; `run`: the load run that made it (0: none) */
  add<T extends H>(h: T, bytes: number, category: Category, owner: string, label: string, free: (h: H) => void, run = 0): T {
    const a = this.ledger.add(category, owner, bytes, label);
    this.#held.set(h, { a, free, run });
    let s = this.#byOwner.get(owner); if (!s) this.#byOwner.set(owner, (s = new Set())); s.add(h);
    if (run) { let r = this.#byRun.get(run); if (!r) this.#byRun.set(run, (r = new Set())); r.add(h); }
    return h;
  }
  /** a scope that enters every allocation under `run` (for a loader with awaits between its allocations) */
  withRun(run: number): RunScope<H> {
    return { run, add: (h, bytes, category, owner, label, free) => this.add(h, bytes, category, owner, label, free, run) };
  }
  free(h: H): void {
    const r = this.#held.get(h); if (!r) return;
    this.#held.delete(h); this.ledger.remove(r.a);
    const s = this.#byOwner.get(r.a.owner); s?.delete(h); if (s && !s.size) this.#byOwner.delete(r.a.owner);
    if (r.run) { const q = this.#byRun.get(r.run); q?.delete(h); if (q && !q.size) this.#byRun.delete(r.run); }
    r.free(h);
  }
  /** let go of everything an owner holds (a unit's unload); the bytes freed */
  freeOwner(owner: string): number {
    const s = this.#byOwner.get(owner); if (!s) return 0;
    const before = this.ledger.byOwner(owner);
    for (const h of [...s]) this.free(h);
    return before - this.ledger.byOwner(owner);
  }
  /** let go of everything a run still holds; the bytes freed (0: the run held nothing) */
  freeRun(run: number): number {
    const s = this.#byRun.get(run); if (!s) return 0;
    let b = 0;
    for (const h of [...s]) { b += this.#held.get(h)?.a.bytes ?? 0; this.free(h); }
    return b;
  }
  /** let go of every allocation (the engine's close); the bytes freed */
  freeAll(): number {
    let b = 0;
    for (const h of [...this.#held.keys()]) { b += this.#held.get(h)?.a.bytes ?? 0; this.free(h); }
    return b;
  }
  bytesOf(owner: string): number { return this.ledger.byOwner(owner); }
  /** the bytes a run holds now */
  bytesOfRun(run: number): number { let b = 0; for (const h of this.#byRun.get(run) ?? []) b += this.#held.get(h)?.a.bytes ?? 0; return b; }
  /** the device refused `h` (out of memory): it leaves the account, the limit falls, the handlers run */
  refuse(h: H, message: string): void {
    const bytes = this.#held.get(h)?.a.bytes ?? 0;
    this.free(h); this.ledger.refused(); this.#refusedSince = message;
    for (const f of this.#refusedHandlers) f(bytes);
  }
  onRefused(f: (bytes: number) => void): void { this.#refusedHandlers.push(f); }
  /** throw OutOfMemory if an allocation was refused since the last check */
  takeRefusal(): void { const m = this.#refusedSince; this.#refusedSince = null; if (m !== null) throw new OutOfMemory(m); }
}
