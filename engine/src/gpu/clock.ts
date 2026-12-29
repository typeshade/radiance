// The GPU's time of a unit's own passes: a timestamp at both ends of each, read back a few frames later. Without the feature it says nothing.
import type { EngineGpu } from './device.ts';

const KEEP = 600;
/** the places of a pass's two times */
export type PassTimes = GPUComputePassTimestampWrites;
export class PassClock {
  /** ms of the frames that did each kind of work, and of all kinds together (`frame`), the last 600 of each */
  readonly ms: Record<string, number[]> = { frame: [] };
  #set: GPUQuerySet | null; #buf: GPUBuffer | null = null; #back: GPUBuffer[] = []; #busy = [false, false]; #at = 0; #kinds: string[] = []; #pend = -1;
  /** by read-back buffer: the kinds and the work of the frame that it holds, and what is done when it is here */
  readonly #of: [string[], string[]] = [[], []]; readonly #work = [0, 0]; readonly #here = [() => this.#take(0), () => this.#take(1)] as const; readonly #lost = [() => { this.#busy[0] = false; }, () => { this.#busy[1] = false; }] as const;
  /** by pass of a frame: the places of its times. And the ms of a frame by kind */
  #times: readonly PassTimes[] = []; readonly #by = new Map<string, number>();
  /** the ms of a frame, the work that `end` was told of, and the ms by kind. What it takes out of them is not kept in `ms` */
  seen: ((ms: number, work: number, by: Map<string, number>) => void) | null = null;
  /** passes: the most of them in a frame */
  constructor(eg: EngineGpu<'texprep'>, readonly passes: number, label: string) {
    this.#set = eg.raster.querySet(passes * 2); if (!this.#set) return; const querySet = this.#set;
    this.#times = Array.from({ length: passes }, (_, i) => ({ querySet, beginningOfPassWriteIndex: 2 * i, endOfPassWriteIndex: 2 * i + 1 }));
    this.#buf = eg.buffer(passes * 16, 0x200 /* QUERY_RESOLVE */ | 4 /* COPY_SRC */, 'images', 'gi', label + ' timestamps');
    this.#back = [0, 1].map((k) => eg.buffer(passes * 16, 8 /* COPY_DST */ | 1 /* MAP_READ */, 'readback', 'gi', `${label} timestamps back ${k}`));
  }
  begin(): void { this.#kinds.length = 0; this.#pend = -1; }
  /** the part of a pass's description that times it */
  pass(kind: string): PassTimes | null { const k = this.#kinds.length; this.#kinds.push(kind); return this.#times[k] ?? null; }
  /** after the frame's last pass. work: what the unit reckons it has done, for `seen` */
  end(enc: GPUCommandEncoder, work = 0): void {
    const k = this.#at, kinds = this.#kinds, n = kinds.length * 16; if (!this.#set || this.#busy[k] || !n) return;
    enc.resolveQuerySet(this.#set, 0, kinds.length * 2, this.#buf!, 0); enc.copyBufferToBuffer(this.#buf!, 0, this.#back[k]!, 0, n);
    this.#kinds = this.#of[k]!; this.#of[k] = kinds; this.#work[k] = work; this.#pend = k; this.#at ^= 1;
  }
  /** the frame is submitted */
  read(): void { const k = this.#pend; this.#pend = -1; if (k < 0) return; this.#busy[k] = true; this.#back[k]!.mapAsync(1 /* READ */).then(this.#here[k], this.#lost[k]); }
  #take(k: number): void {
    const b = this.#back[k]!, t = new BigUint64Array(b.getMappedRange()), by = this.#by; let frame = 0; by.clear();
    this.#of[k]!.forEach((kind, i) => { const ms = Number(t[2 * i + 1]! - t[2 * i]!) / 1e6; by.set(kind, (by.get(kind) ?? 0) + ms); frame += ms; });
    b.unmap(); this.#busy[k] = false; this.seen?.(frame, this.#work[k]!, by); this.#keep('frame', frame); for (const [kind, ms] of by) this.#keep(kind, ms);
  }
  #keep(kind: string, ms: number): void { const l = (this.ms[kind] ??= []); l.push(ms); if (l.length > KEEP) l.shift(); }
}
