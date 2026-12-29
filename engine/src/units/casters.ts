// The map of the casters (docs/sun-rays.md; shaders/casters.shade.ts), for the sun shadow whose every edge is as wide as the way to its caster makes it (shadow=rays). It is made
// from the newest near shadow map in each frame, only where the picture lies, and the draws read it in the place of the crown map (units/crowns.ts).
import { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, TEX, type Binding, type Buf, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Kernel } from '../gpu/work.ts';
import { pictureIn, type Part } from './crowns.ts';

/** the texels of the near map a side of a tile of this map */
export const TILE = 4;
/** a tile holds two layers of four numbers, and the pass keeps the cells it is made from */
export const casterTexture = (eg: EngineGpu<'texprep'>, near: number): Tex => { const n = near / TILE; return eg.rawTexture({ size: [n, n, 2], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster map' }, n * n * 16, 'shadow', 'shadow'); };

type Vec = ArrayLike<number>;
/** the values of the Frame that the kernels read */
const FIELDS = ['shadow0', 'eye', 'shadowInfo', 'ground', 'was'] as const;

export class CasterMap {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  #steps: readonly { readonly kernel: Kernel; readonly bound: Binding; readonly groups: number }[] = []; #frame: StructData; #part: StructData; #frameBuf: Buf; #partBuf: Buf; #timed: [PassClock, string];
  readonly #at: Part = { first: [0, 0], groups: [0, 0] };

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, out: Tex, from: { readonly shadow: View; readonly height: View }, /** texels a side of the near map */ readonly near: number) {
    const shader = new Shader(eg.raster, pack, 'casters'), side = near / 2; this.#frame = shader.values('frame'); this.#part = shader.values('part');
    const uniform = (s: StructData, label: string): Buf => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'shadow', label);
    this.#frameBuf = uniform(this.#frame, 'casters frame'); this.#partBuf = uniform(this.#part, 'casters part'); this.clock = new PassClock(eg, 1, 'casters'); this.#timed = [this.clock, 'casters'];
    const cellTex = eg.rawTexture({ size: [side, side], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster cells' }, side * side * 8, 'shadow', 'shadow');
    const cells = shader.kernel('cells'), casters = shader.kernel('casters'), uniforms = { frame: { buffer: this.#frameBuf }, part: { buffer: this.#partBuf } };
    this.ready = made(cells, casters).then(() => {
      // (a group of tiles lies over four groups of cells)
      this.#steps = [{ kernel: cells, bound: cells.bind({ ...uniforms, depths: from.shadow, cellW: viewOf(cellTex) }, 'caster cells'), groups: 2 },
        { kernel: casters, bound: casters.bind({ ...uniforms, cellTex: viewOf(cellTex), heightTex: from.height, casterW: viewOf(out, { dimension: '2d-array' }) }, 'casters'), groups: 1 }];
    });
  }
  /** whether it is made: its kernels are there */
  get live(): boolean { return this.#steps.length > 0; }
  /** after the frame's near map. values: the Frame of the camera's picture */
  record(encoder: object, values: Readonly<Record<string, unknown>>): void {
    if (!this.live) return;
    const work = this.eg.work.of(encoder), at = this.#at, far = (values['shadowInfo'] as Vec)[0]!;
    // (a tile asks for cells one group further out: the picture's part is a little wider for them)
    pictureIn(at, values['shadow0'] as Vec, values['eye'] as Vec, values['camRight'] as Vec, values['camUp'] as Vec, values['camFwd'] as Vec, far + 1, this.near / TILE);
    for (const f of FIELDS) this.#frame.put(f, values[f] as Vec);
    this.#part.put('first', at.first); this.eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.eg.work.write(this.#partBuf, 0, this.#part.bytes);
    this.clock.begin(); const pass = work.compute('casters', this.#timed);
    for (const s of this.#steps) pass.use(s.kernel).run(s.bound, at.groups[0]! * s.groups, at.groups[1]! * s.groups);
    pass.end(); work.time(this.clock);
  }
}
