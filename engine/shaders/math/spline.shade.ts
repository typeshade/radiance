"use typeshade";

// Two cubic splines over evenly spaced samples. The Catmull-Rom spline passes through each sample. The B-spline does not, but it has
// no bend that jumps, and a filtered texture gives it in two reads an axis.

/** The Catmull-Rom weights of the four samples i - 1 .. i + 2 at the fraction t of the cell (i, i + 1). */
export function catmullRom(t: f32): vec4 {
  const t2 = t * t;
  const t3 = t2 * t;
  return vec4(-t3 + 2. * t2 - t, 3. * t3 - 5. * t2 + 2., -3. * t3 + 4. * t2 + t, t3 - t2) * 0.5;
}
/** Their derivatives along t. */
export function catmullRomSlope(t: f32): vec4 {
  const t2 = t * t;
  return vec4(-3. * t2 + 4. * t - 1., 9. * t2 - 10. * t, -9. * t2 + 8. * t + 1., 3. * t2 - 2. * t) * 0.5;
}

/** Four places of a texture (parts of it) and their weights: a filter whose reads the sampler filters once more. */
export class Taps {
  p: vec4;   // x0, y0, x1, y1
  w: vec4;   // of (x0, y0), (x1, y0), (x0, y1), (x1, y1)

  /** One axis of a cubic B-spline over four texels, as two reads between texels: x, y the places (texels), z the weight of the
   *  first. x: the place that is asked for (texels, centres at .5). */
  static bSplineAxis(x: f32): vec3 {
    const i = floor(x - 0.5);
    const f = x - 0.5 - i;
    const e = 1. - f;
    const a = e * e * e / 6.;
    const g = a + (3. * f * f * f - 6. * f * f + 4.) / 6.;
    const d = f * f * f / 6.;
    return vec3(i + 0.5 - a / g, i + 1.5 + d / (1. - g), g);
  }
  /** a texture of `size` texels a side at uv through a cubic B-spline */
  static bSpline(uv: vec2, size: f32): Taps {
    const u = Taps.bSplineAxis(uv.x * size);
    const v = Taps.bSplineAxis(uv.y * size);
    return { p: vec4(u.x, v.x, u.y, v.y) / size, w: vec4(u.z * v.z, (1. - u.z) * v.z, u.z * (1. - v.z), (1. - u.z) * (1. - v.z)) };
  }
}
