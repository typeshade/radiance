// What the GPU has been given and has not finished. Safari ends its GPU process, and every device with it, when one command
// buffer runs for 3 seconds (WebKit, Queue.mm commandBufferWatchdogTimeout; an iPhone on iOS 27.2.1 held 2.7 s and lost the device at
// 3.2 s). So on a tier with a frame ceiling the loads wait while the GPU is behind, and a lost device leaves the name of the work
// that ran at that moment. Pure: gpu/ext.ts `watch` puts it round a device's queue.

interface Job { readonly name: string; readonly at: number }
export class Backlog {
  /** the jobs not done, in the order of the queue; the first one runs */
  readonly #jobs: Job[] = [];
  #freeAt = 0;
  /** the job that ran the longest so far */
  longest = { name: '', ms: 0 };
  constructor(readonly now: () => number) {}
  /** a job submitted now; the returned call says that it is done */
  add(name: string): () => void {
    const j = { name, at: this.now() }; this.#jobs.push(j);
    return () => {
      const i = this.#jobs.indexOf(j); if (i < 0) return;
      // (a queue works in order: what stands before a job that is done, is done)
      for (const k of this.#jobs.splice(0, i + 1)) { const t = this.now(), ms = t - Math.max(k.at, this.#freeAt); this.#freeAt = t; if (ms > this.longest.ms) this.longest = { name: k.name, ms }; }
    };
  }
  get jobs(): number { return this.#jobs.length; }
  /** ms since the oldest job not done was submitted */
  get behind(): number { return this.#jobs.length ? this.now() - this.#jobs[0]!.at : 0; }
  /** the job that runs now, and for how long, and the names of those behind it */
  running(): { readonly name: string; readonly ms: number; readonly next: readonly string[] } | null { const j = this.#jobs[0]; return j ? { name: j.name, ms: this.now() - Math.max(j.at, this.#freeAt), next: this.#jobs.slice(1).map((x) => x.name) } : null; }
}
