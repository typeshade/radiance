"use typeshade";

// Places spread evenly over a disc of radius 1: the k-th of n lies a golden angle on from the last and further out, so each stands for as much of the disc.

export class Disc {
  way: vec2;     // the direction of the place of now

  static begin(): Disc {
    return { way: vec2(1., 0.) };
  }
  /** the k-th of n places, for the way of now */
  at(k: u32, n: u32): vec2 {
    return this.way * sqrt((f32(k) + 0.5) / f32(n));
  }
  /** a golden angle on */
  next(): Disc {
    return { way: vec2(-0.73736888 * this.way.x - 0.67549029 * this.way.y, 0.67549029 * this.way.x - 0.73736888 * this.way.y) };
  }
}
