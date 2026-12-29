"use typeshade";

/** direction i of n that lie evenly over the sphere: a spiral from +y to -y that turns by the golden angle (a Fibonacci lattice) */
export function evenly(i: u32, n: u32): vec3 {
  return onSpiral(spiralTurn(f32(i)), i, n);
}
/** the turn of the spiral at direction i, as its cosine and sine. The turns of i and of j give that of i + j (turnedBy) */
export function spiralTurn(i: f32): vec2 {
  const f = fract(i * 0.381966011) * 6.2831853;
  return vec2(cos(f), sin(f));
}
/** the turn a after the turn b */
export function turnedBy(a: vec2, b: vec2): vec2 {
  return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}
/** direction i of n whose turn is known */
export function onSpiral(turn: vec2, i: u32, n: u32): vec3 {
  const y = 1. - (2. * f32(i) + 1.) / f32(n);
  const r = sqrt(max(1. - y * y, 0.));
  return vec3(r * turn.x, y, r * turn.y);
}
