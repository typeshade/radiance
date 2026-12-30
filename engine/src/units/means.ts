// The means that a kernel takes once of the images of a material (units/clusters.ts, units/gi-means.ts). Under load the images have been read as
// empty, so the mean was 0 and the voxels of the leaves stayed black in the shade. The kernel leaves a 0 in the last number of a mean that it could
// not take, and its reader goes on with the usual value. The number is read back, and such a mean is taken again some frames later.
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, type Buf } from '../gpu/handles.ts';
import type { Commands } from '../gpu/work.ts';

/** frames until a mean that was not there is taken again. Each further time waits twice as long, and after the last one nobody asks again: an image may be black */
export const AGAIN = 15, TRIES = 9;

export class Means<K> {
  /** by mean: how often it was taken for nothing, and the frame from which it is wanted (never again: Infinity) */
  readonly #tries = new Map<K, number>(); readonly #from = new Map<K, number>();
  readonly #asked: K[] = [];
  /** means that wait to be taken again */
  #missing = 0;
  #back: Buf | null = null; #busy = false; #frame = 0; #next = Infinity;
  /** means taken again so far */
  repeats = 0;
  constructor(readonly eg: Pick<EngineGpu<'texprep'>, 'buffer' | 'work'>, readonly owner: string, /** the means a frame may ask for */ readonly room: number) {}

  /** a frame begins. True: look which means are wanted now */
  begin(): boolean { this.#frame++; if (this.#busy || this.#frame < this.#next) return false; this.#next = this.#missing ? this.#frame + AGAIN : Infinity; return true; }
  /** whether to take this mean in this frame. While the last ones are on their way back it waits */
  wants(key: K): boolean {
    const from = this.#from.get(key) ?? 0; if (from === Infinity) return false;
    if (this.#busy || this.#asked.length >= this.room) { this.#next = Math.min(this.#next, this.#frame + 1); return false; }
    return from <= this.#frame;
  }
  /** the mean is known: nobody asks for it again */
  done(key: K): void { if ((this.#from.get(key) ?? Infinity) !== Infinity) { this.#missing--; this.repeats++; } this.#from.set(key, Infinity); }
  /** the kernel wrote this mean (four numbers from byte `at` of `from`) */
  ask(work: Commands, key: K, from: Buf, at: number): void {
    this.#back ??= this.eg.buffer(this.room * 16, BUF.COPY_DST | BUF.MAP_READ, 'readback', this.owner, 'means back');
    this.done(key); work.copy(from, at, this.#back, 16 * this.#asked.length, 16); this.#asked.push(key);
  }
  /** after the frame's submit */
  afterSubmit(): void { if (this.#busy || !this.#asked.length) return; this.#busy = true; this.eg.work.read(this.#back!, this.#told).then(this.#over, this.#over); }
  readonly #over = (): void => { this.#asked.length = 0; this.#busy = false; };
  readonly #told = (bytes: ArrayBuffer): void => {
    const f = new Float32Array(bytes); this.#asked.forEach((key, i) => {
      const tries = (this.#tries.get(key) ?? 0) + 1; if (f[4 * i + 3]! > 0 || tries >= TRIES) return;
      const from = this.#frame + AGAIN * 2 ** (tries - 1); this.#tries.set(key, tries); this.#from.set(key, from); this.#missing++; this.#next = Math.min(this.#next, from);
    });
  };
}
