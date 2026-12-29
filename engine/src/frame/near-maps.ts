// The near shadow map of the last four frames. A frame draws one near map, over the oldest, and the shaders read all four (shaders/lib-sun.shade.ts).
// The texels of each lie another half texel beside those of the others. So the mean of the four has half the texel, and a leaf that goes over
// the edge of a texel changes a quarter of the light. Where nothing moves the mean stands still, whichever map is the newest.
// A map holds the casters of the picture it was drawn for (cascades.ts ANGLE, BACK). A map that does not serve the picture of now is not read:
// the newest stands in for it, and the reads stay where they are. So no shadow is missing and none of an older picture stays.
import { MOVED, SUNNED, TURNED } from './cascades.ts';
import { dot } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

/** where the texels of each map begin (parts of a texel) */
export const STEPS: readonly (readonly [number, number])[] = [[0, 0], [0.5, 0.5], [0.5, 0], [0, 0.5]];
/** the layers of the shadow texture with these maps: the near one, the far one, three more near ones */
export const NEAR_LAYERS = 5;
/** the most time (s) a map may be behind the newest: at 20 frames a second all four are read, a slower picture reads fewer */
export const OLD = 0.151;
const COS = Math.cos(TURNED), mat = (): number[] => new Array<number>(16).fill(0), layerOf = (k: number): number => (k ? k + 1 : 0);

class Drawn {
  have = false; time = 0; fov = 0; aspect = 0; height = 0;
  readonly vp = mat(); readonly pos = [0, 0, 0]; readonly f = [0, 0, 0]; readonly u = [0, 0, 0]; readonly sun = [0, 0, 0];
  /** whether it has every caster of the picture of m, under m's sun, and leaves about where m has them */
  serves(m: Drawn): boolean {
    return this.have && this.fov === m.fov && this.aspect === m.aspect && this.height === m.height && Math.abs(m.time - this.time) <= OLD
      && Math.hypot(m.pos[0]! - this.pos[0]!, m.pos[1]! - this.pos[1]!, m.pos[2]! - this.pos[2]!) <= MOVED && dot(this.f, m.f) >= COS && dot(this.u, m.u) >= COS
      && Math.hypot(m.sun[0]! - this.sun[0]!, m.sun[1]! - this.sun[1]!, m.sun[2]! - this.sun[2]!) <= SUNNED;
  }
}
const copy = (to: number[], from: ArrayLike<number>): void => { for (let i = 0; i < 16; i++) to[i] = from[i]!; }, copy3 = (to: number[], from: ArrayLike<number>): void => { for (let i = 0; i < 3; i++) to[i] = from[i]!; };

export class NearMaps {
  readonly #maps = [new Drawn(), new Drawn(), new Drawn(), new Drawn()];
  #at = 0;
  /** the fields of the Frame uniform: the matrix of each map, and its layer */
  readonly values = { near0: mat(), near1: mat(), near2: mat(), near3: mat(), nearAt: [0, 0, 0, 0] };
  /** many: the texture has the layers for four */
  constructor(readonly many: boolean) {}
  /** the layer that this frame draws the near map into */
  get layer(): number { return layerOf(this.#at); }
  /** where its texels begin */
  get step(): readonly [number, number] { return STEPS[this.#at]!; }
  /** how many of the four are read */
  get read(): number { let n = 1; for (let k = 0; k < 4; k++) if (k !== this.#at && this.values.nearAt[k] === layerOf(k)) n++; return n; }
  /** a frame begins. all: it reads four maps. Else there is one map, in the first layer */
  begin(all: boolean): void {
    if (all && this.many) { this.#at = (this.#at + 1) % 4; return; }
    this.#at = 0; for (let k = 0; k < 4; k++) this.#maps[k]!.have = false;
  }
  /** the newest map has the matrix vp, for the picture of cam (f, u: its view and its up) under the sun, with the leaves of `time` */
  drawn(vp: ArrayLike<number>, cam: Camera, f: readonly number[], u: readonly number[], sun: ArrayLike<number>, time: number): void {
    const m = this.#maps[this.#at]!, v = this.values;
    m.have = true; m.time = time; m.fov = cam.fov; m.aspect = cam.aspect; m.height = cam.height; copy(m.vp, vp); copy3(m.pos, cam.pos); copy3(m.f, f); copy3(m.u, u); copy3(m.sun, sun);
    for (let k = 0; k < 4; k++) {
      const own = this.#maps[k]!, ok = own.serves(m); if (!ok) own.have = false;   // (a map once out of the picture may lack what came in since)
      copy(k === 0 ? v.near0 : k === 1 ? v.near1 : k === 2 ? v.near2 : v.near3, ok ? own.vp : m.vp); v.nearAt[k] = layerOf(ok ? k : this.#at);
    }
  }
}
