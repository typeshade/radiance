// What an open is busy with, for a page that shows it (docs/scene.md "Loading"). The engine writes into the log and the page reads
// it a few times a second: nothing here runs in a frame, and nothing is fetched for it. Pure: no DOM, no GPU.
//
// A row is a thing that the picture waits for: the page's code, the device, the documents, the pipelines, and the files by what they
// hold. The totals are the sizes that the catalog and the indexes give (`n`), counted afresh at each reading from what is still to
// come, so a file that the view no longer wants leaves the total. A row that has all its bytes and still has units to put on the GPU
// says so. The time left is only that of the bytes known to come, at the rate of the last seconds. Pipelines have a count and no time.

export const ROWS = ['code', 'gpu', 'scene', 'shaders', 'terrain', 'geometry', 'textures', 'instances', 'light'] as const;
export type RowName = (typeof ROWS)[number];
export interface LoadRow {
  readonly name: RowName;
  readonly state: 'wait' | 'busy' | 'done' | 'failed';
  /** bytes here, and in all (null: not known) */
  readonly bytes: readonly [here: number, all: number | null] | null;
  /** things done, and in all (files, pipelines, blocks) */
  readonly items: readonly [done: number, all: number] | null;
  /** units whose bytes are all here and that are not on the GPU yet */
  readonly upload: number;
  /** files that did not come (they are asked for again) */
  readonly missing: number;
  /** ms from its start to its end; null while it lasts */
  readonly ms: number | null;
}
export interface GpuMemory { readonly total: number; readonly peak: number; readonly ceiling: number; readonly parts: readonly (readonly [name: string, bytes: number])[] }
export interface LoadView {
  /** since the page was asked for */
  readonly ms: number;
  readonly rows: readonly LoadRow[];
  /** bytes a second over the last RATE_MS; null: nothing on its way, or too early to say */
  readonly rate: number | null;
  /** ms until the bytes known to come are here, at that rate */
  readonly left: number | null;
  readonly frames: number;
  readonly memory: GpuMemory | null;
  /** what the device and the picture are (a line for a report) */
  readonly about: string;
  readonly failed: { readonly row: RowName; readonly reason: string } | null;
}
/** a unit still to come, and its files */
export interface Coming { readonly row: RowName; readonly files: readonly { readonly url: string; readonly n: number }[] }

export const RATE_MS = 2500;
const EARLY_MS = 400;
interface FileAt { row: RowName; n: number | null; got: number; state: 'way' | 'here' | 'missing' }

export class LoadLog {
  readonly #files = new Map<string, FileAt>();
  readonly #span = new Map<RowName, { from: number; to: number }>();
  readonly #rate: [t: number, bytes: number][] = [];
  #bytes = 0;
  #frozen: LoadView | null = null;
  /** the engine's answers, set as soon as it has them */
  coming: (() => Iterable<Coming>) | null = null;
  pipelines: (() => readonly [made: number, asked: number]) | null = null;
  light: (() => readonly [done: number, all: number]) | null = null;
  memory: (() => GpuMemory) | null = null;
  frames: () => number = () => 0;
  about: () => string = () => '';
  /** everything that the open makes has been asked for: a row with nothing to do is done, not waiting */
  opened = false;
  /** the page shows it no more: the engine's files are no longer followed */
  closed = false;

  /** now: ms since the page was asked for */
  constructor(readonly now: () => number = () => performance.now()) {}

  /** a file is asked for. n: its stored size, where a document gives it. */
  file(url: string, row: RowName, n: number | null): { /** bytes here so far, of `all` where the answer says it */ got(bytes: number, all?: number): void; /** its bytes, or null: it did not come (or was no longer wanted) */ end(bytes: number | null, wanted?: boolean): void } {
    const f: FileAt = { row, n, got: 0, state: 'way' }; this.#files.set(url, f); this.#touch(row);
    const got = (b: number, all?: number): void => { this.#bytes += b - f.got; f.got = b; if (all !== undefined) f.n = all; };
    return { got, end: (b, wanted = true) => {
      if (b !== null) { got(b, b); f.state = 'here'; } else if (this.#files.get(url) === f) { if (wanted) { f.state = 'missing'; f.got = 0; } else this.#files.delete(url); }
      this.#touch(row);
    } };
  }
  /** a file that the page fetched itself */
  add(url: string, row: RowName, bytes: number, from: number, to: number): void { this.#files.set(url, { row, n: bytes, got: bytes, state: 'here' }); const s = this.#span.get(row); this.#span.set(row, { from: Math.min(from, s?.from ?? Infinity), to: Math.max(to, s?.to ?? 0) }); }
  /** a row without files begins, or ends */
  begin(row: RowName): void { this.#touch(row); this.#open.add(row); }
  end(row: RowName): void { this.#open.delete(row); this.#touch(row); }
  readonly #open = new Set<RowName>();
  /** the counted rows that were at work at the last reading */
  readonly #counting = new Set<RowName>();
  #touch(row: RowName): void { const t = this.now(), s = this.#span.get(row); if (s) s.to = t; else this.#span.set(row, { from: t, to: t }); }

  /** The open stopped, or the engine did after it: the first reason stays, with everything as it stood. row: where, when it is known;
   *  else the first row at work. */
  fail(reason: string, row?: RowName): void {
    if (this.#frozen) return;
    const v = this.read(), file = [...this.#files].find(([u, f]) => f.state === 'missing' && reason.includes(u));
    const at = row ?? file?.[1].row ?? v.rows.find((r) => r.state === 'busy')?.name ?? 'gpu';
    this.#frozen = { ...v, rate: null, left: null, failed: { row: at, reason }, rows: v.rows.map((r) => (r.name === at ? { ...r, state: 'failed' } : r)) };
  }

  read(): LoadView {
    if (this.#frozen) return this.#frozen;
    const t = this.now(), sum = new Map<RowName, { got: number; all: number; known: boolean; done: number; n: number; way: number; missing: number; upload: number; units: number }>();
    const of = (r: RowName) => { let s = sum.get(r); if (!s) sum.set(r, s = { got: 0, all: 0, known: true, done: 0, n: 0, way: 0, missing: 0, upload: 0, units: 0 }); return s; };
    for (const f of this.#files.values()) {
      const s = of(f.row); s.got += f.got; s.n++;
      if (f.state === 'here') s.done++; else if (f.state === 'way') s.way++; else s.missing++;
      if (f.state === 'way' && f.n === null) s.known = false;
      s.all += f.state === 'way' ? Math.max(f.n ?? 0, f.got) : f.got;
    }
    let left = 0, waiting = false; const seen = new Set<string>();
    for (const c of this.coming?.() ?? []) {
      const s = of(c.row); s.units++; let here = true;
      for (const x of c.files) {
        const f = this.#files.get(x.url); if (f?.state !== 'here') here = false;
        if (seen.has(x.url)) continue; seen.add(x.url);
        if (!f || f.state === 'missing') { s.all += x.n; s.n += f ? 0 : 1; }
      }
      if (here) s.upload++;
    }
    const rows: LoadRow[] = [];
    for (const name of ROWS) {
      const s = sum.get(name), span = this.#span.get(name), pair = name === 'shaders' ? this.pipelines?.() : name === 'light' ? this.light?.() : null, two = pair && pair[1] > 0 ? pair : null;
      if (s) { left += s.all - s.got; if (s.way) waiting = true; }
      const busy = this.#open.has(name) || (!!s && (s.way > 0 || s.units > 0)) || (!!two && two[0] < two[1]);
      if (two && (busy || !span || this.#counting.has(name))) this.#touch(name);
      if (two && busy) this.#counting.add(name); else this.#counting.delete(name);
      const at = this.#span.get(name), state = busy ? 'busy' : at && (this.opened || (!s && !two) || name === 'code' || (s && this.coming)) ? 'done' : at ? 'busy' : 'wait';
      if (state === 'wait' && this.opened) continue;
      rows.push({ name, state, bytes: s ? [s.got, s.known ? s.all : null] : null, items: two ? [Math.min(two[0], two[1]), two[1]] : name === 'scene' && s ? [s.done, s.n] : null, upload: s?.upload ?? 0, missing: s?.missing ?? 0, ms: state === 'done' && at ? at.to - at.from : null });
    }
    const q = this.#rate; if (!q.length || t - q[q.length - 1]![0] >= 100) q.push([t, this.#bytes]);
    while (q.length > 2 && t - q[1]![0] >= RATE_MS) q.shift();
    const [t0, b0] = q[0]!, rate = waiting && t - t0 >= EARLY_MS && this.#bytes > b0 ? ((this.#bytes - b0) * 1000) / (t - t0) : null;
    return { ms: t, rows, rate, left: rate && left > 0 && this.coming ? (left / rate) * 1000 : null, frames: this.frames(), memory: this.memory?.() ?? null, about: this.about(), failed: null };
  }
}
