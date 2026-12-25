// What the GPU has been given and has not finished. Safari ends its GPU process, and every device with it, when it is more than
// 3 seconds behind: an iPhone on Safari 27.2 lost the device with one job of 3.2 s (2.7 s held), and with 715 jobs of 7 ms given
// at once, at 3.1 s. Two frames in flight without a break held for 8 s. So on a tier with a frame ceiling the frames and the loads
// wait while the GPU is behind, and a lost device leaves the names and the times of the last jobs. Pure: gpu/ext.ts `watch` puts it round
// a device's queue.

/** how many finished jobs are kept */
const LAST = 8;
interface Job { readonly name: string; readonly at: number; /** the pipelines that were being compiled when it was submitted */ readonly compiling: number }
/** a job that is done: `from` its submission, `ms` its own time */
interface Done { readonly name: string; readonly ms: number; readonly from: number; readonly compiling: number }
export class Backlog {
  /** the jobs not done, in the order of the queue; the first one runs */
  readonly #jobs: Job[] = [];
  #freeAt = 0;
  /** the job that ran the longest so far */
  longest: Done = { name: '', ms: 0, from: 0, compiling: 0 };
  /** the most ms a job took from its submission to its end, and the most jobs not done at one time */
  most = { behind: 0, jobs: 0 };
  /** the last jobs that are done */
  readonly last: Done[] = [];
  /** `pipes`: the pipelines made and asked for */
  constructor(readonly now: () => number, readonly pipes: () => readonly [made: number, asked: number] = () => [0, 0]) {}
  /** a job submitted now; the returned call says that it is done */
  add(name: string): () => void {
    const [made, asked] = this.pipes(), j: Job = { name, at: this.now(), compiling: asked - made }; this.#jobs.push(j); this.most.jobs = Math.max(this.most.jobs, this.#jobs.length);
    return () => {
      const i = this.#jobs.indexOf(j); if (i < 0) return;
      // (a queue works in order: what stands before a job that is done, is done)
      for (const k of this.#jobs.splice(0, i + 1)) { const t = this.now(), ms = t - Math.max(k.at, this.#freeAt); this.#freeAt = t; const d: Done = { name: k.name, ms, from: k.at, compiling: k.compiling }; if (ms > this.longest.ms) this.longest = d; this.most.behind = Math.max(this.most.behind, t - k.at); this.last.push(d); if (this.last.length > LAST) this.last.shift(); }
    };
  }
  get jobs(): number { return this.#jobs.length; }
  /** ms since the oldest job not done was submitted */
  get behind(): number { return this.#jobs.length ? this.now() - this.#jobs[0]!.at : 0; }
  /** the job that runs now, and for how long, and the names of those behind it */
  running(): { readonly name: string; readonly ms: number; readonly next: readonly string[] } | null { const j = this.#jobs[0]; return j ? { name: j.name, ms: this.now() - Math.max(j.at, this.#freeAt), next: this.#jobs.slice(1).map((x) => x.name) } : null; }
  /** one line for the failed state. A lost device may end every job that waited, so the last ones say it when none is left */
  report(): string {
    const of = (d: Done) => `${d.name || '-'} ${d.ms.toFixed(0)} ms at ${(d.from / 1000).toFixed(1)} s${d.compiling ? ` (compiling ${d.compiling})` : ''}`, r = this.running(), j = this.#jobs[0], [made, asked] = this.pipes();
    return `running ${r && j ? `${of({ ...j, ms: r.ms, from: j.at })}, queued ${r.next.length}` : 'nothing'}, now ${(this.now() / 1000).toFixed(1)} s, behind ${this.behind.toFixed(0)} ms, pipelines ${made}/${asked}, longest ${of(this.longest)}, most behind ${this.most.behind.toFixed(0)} ms, most queued ${this.most.jobs}, last ${this.last.map(of).join(', ') || '-'}`;
  }
}

/** what a paced queue allows: ms it may be behind, jobs not done, loads that submit at the same time, and the ms after which a load no longer counts (one may wait for another) */
export const PACE = { behind: 200, jobs: 3, loads: 4, hold: 1000 } as const;
/** The loads go to the GPU in their order, a few at a time, and each waits once while the GPU is behind. Once: slow frames alone must not hold them for ever */
export class Pace {
  #turn: Promise<void> = Promise.resolve();
  readonly #on: Promise<void>[] = [];
  /** `caught`: resolves when the queue has done what it was given; `rest`: a timer */
  constructor(readonly b: Backlog, readonly caught: () => Promise<unknown>, readonly rest: (ms: number) => Promise<void>) {}
  get late(): boolean { return this.b.jobs > PACE.jobs || this.b.behind > PACE.behind; }
  run<T>(load: () => Promise<T>): Promise<T> {
    const mine = this.#turn.then(async () => {
      while (this.#on.length >= PACE.loads) await Promise.race(this.#on);
      if (this.late) await this.caught().catch(() => undefined);
      const p = load(), end: Promise<void> = Promise.race([p.then(() => undefined, () => undefined), this.rest(PACE.hold)]).then(() => { this.#on.splice(this.#on.indexOf(end), 1); });
      this.#on.push(end); return { p };   // (in an object: the next one's turn does not wait for the load)
    });
    this.#turn = mine.then(() => undefined, () => undefined);
    return mine.then((x) => x.p);
  }
}
