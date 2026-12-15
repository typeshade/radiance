// A clock and a network that a test drives by hand.
import { FetchError, type Clock, type Fetcher } from './types.ts';

export class FakeClock implements Clock {
  t = 0;
  #timers: { at: number; fn: () => void; id: number }[] = [];
  #id = 0;
  now(): number { return this.t; }
  later(ms: number, fn: () => void): unknown { const id = ++this.#id; this.#timers.push({ at: this.t + ms, fn, id }); return id; }
  cancel(timer: unknown): void { this.#timers = this.#timers.filter((x) => x.id !== timer); }
  pending(): number { return this.#timers.length; }
  /** move the time on, firing the timers that come due in order */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (let n = 0; ; n++) {
      if (n > 100000) throw new Error(`FakeClock: more than 100000 timers in ${ms} ms (a timer loop)`);
      this.#timers.sort((a, b) => a.at - b.at);
      const t = this.#timers[0];
      if (!t || t.at > end) break;
      this.#timers.shift(); this.t = t.at; t.fn(); await settle();
    }
    this.t = end;
  }
}

/** let every promise that can settle settle */
export const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

export interface Request { url: string; reload: boolean; timeoutMs: number; ok(bytes?: number): void; fail(status: number): void }

/** A network that answers only when the test says: `open` holds the requests in flight. With `auto`,
 *  each request is answered at once with `bytes(url)` bytes, or the status `fail(url)` gives. */
export class FakeNet {
  readonly open: Request[] = [];
  readonly log: { url: string; reload: boolean }[] = [];
  auto = false;
  sizes = new Map<string, number>();
  failWith: (url: string) => number = () => 0;
  readonly aborted: string[] = [];
  readonly fetch: Fetcher = (url, o) => new Promise<Uint8Array>((res, rej) => {
    this.log.push({ url, reload: o.reload });
    const r: Request = {
      url, reload: o.reload, timeoutMs: o.timeoutMs,
      ok: (n) => { this.#close(r); res(new Uint8Array(n ?? this.sizes.get(url) ?? 100)); },
      fail: (status) => { this.#close(r); rej(new FetchError(`${url} ${status}`, url, status)); },
    };
    o.signal.addEventListener('abort', () => { if (this.open.includes(r)) { this.aborted.push(url); this.#close(r); rej(new FetchError(`${url} aborted`, url, 0)); } });
    if (this.auto) { const s = this.failWith(url); if (s) r.fail(s); else r.ok(); return; }
    this.open.push(r);
  });
  #close(r: Request): void { const i = this.open.indexOf(r); if (i >= 0) this.open.splice(i, 1); }
  async answerAll(): Promise<void> { while (this.open.length) { for (const r of [...this.open]) r.ok(); await settle(); } }
}
