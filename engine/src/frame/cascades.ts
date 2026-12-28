// The turns of the shadow cascades. A cascade's map stays from frame to frame, with the matrix it was drawn with, and the
// cascades are drawn again in turn: the near one every second frame, the far one every fourth. What moves in a map (the
// wind, the sun) is then at most that many frames old, and a frame draws one map at most.
// A map holds only the casters whose shadow may fall into the camera's picture, made a little wider (ANGLE, BACK). A camera
// that leaves that picture, a jump, or another lens draws both maps at once: no shadow is missing in any frame. So does a
// sun that jumps: a map whose sun is more than SUNNED away from the sun of now is drawn again.
import { basis, dot, mul, perspective, viewMatrix } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';
import { ZD, type FrameOpts } from './uniforms.ts';

/** how much wider than the picture the casters are chosen for (radians a side), and how far behind the eye (m) */
export const ANGLE = 0.1, BACK = 1;
/** a turn (radians) and a way (m) from the camera a map was drawn for that the wider picture holds */
const TURNED = 0.09, MOVED = 0.5;
/** the turn of the sun (radians, 0.1 degrees) a map may be behind. The shadow of a crown 30 m up then lies 5 cm off under a
 *  high sun: less than two texels of the near map (3.1 cm), a third of one of the far map. A sun of 0.6 degrees a second
 *  turns that far in 10 frames of 60 a second, so it draws no map before its turn (the far map's is every 4th frame). */
export const SUNNED = 0.1 * Math.PI / 180;
/** the frames from one turn of a cascade to the next, and which of them */
export const TURNS: readonly (readonly [number, number])[] = [[2, 0], [4, 1]];

type Map = { readonly vp: Float32Array; readonly pos: readonly number[]; readonly f: readonly number[]; readonly u: readonly number[]; readonly sun: readonly number[]; readonly lens: string; readonly at: number };
/** the near map before the one of now (world -> clip), and the share of the one of now in the picture */
export interface Blend { readonly was: Float32Array; readonly share: number }

export class CascadeTurns {
  #n = 0;
  #maps: (Map | null)[] = [null, null];
  #was: Map | null = null;
  /** every: draw every cascade every frame (an A/B) */
  every = false;
  /** by cascade, how far from the eye (m) a receiver may be that takes its shadow from the cascade's map. The near one: up to
   *  the split (with the margin of its map). The far one: every point inside its map, for the shaders (sunShadow) ask only
   *  that. The map is a square of shadowFar a side of the eye across the sunlight, and ZD deep along it: its corner. */
  static reach(o: Pick<FrameOpts, 'split' | 'shadowFar'>): readonly [number, number] { return [o.split * 1.06, Math.hypot(o.shadowFar, o.shadowFar, ZD)]; }
  /** the world -> clip of the picture that cascade c (its receivers up to `far` metres) chooses its casters for */
  static wide(cam: Camera, far: number): Float32Array {
    const b = basis(cam.yaw, cam.pitch), t = Math.tan(cam.fov / 2), wide = (x: number): number => Math.tan(Math.min(Math.atan(x) + ANGLE, 1.5));
    return mul(perspective(2 * Math.atan(wide(t)), wide(t * cam.aspect) / wide(t), 0.15, far + BACK + MOVED), viewMatrix([0, 1, 2].map((i) => cam.pos[i]! - b.f[i]! * BACK), b));
  }
  /** a frame of camera `cam` and a sun in the direction `sun` (a unit vector); now: the matrices the cascades would have. Which cascades are drawn, and the matrices of the maps after it */
  step(cam: Camera, now: readonly Float32Array[], sun: readonly number[]): { readonly redraw: readonly boolean[]; readonly maps: readonly Float32Array[]; readonly near: Blend } {
    const { f, u } = basis(cam.yaw, cam.pitch), lens = `${cam.fov} ${cam.aspect} ${cam.height}`, n = this.#n++, c = Math.cos(TURNED);
    // whether the picture of now lies in the one that a map was drawn for, and its sun is no more than so many times SUNNED away
    const fits = (m: Map, suns: number): boolean => m.lens === lens && Math.hypot(...m.pos.map((x, i) => x - cam.pos[i]!)) <= MOVED && dot(m.f, f) >= c && dot(m.u, u) >= c
      && Math.hypot(...m.sun.map((x, i) => x - sun[i]!)) <= suns * SUNNED;   // (the chord: a cosine this near to 1 has too few digits)
    const redraw = now.map((_, k) => {
      const m = this.#maps[k], T = TURNS[k]!;
      return this.every || !m || n % ((globalThis as any).__T?.[k] ?? T[0]) === T[1] || !fits(m, 1);
    });
    if (redraw[0]) this.#was = this.#maps[0]!;
    now.forEach((vp, k) => { if (redraw[k]) this.#maps[k] = { vp, pos: [...cam.pos], f, u, sun: [...sun], lens, at: n }; });
    const m = this.#maps[0]!, was = this.#was;
    return { redraw, maps: this.#maps.map((x) => x!.vp), near: { was: (was ?? m).vp, share: this.every || !was || !fits(was, 4) ? 1 : Math.min((n - m.at + 1) / ((globalThis as any).__T?.[0] ?? TURNS[0]![0]), 1) } };
  }
}
