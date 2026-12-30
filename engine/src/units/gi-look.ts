// Whether a frame of the indirect light has work (docs/gi.md, The plan on the GPU): what changed since the last frame, and what the GPU has told of
// the frames before. A scene at rest gives the GPU nothing to do.
import type { Commands } from '../gpu/work.ts';
import type { ClusterRaster } from './clusters.ts';
import { follow } from './gi-focus.ts';
import type { GiMeans } from './gi-means.ts';
import type { GiWork } from './gi-work.ts';
import type { MeshRaster } from './meshes.ts';

/** blocks of a volume a side, voxels of a block a side */
const NB = [8, 4, 8] as const, SIDE = 16;
/** pages that came wait so many frames for each other at most */
const CUTS = 12;
/** While the eye moves, the light looks so many frames apart for the cells that the picture reads */
const VIEWS = 16;
export interface GiFrame { /** what the volumes lie round (gi-focus.ts) */ readonly eye: ArrayLike<number>; /** a unit vector to the sun */ readonly sun: readonly number[]; readonly sunCol: readonly number[]; readonly sky: readonly number[]; /** world -> clip of the picture, without the shifts of its frames */ readonly view?: ArrayLike<number> }
/** off: how far off a surface the light is read (cells). back: the share of the last round's light that the voxels take (1; 0: one bounce, a test). tight: how much less a cell takes of the cells round it */
export interface GiTune { off: number; back: number; tight: number }

export class GiLook {
  /** the numbers of the last look, and the last frame in which something was another one than before */
  readonly #was = new Float64Array(24).fill(NaN); #changed = 0; /** the last frame that the GPU was given */ #sent = -2; #cutAt = -CUTS; #cutOf = -1; #leftOf = -1; #told = true;
  /** the picture of the last frame, the frame of its last change, and the last frame in which the plan was told to look at it */
  readonly #view = new Float32Array(16); #turned = 0; #viewed = 0;
  /** voxel: metres a voxel of the fine volume. ratio: how many times larger the coarse one's are */
  constructor(readonly plan: GiWork, readonly means: GiMeans, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly tune: GiTune, readonly voxel: number, readonly ratio: number) {}

  /** the light is off. True once: the draws are to be told */
  off(): boolean { const was = this.#told; this.#told = false; return was; }
  /** the GPU was given the frame `now`. kept: it will tell of it. (Else no buffer was free, so another frame follows) */
  sent(now: number, kept: boolean): void { this.#sent = now; if (!kept) this.#changed = now + 1; }
  /** whether number i is another one than at the last look */
  #isNew(i: number, x: number): boolean { const w = this.#was; if (w[i] === x) return false; w[i] = x; return true; }
  /** What changed since the last frame goes into the versions. False: nothing did, and the GPU has told that nothing is left to do: such a frame
   *  would leave everything as it is */
  look(work: Commands, now: number, f: GiFrame): boolean {
    const W = this.plan, C = this.clusters, M = this.mesh, v = W.version, t = this.tune; let some = false;
    // (a look at each draw of the scene only when an image, a page or a plant came)
    const come = this.#isNew(0, M.tex.size), again = this.#isNew(1, M.version), plants = this.#isNew(2, M.placedVersion), pages = this.#isNew(3, C?.moves ?? 0); let light = come || again || plants || pages;
    if (light) { const got = this.means.come(work); if (got & 1) v.draws++; if (got & 2) v.grounds++; if (got) some = true; }
    if (plants || again) { v.plants++; W.slots = M.inst.pool.high; some = true; }
    // Pages that came may wait for each other: a cut of the clusters that were here before is still right. After a page has left its slot it is not
    if (C && C.made !== this.#cutOf && (C.left !== this.#leftOf || now - this.#cutAt >= CUTS)) { this.#cutOf = C.made; this.#leftOf = C.left; this.#cutAt = now; v.pages++; some = true; }
    for (let k = 0; k < 3; k++) { if (this.#isNew(4 + k, f.sun[k]!)) light = true; if (this.#isNew(7 + k, f.sunCol[k]!)) light = true; if (this.#isNew(10 + k, f.sky[k]!)) light = true; }
    if (this.#isNew(13, f.sunCol[3] ?? 0)) light = true; if (this.#isNew(14, t.back)) light = true; if (this.#isNew(15, t.tight)) light = true; if (this.#isNew(16, t.off)) light = true;
    if (light) { v.light++; some = true; }
    if (!this.#told) { this.#told = true; some = true; }
    // (a look reads the picture before it: so it comes in the first frame after the last change, and now and then in between)
    const last = this.#turned; if (this.#turns(f.view)) this.#turned = now; if (this.#turned >= this.#viewed && (this.#turned < now || (last === now - 1 && now - this.#viewed >= VIEWS))) { this.#viewed = now; v.view++; some = true; }
    // (an eye that stands where a frame has asked the GPU already moves no volume)
    let moved = false; for (let k = 0; k < 3; k++) if (this.#was[17 + k] !== f.eye[k]!) moved = true;
    if (moved && this.#leaves(f)) some = true;
    if (some) this.#changed = now; if (!some && this.#done) return false;
    for (let k = 0; k < 3; k++) this.#was[17 + k] = f.eye[k]!;
    return true;
  }
  /** whether the picture is another one than in the last frame */
  #turns(view: ArrayLike<number> | undefined): boolean { if (!view) return false; const w = this.#view; let some = false; for (let i = 0; i < 16; i++) if (w[i] !== view[i]!) { w[i] = view[i]!; some = true; } return some; }
  /** whether a volume follows the eye to other blocks */
  #leaves(f: GiFrame): boolean {
    const o = this.plan.seen.org; for (let v = 0; v < 2; v++) for (let a = 0; a < 3; a++) { const n = NB[a]!, e = f.eye[a]! / (this.voxel * (v ? this.ratio : 1) * SIDE) + (a === 1 ? 0.2 * n : 0), at = o[4 * v + a]!; if (follow(at, e, n) !== at) return true; }
    return false;
  }
  /** the GPU has told of a frame after the last change, and the light had gone all its rounds then. What is left are its other ways (lib-gifine.shade.ts) */
  get even(): boolean { const s = this.plan.seen; return s.tick >= this.#changed && !s.todo && !s.fill && !s.trace; }
  /** and nothing was left to do at all */
  get #done(): boolean { return this.even && !this.plan.seen.finer; }
  /** The GPU has told of the last frame that it was given, that frame left nothing to do, and no page waits for the plan */
  get calm(): boolean { return this.#done && this.#turned < this.#viewed && this.plan.seen.shown && this.plan.seen.tick === this.#sent && (!this.clusters || this.clusters.made === this.#cutOf && this.clusters.settled !== false); }
}
