// Which units of a fixed pool of equal slots to hold (the cluster pages of B3: 64 KiB each), when the view may want more
// than the pool has. Pure: numbers in, a set out; the manager fetches and evicts (manager.ts "Rule S").
//
// The view gives each unit a want: the largest error on the screen (in pixels over the cut's bound) that the picture
// shows while the unit is not here. A unit needs its dependencies (coarser units), and the roots are always held.
// `update` takes the units in order of want, each with every dependency that is not held yet, as long as they fit. So the
// set is closed under dependencies, it never holds more than the pool's slots, and what is left out are the units with the
// smallest errors. The largest want left out is `threshold`: the picture is the cut at that error bound, not at 1. It
// moves with the view, up when the wants grow and down when there is room, without a step: the cut on the GPU keeps its
// own bound, and a cluster whose children are not held is drawn in their place.
//
// Stable at rest: a unit held before counts `margin` times its want, so two units of nearly equal want do not take the
// slot from each other in turn. Each change raises the wants held by that factor, so with a still view the changes end.
/** the score of a unit that is held only because there is room (its want ended less than `hold` ms ago) */
export const HELD = 0.5;

export interface SlotPlanOptions {
  /** per unit: the units it needs (coarser ones); no cycle */
  readonly deps: readonly (readonly number[])[];
  /** units always held (the manager's `first` units of the pool); each may have no dependency but another root */
  readonly roots: Iterable<number>;
  readonly slots: number;
  /** a unit not held takes the place of a held one only when it is wanted more by this factor (default 1.25) */
  readonly margin?: number;
  /** ms a unit that is here and no longer wanted stays in the set while there is room (default 2000) */
  readonly hold?: number;
  /** ms a unit that is still to come stays in the set after the last want of it. Its fetch ends with it: long enough that a
   *  want that flickers does not ask twice, short enough that what the view left does not pile up (default 150) */
  readonly grace?: number;
}

export class SlotPlan {
  /** per unit: its score in the set (the largest want of it and of what needs it; 0: not in the set) */
  readonly score: Float64Array;
  /** the largest want left out (1: nothing is left out) */
  threshold = 1;
  /** wanted units left out */
  leftOut = 0;
  /** units in the set, the roots included */
  size = 0;
  /** units in the set that the view wants, with what they need and the roots: the rest of the pool is a look ahead or not let go yet */
  inView = 0;
  readonly slots: number;
  readonly #deps: readonly (readonly number[])[];
  readonly #roots: readonly number[];
  readonly #margin: number;
  readonly #hold: number;
  readonly #grace: number;
  /** per unit: when the view wanted it last, and when the view or the way ahead did */
  readonly #asked: Float64Array;
  readonly #named: Float64Array;
  readonly #known: Uint8Array;
  readonly #lost: Uint8Array;
  #lostAny = false;
  #next: Float64Array;
  #missing: number[] = [];

  constructor(o: SlotPlanOptions) {
    const n = o.deps.length;
    this.#deps = o.deps; this.#roots = [...new Set(o.roots)]; this.slots = o.slots; this.#margin = o.margin ?? 1.25; this.#hold = o.hold ?? 2000; this.#grace = o.grace ?? 150;
    if (!(o.slots >= this.#roots.length)) throw new Error(`a pool of ${o.slots} slots does not hold its ${this.#roots.length} root units`);
    this.score = new Float64Array(n); this.#next = new Float64Array(n); this.#asked = new Float64Array(n).fill(-Infinity); this.#named = new Float64Array(n).fill(-Infinity); this.#known = new Uint8Array(n); this.#lost = new Uint8Array(n);
    for (const r of this.#roots) this.score[r] = HELD;
    this.size = this.#roots.length;
  }

  /** a unit that cannot be had (its file is damaged): it and what needs it are left out from now on */
  lose(g: number): void { this.#lost[g] = 1; this.#lostAny = true; }
  /** whether the last `update` saw no want for g (a want that comes now is news) */
  isNew(g: number): boolean { return this.#known[g] === 0; }

  /** take g and every dependency not in the set yet, if they fit; their scores become at least s */
  #take(g: number, s: number): boolean {
    const next = this.#next, miss = this.#missing; miss.length = 0;
    // the units to add: marked with -1 while the walk runs
    if (next[g] === 0) { next[g] = -1; miss.push(g); }
    let ok = true;
    for (let i = 0; i < miss.length && ok; i++) {
      if (this.#lostAny && this.#lost[miss[i]!]) ok = false;
      else for (const d of this.#deps[miss[i]!]!) if (next[d] === 0) { next[d] = -1; miss.push(d); }
    }
    if (!ok || this.size + miss.length > this.slots) { for (const k of miss) next[k] = 0; return false; }
    this.size += miss.length;
    for (const k of miss) next[k] = s;
    if (next[g]! < s) { next[g] = s; miss.push(g); }
    // a dependency ranks at least as high as what needs it
    while (miss.length) for (const d of this.#deps[miss.pop()!]!) if (next[d]! < s) { next[d] = s; miss.push(d); }
    return true;
  }

  /** the set for these wants (0: not wanted). ahead: what the view is expected to want next (look-ahead.ts); they take
   *  room that no wanted unit asks for, so they never leave one out. here: whether a unit has come (default: all have) */
  update(want: ArrayLike<number>, now: number, ahead?: ArrayLike<number> | null, here?: (g: number) => boolean): void {
    const n = this.score.length, next = this.#next, old = this.score, wanted: number[] = [], held: number[] = [];
    next.fill(0); this.size = 0; this.threshold = 1; this.leftOut = 0;
    for (const r of this.#roots) { next[r] = HELD; this.size++; }
    for (let g = 0; g < n; g++) {
      const w = want[g]!, k = w > 0; this.#known[g] = k ? 1 : 0;
      if (k || (ahead && ahead[g]! > 0)) this.#named[g] = now;
      if (k) { this.#asked[g] = now; wanted.push(g); } else if (old[g]! > 0 && (!here || here(g) ? now - this.#asked[g]! < this.#hold : now - this.#named[g]! < this.#grace)) held.push(g);
    }
    const eff = (g: number): number => want[g]! * (old[g]! > 0 ? this.#margin : 1);
    wanted.sort((a, b) => eff(b) - eff(a) || a - b);
    for (const g of wanted) if (!this.#take(g, want[g]!)) { this.leftOut++; this.threshold = Math.max(this.threshold, want[g]!); }
    this.inView = this.size;
    // what is left of the pool: what the camera is on its way to, then units the view wanted a moment ago, the latest first
    if (ahead) {
      const l: number[] = []; for (let g = 0; g < n; g++) if (ahead[g]! > 0 && !(want[g]! > 0)) l.push(g);
      l.sort((a, b) => ahead[b]! - ahead[a]! || a - b);
      for (const g of l) this.#take(g, ahead[g]!);
    }
    held.sort((a, b) => this.#named[b]! - this.#named[a]! || a - b);
    for (const g of held) if (this.size < this.slots) this.#take(g, HELD);
    this.score.set(next);
  }
}

/** B3: 64 KiB page slots of the cluster page pool by tier (one buffer, made whole at the first page). A scene with fewer
 *  pages gets a slot for each, and the roots always have theirs (slotCount). */
const PAGE_SLOTS: Readonly<Record<string, number>> = { desktop: 512, laptop: 256, phone: 512 };
/** the share of a scene's own number that a tier takes. A phone's is a quarter: a scene with its own number is a cave,
 *  whose rocks have texture tiles to hold beside the pages */
const ASKED_SHARE: Readonly<Record<string, number>> = { desktop: 1, laptop: 0.5, phone: 0.25 };
/** the slots a scene document asks for (`geometry.slots`, a number for a desktop) on a tier, or the tier's own */
export function slotsOf(tier: string, asked?: number): number { return asked ? Math.max(1, Math.round(asked * (ASKED_SHARE[tier] ?? 1))) : PAGE_SLOTS[tier] ?? 512; }

/** The slots of a pool: the tier's, at least the roots (they never leave), at most the units there are. */
export function slotCount(tier: number, roots: number, units: number): number { return Math.max(1, Math.min(Math.max(tier, roots), units)); }
