// The numbers every structure is judged by, in the owner's order: stored bytes, network bytes and
// requests, GPU bytes, quality, frame time. One record a view, readable by tests, tools and the HUD.
import type { ManagerStats } from '../resources/types.ts';
import type { Category } from '../gpu/ledger.ts';

export interface ViewNumbers {
  readonly view: string;
  readonly stored: { readonly store: number; readonly code: number; readonly codeGzip: number };
  readonly network: { readonly requests: number; readonly bytes: number; readonly firstRequests: number; readonly firstBytes: number; readonly byKind: Readonly<Record<string, number>> };
  readonly gpu: { readonly total: number; readonly peak: number; readonly byCategory: Readonly<Record<Category, number>>; readonly refusals: number };
  readonly stream: { readonly owed: number; readonly deferred: number; readonly tooLarge: number; readonly evictions: number; readonly refetches: number; readonly cancelled: number; readonly late: number; readonly leaks: number; readonly refusals: number; readonly failed: number };
  readonly frame: { readonly cpuMs: number; readonly gpuMs: number | null; readonly passMs: Readonly<Record<string, number>> };
  readonly triangles?: number;
  readonly pixels?: number;
}

/** A running median of the last n samples (frame times) */
export class Window {
  readonly #v: number[] = [];
  constructor(readonly n = 60) {}
  push(x: number): void { this.#v.push(x); if (this.#v.length > this.n) this.#v.shift(); }
  get median(): number { if (!this.#v.length) return NaN; const s = [...this.#v].sort((a, b) => a - b); return s[s.length >> 1]!; }
  get count(): number { return this.#v.length; }
}

export function viewNumbers(view: string, o: {
  stored: ViewNumbers['stored']; stats: ManagerStats; first: { requests: number; bytes: number }; owed: number;
  gpu: { total: number; peak: number; byCategory: Record<Category, number>; refusals: number };
  frame: ViewNumbers['frame']; triangles?: number; pixels?: number;
}): ViewNumbers {
  const s = o.stats;
  return {
    view, stored: o.stored,
    network: { requests: s.requests, bytes: s.wireBytes, firstRequests: o.first.requests, firstBytes: o.first.bytes, byKind: s.byKind },
    gpu: o.gpu,
    stream: { owed: o.owed, deferred: s.deferred, tooLarge: s.tooLarge, evictions: s.evictions, refetches: s.refetches, cancelled: s.cancelled, late: s.late, leaks: s.leaks, refusals: s.refusals, failed: s.failed.length },
    frame: o.frame,
    ...(o.triangles !== undefined ? { triangles: o.triangles } : {}), ...(o.pixels !== undefined ? { pixels: o.pixels } : {}),
  };
}

const mb = (b: number) => (b / 1e6).toFixed(1);
/** The HUD line: the same numbers, short */
export function hudLine(n: ViewNumbers): string {
  const g = n.gpu.byCategory, top = (Object.entries(g) as [string, number][]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k} ${mb(v)}`).join(', ');
  return `${n.view}  net ${n.network.requests} req ${mb(n.network.bytes)} MB  GPU ${mb(n.gpu.total)} MB (${top})  `
    + `frame ${n.frame.cpuMs.toFixed(1)} ms${n.frame.gpuMs !== null ? ` GPU ${n.frame.gpuMs.toFixed(1)} ms` : ''}`
    + `${n.stream.owed ? `  ${n.stream.owed} units to come` : ''}${n.stream.deferred ? `, ${n.stream.deferred} over budget` : ''}${n.stream.failed ? `, ${n.stream.failed} failed` : ''}`;
}

/** The settle rule of the live page (main.js, loop): settled once nothing is owed for the view of this
 *  moment for more than three frames in a row, after the need was ranked for the last change of the view. */
export class Settle {
  #calm = 0;
  settled = false;
  frame(o: { owed: number; pending: number; rankedFrame: number; changeFrame: number }): boolean {
    this.#calm = o.owed || o.pending || o.rankedFrame < o.changeFrame ? 0 : this.#calm + 1;
    this.settled = this.#calm > 3; return this.settled;
  }
}

/** B2: settled under a moving camera ("caught up"): nothing owed for the camera of this moment and nothing in
 *  flight for more than three frames in a row, after the need was ranked for the last change of the stream
 *  (a request or a load), whatever the camera does. A still camera that is settled is also caught up. */
export class CaughtUp {
  #calm = 0;
  caught = false;
  frame(o: { owed: number; pending: number; rankedFrame: number; streamFrame: number }): boolean {
    this.#calm = o.owed || o.pending || o.rankedFrame < o.streamFrame ? 0 : this.#calm + 1;
    this.caught = this.#calm > 3; return this.caught;
  }
}
