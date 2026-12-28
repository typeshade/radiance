"use typeshade";

// What the passes of the sun mask (sunmask.shade.ts) and the draws that read it (terrain, sand and mesh.shade.ts) share (docs/sunmask.md).

/** From and to which way up the sun's ray (m) a caster leaves the sharp part of a shadow and is spread over the sun's disc. */
export const HIGH0 = 2.5;
export const HIGH1 = 5.;
/** up to how far over the ground (m, up the ray) a plant or a stone takes the ground's own soft shadow */
export const LOW = 1.2;
/** the radius of the largest disc that a caster is spread over: texels of the soft mask, two of the shadow map each */
export const REACH: i32 = 4;
/** the ground's depth: samples a side of the map */
export const FLOOR = 256.;
/** The radius of the sun's disc a metre away (0.265 degrees, its half width), times 0.8: a crown's highest leaves are what the map shows, and
 *  the ones that make the edge of its shadow hang lower. */
export const DISC = 0.0037;

// The sun that a place of the ground does not get. dx, dy: how the place goes over a pixel, vp: the near shadow map's matrix, was: that of the map
// before, mixed: frame.sunMix.
export function groundShade(sunTex: texture_2d_array<f32>, smp: sampler, world: vec3, dx: vec3, dy: vec3, vp: mat4, was: mat4, mixed: vec4): f32 {
  const at = vec2(0.5, -0.5);
  const now = i32(mixed.z);
  const p = vec4(world, 1.);
  const s = textureSampleGrad(sunTex, smp, (vp * p).xy * at + 0.5, now, (vp * vec4(dx, 0.)).xy * at, (vp * vec4(dy, 0.)).xy * at).x;
  if (mixed.x >= 1.) {
    return s;
  }
  return mix(textureSampleGrad(sunTex, smp, (was * p).xy * at + 0.5, 1 - now, (was * vec4(dx, 0.)).xy * at, (was * vec4(dy, 0.)).xy * at).x, s, mixed.x);
}
