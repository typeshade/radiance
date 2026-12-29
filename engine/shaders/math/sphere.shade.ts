"use typeshade";

/** direction i of n that lie evenly over the sphere: a spiral from +y to -y that turns by the golden angle (a Fibonacci lattice) */
export function evenly(i: u32, n: u32): vec3 {
  const y = 1. - (2. * f32(i) + 1.) / f32(n);
  const r = sqrt(max(1. - y * y, 0.));
  const f = fract(f32(i) * 0.381966011) * 6.2831853;
  return vec3(r * cos(f), y, r * sin(f));
}
