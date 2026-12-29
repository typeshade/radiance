"use typeshade";

// The indirect light of gi=1 (docs/gi.md), what its kernels (gi.shade.ts) and the draws share. Two box-shaped volumes round the camera, a
// fine and a coarse one, hold in each cell the light that comes to the cell's place from every side: a texel (light: rgb, the mean over all
// directions, times the weight) and three texels (ways: where the red, the green and the blue light comes from, times the weight; the red one's
// and the green one's w is the weight, the blue one's the share of leaves among what the cell sees). A cell in rock has almost no weight, so a read between cells takes the light of the open ones alone. The volumes wrap: the
// place decides the texel, whatever the camera does. Both lie in the same textures, the fine one below the coarse one along z.

import { cubePlace } from "./math/bits.shade.ts";

/** cells of a volume */
export const GCX: f32 = 64.;
export const GCY: f32 = 32.;
export const GCZ: f32 = 64.;
/** the weight of a cell of the coarse volume that lies in the dark for certain: a read between cells takes the light of the open ones, and SURE times
 *  it is all there is to know. A cell that nobody has looked at yet has the weight 0 */
export const DARK: f32 = 0.02;
const SURE: f32 = 64.;
/** cells over which the coarse volume gives way to the light by rule at its sides: 8 m, about the width of a crown, so no line shows */
const FADE: f32 = 4.;
/** half the side of the square (cells) over which the draws take the mean of the light. The slope of a linear read breaks at each cell. The slope of
 *  this mean turns over twice that length */
export const SOFT: f32 = 0.25;
/** the first number of GiPlace while the light is made: the draws take the light by rule alone, in the strength that the volumes will have */
export const NIGH: f32 = 0.25;

/** where the volumes lie and what is known of them. The plan of a frame writes it, in the same frame (giplan.shade.ts) */
export class GiPlace {
  gi: vec4;             // x: 1 when the draws take the light, NIGH while it is made, 0 without it, y, z: metres a cell of the fine and the coarse volume, w: how far off a surface it is read (cells)
  mid0: vec4;           // xyz: the middle of what the textures show of the fine volume
  mid1: vec4;           // the coarse one's
  lo: array<vec4, 2>;   // per volume: xyz its lowest voxel, w metres a voxel
  known: array<vec4u, 4>;   // a bit for each block of both volumes that was filled
  dark: vec4;           // x: 1 some block is not filled yet. For lib-gifine.shade.ts, y: the set of ways that `finer` looks along, z: how far a cell goes to what all sets say, w: how much of what belongs to the last light goes
}

export class GiLight {
  j: vec3;      // the mean light over all directions
  r: vec3;      // where the red light comes from: 0 from every side alike, length 1 from one side alone
  g: vec3;      // the green light
  b: vec3;      // the blue light
  thin: f32;    // the share of leaves among what stands round it
  w: f32;       // 0: the place is outside the volumes or in a block that waits for its ways, 1: inside
}

/** how far inside the volume with its middle at mid the place p is: 0 at its edge, 1 from two cells inside on */
export function insideOf(p: vec3, mid: vec3, cell: f32): f32 {
  const d = vec3(GCX, GCY, GCZ) * 0.5 - abs(p - mid) / cell - 1.;
  return clamp(min(min(d.x, d.y), d.z) * 0.5, 0., 1.);
}
/** the same of the coarse volume, whose sides fade. (Not its floor and its lid: the ground may lie close to the one) */
export function insideFar(p: vec3, mid: vec3, cell: f32): f32 {
  const d = vec3(GCX, GCY, GCZ) * 0.5 - abs(p - mid) / cell - 1.;
  return clamp(min(d.y * 0.5, min(d.x, d.z) / FADE), 0., 1.);
}
/** where the place p (cells) of volume lv lies in the textures: it repeats along x and y; along z a volume is its cells and the first and last one again */
export function placeIn(p: vec3, lv: f32): vec3 {
  return vec3(p.x / GCX, p.y / GCY, (fract(p.z / GCZ) * GCZ + 1. + lv * (GCZ + 2.)) / (2. * GCZ + 4.));
}

/** What the four textures hold at a place: the light and the ways of its three colours, each times the weight */
class Cells {
  a: vec4;
  r: vec4;
  g: vec4;
  b: vec4;
}
/** The mean of the linear reads over the box with the half sides h (cells) round the place p (cells) of volume lv, exactly. A linear read bends only
 *  at the middle of a cell, so a box on one side of it has its mean at its own middle. A box across it is two such boxes, one read each */
function boxRead(p: vec3, h: vec3, lv: f32, lightTex: texture_3d<f32>, redTex: texture_3d<f32>, greenTex: texture_3d<f32>, blueTex: texture_3d<f32>, smp: sampler): Cells {
  const c = floor(p) + 0.5;
  const cut = clamp((c - p + h) / max(2. * h, vec3(0.0001)), vec3(0.), vec3(1.));   // the share of the box before the bend
  const low = select((p - h + c) * 0.5, p, cut >= vec3(1.));
  const high = select((p + h + c) * 0.5, p, cut <= vec3(0.));
  let a = vec4(0.);
  let r = vec4(0.);
  let g = vec4(0.);
  let b = vec4(0.);
  for (let i: u32 = 0; i < 8; i++) {
    const after = vec3(cubePlace(i, 1)) > vec3(0.5);
    const part = select(cut, 1. - cut, after);
    const w = part.x * part.y * part.z;
    if (w > 0.) {
      const uv = placeIn(select(low, high, after), lv);
      a = a + textureSampleLevel(lightTex, smp, uv, 0.) * w;
      r = r + textureSampleLevel(redTex, smp, uv, 0.) * w;
      g = g + textureSampleLevel(greenTex, smp, uv, 0.) * w;
      b = b + textureSampleLevel(blueTex, smp, uv, 0.) * w;
    }
  }
  return { a: a, r: r, g: g, b: b };
}

// The light at p. n: the way off the surface; the read lies `off` cells along it, so the cells behind a wall take no part. The mean over SOFT goes
// along the surface alone.
export function giRead(p: vec3, n: vec3, gi: vec4, mid0: vec3, mid1: vec3, lightTex: texture_3d<f32>, redTex: texture_3d<f32>, greenTex: texture_3d<f32>, blueTex: texture_3d<f32>, smp: sampler): GiLight {
  return giOver((1. - n * n) * SOFT, p, n, gi, mid0, mid1, lightTex, redTex, greenTex, blueTex, smp);
}
/** the same with the half sides h of the box */
export function giOver(h: vec3, p: vec3, n: vec3, gi: vec4, mid0: vec3, mid1: vec3, lightTex: texture_3d<f32>, redTex: texture_3d<f32>, greenTex: texture_3d<f32>, blueTex: texture_3d<f32>, smp: sampler): GiLight {
  const p0 = p + n * (gi.w * gi.y);
  const e0 = insideOf(p0, mid0, gi.y);
  let a = vec4(0.);
  let r = vec4(0.);
  let g = vec4(0.);
  let b = vec4(0.);
  if (e0 > 0.) {
    const c = boxRead(p0 / gi.y, h, 0., lightTex, redTex, greenTex, blueTex, smp);
    a = c.a * e0;
    r = c.r * e0;
    g = c.g * e0;
    b = c.b * e0;
  }
  const have = min(r.w * 4., 1.);
  let inside = have;
  if (have < 1.) {
    const p1 = p + n * (gi.w * gi.z);
    const e1 = insideFar(p1, mid1, gi.z);
    const k = e1 * (1. - have);
    if (k > 0.) {
      const c = boxRead(p1 / gi.z, h, 1., lightTex, redTex, greenTex, blueTex, smp);
      inside = max(have, e1 * min(c.r.w * SURE, 1.));
      a = a + c.a * k;
      r = r + c.r * k;
      g = g + c.g * k;
      b = b + c.b * k;
    }
  }
  const inv = 1. / max(r.w, 0.0001);
  return { j: a.rgb * inv, r: r.xyz * inv, g: g.xyz * inv, b: b.xyz * inv, thin: clamp(b.w * inv, 0., 1.), w: inside };
}

// The light that a plain surface facing n gets (its irradiance over pi), from the mean and the ways: a curve that is right for light from all
// sides, for light from one side, and holds the mean between them (the known non-linear reconstruction of first-order harmonics)
export function giFacing(l: GiLight, n: vec3): vec3 {
  const k = min(vec3(length(l.r), length(l.g), length(l.b)), vec3(0.98));
  const q = clamp(0.5 + 0.5 * vec3(dot(n, l.r), dot(n, l.g), dot(n, l.b)) / max(k, vec3(0.0001)), vec3(0.), vec3(1.));
  const p = 1. + 2. * k;
  const a = (1. - k) / (1. + k);
  return l.j * (a + (1. - a) * (p + 1.) * q ** p);
}

// The light on a leaf at p that faces n and lets the share thr of the light on its back through. rgb: the light, a: as GiLight w. A crown draws many
// leaves behind each other, so this reads two textures and not four: the way of the green light stands for all three, and what stands close by
// takes no part (nearShare would say so too)
export function giLeaf(p: vec3, n: vec3, thr: vec3, gi: vec4, mid0: vec3, mid1: vec3, lightTex: texture_3d<f32>, greenTex: texture_3d<f32>, smp: sampler): vec4 {
  const e0 = insideOf(p, mid0, gi.y);
  let a = vec3(0.);
  let g = vec4(0.);
  if (e0 > 0.) {
    const uv = placeIn(p / gi.y, 0.);
    a = textureSampleLevel(lightTex, smp, uv, 0.).rgb * e0;
    g = textureSampleLevel(greenTex, smp, uv, 0.) * e0;
  }
  const have = min(g.w * 4., 1.);
  let inside = have;
  if (have < 1.) {
    const e1 = insideFar(p, mid1, gi.z);
    const k = e1 * (1. - have);
    if (k > 0.) {
      const uv = placeIn(p / gi.z, 1.);
      const g1 = textureSampleLevel(greenTex, smp, uv, 0.);
      inside = max(have, e1 * min(g1.w * SURE, 1.));
      a = a + textureSampleLevel(lightTex, smp, uv, 0.).rgb * k;
      g = g + g1 * k;
    }
  }
  const inv = 1. / max(g.w, 0.0001);
  // (as giFacing. The power 1 + 2 k between 1 and 3 is the parabola through the powers 1, 2 and 3: a power costs a crown a millisecond)
  const back = inverseSqrt(max(dot(g.xyz, g.xyz), 0.00000001));
  const k = min(inv / back, 0.98);
  const x = clamp(0.5 + 0.5 * dot(n, g.xyz) * back, 0., 1.);
  const q = vec2(x, 1. - x);
  const low = (1. - k) / (1. + k);
  const both = low + (1. - low) * (2. + 2. * k) * q * ((1. - 2. * k) * (1. - k) + q * (4. * k * (1. - k) + q * (k * (2. * k - 1.))));
  return vec4(a * inv * (both.x + thr * both.y), inside);
}

// ---- what stands close by (contact.shade.ts): half a metre is less than a cell, so the draws take it from the depth of the last picture.
/** how open a surface point is to what lies within half a metre (0..1), as a texel holds it with the distance from the eye: whole numbers under 2^24 */
export function nearCode(open: f32, z: f32): f32 {
  return clamp(floor((log2(max(z, 0.13)) + 3.) / 15. * 65535. + 0.5), 0., 65535.) * 256. + floor(clamp(open, 0., 1.) * 255. + 0.5);
}
export function nearDepth(c: f32): f32 {
  return exp2(floor(c / 256.) / 65535. * 15. - 3.);
}
export function nearOpen(c: f32): f32 {
  return (c - floor(c / 256.) * 256.) / 255.;
}
/** how far the mean way to what is open lies from the normal (in the world, 1: the length of the normal), as a whole number under 2^24 */
export function tiltCode(t: vec3): f32 {
  const q = floor(clamp(t, vec3(-1.), vec3(1.)) * 127. + 127.5);
  return q.x * 65536. + q.y * 256. + q.z;
}
export function tiltOf(c: f32): vec3 {
  const x = floor(c / 65536.);
  const y = floor(c / 256.) - x * 256.;
  return (vec3(x, y, c - floor(c / 256.) * 256.) - 127.) / 127.;
}
// w: the openness of the point p, xyz: how far what is open lies from its normal (tiltCode). proj: world -> clip of the picture that tex was made from;
// near: x, y its texels, z how strong, w 1 when it is there
export function nearRead(p: vec3, proj: mat4, near: vec4, tex: texture_2d<f32>): vec4 {
  const c = proj * vec4(p, 1.);
  if (near.w < 0.5 || c.w < 0.1) {
    return vec4(0., 0., 0., 1.);
  }
  const at = (c.xy / c.w * vec2(0.5, -0.5) + 0.5) * near.xy - 0.5;
  const i = floor(at);
  if (i.x < -1. || i.y < -1. || i.x > near.x || i.y > near.y) {
    return vec4(0., 0., 0., 1.);
  }
  const f = at - i;
  // (the distances are compared as the texels hold them, as logarithms: a step is a share of the distance)
  const own = (log2(c.w) + 3.) / 15. * 65535.;
  const step = 15. / 65535. * 0.6931 * c.w / (0.02 * c.w + 0.02);
  let sum = vec4(0.);
  let all: f32 = 0.;
  for (let k: u32 = 0; k < 4; k++) {
    const o = vec2(f32(k & 1), f32(k >> 1));
    const t = textureLoad(tex, vec2i(clamp(i + o, vec2(0.), near.xy - 1.)), 0);
    const s = mix(1. - f, f, o);
    // (a texel of another surface says nothing: a place that was hidden is open)
    const w = (s.x * s.y + 0.01) * clamp(2. - abs(floor(t.x / 256.) - own) * step, 0., 1.);
    sum = sum + vec4(tiltOf(t.y), nearOpen(t.x)) * w;
    all = all + w;
  }
  if (all < 0.005) {
    return vec4(0., 0., 0., 1.);
  }
  return mix(vec4(0., 0., 0., 1.), sum / all, near.z);
}
// The share of the light that gets to a point which is this open: what stands close gives back light of its own, about as bright as the point's.
// thin: the share of leaves round it. A leaf hides little, and the volumes have it as a mist, but in a depth picture it is as thick as a wall
export function nearShare(open0: f32, thin: f32, albedo: vec3): vec3 {
  const open = mix(open0, 1., clamp(thin * 1.5, 0., 1.));
  return vec3(open) / (1. - min(albedo, vec3(0.9)) * (1. - open));
}

/** the way that a surface with the normal n takes its light from (nearRead): what stands close by hides the other ways. It is no unit way: with it the
 *  part of the light that changes with the way as a line comes out right */
export function nearWay(n: vec3, near: vec4, thin: f32): vec3 {
  return n + near.xyz * (1. - clamp(thin * 1.5, 0., 1.));
}

/** how much more the light from around differs between the sides of a fine relief than the ways of a volume tell. A way is a mean over a cell and
 *  a curve of the first order, so light from a gap in the rock comes out of it as light from half the room */
const TURN: f32 = 1.8;
/** the light from around on a surface with a fine relief (its irradiance over pi), with what hides a part of it. l: the light at the place,
 *  n: the normal of the relief, ng: that of the surface it lies on, near: what stands close by (nearRead), hole: how open
 *  the relief itself leaves it (a texture's occlusion). A side of the relief that leans by an angle sees its own surface in the share
 *  (1 - cos) / 2 of what it faces, and gets back from there no more than the surface gives (nearShare) */
export function giRelief(l: GiLight, n: vec3, ng: vec3, near: vec4, hole: f32, albedo: vec3): vec3 {
  const grey = vec3(0.2126, 0.7152, 0.0722);
  const plain = giFacing(l, nearWay(ng, near, l.thin));
  // (the bright sides come to three times at the most, and softly: more is a spark, and a dull stone has none)
  const more = min(dot(giFacing(l, nearWay(n, near, l.thin)), grey) / max(dot(plain, grey), 0.000001), 2.5);
  const turn = max(select(more, 1. + (more - 1.) / (1. + 0.5 * (more - 1.)), more > 1.), 0.1) ** TURN;
  return plain * turn * nearShare(near.w * hole * hole * (0.5 + 0.5 * clamp(dot(n, ng), 0., 1.)), l.thin, albedo);
}

/** the light from around that a rough, dull surface throws back toward the eye, for each unit of the light in the picture (it takes no colour of the
 *  surface). V: toward the eye, open: how much of the light gets to the point. The rougher it is, the nearer to the normal lies the middle of what it
 *  gathers, and the less it rises at a low angle */
export function giShine(l: GiLight, n: vec3, V: vec3, rough: f32, open: f32): vec3 {
  const nv = max(dot(n, V), 0.);
  const e = 1. - nv;
  const e2 = e * e;
  return giFacing(l, normalize(mix(2. * nv * n - V, n, rough * rough))) * ((0.03 + 0.25 * (1. - rough) * e2 * e2 * e) * open);
}

// A light as a colour of the screen for a reading back in 8 bits: 16 stops, 2^-14 to 2^2 (debug view 30)
export function logCoded(c: vec3): vec3 {
  return clamp((log2(max(c, vec3(0.00001))) + 14.) / 16., vec3(0.), vec3(1.));
}
