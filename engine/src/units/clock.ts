// The GPU's time of a unit's own passes: a timestamp at both ends of each, read back a few frames later. Without the feature it says nothing.
import type { EngineGpu } from '../gpu/device.ts';

const KEEP = 600;
export class PassClock {
  /** ms of the frames that did each kind of work, and of all kinds together (`frame`), the last 600 of each */
  readonly ms: Record<string, number[]> = { frame: [] };
  #set: GPUQuerySet | null; #buf: GPUBuffer | null = null; #back: GPUBuffer[] = []; #busy = [false, false]; #at = 0; #kinds: string[] = []; #pend: { k: number; kinds: string[]; work: number } | null = null;
  /** the ms of a frame, and the work that `end` was told of */
  seen: ((ms: number, work: number) => void) | null = null;
  /** passes: the most of them in a frame */
  constructor(eg: EngineGpu<'texprep'>, readonly passes: number, label: string) {
    this.#set = eg.raster.querySet(passes * 2); if (!this.#set) return;
    this.#buf = eg.buffer(passes * 16, 0x200 /* QUERY_RESOLVE */ | 4 /* COPY_SRC */, 'images', 'gi', label + ' timestamps');
    this.#back = [0, 1].map((k) => eg.buffer(passes * 16, 8 /* COPY_DST */ | 1 /* MAP_READ */, 'readback', 'gi', `${label} timestamps back ${k}`));
  }
  begin(): void { this.#kinds = []; this.#pend = null; }
  /** the part of a compute pass's description that times it */
  pass(kind: string): Pick<GPUComputePassDescriptor, 'timestampWrites'> {
    const k = this.#kinds.length * 2; this.#kinds.push(kind); return this.#set ? { timestampWrites: { querySet: this.#set, beginningOfPassWriteIndex: k, endOfPassWriteIndex: k + 1 } } : {};
  }
  /** after the frame's last pass. work: what the unit reckons it has done, for `seen` */
  end(enc: GPUCommandEncoder, work = 0): void {
    const k = this.#at, kinds = this.#kinds, n = kinds.length * 16; if (!this.#set || this.#busy[k] || !n) return;
    enc.resolveQuerySet(this.#set, 0, kinds.length * 2, this.#buf!, 0); enc.copyBufferToBuffer(this.#buf!, 0, this.#back[k]!, 0, n); this.#pend = { k, kinds, work }; this.#at ^= 1;
  }
  /** the frame is submitted */
  read(): void {
    const p = this.#pend; this.#pend = null; if (!p) return; const b = this.#back[p.k]!; this.#busy[p.k] = true;
    b.mapAsync(1 /* READ */).then(() => {
      const t = new BigUint64Array(b.getMappedRange()), by: Record<string, number> = { frame: 0 };
      p.kinds.forEach((kind, i) => { const ms = Number(t[2 * i + 1]! - t[2 * i]!) / 1e6; by[kind] = (by[kind] ?? 0) + ms; by['frame']! += ms; });
      b.unmap(); this.#busy[p.k] = false; this.seen?.(by['frame']!, p.work); for (const [kind, x] of Object.entries(by)) { const l = (this.ms[kind] ??= []); l.push(x); if (l.length > KEEP) l.shift(); }
    }, () => { this.#busy[p.k] = false; });
  }
}
