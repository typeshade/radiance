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
/** the turn of the sun (radians) between the newest map and one that is read. All four have the axes of the newest, moved by what is right at the eye: at 30 m
 *  another is then half a texel off at most */
export const SAME_SUN = SUNNED / 3;
const COS = Math.cos(TURNED), mat = (): number[] => new Array<number>(16).fill(0), layerOf = (k: number): number => (k ? k + 1 : 0);

class Drawn {
  have = false; time = 0; fov = 0; aspect = 0; height = 0;
  readonly vp = mat(); readonly pos = [0, 0, 0]; readonly f = [0, 0, 0]; readonly u = [0, 0, 0]; readonly sun = [0, 0, 0];
  /** whether it has every caster of the picture of m, under m's sun, and leaves about where m has them */
  serves(m: Drawn): boolean {
    return this.have && this.fov === m.fov && this.aspect === m.aspect && this.height === m.height && Math.abs(m.time - this.time) <= OLD
      && Math.hypot(m.pos[0]! - this.pos[0]!, m.pos[1]! - this.pos[1]!, m.pos[2]! - this.pos[2]!) <= MOVED && dot(this.f, m.f) >= COS && dot(this.u, m.u) >= COS
      && Math.hypot(m.sun[0]! - this.sun[0]!, m.sun[1]! - this.sun[1]!, m.sun[2]! - this.sun[2]!) <= SAME_SUN;
  }
}
const copy = (to: number[], from: ArrayLike<number>): void => { for (let i = 0; i < 16; i++) to[i] = from[i]!; }, copy3 = (to: number[], from: ArrayLike<number>): void => { for (let i = 0; i < 3; i++) to[i] = from[i]!; };

/** how the near shadow is read: one narrow filter, four maps, four maps and the mean with the pictures before (units/contact.ts), or that with every caster as wide as the sun makes it (docs/sun-rays.md) */
export type ShadowEdge = 'soft' | 'narrow' | 'history' | 'rays';
/** The way to read the near shadow of a scene: the one asked for, or the tier's. The cone ('rays') is for the wide edges of crowns. So a scene without a crown (`cover` of its meshes, docs/scene.md) takes
 *  the soft history in its place: under a roof the cone takes 5 % of a frame and shows nothing more */
export const edgeOf = (tier: { readonly edge: ShadowEdge }, meshes: readonly { readonly params: { readonly cover?: number } }[], asked?: ShadowEdge): ShadowEdge =>
  asked ?? (tier.edge === 'rays' && !meshes.some((m) => (m.params.cover ?? 0) > 0) ? 'history' : tier.edge);
/** whether the shadow texture has the layers for four near maps: for each edge but the narrow one, and where the edge may change later. A phone has one map */
export const fourMaps = (tier: { readonly name: string }, edge: ShadowEdge, change = false): boolean => tier.name !== 'phone' && (change || edge !== 'narrow');

export class NearMaps {
  readonly #maps = [new Drawn(), new Drawn(), new Drawn(), new Drawn()];
  #at = 0;
  /** the fields of the Frame uniform, by map: how far a place lies from its place in the newest map (texels, texels, depth), and the layer */
  readonly values = { near0: [0, 0, 0, 0], near1: [0, 0, 0, 0], near2: [0, 0, 0, 0], near3: [0, 0, 0, 0] };
  /** many: the texture has the layers for four. size: texels a side */
  constructor(readonly many: boolean, readonly size: number) {}
  #of(k: number): number[] { const v = this.values; return k === 0 ? v.near0 : k === 1 ? v.near1 : k === 2 ? v.near2 : v.near3; }
  /** the layer that this frame draws the near map into */
  get layer(): number { return layerOf(this.#at); }
  /** where its texels begin */
  get step(): readonly [number, number] { return STEPS[this.#at]!; }
  /** how many of the four are read */
  get read(): number { let n = 1; for (let k = 0; k < 4; k++) if (k !== this.#at && this.#of(k)[3] === layerOf(k)) n++; return n; }
  /** a frame begins. all: it reads four maps. Else there is one map, in the first layer */
  begin(all: boolean): void {
    if (all && this.many) { this.#at = (this.#at + 1) % 4; return; }
    this.#at = 0; for (let k = 0; k < 4; k++) this.#maps[k]!.have = false;
  }
  /** the newest map has the matrix vp, for the picture of cam (f, u: its view and its up) under the sun, with the leaves of `time` */
  drawn(vp: ArrayLike<number>, cam: Camera, f: readonly number[], u: readonly number[], sun: ArrayLike<number>, time: number): void {
    const m = this.#maps[this.#at]!, x = cam.pos[0]!, y = cam.pos[1]!, z = cam.pos[2]!, half = this.size / 2;
    m.have = true; m.time = time; m.fov = cam.fov; m.aspect = cam.aspect; m.height = cam.height; copy(m.vp, vp); copy3(m.pos, cam.pos); copy3(m.f, f); copy3(m.u, u); copy3(m.sun, sun);
    for (let k = 0; k < 4; k++) {
      const own = this.#maps[k]!, ok = own.serves(m); if (!ok) own.have = false;   // (a map once out of the picture may lack what came in since)
      const to = this.#of(k), a = own.vp, b = m.vp;
      for (let i = 0; i < 3; i++) to[i] = ok ? ((a[i]! - b[i]!) * x + (a[4 + i]! - b[4 + i]!) * y + (a[8 + i]! - b[8 + i]!) * z + a[12 + i]! - b[12 + i]!) * (i === 0 ? half : i === 1 ? -half : 1) : 0;
      to[3] = layerOf(ok ? k : this.#at);
    }
  }
}
