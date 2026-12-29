// The crown map (docs/sun-shadow.md; shaders/crowns.shade.ts): what the crowns high over the ground let through of the sun, over the near shadow map and as soft as the
// sun's width makes it. It is made from the near maps in each frame, only where the picture lies, and the draws read it with them. It holds no earlier frame of its own.
import { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, TEX, type Binding, type Buf, type Smp, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Kernel } from '../gpu/work.ts';

/** its texels a side: 6 cm, half as fine as the near map */
export const CROWN = 1024;
/** the texels a side of a group of the kernel */
const GROUP = 8;
/** what the draws read. on: with a crown map. Else one texel, which no draw asks */
export const crownView = (t: Tex): View => viewOf(t, { dimension: '2d-array' });
export const crownTexture = (eg: EngineGpu<'texprep'>, on: boolean): Tex => { const n = on ? CROWN : 1; return eg.rawTexture({ size: [n, n, 2], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'crown map' }, n * n * 16, 'shadow', 'shadow'); };

type Vec = ArrayLike<number>;
/** The part of the map that the picture asks for: its first texel, and its groups across and down */
export interface Part { readonly first: number[]; readonly groups: number[] }
/** how far a step v in the world goes across the map (k 0) or down it (1): parts of the map */
const along = (vp: Vec, k: number, v: Vec): number => (vp[k]! * v[0]! + vp[4 + k]! * v[1]! + vp[8 + k]! * v[2]!) * (k ? -0.5 : 0.5);
/** Puts that part in `out`. vp: the near map's world -> clip. The eye, and right, up and fwd as the Frame has them (the picture's edges are a metre ahead). far: how far (m) the near
 *  map is read. n: texels a side */
export function pictureIn(out: Part, vp: Vec, eye: Vec, right: Vec, up: Vec, fwd: Vec, far: number, n = CROWN): void {
  for (let k = 0; k < 2; k++) {
    // the eye, and the four corners of the picture so far off
    const at = along(vp, k, eye) + vp[12 + k]! * (k ? -0.5 : 0.5) + 0.5, ahead = at + along(vp, k, fwd) * far, side = (Math.abs(along(vp, k, right)) + Math.abs(along(vp, k, up))) * far;
    // (a texel more on each side: a place is read between four)
    const lo = Math.min(Math.max(Math.min(at, ahead - side) * n - 1, 0), n), hi = Math.min(Math.max(Math.max(at, ahead + side) * n + 1, 0), n), from = Math.floor(lo / GROUP) * GROUP;
    out.first[k] = from; out.groups[k] = Math.ceil((hi - from) / GROUP);
  }
}
/** the values of the Frame that the kernel reads */
const FIELDS = ['viewProj', 'shadow0', 'eye', 'shadowInfo', 'ground', 'near0', 'near1', 'near2', 'near3'] as const;

export class Crowns {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  #kernel: Kernel | null = null; #frame: StructData; #part: StructData; #frameBuf: Buf; #partBuf: Buf; #bound: Binding | null = null; #timed: [PassClock, string];
  readonly #at: Part = { first: [0, 0], groups: [0, 0] };

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, out: Tex, from: { readonly shadow: View; readonly shadowSmp: Smp; readonly height: View }) {
    const shader = new Shader(eg.raster, pack, 'crowns'); this.#frame = shader.values('frame'); this.#part = shader.values('part');
    const uniform = (s: StructData, label: string): Buf => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'shadow', label);
    this.#frameBuf = uniform(this.#frame, 'crowns frame'); this.#partBuf = uniform(this.#part, 'crowns part'); this.clock = new PassClock(eg, 1, 'crowns'); this.#timed = [this.clock, 'crowns'];
    const kernel = shader.kernel('crowns');
    this.ready = made(kernel).then(() => {
      this.#kernel = kernel;
      this.#bound = kernel.bind({ frame: { buffer: this.#frameBuf }, part: { buffer: this.#partBuf }, shadowMap: from.shadow, depths: from.shadow, shadowSmp: from.shadowSmp, heightTex: from.height, crownW: crownView(out) }, 'crowns');
    });
  }
  /** whether it is made: its kernel is there */
  get live(): boolean { return !!this.#bound; }
  /** after the frame's near map. values: the Frame of the camera's picture */
  record(encoder: object, values: Readonly<Record<string, unknown>>): void {
    if (!this.#kernel || !this.#bound) return;
    const work = this.eg.work.of(encoder), at = this.#at;
    pictureIn(at, values['shadow0'] as Vec, values['eye'] as Vec, values['camRight'] as Vec, values['camUp'] as Vec, values['camFwd'] as Vec, (values['shadowInfo'] as Vec)[0]!);
    for (const f of FIELDS) this.#frame.put(f, values[f] as Vec);
    this.#part.put('first', at.first); this.eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.eg.work.write(this.#partBuf, 0, this.#part.bytes);
    this.clock.begin(); work.compute('crowns', this.#timed).use(this.#kernel).run(this.#bound, at.groups[0]!, at.groups[1]!).end(); work.time(this.clock);
  }
}
