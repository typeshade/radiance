"use typeshade";

// The indirect light of gi=1 (docs/gi.md), what its kernels (gi.shade.ts) and the draws share. Two box-shaped volumes round the camera, a
// fine and a coarse one, hold in each cell the light that comes to the cell's place from every side: a texel (light: rgb, the mean over all
// directions, times the weight) and a texel (way: xyz, where it comes from, times the weight, w the weight). A cell in rock has almost no weight,
// so a read between cells takes the light of the open ones alone. The volumes wrap: the place decides the texel, whatever the camera does.

/** cells of a volume */
export const GCX: f32 = 64.;
export const GCY: f32 = 32.;
export const GCZ: f32 = 64.;

export class GiLight {
  j: vec3;      // the mean light over all directions
  way: vec3;    // where it comes from: 0 from every side alike, length 1 from one side alone
  w: f32;       // 0: the place is outside the volumes, 1: inside (a place that no cell knows is dark)
}

/** how far inside the volume with its middle at mid the place p is: 0 at its edge, 1 from two cells inside on */
function insideOf(p: vec3, mid: vec3, cell: f32): f32 {
  const d = vec3(GCX, GCY, GCZ) * 0.5 - abs(p - mid) / cell - 1.;
  return clamp(min(min(d.x, d.y), d.z) * 0.5, 0., 1.);
}

// The light at p. n: the way off the surface; the read lies `off` cells along it, so the cells behind a wall take no part.
export function giRead(p: vec3, n: vec3, gi: vec4, mid0: vec3, mid1: vec3, a0: texture_3d<f32>, b0: texture_3d<f32>, a1: texture_3d<f32>, b1: texture_3d<f32>, smp: sampler): GiLight {
  const dims = vec3(GCX, GCY, GCZ);
  const p0 = p + n * (gi.w * gi.y);
  const e0 = insideOf(p0, mid0, gi.y);
  let a = vec3(0.);
  let b = vec4(0.);
  if (e0 > 0.) {
    const uv = p0 / (gi.y * dims);
    a = textureSampleLevel(a0, smp, uv, 0.).rgb * e0;
    b = textureSampleLevel(b0, smp, uv, 0.) * e0;
  }
  const have = min(b.w * 4., 1.);
  let inside = have;
  if (have < 1.) {
    const p1 = p + n * (gi.w * gi.z);
    const e1 = insideOf(p1, mid1, gi.z);
    const k = e1 * (1. - have);
    inside = max(have, e1);
    if (k > 0.) {
      const uv = p1 / (gi.z * dims);
      a = a + textureSampleLevel(a1, smp, uv, 0.).rgb * k;
      b = b + textureSampleLevel(b1, smp, uv, 0.) * k;
    }
  }
  const inv = 1. / max(b.w, 0.0001);
  return { j: a * inv, way: b.xyz * inv, w: inside };
}

// The light that a plain surface facing n gets (its irradiance over pi), from the mean and the way: a curve that is right for light from all
// sides, for light from one side, and holds the mean between them (the known non-linear reconstruction of first-order harmonics)
export function giFacing(j: vec3, way: vec3, n: vec3): vec3 {
  const k = min(length(way), 0.98);
  const q = clamp(0.5 + 0.5 * dot(n, way) / max(k, 0.0001), 0., 1.);
  const p = 1. + 2. * k;
  const a = (1. - k) / (1. + k);
  return j * (a + (1. - a) * (p + 1.) * q ** p);
}

// A light as a colour of the screen for a reading back in 8 bits: 16 stops, 2^-14 to 2^2 (debug view 30)
export function logCoded(c: vec3): vec3 {
  return clamp((log2(max(c, vec3(0.00001))) + 14.) / 16., vec3(0.), vec3(1.));
}
