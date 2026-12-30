// Which cells of the indirect light the picture reads (shaders/gisee.shade.ts; docs/gi.md, Other ways at rest). They alone look along other ways,
// so that work follows the picture and not the scene. The plan says in which frames these kernels run (giplan.shade.ts finer).
import type { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, type Binding, type Buf, type Resource } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, type Commands, type Kernel, type Timed } from '../gpu/work.ts';
import type { GiTextures } from './gi-cells.ts';
import { GROUPS, type GiWork } from './gi-work.ts';

/** cells of both volumes, and those that the list holds (gisee.shade.ts ROOM) */
const CELLS = 262144, ROOM = 73728;
const KERNELS = ['see', 'rank', 'level', 'pick'] as const;
/** the last picture's depth for the draws (units/contact.ts values): near w 0 says that there is none */
export interface Near { readonly nearProj: ArrayLike<number>; readonly near: ArrayLike<number> }

export class GiSee {
  readonly ready: Promise<void>;
  bytes = 0;
  /** per cell its sets of other ways, and the cells that take the next one */
  readonly done: Buf; readonly list: Buf;
  near: Near | null = null;
  #each: readonly Timed[] | null = null;
  readonly #eye: StructData; readonly #eyeBuf: Buf; readonly #at = new Float32Array(4);
  readonly #kernels: readonly Kernel[]; #bound: readonly Binding[] = []; #turn = 0;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly plan: GiWork, tex: GiTextures, cells: Buf) {
    const shader = new Shader(eg.raster, pack, 'gisee'), S = BUF.STORAGE | BUF.COPY_DST, buf = (n: number, use: number, label: string): Buf => { this.bytes += n; return eg.buffer(n, use, 'images', 'gi', label); };
    this.#eye = shader.values('eye'); this.#eyeBuf = buf(this.#eye.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'gi eye');
    this.done = buf(CELLS * 4, S, 'gi sets'); this.list = buf(ROOM * 4, S, 'gi seen'); const reads = { buffer: buf(CELLS * 4, S, 'gi reads') };
    const own: Record<string, Resource> = { eye: { buffer: this.#eyeBuf }, giAt: { buffer: tex.at }, nearTex: tex.views.nearTex, cells: { buffer: cells }, readsW: reads, reads, readsR: reads, doneW: { buffer: this.done }, asked: { buffer: plan.asked }, seenW: { buffer: this.list } };
    this.#kernels = KERNELS.map((n) => shader.kernel(n)); this.ready = made(...this.#kernels).then(() => { this.#bound = this.#kernels.map((k, i) => k.bind(own, 'gi ' + KERNELS[i]!)); });
  }
  /** a measurement: every kernel has a pass of its own on this clock */
  timed(clock: PassClock | null): void { this.#each = clock && KERNELS.map((name) => [clock, name] as const); }
  /** the kernels of a look. The plan gives them no groups in the other frames */
  record(work: Commands, timed: Timed): void {
    const K = this.#kernels, b = this.#bound, go = this.plan.go, n = this.near, at = this.#at, here = n !== null && n.near[3]! > 0, t = this.#turn = (this.#turn + 1) % 4096;
    // (each frame looks at other places of the picture, spread evenly: the sequence of the plastic number)
    at[0] = here ? n.near[0]! : 0; at[1] = here ? n.near[1]! : 0; at[2] = (0.5 + t * 0.7548776662) % 1; at[3] = (0.5 + t * 0.5698402910) % 1;
    if (here) this.#eye.put('proj', n.nearProj); this.#eye.put('near', at); this.eg.work.write(this.#eyeBuf, 0, this.#eye.bytes);
    const each = this.#each; if (each) { for (let i = 0; i < 4; i++) work.compute('gi look', each[i]).use(K[i]!).runBy(b[i]!, go, (i === 2 ? GROUPS.level : i ? GROUPS.rank : GROUPS.see) * 4).end(); return; }
    work.compute('gi look', timed).use(K[0]!).runBy(b[0]!, go, GROUPS.see * 4).use(K[1]!).runBy(b[1]!, go, GROUPS.rank * 4).use(K[2]!).runBy(b[2]!, go, GROUPS.level * 4).use(K[3]!).runBy(b[3]!, go, GROUPS.rank * 4).end();
  }
}
