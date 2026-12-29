"use typeshade";

// A smooth filter over a square of eight texels, with a radius that may be any number up to 3.5 texels. A filtered texture gives two
// texels in a read, so an axis takes four reads.

/** The four reads of one axis, and their weights (the sum is 1). A read lies between two texels, nearer to the one that weighs more. */
export class SoftRow {
  at: vec4;   // texels, centres at .5
  w: vec4;

  /** the weights 1 - (d / radius)^2 of the texels round x. radius: 0.75 to 3.5 texels */
  static around(x: f32, radius: f32): SoftRow {
    const d = vec4(floor(x - 3.5) + 0.5 - x) + vec4(0., 2., 4., 6.);
    const p = d / radius;
    const q = (d + 1.) / radius;
    const a = max(1. - p * p, vec4(0.));
    const b = max(1. - q * q, vec4(0.));
    const w = a + b;
    return { at: x + d + b / max(w, vec4(0.000001)), w: w / dot(w, vec4(1.)) };
  }
}

/** 16 numbers spread over 0 to 1, one for each place of a square of 4 x 4. Each part of the square has high ones and low ones (Bayer's matrix) */
export function spread4(x: u32, y: u32): f32 {
  const d = x ^ y;
  return (f32(((d & 1) << 3) | ((y & 1) << 2) | (d & 2) | ((y & 2) >> 1)) + 0.5) / 16.;
}
