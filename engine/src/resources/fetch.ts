// The browser's fetch as the manager's Fetcher: a time-out, the cache mode, and a FetchError with the
// URL and the HTTP status (0: no answer). Deflated store files are inflated by the unit's load.
import { FetchError, type Fetcher } from './types.ts';

export const browserFetch: Fetcher = async (url, o) => {
  if (o.signal.aborted) throw new FetchError(`${url} aborted`, url, 0);   // (its event has been: a listener would hear nothing)
  const ctl = new AbortController(), timer = o.timeoutMs ? setTimeout(() => ctl.abort(), o.timeoutMs) : 0;
  const stop = () => ctl.abort(); o.signal.addEventListener('abort', stop);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: o.reload ? 'reload' : 'default' });
    if (!r.ok) throw new FetchError(`${url} ${r.status}`, url, r.status);
    return o.progress && r.body ? await readAll(r.body, o.progress, r.headers.get('content-encoding') ? undefined : Number(r.headers.get('content-length')) || undefined) : new Uint8Array(await r.arrayBuffer());
  } catch (e) {
    if (e instanceof FetchError) throw e;
    throw new FetchError(o.signal.aborted ? `${url} aborted` : ctl.signal.aborted ? `${url} not done in ${Math.round(o.timeoutMs / 1000)} s` : `${url} ${(e as Error)?.message ?? e}`, url, 0);
  } finally { clearTimeout(timer); o.signal.removeEventListener("abort", stop); }
};

/** the whole body, telling after each piece how much has come. all: its length, where the answer gives it (not that of a compressed one) */
async function readAll(body: ReadableStream<Uint8Array>, progress: (bytes: number, all?: number) => void, all?: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [], r = body.getReader(); let n = 0;
  for (;;) { const { done, value } = await r.read(); if (done) break; parts.push(value); n += value.length; progress(n, all); }
  if (parts.length === 1 && parts[0]!.byteLength === parts[0]!.buffer.byteLength) return parts[0]!;
  const out = new Uint8Array(n); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out;
}

export async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
}

export const browserClock = { now: () => performance.now(), later: (ms: number, fn: () => void) => setTimeout(fn, ms), cancel: (t: unknown) => clearTimeout(t as number) };
