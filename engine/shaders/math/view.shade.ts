"use typeshade";

/** The place in the world that a matrix (world -> clip) puts at the place `at` of its picture (-1 to 1) with the clip w `away`. It needs no inverse
 *  matrix: x, y and w of the clip place are three planes, and the place is where they meet */
export function pointAt(proj: mat4, at: vec2, away: f32): vec3 {
  const x = vec3(proj[0].x, proj[1].x, proj[2].x);
  const y = vec3(proj[0].y, proj[1].y, proj[2].y);
  const w = vec3(proj[0].w, proj[1].w, proj[2].w);
  const b = vec3(at.x * away - proj[3].x, at.y * away - proj[3].y, away - proj[3].w);
  const yw = cross(y, w);
  return (yw * b.x + cross(w, x) * b.y + cross(x, y) * b.z) / dot(x, yw);
}
