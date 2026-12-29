"use typeshade";

// The physics of steam and of the light in it, in real units: metres, seconds, degrees Celsius and grams of water in a cubic metre of air.
// Steam is not a thing of its own here. The air carries heat and water, and where it holds more water than it can keep as vapour, the rest is droplets.
import { eased } from "../../shaders/math/noise.shade.ts";

export class Steam {
  box: vec4;     // xyz: the low corner of the grid (m), w: the side of a cell (m)
  cells: vec4;   // xyz: how many cells, w: the time of a step (s)
  air: vec4;     // x: the air of the cave (C), y: its vapour (g/m3), z: the water (C), w: the vapour at the water (g/m3)
  pool: vec4;    // x, y: the middle of the pool (x and z, m), z: how much warmer the still air is with each metre up (K/m), w: how fast the air takes heat and vapour from the water (m/s)
  shore: array<vec4, 6>;   // how far the shore lies from that middle (m), at 24 angles of 15 degrees from x toward z
  wind: vec4;    // xyz: the wind outside the box (m/s), w: the time (s)
  push: vec4;    // xyz: how fast that wind changes (m/s2), w: how strong the eddies of the draught are (m/s2)
  cold: vec4;    // the cold air that sinks through the hole and spreads over the ground, at 1 m from the place below the hole: x: how much cooler than the cave (K), y: its vapour above the
                 // cave's (g/m3, less than 0), z: its speed (m/s); all fall as 1 / distance. w: its depth over its distance
  bodyA: vec4;   // xyz: one end of the body that moves through the steam (m), w: its radius (m), 0: there is none
  bodyB: vec4;   // xyz: the other end
  bodyV: vec4;   // xyz: how fast it goes (m/s)
  tune: vec4;    // x: over-relaxation of the pressure, y: how much of the smear of the velocity is taken out (0: none, 1: all, as it is of heat and water), z: the hole's radius along z (m), w: seconds since the last step
  sun: vec4;     // xyz: toward the sun, w: the light of it
  hole: vec4;    // xyz: the middle of the hole in the roof (m), it lies level, w: its radius along x (m)
  drop: vec4;    // x: the radius of a droplet (um), y: how uneven a cell is inside, z: the side of the noise that shows it (m), w: how long the noise is carried before it starts anew (s)
  eye: vec4;     // xyz, w: the length of a step along a ray (cells)
  right: vec4;   // xyz: to the right edge of the picture at 1 m, w: its width (pixels)
  up: vec4;      // xyz: to its upper edge at 1 m, w: its height (pixels)
  fwd: vec4;     // xyz, w: the exposure
}

/** The heat of condensation: 1 g of droplets in 1 m3 of air warms it by so many K (2.5 MJ/kg over 1.2 kg/m3 times 1005 J/kg/K) */
export const WARMS: f32 = 2.073;
const DENSITY: f32 = 1200.;   // of the air (g/m3)

/** How much vapour air of t C can hold (g/m3): the pressure by Magnus (17.62, 243.12: WMO 2008), over the gas constant of water vapour */
export function saturation(t: f32): f32 {
  return 216.7 * 6.112 * exp(17.62 * t / (243.12 + t)) / (273.15 + t);
}
/** The droplets (g/m3) in air with `water` g/m3 of water in all. t: how warm it would be if all of that were vapour. What condenses warms the air, so less condenses: the
 *  root of water - l = saturation(t + WARMS l). In logarithms both sides are nearly straight, so two steps of Newton's from none find it */
export function droplets(t: f32, water: f32): f32 {
  if (water <= saturation(t)) {
    return 0.;
  }
  let l = 0.;
  for (let i = 0; i < 2; i++) {
    const at = t + WARMS * l;
    const d = 243.12 + at;
    const over = log((water - l) * (273.15 + at) / 1324.47) - 17.62 * at / d;
    l = l + over / (1. / (water - l) + WARMS * (4283.77 / (d * d) - 1. / (273.15 + at)));
  }
  return clamp(l, 0., water);
}
/** How fast such air speeds up (m/s2). warm, wet: K and g/m3 above the air of the cave, l: droplets. Vapour is lighter than air by 0.61 of its weight */
export function lift(warm: f32, wet: f32, l: f32, cave: f32): f32 {
  return 9.81 * ((warm + WARMS * l) / (273.15 + cave) + (0.61 * (wet - l) - l) / DENSITY);
}
/** the air of the cave at this height (C): what the heat of a cell is counted from */
export function stillAir(y: f32, st: Steam): f32 {
  return st.air.x + st.pool.z * (y - st.box.y);
}
/** How much light a metre of droplets takes (1/m): 3 Q l / (4 r rho) with Q = 2, the value for droplets much larger than the wavelength. l in g/m3, r in um */
export function extinction(l: f32, r: f32): f32 {
  return 1.5 * l / r;
}

/** how far p lies outside the beam that falls through the hole (m; less than 0: in it) */
export function outOfBeam(p: vec3, st: Steam): f32 {
  const r = vec2(st.hole.w, st.tune.z);
  const d = (p.xz + st.sun.xz * ((st.hole.y - p.y) / st.sun.y) - st.hole.xz) / r;
  const a = atan2(d.y, d.x);
  const edge = 1. + 0.06 * sin(a * 2. + 0.7) + 0.05 * sin(a * 3. + 2.1) + 0.04 * sin(a * 7.) + 0.03 * sin(a * 13. + 1.);
  return (length(d) - edge) * min(r.x, r.y);
}
/** how much of the sun is seen at the distance `out` from the beam: its disk is 0.0093 wide at 1 m, so the edge is about 0.2 m wide */
export function sunSeen(out: f32): f32 {
  return 1. - smoothstep(-0.12, 0.12, out);
}
/** how much of the light that comes to p from all sides is the sky's in the hole: its solid angle over that of all directions */
export function skyThrough(p: vec3, st: Steam): f32 {
  const d = st.hole.xyz - p;
  const r2 = dot(d, d);
  const a = 3.1416 * st.hole.w * st.tune.z;
  return a * abs(d.y) / (sqrt(r2) * (r2 + a)) / 12.566;
}
export const SKY = vec3(0.75, 0.9, 1.15);
/** The light that comes to p from all sides, its mean: the sky in the hole, the light that the ground under the beam gives back, and what goes round in the cave. The stand-in
 *  lights its rock by the same three, so steam in the shade is as bright as white rock would be there */
export function fromAround(p: vec3, st: Steam): vec3 {
  const foot = p - st.pool.xzy * vec3(1., 0., 1.);
  return SKY * (6.8 * skyThrough(p, st) + 0.03) + vec3(1., 0.86, 0.66) * (3.5 / (22. + dot(foot, foot)));
}

/** the share of the light that is turned by the angle of cosine c, for each unit of solid angle (Henyey and Greenstein 1941) */
export function lobe(c: f32, g: f32): f32 {
  const e = max(1. + g * g - 2. * g * c, 0.0001);
  return (1. - g * g) / (12.566 * e * sqrt(e));
}
/** Droplets of a few um: most of the light goes on, a part goes back. soften: 1 for light that was turned once, less for light that was turned often */
export function dropPhase(c: f32, soften: f32): f32 {
  return mix(lobe(c, -0.25 * soften), lobe(c, 0.8 * soften), 0.8);
}
/** The sun's light that droplets behind the optical depth `deep` send on, by the light turned once and two rounds of light that was turned more often: each has less of
 *  the light, comes deeper and has forgotten more of its way (Wrenninge 2013). Light is turned twice only where there is steam enough to meet: in a thin wisp nearly all of it
 *  is turned once, so its folds keep their contrast. p: the phase of each round */
export function rounds(deep: f32, p: vec3): f32 {
  return p.x * exp(-deep) + (1. - exp(-deep)) * (0.6 * p.y * exp(-0.5 * deep) + 0.36 * p.z * exp(-0.2 * deep));
}

/** where p (m) lies in the grid's textures */
export function placeOf(p: vec3, st: Steam): vec3 {
  return (p - st.box.xyz) / (st.box.w * st.cells.xyz);
}
/** 1 in the box, 0 at its open sides and its top: over so many metres */
export function withinBox(p: vec3, st: Steam): f32 {
  const size = st.box.w * st.cells.xyz;
  const q = p - st.box.xyz;
  const side = min(min(q.x, size.x - q.x), min(q.z, size.z - q.z));
  return eased(clamp((side - st.box.w) / 2., 0., 1.)) * eased(clamp((size.y - st.box.w - q.y) / 2.5, 0., 1.));
}
/** how far p lies from the body's skin (m) */
export function toBody(p: vec3, st: Steam): f32 {
  const ab = st.bodyB.xyz - st.bodyA.xyz;
  const t = clamp(dot(p - st.bodyA.xyz, ab) / max(dot(ab, ab), 0.0001), 0., 1.);
  return length(p - st.bodyA.xyz - ab * t) - st.bodyA.w;
}
/** the edge of the pool: how far (x, z) lies outside of it (m) */
export function toShore(p: vec2, st: Steam): f32 {
  const d = p - st.pool.xy;
  const a = fract(atan2(d.y, d.x) / 6.2832 + 1.) * 24.;
  const i = u32(a) % 24;
  const j = (i + 1) % 24;
  return length(d) - mix(st.shore[i / 4][i % 4], st.shore[j / 4][j % 4], fract(a));
}
