"use typeshade";

// The air of a scene (docs/air.md): the medium itself, and the light that every place in it gets. air.shade.ts makes the volumes from these
// functions, and its reference walks each pixel's way with the same ones.
import { Frame, hash21, shadeLight } from "./lib-common.shade.ts";
import { GCX, GCY, GCZ } from "./lib-gi.shade.ts";

export class Air {
  dust: vec4;    // x: how much light a metre of it takes at the base (1/m), y: how fast it thins with the height (1/m), z: the base (m), w: how uneven it is (0..1)
  glow: vec4;    // rgb: the share of that light that it scatters, w: how much of the sun's goes on forward (the g of the phase function)
  drift: vec4;   // xyz: how far the unevenness has moved (m), w: how large its clouds are (m)
  grid: vec4;    // x, y: rays across and down, z: metres that the volume reaches (along the view), w: slices
  wide: vec4;    // x, y: columns of the coarse volume, z: how much deeper the far slices are than the near ones (the logarithm), w: 1 / (exp(z) - 1)
  size: vec4;    // x, y: the picture (pixels), z, w: one over them
  test: vec4;    // x: 1 the light and the rest of the way as numbers (codeOf), y: steps of the reference
  look: vec4;    // x: how much of the light from around it shows (1: all of it), y: how far the unevenness is drawn out along the sun's way (0..1), z: bodies of dust, w: places of a slice that its density is asked at
  bodyAt: array<vec4, 4>;     // xyz: the middle of a body of dust (m), w: what it adds to the density there (1/m)
  bodySize: array<vec4, 4>;   // xyz: one over how far from the middle a third of it is left (1/m)
  mote: vec4;    // x: the side of the box of motes round the eye (m), y: the radius of one (m), z: how bright, w: time (s)
}

/** where slice k (0..slices) begins, along the view (m) */
export function depthOf(k: f32, grid: vec4, wide: vec4): f32 {
  return grid.z * (exp(wide.z * k / grid.w) - 1.) * wide.w;
}
/** the slice at the depth z, with its fraction */
export function sliceOf(z: f32, grid: vec4, wide: vec4): f32 {
  return clamp(log(1. + z / (grid.z * wide.w)) / wide.z * grid.w, 0., grid.w);
}

function hash31(i: vec3): f32 {
  return hash21(vec2(i.x + i.z * 37., i.y + i.z * 17.));
}
/** a value noise in space, 0..1, with its mean at a half */
function noise3(p: vec3): f32 {
  const i = floor(p);
  const f = p - i;
  const u = f * f * (3. - 2. * f);
  const a = mix(mix(hash31(i), hash31(i + vec3(1., 0., 0.)), u.x), mix(hash31(i + vec3(0., 1., 0.)), hash31(i + vec3(1., 1., 0.)), u.x), u.y);
  const b = mix(mix(hash31(i + vec3(0., 0., 1.)), hash31(i + vec3(1., 0., 1.)), u.x), mix(hash31(i + vec3(0., 1., 1.)), hash31(i + vec3(1., 1., 1.)), u.x), u.y);
  return mix(a, b, u.z);
}
/** how much of the light a metre of the air at p takes. deep: how long the piece of the way is that this place stands for (m): clouds that are smaller are not there one by one */
export function densityAt(p: vec3, air: Air, sun: vec3, deep: f32): f32 {
  let d = air.dust.x * exp(-air.dust.y * (p.y - air.dust.z));
  for (let i = 0; i < i32(air.look.z); i++) {
    const r = (p - air.bodyAt[i].xyz) * air.bodySize[i].xyz;
    d = d + air.bodyAt[i].w * exp(-dot(r, r));
  }
  if (air.dust.w <= 0.) {
    return d;
  }
  // (drawn out along the sun's way: streaks in the beam, not patches)
  const q = (p - sun * (dot(p, sun) * 0.9 * air.look.y) + air.drift.xyz) / air.drift.w;
  const c = 1.4 * (noise3(q) - 0.5) + 0.7 * (noise3(q * 2.3 + 19.7) - 0.5) * clamp(2. - 2.3 * deep / air.drift.w, 0., 1.);
  return d * max(1. + 1.5 * air.dust.w * c * clamp(2. - deep / air.drift.w, 0., 1.), 0.05);
}

/** The share of the sun's light that a turn by the angle whose cosine is c sends into a unit of solid angle, times pi (the lights of the engine are
 *  over pi): a lobe forward (Henyey and Greenstein 1941), and a third that goes everywhere, so a beam is seen from the side too */
export function phaseOf(c: f32, g: f32): f32 {
  const e = 1. + g * g - 2. * g * c;
  return 0.25 * mix((1. - g * g) / (e * sqrt(e)), 1., 0.35);
}

/** how far inside the volume the place is (lib-gi.shade.ts) */
function insideOf(p: vec3, mid: vec3, cell: f32): f32 {
  const d = vec3(GCX, GCY, GCZ) * 0.5 - abs(p - mid) / cell - 1.;
  return clamp(min(min(d.x, d.y), d.z) * 0.5, 0., 1.);
}
function placeIn(p: vec3, lv: f32): vec3 {
  return vec3(p.x / GCX, p.y / GCY, (fract(p.z / GCZ) * GCZ + 1. + lv * (GCZ + 2.)) / (2. * GCZ + 4.));
}
/** The light that comes to a place in the air from every side but the sun's (the mean over all directions): of the volumes of the indirect light where
 *  they know the place (rgb over a), a: how well they do */
export function giAir(p: vec3, gi: vec4, mid0: vec3, mid1: vec3, lightTex: texture_3d<f32>, redTex: texture_3d<f32>, smp: sampler): vec4 {
  const e0 = insideOf(p, mid0, gi.y);
  let a = vec3(0.);
  let w = 0.;
  if (e0 > 0.) {
    const uv = placeIn(p / gi.y, 0.);
    a = textureSampleLevel(lightTex, smp, uv, 0.).rgb * e0;
    w = textureSampleLevel(redTex, smp, uv, 0.).w * e0;
  }
  const have = min(w * 4., 1.);
  if (have < 1.) {
    const k = insideOf(p, mid1, gi.z) * (1. - have);
    if (k > 0.) {
      const uv = placeIn(p / gi.z, 1.);
      a = a + textureSampleLevel(lightTex, smp, uv, 0.).rgb * k;
      w = w + textureSampleLevel(redTex, smp, uv, 0.).w * k;
    }
  }
  return vec4(a / max(w, 0.0001), min(w * 4., 1.));
}
/** the same light where no volume knows it: the mean of the light by rule over all directions (lib-common.shade.ts). cover: how much of the sky the crowns hide */
export function skyAir(frame: Frame, cover: f32): vec3 {
  return shadeLight(vec3(0.), frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, 1.);
}
