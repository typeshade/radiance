// The turns of the shadow cascades. A cascade's map stays from frame to frame, with the matrix it was drawn with, and the
// cascades are drawn again in turn: the near one every second frame, the far one every fourth. What moves in a map (the
// wind, the sun) is then at most that many frames old, and a frame draws one map at most.
// A map holds only the casters whose shadow may fall into the camera's picture, made a little wider (ANGLE, BACK). A camera
// that leaves that picture, a jump, or another lens draws both maps at once: no shadow is missing in any frame.
import { basis, dot, mul, perspective, viewMatrix } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

/** how much wider than the picture the casters are chosen for (radians a side), and how far behind the eye (m) */
export const ANGLE = 0.1, BACK = 1;
/** a turn (radians) and a way (m) from the camera a map was drawn for that the wider picture holds */
const TURNED = 0.09, MOVED = 0.5;
/** the frames from one turn of a cascade to the next, and which of them */
export const TURNS: readonly (readonly [number, number])[] = [[2, 0], [4, 1]];

type Map = { readonly vp: Float32Array; readonly pos: readonly number[]; readonly f: readonly number[]; readonly u: readonly number[]; readonly lens: string };

export class CascadeTurns {
  #n = 0;
  #maps: (Map | null)[] = [null, null];
  /** every: draw every cascade every frame (an A/B) */
  every = false;
  /** the world -> clip of the picture that cascade c (its receivers up to `far` metres) chooses its casters for */
  static wide(cam: Camera, far: number): Float32Array {
    const b = basis(cam.yaw, cam.pitch), t = Math.tan(cam.fov / 2), wide = (x: number): number => Math.tan(Math.min(Math.atan(x) + ANGLE, 1.5));
    return mul(perspective(2 * Math.atan(wide(t)), wide(t * cam.aspect) / wide(t), 0.15, far + BACK + MOVED), viewMatrix([0, 1, 2].map((i) => cam.pos[i]! - b.f[i]! * BACK), b));
  }
  /** a frame of camera `cam`; now: the matrices the cascades would have. Which cascades are drawn, and the matrices of the maps after it */
  step(cam: Camera, now: readonly Float32Array[]): { readonly redraw: readonly boolean[]; readonly maps: readonly Float32Array[] } {
    const { f, u } = basis(cam.yaw, cam.pitch), lens = `${cam.fov} ${cam.aspect} ${cam.height}`, n = this.#n++, c = Math.cos(TURNED);
    const redraw = now.map((_, k) => {
      const m = this.#maps[k], T = TURNS[k]!;
      return this.every || !m || n % T[0] === T[1] || m.lens !== lens || Math.hypot(...m.pos.map((x, i) => x - cam.pos[i]!)) > MOVED || dot(m.f, f) < c || dot(m.u, u) < c;
    });
    now.forEach((vp, k) => { if (redraw[k]) this.#maps[k] = { vp, pos: [...cam.pos], f, u, lens }; });
    return { redraw, maps: this.#maps.map((m) => m!.vp) };
  }
}
