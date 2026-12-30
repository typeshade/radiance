// A measurement for the test hooks (src/app/hooks.ts, `hooks=1`): the GPU's time of the other ways of the indirect light against the number of cells
// that a frame takes (docs/gi.md, Other ways at rest). No other page loads this file.
// The frames run as they always do, and three things differ: the number of cells is given and not found by the pace, the cells forget their sets every
// AGAIN frames so that none runs out of them, and each kernel of a look has a pass of its own.
import { PassClock } from '../gpu/clock.ts';
import type { Commands } from '../gpu/work.ts';
import type { GiLight, GiProbe } from './gi.ts';
import type { GiSee } from './gi-see.ts';
import type { GiWork } from './gi-work.ts';

/** lib-giplan.shade.ts UNIT and TRACE_COST: a frame takes room * UNIT * 512 / TRACE_COST cells */
const UNIT = 30000, TRACE_COST = 3750;
/** two looks and their frames with sets (giplan.shade.ts SPELL) */
const AGAIN = 14;
/** frames that come first, while the numbers of the last row still arrive */
const FIRST = 24;

/** ms at the median and at the highest 5 % */
type Ms = readonly [median: number, high: number, frames: number];
export interface CurveRow {
  /** the cells that were asked for, and those that a frame took at the median */ readonly asked: number; readonly cells: number; readonly ways: number;
  /** ms of the pass of these cells. For 0 cells: the pass with its dispatch and no groups */ readonly other: Ms;
  /** ms of the other passes of the light in the same frames */ readonly plan: Ms; readonly fill: Ms; readonly trace: Ms; readonly light: Ms;
  /** ms of the kernels of a look, in the frames that looked */ readonly look: Readonly<Record<'see' | 'rank' | 'level' | 'pick', Ms>>;
  /** what the last look found: cells that a set helps */ readonly wanted: number;
}
const sum = (l: readonly number[]): Ms => { const s = [...l].sort((a, b) => a - b), at = (q: number): number => Math.round((s[Math.min(Math.floor(s.length * q), s.length - 1)] ?? NaN) * 1000) / 1000; return [at(0.5), at(0.95), s.length]; };

interface Told { readonly by: Readonly<Record<string, number>>; readonly cells: number; readonly looked: boolean }
export class Fixed implements GiProbe {
  readonly room: number; readonly frames = new Map<number, Told>(); readonly looks = new Map<number, Readonly<Record<string, number>>>(); #n = 0; #see: GiSee | null = null;
  constructor(cells: number, readonly clock: PassClock) {
    // (limitOf adds a thousandth and a half)
    this.room = Math.ceil(cells * TRACE_COST / 512) / UNIT - 0.001; clock.seen = (_, tick, by) => { this.looks.set(tick, Object.fromEntries(by)); };
  }
  before(work: Commands, plan: GiWork, see: GiSee): void { this.clock.begin(); this.#see = see; see.timed(this.clock); if (this.#n++ % AGAIN === 0) { work.clear(see.done); plan.version.view++; } }
  after(work: Commands, tick: number): void { work.time(this.clock, tick); }
  stop(): void { this.#see?.timed(null); }
  read(): void { this.clock.read(); }
  seen(tick: number, by: ReadonlyMap<string, number>, cells: number, looked: boolean): void { if (this.#n > FIRST && cells >= 0) this.frames.set(tick, { by: Object.fromEntries(by), cells, looked }); }
}

const clocks = new WeakMap<GiLight, PassClock>();
/** One row for each number of cells, over so many frames with sets. It waits until the light is at rest, and the page must draw */
export async function giCurve(gi: GiLight, cells: readonly number[] = [0, 16, 80, 160, 320, 640, 1280, 2560], frames = 60): Promise<CurveRow[]> {
  if (!gi.clock.ms['frame']!.length) throw new Error('this device gives no times'); if (gi.probe) throw new Error('a measurement runs');
  // (a look that finds fewer than 64 cells ends the view, and its list holds those of 6 frames: giplan.shade.ts FEW)
  if (cells.some((n) => n && n < 11)) throw new Error('0 cells or at least 11');
  while (!gi.atRest) await new Promise((ok) => setTimeout(ok, 50));
  const rows: CurveRow[] = [], clock = clocks.get(gi) ?? new PassClock(gi.eg, 4, 'gi curve'); clocks.set(gi, clock);
  try {
    for (const asked of cells) {
      // (a frame without cells is one that looks, or one of the steps of the light: the same dispatches with no groups)
      const p = new Fixed(asked || 80, clock), fits = (t: Told): boolean => (asked ? t.cells > 0 : t.cells === 0), end = performance.now() + 30000; gi.probe = p;
      const count = (): number => { let n = 0; for (const t of p.frames.values()) if (fits(t)) n++; return n; };
      while (count() < (asked ? frames : frames / 4) && performance.now() < end) await new Promise((ok) => setTimeout(ok, 50));
      const all = [...p.frames], mine = all.filter(([, t]) => fits(t)).map(([, t]) => t), of = (k: string): Ms => sum(mine.map((t) => t.by[k]).filter((x) => x !== undefined));
      const looked = all.filter(([, t]) => t.looked).map(([tick]) => p.looks.get(tick)).filter((x) => x !== undefined), look = (k: string): Ms => sum(looked.map((l) => l[k]!)), took = sum(mine.map((t) => t.cells))[0];
      rows.push({ asked, cells: took, ways: took * 32, other: of('other'), plan: of('plan'), fill: of('fill'), trace: of('trace'), light: of('light'), look: { see: look('see'), rank: look('rank'), level: look('level'), pick: look('pick') }, wanted: gi.stats.other.wanted });
    }
  } finally { (gi.probe as Fixed | null)?.stop(); gi.probe = null; }
  return rows;
}
