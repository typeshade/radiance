"use typeshade";

// Still water (docs/pool.md, design record 0115). Each pool is a level rectangle, and the rock cuts its shore.
//   level.., mean    with four samples a pixel: the copies of the depth and of the light that the browser cannot make;
//   body             the bed through the water, and the light that the water sends back. It writes the level of the water into the depth `surface`;
//   mirror           after the air: what the surface mirrors, by a walk over the picture, and the glint of the sun.
import { Frame, applyFog, dithered, hazeFar, lightOut, shadeLight, skyColor } from "./lib-common.shade.ts";
import { GiPlace, giFacing, giRead } from "./lib-gi.shade.ts";
import { SunSpot, nearPart } from "./lib-sun.shade.ts";
import { WATER_INDEX, Water } from "./lib-water.shade.ts";
import { awayOf, inPicture, ripple, walk } from "./lib-pool.shade.ts";
import { interleaved } from "./math/noise.shade.ts";

class Pools {
  size: vec4;                 // x, y: pixels of the picture, z, w: one over them
  walk: vec4;                 // x: steps of the mirror's walk (0: none), y: waves of a pool, z: 1 when each frame walks from another start, w: metres that a thing in the picture is thick
  haze: vec4;                 // xyz: the air of the scene as a plain fog (Frame fog), for what the mirror adds itself, w: for a test, 1: the mirrored light alone, 2: the water is black
  at: array<vec4, 4>;         // xyz: the middle
  half: array<vec4, 4>;       // x, y: half the sides
  absorb: array<vec4, 4>;
  scatter: array<vec4, 4>;
  waves: array<vec4, 24>;     // six a pool (lib-pool.shade.ts ripple)
}
declare const frame: uniform<Frame>;
declare const pools: uniform<Pools>;
declare const depthOne: texture_2d<f32>;                 // the picture without the water
declare const depthMs: texture_depth_multisampled_2d;
declare const lightMs: texture_multisampled_2d<f32>;
declare const under: texture_2d<f32>;                    // the light of the picture before this pass, one sample a pixel
declare const lin: sampler;                              // bilinear, clamped
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;
declare const coverTex: texture_2d<f32>;
declare const giAt: uniform<GiPlace>;
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giG: texture_3d<f32>;
declare const giB: texture_3d<f32>;
declare const giSmp: sampler;

// ---- four samples: copies
interface Full {
  clip: builtin<"position">;
}
@vertex
export function vsFull(vi: builtin<"vertex_index">): Full {
  return { clip: vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.) };
}
interface Level {
  depth: builtin<"frag_depth">;
}
@fragment
export function level(v: Full, k: builtin<"sample_index">): Level {
  return { depth: textureLoad(depthMs, vec2i(v.clip.xy), i32(k)) };
}
@fragment
export function mean(v: Full): vec4 {
  const q = vec2i(v.clip.xy);
  return vec4(0.25 * (textureLoad(lightMs, q, 0).rgb + textureLoad(lightMs, q, 1).rgb + textureLoad(lightMs, q, 2).rgb + textureLoad(lightMs, q, 3).rgb), 1.);
}

// ---- the surface
interface Top {
  clip: builtin<"position", { invariant: true }>;
  world: location<0, vec3>;
  which: location<1, f32, { interpolate: "flat" }>;
}
@vertex
export function vs(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Top {
  const xs: array<f32, 6> = [-1, 1, 1, -1, 1, -1];
  const zs: array<f32, 6> = [-1, -1, 1, -1, 1, 1];
  const world = pools.at[ii].xyz + vec3(xs[vi] * pools.half[ii].x, 0., zs[vi] * pools.half[ii].y);
  return { clip: frame.viewProj * vec4(world, 1.), world: world, which: f32(ii) };
}

/** the water at a pixel */
class Spot {
  world: vec3;
  toEye: vec3;
  normal: vec3;
  water: Water;
}
function spotOf(world: vec3, which: i32): Spot {
  const p = world.xz - pools.at[which].xz;
  const dx = dpdx(p);
  const dy = dpdy(p);
  let sum = vec4(0.);
  for (let i = 0; i < i32(pools.walk.y); i++) {
    sum = sum + ripple(p, pools.waves[which * 6 + i], dx, dy);
  }
  const water: Water = { absorb: pools.absorb[which].rgb, scatter: pools.scatter[which].rgb, index: WATER_INDEX, variance: sum.w };
  return { world: world, toEye: normalize(frame.eye.xyz - world), normal: normalize(vec3(-sum.y, 1., -sum.z)), water: water };
}
/** the place of the world that the picture shows at ndc with a depth value */
function placeOf(ndc: vec2, d: f32): vec3 {
  return frame.eye.xyz + (frame.camFwd.xyz + frame.camRight.xyz * (ndc.x - frame.jit.x) + frame.camUp.xyz * (ndc.y - frame.jit.y)) * awayOf(d);
}
function ndcOf(world: vec3): vec2 {
  const c = frame.viewProj * vec4(world, 1.);
  return c.xy / max(c.w, 0.01);
}
function uvOf(ndc: vec2): vec2 {
  return ndc * vec2(0.5, -0.5) + 0.5;
}
function pixelOf(ndc: vec2): vec2i {
  return vec2i(clamp(uvOf(ndc) * pools.size.xy, vec2(0.), pools.size.xy - 1.));
}
/** how well a place of the picture may be used: 0 at its edge and outside, 1 from a tenth of its half inside on */
function wellInside(ndc: vec2): f32 {
  const e = 1. - abs(ndc);
  return smoothstep(0., 0.1, min(e.x, e.y));
}
/** how much of the surface shows: 0 where the water ends, so there is no line along the shore */
function shownAt(deep: f32): f32 {
  return smoothstep(0., 0.03, deep);
}

/** the share of the sun, by the shadow maps */
function mapShare(world: vec3, far: bool): f32 {
  let map = frame.shadow0;
  if (far) {
    map = frame.shadow1;
  }
  const spot = SunSpot.at(map, world, vec3(0., 1., 0.), select(frame.shadowInfo.y, frame.shadowInfo.z, far), frame.shadowInfo.w, frame.fog.w, select(i32(frame.was.w), 1, far));
  if (!spot.inside(frame.fog.w)) {
    return 1.;
  }
  return spot.spline(shadowMap, shadowSmp);
}
function sunShare(world: vec3): f32 {
  const near = nearPart(distance(world, frame.eye.xyz), frame.shadowInfo.x, true);
  let s = 0.;
  if (near > 0.) {
    s = near * mapShare(world, false);
  }
  if (near < 1.) {
    s = s + (1. - near) * mapShare(world, true);
  }
  return mix(1., s, frame.sun.w);
}
function coverAt(world: vec3): f32 {
  return textureSampleLevel(coverTex, lin, world.xz / frame.ground.x + 0.5, 0.).r;
}
/** the light that comes to the surface from all that lies on the side of dir (over pi) */
function sideLight(world: vec3, dir: vec3, cover: f32): vec3 {
  const plain = shadeLight(dir, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, 1., giAt.gi.x);
  if (giAt.gi.x < 0.5) {
    return plain;
  }
  const g = giRead(world, vec3(0., 1., 0.), giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giG, giB, giSmp);
  return mix(plain, giFacing(g, dir), g.w);
}

/** The bed through the water. read: the depth value of a pixel of the picture without the water */
function bodyOf(f: Top, read: (q: vec2i) => f32): vec4 {
  const s = spotOf(f.world, i32(f.which + 0.5));
  const water = s.water;
  const up = f.world.y;
  const ndc = (f.clip.xy * pools.size.zw * 2. - 1.) * vec2(1., -1.);
  const ray = refract(-s.toEye, s.normal, 1. / water.index);
  const down = max(-ray.y, 0.05);
  // the bed straight behind the pixel, which is always under the water
  const straight = max(up - placeOf(ndc, read(vec2i(f.clip.xy))).y, 0.);
  // the bed that the bent ray meets: how deep it is there gives how far the ray goes, a few times over
  let deep = straight;
  let at = ndc;
  for (let i = 0; i < 4; i++) {
    at = ndcOf(f.world + ray * (max(deep, 0.) / down));
    deep = mix(deep, up - placeOf(clamp(at, vec2(-1.), vec2(1.)), read(pixelOf(at))).y, 0.75);
  }
  // (what stands before the water there is no bed)
  const real = up - placeOf(clamp(at, vec2(-1.), vec2(1.)), read(pixelOf(at))).y;
  const bent = smoothstep(0., 0.03, real) * wellInside(at);
  const bed = mix(textureSampleLevel(under, lin, f.clip.xy * pools.size.zw, 0.).rgb, textureSampleLevel(under, lin, uvOf(at), 0.).rgb, bent);
  const depth = mix(straight, max(real, 0.), bent);
  const way = depth / down;

  const sun = frame.sun.xyz;
  const cover = coverAt(f.world);
  const high = max(sun.y, 0.);
  const sunDown = sqrt(1. - (1. - high * high) / (water.index * water.index));
  // the sun in the water: at the middle of what still counts of the way
  const half = min(way, 1. / max(min(min(water.loss().r, water.loss().g), water.loss().b), 0.05)) * 0.5;
  const lit = select(0., sunShare(f.world + ray * half + sun * (-ray.y * half / max(high, 0.1))), high > 0.);
  // down: the light of the sun by its own way, that from around by a mean one
  const kept = water.left(way) * water.left(depth * mix(1.2, 1. / sunDown, lit));
  const beam = frame.sunCol.rgb * (lit * (1. - water.mirrored(high)) * high / sunDown);
  const around = sideLight(f.world, vec3(0., 1., 0.), cover) * 0.93;
  const back = (water.sentBack(way, down, sunDown) * beam + water.sentBack(way, down, 0.8) * around) / (water.index * water.index);

  const shade = frame.expo.z * (0.5 + 0.5 * cover);
  // (a plain fog is on the bed already. It stays as it is, and only what is behind it changes)
  const fog = applyFog(vec3(0.), f.world, frame.eye.xyz, sun, frame.fog, shade);
  const c = max(bed - fog, vec3(0.)) * kept + applyFog(back, f.world, frame.eye.xyz, sun, frame.fog, shade);
  return vec4(lightOut(dithered(c, f.clip.xy, frame.jit.z), frame.opts.y), 1.);
}
@fragment
export function body(f: Top): vec4 {
  return bodyOf(f, (q) => textureLoad(depthOne, q, 0).x);
}
@fragment
export function bodyMs(f: Top): vec4 {
  return bodyOf(f, (q) => textureLoad(depthMs, q, 0));
}
// for a picture that the temporal filter gathers: the surface stands still
interface Lit {
  color: vec4;
  moved: vec2;
}
@fragment
export function bodyMoved(f: Top): Lit {
  return { color: bodyOf(f, (q) => textureLoad(depthOne, q, 0).x), moved: vec2(0.) };
}

/** the sky in a direction, as sky.shade.ts draws it */
function skyAt(dir: vec3): vec3 {
  const low = (1. - clamp(dir.y * 4., 0., 1.)) ** 2.;
  return mix(skyColor(dir, frame.sun.xyz), hazeFar(dir, frame.sun.xyz), low * 0.85);
}
/** The light from a direction where the picture does not know it. rgb: by the volumes of gi=1, a: how much they know of it */
function byVolumes(world: vec3, dir: vec3): vec4 {
  if (giAt.gi.x < 0.5) {
    return vec4(0.);
  }
  const g = giRead(world, vec3(0., 1., 0.), giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giG, giB, giSmp);
  return vec4(giFacing(g, dir), g.w);
}
/** the same by rule: the sky, or the crowns over the place */
function byRule(world: vec3, dir: vec3): vec3 {
  const cover = coverAt(world);
  return mix(skyAt(dir), shadeLight(dir, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, 1., giAt.gi.x), cover);
}
/** the most that a glint may count: it goes into a target of small floats, and the bloom makes it wide */
const BRIGHTEST = 40.;

/** What the surface mirrors, and the glint of the sun. rgb: the light, a: the share of the picture that it takes the place of. The picture has the air before
 *  the water already, and so has the mirrored one. As each counts by its share, that air counts once. read: as for the body */
function mirrorOf(f: Top, read: (q: vec2i) => f32): vec4 {
  const s = spotOf(f.world, i32(f.which + 0.5));
  const ndc = (f.clip.xy * pools.size.zw * 2. - 1.) * vec2(1., -1.);
  const deep = f.world.y - placeOf(ndc, read(vec2i(f.clip.xy))).y;
  const bent = reflect(-s.toEye, s.normal);
  const dir = normalize(vec3(bent.x, max(bent.y, 0.01), bent.z));   // (a steep ripple far off would mirror the water)

  // (what does not come from the picture gets the air before the water by rule)
  const fog = select(frame.fog, vec4(pools.haze.xyz, 0.), pools.haze.x > 0.);
  const clear = applyFog(vec3(1.), f.world, frame.eye.xyz, frame.sun.xyz, fog, 0.).g - applyFog(vec3(0.), f.world, frame.eye.xyz, frame.sun.xyz, fog, 0.).g;
  const shade = frame.expo.z * (0.5 + 0.5 * coverAt(f.world));
  const near = byVolumes(f.world, dir);
  let seen = vec3(0.);
  if (pools.walk.x > 0.5) {
    // the ray as a line of the picture: to a kilometre off, or to the plane of the eye when it comes back
    const a = frame.viewProj * vec4(f.world, 1.);
    const d = frame.viewProj * vec4(dir, 0.);
    const b = a + d * select(1000., min((a.w - 0.15) / max(-d.w, 0.0001), 1000.), d.w < 0.);
    const from = a.xyz / a.w;
    const all = b.xyz / b.w - from;
    const part = inPicture(from.xy, all.xy);
    const start = select(0.5, interleaved(f.clip.xy, frame.jit.z), pools.walk.z > 0.5);
    const met = walk(from, all * part, i32(pools.walk.x), start, pools.walk.w, (at) => read(pixelOf(at)));
    // A ray that met nothing and ends before the sky sees the sky there. One that leaves the picture takes the light of the volumes. What they do not
    // know is as the picture shows it nearest to the far end of the ray: in a cave that is rock, and the sky by rule would be blue there. (Not where the
    // ray leaves: at the side of the picture that is the water itself)
    const sky = part > 0.999 && d.w > 0. && read(pixelOf(met.xy)) >= 1.;
    const known = select(select(0., 1., sky), 1., met.w > 0.5) * wellInside(met.xy);
    const end = select(met.xy, from.xy + all.xy, d.w > 0.);
    const about = mix(textureSampleLevel(under, lin, uvOf(clamp(end, vec2(-0.97), vec2(0.97))), 0.).rgb, applyFog(near.rgb, f.world, frame.eye.xyz, frame.sun.xyz, fog, shade), near.a);
    seen = mix(about, textureSampleLevel(under, lin, uvOf(met.xy), 0.).rgb, known);
  } else {
    seen = applyFog(mix(byRule(f.world, dir), near.rgb, near.a), f.world, frame.eye.xyz, frame.sun.xyz, fog, shade);
  }
  if (pools.haze.w > 0.5) {
    return vec4(select(max(seen, vec3(0.002)), vec3(0.), pools.haze.w > 1.5), 1.);
  }
  const share = s.water.mirroredMean(dot(s.normal, s.toEye)) * shownAt(deep);
  let c = seen * share;
  if (frame.sun.y > 0.) {
    const glint = min(s.water.glint(s.normal, s.toEye, frame.sun.xyz), BRIGHTEST);
    if (glint > 0.001) {
      c = c + frame.sunCol.rgb * (glint * clear * shownAt(deep) * sunShare(f.world));
    }
  }
  return vec4(c, share);
}
@fragment
export function mirror(f: Top): vec4 {
  return mirrorOf(f, (q) => textureLoad(depthOne, q, 0).x);
}
@fragment
export function mirrorMs(f: Top): vec4 {
  return mirrorOf(f, (q) => textureLoad(depthMs, q, 0));
}
