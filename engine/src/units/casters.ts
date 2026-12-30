// The map of the casters (docs/sun-rays.md; shaders/casters.shade.ts), for the sun shadow whose every edge is as wide as the way to its caster makes it (shadow=rays). It is made
// from the four near shadow maps in each frame, only where the picture lies, and the kernel that makes the history of the sun's shadow reads it (units/contact.ts).
import { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, TEX, type Binding, type Buf, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Kernel } from '../gpu/work.ts';

/** the texels of the near map a side of a tile of this map */
export const TILE = 4;
/** a tile holds three layers of four numbers, and the pass keeps the cells it is made from */
const casterTexture = (eg: EngineGpu<'texprep'>, near: number): Tex => { const n = near / TILE; return eg.rawTexture({ size: [n, n, 3], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster map' }, n * n * 24, 'shadow', 'shadow'); };

type Vec = ArrayLike<number>;
/** The part of the map that the picture asks for: its first texel, and its groups across and down */
export interface Part { readonly first: number[]; readonly groups: number[] }
/** the texels a side of a group of the kernels */
const GROUP = 8;
/** how far a step v in the world goes across the map (k 0) or down it (1): parts of the map */
const along = (vp: Vec, k: number, v: Vec): number => (vp[k]! * v[0]! + vp[4 + k]! * v[1]! + vp[8 + k]! * v[2]!) * (k ? -0.5 : 0.5);
/** Puts that part in `out`. vp: the near map's world -> clip. The eye, and right, up and fwd as the Frame has them (the picture's edges are a metre ahead). far: how far (m) the near
 *  map is read. n: texels a side */
export function pictureIn(out: Part, vp: Vec, eye: Vec, right: Vec, up: Vec, fwd: Vec, far: number, n: number): void {
  for (let k = 0; k < 2; k++) {
    // the eye, and the four corners of the picture so far off
    const at = along(vp, k, eye) + vp[12 + k]! * (k ? -0.5 : 0.5) + 0.5, ahead = at + along(vp, k, fwd) * far, side = (Math.abs(along(vp, k, right)) + Math.abs(along(vp, k, up))) * far;
    // (a texel more on each side: a place is read between four. And one more at the end: the tiles begin up to a tile before the map)
    const lo = Math.min(Math.max(Math.min(at, ahead - side) * n - 1, 0), n), hi = Math.min(Math.max(Math.max(at, ahead + side) * n + 2, 0), n), from = Math.floor(lo / GROUP) * GROUP;
    out.first[k] = from; out.groups[k] = Math.ceil((hi - from) / GROUP);
  }
}
/** The cells that the tiles of a part look at: a group of them more on each side. side: cells a side of the map */
export function cellsOf(out: Part, tiles: Part, side: number): void {
  for (let k = 0; k < 2; k++) { const from = Math.max(tiles.first[k]! * 2 - 8, 0); out.first[k] = from; out.groups[k] = tiles.groups[k] ? Math.min(tiles.first[k]! * 2 + tiles.groups[k]! * 16 + 8, side) / 8 - from / 8 : 0; }
}
/** the values of the Frame that the kernels read */
const FIELDS = ['shadow0', 'eye', 'shadowInfo', 'ground', 'near0', 'near1', 'near2', 'near3'] as const;

export class CasterMap {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  #cells: { readonly kernel: Kernel; readonly bound: Binding } | null = null; #casters: { readonly kernel: Kernel; readonly bound: Binding } | null = null; #frame: StructData; #part: StructData; #frameBuf: Buf; #partBuf: Buf; #timed: [PassClock, string];
  readonly #at: Part = { first: [0, 0], groups: [0, 0] }; readonly #from: Part = { first: [0, 0], groups: [0, 0] };

  /** what the cone reads */
  readonly view: View;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, from: { readonly shadow: View; readonly height: View }, /** texels a side of the near map */ readonly near: number) {
    const shader = new Shader(eg.raster, pack, 'casters'), side = near / 2, view = this.view = viewOf(casterTexture(eg, near), { dimension: '2d-array' }); this.#frame = shader.values('frame'); this.#part = shader.values('part');
    const uniform = (s: StructData, label: string): Buf => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'shadow', label);
    this.#frameBuf = uniform(this.#frame, 'casters frame'); this.#partBuf = uniform(this.#part, 'casters part'); this.clock = new PassClock(eg, 1, 'casters'); this.#timed = [this.clock, 'casters'];
    const cellTex = eg.rawTexture({ size: [side, side], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'caster cells' }, side * side * 8, 'shadow', 'shadow');
    const cells = shader.kernel('cells'), casters = shader.kernel('casters'), uniforms = { frame: { buffer: this.#frameBuf }, part: { buffer: this.#partBuf } };
    this.ready = made(cells, casters).then(() => {
      this.#cells = { kernel: cells, bound: cells.bind({ ...uniforms, depths: from.shadow, cellW: viewOf(cellTex) }, 'caster cells') };
      this.#casters = { kernel: casters, bound: casters.bind({ ...uniforms, depths: from.shadow, cellTex: viewOf(cellTex), heightTex: from.height, casterW: view }, 'casters') };
    });
  }
  /** whether it is made: its kernels are there */
  get live(): boolean { return !!this.#casters; }
  /** after the frame's near map, and before the kernel that reads it. values: the Frame of the camera's picture */
  record(encoder: object, values: Readonly<Record<string, unknown>>): void {
    const A = this.#cells, B = this.#casters; if (!A || !B) return;
    const work = this.eg.work.of(encoder), at = this.#at, from = this.#from, far = (values['shadowInfo'] as Vec)[0]!;
    pictureIn(at, values['shadow0'] as Vec, values['eye'] as Vec, values['camRight'] as Vec, values['camUp'] as Vec, values['camFwd'] as Vec, far, this.near / TILE); cellsOf(from, at, this.near / 2);
    for (const f of FIELDS) this.#frame.put(f, values[f] as Vec);
    this.#part.put('first', at.first); this.#part.put('cell', from.first); this.eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.eg.work.write(this.#partBuf, 0, this.#part.bytes);
    this.clock.begin(); work.compute('casters', this.#timed).use(A.kernel).run(A.bound, from.groups[0]!, from.groups[1]!).use(B.kernel).run(B.bound, at.groups[0]!, at.groups[1]!).end(); work.time(this.clock);
  }
}
