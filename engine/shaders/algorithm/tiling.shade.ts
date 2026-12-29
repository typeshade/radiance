"use typeshade";

// A picture that repeats, laid on a plane so that no repeat shows (after Heitz and Neyret 2018, and Mikkelsen 2022, "Practical Real-Time
// Hex-Tiling"). A grid of triangles lies on the plane. Round each corner lies one patch: a piece of the picture from a random place,
// turned by a random angle. Two patches meet in a narrow seam, so about three places in four read the picture once.
// The unit of the plane is one repeat of the picture.
import { Triangle } from "../math/triangles.shade.ts";
import { murmurPair } from "../math/random.shade.ts";

/** One patch: how the plane lies on the picture round one corner of the grid. */
export class Patch {
  uv: vec2;     // where in the picture
  turn: vec2;   // the cosine and the sine of its angle
  share: f32;   // how much of it shows here, 0 to 1

  /** the patch round the corner v, at the place p of the plane. seed: another set of patches for each */
  static round(v: vec2, p: vec2, seed: u32, share: f32): Patch {
    const r = murmurPair(((u32(i32(v.y)) & 0xFFFF) << 16) | (u32(i32(v.x)) & 0xFFFF), seed);
    const angle = f32(r.y & 0xFFFF) * (6.28318531 / 65536.);
    const patch: Patch = { uv: vec2(f32(r.x & 0xFFFF), f32(r.x >> 16)) / 65536., turn: vec2(cos(angle), sin(angle)), share: share };
    // (from the corner and not from the middle of the plane, so that the numbers stay small)
    return { uv: patch.uv + patch.onto(p - Triangle.place(v) * Tiling.SIDE), turn: patch.turn, share: share };
  }
  /** a step on the plane, as a step in the picture */
  onto(d: vec2): vec2 {
    return vec2(this.turn.x * d.x - this.turn.y * d.y, this.turn.y * d.x + this.turn.x * d.y);
  }
  /** a step or a slope in the picture, as one on the plane */
  back(d: vec2): vec2 {
    return vec2(this.turn.x * d.x + this.turn.y * d.y, this.turn.x * d.y - this.turn.y * d.x);
  }
}

/** The patches at a place of the plane. */
export class Tiling {
  /** the side of a triangle, in repeats: a patch is less than one repeat wide, so nothing stands in it twice */
  static readonly SIDE = 0.5;

  place: vec2;
  seed: u32;
  grid: Triangle;
  shares: vec3;   // of the three patches: their sum is 1

  static at(place: vec2, seed: u32): Tiling {
    const grid = Triangle.at(place / Tiling.SIDE);
    return { place: place, seed: seed, grid: grid, shares: Tiling.seam(grid.w) };
  }
  /** The shares of the patches from the nearness of their corners. A patch that would hardly show gets nothing, so it is not read. */
  static seam(near: vec3): vec3 {
    const a = near * near;
    const b = a * a;
    const c = b * b;
    const d = max(c / (c.x + c.y + c.z) - 0.08, vec3(0.));
    return d / (d.x + d.y + d.z);
  }
  /** Hands `visit` each patch that shows here: one to three. */
  each(visit: (patch: Patch) => void): void {
    for (let k = 0; k < 3; k++) {
      const share = this.shares[k];
      if (share > 0.) {
        visit(Patch.round(this.grid.corner(k), this.place, this.seed, share));
      }
    }
  }
  /** whether more than one patch shows here */
  mixed(): bool {
    return dot(this.shares, this.shares.yzx) > 0.;
  }
  /** How much a colour counts for in a seam, by how far it lies from the mean of its picture. A plain mean of two patches is a double
   *  exposure with half the contrast. With this, a leaf of one patch mostly lies whole on the bare ground of the other. */
  static standsOut(color: vec3, mean: vec3): f32 {
    return exp(8. * distance(color, mean));
  }
  /** How much wider the steps of a read have to be, where a pixel is dx by dy. A pixel that is as long as a patch would show the piece
   *  that one patch happens to hold, and its neighbour that of another: the ground would shimmer. */
  static calm(dx: vec2, dy: vec2): f32 {
    return 1. + 0.5 * min(sqrt(max(dot(dx, dx), dot(dy, dy))) / Tiling.SIDE, 1.);
  }
}
