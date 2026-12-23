// The files that hold several units (a packed file: the cluster pages that a view fetches together). The manager keeps such a
// file while another of its units is wanted and not here. Here the last ones stay a while longer, up to `max` bytes: a page of
// a file that came a moment ago is read from it and makes no request. A file asked for again past the caches is fetched.
import type { Fetcher } from './types.ts';

export class PackCache {
  readonly #held = new Map<string, Uint8Array>();
  #bytes = 0;
  /** the asks answered from here, and their bytes */
  readonly stats = { hits: 0, hitBytes: 0 };
  constructor(readonly max: number, readonly packed: (url: string) => boolean) {}
  get bytes(): number { return this.#bytes; }
  wrap(fetch: Fetcher): Fetcher {
    return async (url, o) => {
      if (!this.packed(url)) return fetch(url, o);
      const b = o.reload ? undefined : this.#held.get(url);
      if (b) { this.#held.delete(url); this.#held.set(url, b); this.stats.hits++; this.stats.hitBytes += b.length; return b; }
      const got = await fetch(url, o); this.#keep(url, got); return got;
    };
  }
  clear(): void { this.#held.clear(); this.#bytes = 0; }
  #keep(url: string, b: Uint8Array): void {
    const old = this.#held.get(url); if (old) { this.#held.delete(url); this.#bytes -= old.length; }
    if (b.length > this.max) return;
    this.#held.set(url, b); this.#bytes += b.length;
    for (const [u, x] of this.#held) { if (this.#bytes <= this.max) break; this.#held.delete(u); this.#bytes -= x.length; }
  }
}
