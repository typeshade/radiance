// What a view needs, written down beforehand (docs/scene.md "Opening list"). The cut on the GPU says what a view needs, but only
// once its pipelines are compiled, seconds after the page opens, and then level by level, because a page is asked for after the
// one above it. With the list the files of the first view come while the pipelines compile, all at once, and the cut finds them.
// The list is a hint: a unit that it names and the store does not have is passed over, and one that it lacks comes as before.

export interface OpeningDoc {
  readonly format: 'engine-opening/1';
  /** by the name of a view, and `<view>@tall` for a picture that is higher than wide: the height of the picture the list was made with
   *  (pixels), and the units it held at rest, each with its score (1: an error at the bound, manager.ts) */
  readonly views: Readonly<Record<string, { readonly height: number; readonly units: readonly (readonly [unit: string, score: number])[] }>>;
}

/** the list of a file, or null for one that is none (the scene opens without it) */
export function readOpening(v: unknown): OpeningDoc | null {
  const o = v as OpeningDoc | null;
  if (!o || o.format !== 'engine-opening/1' || !o.views || typeof o.views !== 'object') return null;
  for (const l of Object.values(o.views)) if (!l || !(l.height > 0) || !Array.isArray(l.units) || !l.units.every((x) => Array.isArray(x) && typeof x[0] === 'string' && Number.isFinite(x[1]))) return null;
  return o;
}

/** The units to ask for from the start, the most wanted first. size: this picture's. One that is higher than wide sees less to the
 *  sides, so it has a list of its own or none. A smaller picture shows a smaller error, so it takes fewer pages. Only the scores of
 *  pages are errors in pixels; the rest is taken as it is. */
export function openingWants(o: OpeningDoc | null, view: string, size: readonly [number, number]): [string, number][] {
  const l = o?.views[size[1] > size[0] ? view + '@tall' : view], k = l ? size[1] / l.height : 1, out: [string, number][] = [];
  for (const [id, s] of l?.units ?? []) { const w = id.startsWith('page:') ? s * Math.min(k, 1) : s; if (!id.startsWith('page:') || w >= Math.min(s, 1)) out.push([id, w]); }
  return out.sort((a, b) => b[1] - a[1]);
}

/** how long an open waits for its list (ms) once all else is ready for the first files: a hint is not worth more */
export const LIST_WAIT = 800;
/** the list if it comes in time, else null */
export function inTime<T>(list: Promise<T | null>, ms = LIST_WAIT): Promise<T | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([list, new Promise<null>((ok) => { t = setTimeout(() => ok(null), ms); })]).finally(() => clearTimeout(t));
}

/** Files on their way before the unit that reads them is asked for: at most `par` at once, in the order given. `take` gives the
 *  file to its reader, once; a file not begun yet is left to the reader. */
export class Ahead {
  readonly #get: (url: string, stop: AbortSignal) => Promise<Uint8Array>;
  readonly #at = new Map<string, Promise<Uint8Array>>();
  readonly #stops = new Map<string, AbortController>();
  readonly #queue: string[];
  #open = 0;
  #closed = false;
  constructor(urls: Iterable<string>, par: number, get: (url: string, stop: AbortSignal) => Promise<Uint8Array>) {
    this.#get = get; this.#queue = [...new Set(urls)].reverse();
    for (let i = 0; i < par; i++) this.#next();
  }
  #next(): void {
    const u = this.#closed ? undefined : this.#queue.pop(); if (u === undefined) return;
    this.#open++;
    const stop = new AbortController(), p = this.#get(u, stop.signal), end = (): void => { this.#open--; this.#stops.delete(u); this.#next(); };
    this.#stops.set(u, stop);
    this.#at.set(u, p); p.then(end, () => { this.#at.delete(u); end(); });
  }
  take(url: string): Promise<Uint8Array> | null {
    const p = this.#at.get(url);
    if (p) { this.#at.delete(url); return p; }
    const i = this.#queue.indexOf(url); if (i >= 0) this.#queue.splice(i, 1);
    return null;
  }
  /** files on their way */
  get open(): number { return this.#open; }
  /** begin no more, and stop what nobody took. all: what a reader took and still waits for too (the engine's end) */
  close(all = false): void { this.#closed = true; this.#queue.length = 0; const l = all ? [...this.#stops.keys()] : [...this.#at.keys()]; this.#at.clear(); for (const u of l) this.#stops.get(u)?.abort(); }
}
