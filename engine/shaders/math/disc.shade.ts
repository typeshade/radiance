"use typeshade";

// Places spread evenly over a disc of radius 1: the k-th of n lies a golden angle on from the last and further out, so each stands for as much of the disc.

export class Disc {
  way: vec2;     // the direction of the place of now

  static begin(): Disc {
    return { way: vec2(1., 0.) };
  }
  /** the same, turned: t from 0 to 1 is once round */
  static turned(t: f32): Disc {
    return { way: vec2(cos(6.2831853 * t), sin(6.2831853 * t)) };
  }
  /** the k-th of n places, for the way of now */
  at(k: u32, n: u32): vec2 {
    return this.way * sqrt((f32(k) + 0.5) / f32(n));
  }
  /** the same, r (0 to 1) of the way over the ring of the k-th place */
  within(k: u32, n: u32, r: f32): vec2 {
    return this.way * sqrt((f32(k) + r) / f32(n));
  }
  /** a quarter of a turn on */
  quarter(): Disc {
    return { way: vec2(-this.way.y, this.way.x) };
  }
  /** an eighth of a turn on */
  eighth(): Disc {
    return { way: 0.70710678 * vec2(this.way.x - this.way.y, this.way.x + this.way.y) };
  }
  /** a golden angle on */
  next(): Disc {
    return { way: vec2(-0.73736888 * this.way.x - 0.67549029 * this.way.y, 0.67549029 * this.way.x - 0.73736888 * this.way.y) };
  }
}

/** Where the number t (0 to 1) lies on a curve that winds `turns` times over the disc from its middle to its rim. Numbers that are spread evenly from 0 to 1 give places that are spread
 *  evenly over the disc, so one row of numbers in time is enough for a place with two coordinates. The most even with about turns * turns numbers */
export function wound(t: f32, turns: f32): vec2 {
  const a = 6.2831853 * turns * t;
  return vec2(cos(a), sin(a)) * sqrt(t);
}
