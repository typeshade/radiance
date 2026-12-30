"use typeshade";

// Places spread evenly over a disc of radius 1: n rings of one area, and a place in each of them.

export class Disc {
  way: vec2;     // the direction of the place

  /** t from 0 to 1 is once round */
  static turned(t: f32): Disc {
    return { way: vec2(cos(6.2831853 * t), sin(6.2831853 * t)) };
  }
  /** in the k-th of n rings: u from 0 to 1 is from its inner rim to its outer one */
  within(k: u32, u: f32, n: u32): vec2 {
    return this.way * sqrt((f32(k) + u) / f32(n));
  }
}
