"use typeshade";

// A smooth filter over a square of four texels, with a radius that may be any number up to 2 texels. A filtered texture gives two texels in
// a read, so an axis takes two reads.

/** The two reads of one axis, and their weights (the sum is 1). A read lies between two texels, nearer to the one that weighs more. */
export class SoftPair {
  at: vec2;   // texels, centres at .5
  w: vec2;

  /** the weights 1 - (d / radius)^2 of the texels round x. radius: 0.75 to 2 texels */
  static around(x: f32, radius: f32): SoftPair {
    const d = vec2(floor(x - 1.5) + 0.5 - x) + vec2(0., 2.);
    const p = d / radius;
    const q = (d + 1.) / radius;
    const a = max(1. - p * p, vec2(0.));
    const b = max(1. - q * q, vec2(0.));
    const w = a + b;
    return { at: x + d + b / max(w, vec2(0.000001)), w: w / (w.x + w.y) };
  }
}
