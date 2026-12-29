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
/** a tile holds three layers of four numbers, and the pass keeps the cells it is made from */
export const casterTexture = (eg: EngineGpu<'texprep'>, near: number): Tex => { const n = near / TILE; return eg.rawTexture({ size: [n, n, 3], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster map' }, n * n * 24, 'shadow', 'shadow'); };

type Vec = ArrayLike<number>;
/** The cells that the tiles of a part look at: a group of them more on each side. side: cells a side of the map */
export function cellsOf(out: Part, tiles: Part, side: number): void {
  for (let k = 0; k < 2; k++) { const from = Math.max(tiles.first[k]! * 2 - 8, 0); out.first[k] = from; out.groups[k] = tiles.groups[k] ? Math.min(tiles.first[k]! * 2 + tiles.groups[k]! * 16 + 8, side) / 8 - from / 8 : 0; }
}
/** the values of the Frame that the kernels read */
const FIELDS = ['shadow0', 'eye', 'shadowInfo', 'ground', 'was'] as const;

export class CasterMap {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  #steps: readonly { readonly kernel: Kernel; readonly bound: Binding; readonly part: Part }[] = []; #frame: StructData; #part: StructData; #frameBuf: Buf; #partBuf: Buf; #timed: [PassClock, string];
  readonly #at: Part = { first: [0, 0], groups: [0, 0] }; readonly #cells: Part = { first: [0, 0], groups: [0, 0] };

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, out: Tex, from: { readonly shadow: View; readonly height: View }, /** texels a side of the near map */ readonly near: number) {
    const shader = new Shader(eg.raster, pack, 'casters'), side = near / 2; this.#frame = shader.values('frame'); this.#part = shader.values('part');
    const uniform = (s: StructData, label: string): Buf => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'shadow', label);
    this.#frameBuf = uniform(this.#frame, 'casters frame'); this.#partBuf = uniform(this.#part, 'casters part'); this.clock = new PassClock(eg, 1, 'casters'); this.#timed = [this.clock, 'casters'];
    const cellTex = eg.rawTexture({ size: [side, side], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster cells' }, side * side * 8, 'shadow', 'shadow');
    const cells = shader.kernel('cells'), casters = shader.kernel('casters'), uniforms = { frame: { buffer: this.#frameBuf }, part: { buffer: this.#partBuf } };
    this.ready = made(cells, casters).then(() => {
      this.#steps = [{ kernel: cells, bound: cells.bind({ ...uniforms, depths: from.shadow, cellW: viewOf(cellTex) }, 'caster cells'), part: this.#cells },
        { kernel: casters, bound: casters.bind({ ...uniforms, depths: from.shadow, cellTex: viewOf(cellTex), heightTex: from.height, casterW: viewOf(out, { dimension: '2d-array' }) }, 'casters'), part: this.#at }];
    });
  }
  /** whether it is made: its kernels are there */
  get live(): boolean { return this.#steps.length > 0; }
  /** after the frame's near map. values: the Frame of the camera's picture */
  record(encoder: object, values: Readonly<Record<string, unknown>>): void {
    if (!this.live) return;
    const work = this.eg.work.of(encoder), at = this.#at, far = (values['shadowInfo'] as Vec)[0]!;
    pictureIn(at, values['shadow0'] as Vec, values['eye'] as Vec, values['camRight'] as Vec, values['camUp'] as Vec, values['camFwd'] as Vec, far, this.near / TILE); cellsOf(this.#cells, at, this.near / 2);
    for (const f of FIELDS) this.#frame.put(f, values[f] as Vec);
    this.#part.put('first', at.first); this.#part.put('cell', this.#cells.first); this.eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.eg.work.write(this.#partBuf, 0, this.#part.bytes);
    this.clock.begin(); const pass = work.compute('casters', this.#timed);
    for (const s of this.#steps) pass.use(s.kernel).run(s.bound, s.part.groups[0]!, s.part.groups[1]!);
    pass.end(); work.time(this.clock);
  }
}
