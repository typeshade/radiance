"use typeshade";

// The small synthetic wood of tools/taa: a floor with fine detail and the moving shadow of the leaves, stems, thin leaves in the wind and motes of dust.
// Nothing is read from a file: page_entry.ts makes the things.
import { valueNoise } from "../../shaders/math/noise.shade.ts";
import { randomOf } from "../../shaders/math/random.shade.ts";

class World {
  viewProj: mat4;     // with the shift of this frame
  prevProj: mat4;     // of the frame before, without its shift
  eye: vec4;          // xyz: the camera, w: the wind's time
  right: vec4;        // xyz: the camera's right, w: metres a pixel spans at 1 m
  up: vec4;           // xyz: the camera's up, w: the wind's time of the frame before
  fwd: vec4;          // xyz: the view, w: the factor on the footprint of a texture read
  kind: vec4;         // x: 1 the shadow moves in the wind, y: the strength of the motes, z: the wind on the leaves, w: how far the wind's motion is written (m)
}
/** a leaf or a stem that may be in the picture (page_entry.ts) */
class Thing {
  at: vec4;           // xyz: its middle, or the foot of a stem, w: how bright it is
  long: vec4;         // xyz: half its length, w: the radius of a stem
  side: vec4;         // xyz: half its width
  phase: vec4;        // its place in the wind
}
declare const world: uniform<World>;
declare const things: storage<array<Thing>>;
declare const seen: texture_2d<f32>;
declare const depths: texture_2d<f32>;

interface Var {
  pos: builtin<"position">;
  at: vec3;
  nrm: vec3;
  tint: vec4;         // rgb: the colour, w: 0 the floor, 1 a stem, 2 a leaf
  moved: vec2;
}
interface Out {
  color: vec4;
  moved: vec2;
}

function r(i: u32, k: u32): f32 {
  return randomOf(i * 16 + k);
}
function corner(vi: u32): vec2 {
  return vec2(select(-1., 1., vi == 1 || vi == 2 || vi == 4), select(-1., 1., vi == 2 || vi == 4 || vi == 5));
}
function made(at: vec3, nrm: vec3, tint: vec4, moved: vec2): Var {
  return { pos: world.viewProj * vec4(at, 1.), at: at, nrm: nrm, tint: tint, moved: moved };
}

@vertex
export function vsFloor(vi: builtin<"vertex_index">): Var {
  const c = corner(vi) * 400.;
  return made(vec3(c.x, 0., c.y), vec3(0., 1., 0.), vec4(0.3, 0.23, 0.15, 0.), vec2(0.));
}
@vertex
export function vsStem(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Var {
  const it = things[ii];
  const c = corner(vi % 6);
  const turn = (f32(vi / 6) + 0.5 + 0.5 * c.x) * 6.2831853 / 10.;
  const n = vec3(cos(turn), 0., sin(turn));
  return made(it.at.xyz + n * it.long.w + vec3(0., 4. + 4. * c.y, 0.), n, vec4(vec3(0.24, 0.2, 0.16) * it.at.w, 1.), vec2(0.));
}
/** where the wind has a point of a plant at the time t */
function blown(k: vec4, t: f32): vec3 {
  return 0.05 * world.kind.z * vec3(sin(1.7 * t + 6.28 * k.x) + 0.4 * sin(5.1 * t + 9. * k.y), 0.3 * sin(3.1 * t + 7. * k.z), sin(1.3 * t + 5. * k.w));
}
@vertex
export function vsLeaf(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Var {
  const it = things[ii];
  const c = corner(vi);
  const own = it.at.xyz + it.long.xyz * (c.x + c.y) * 0.5 + it.side.xyz * (c.x - c.y) * 0.5;
  const at = own + blown(it.phase, world.eye.w);
  let moved = vec2(0.);
  if (length(at - world.eye.xyz) < world.kind.w) {
    const q = world.prevProj * vec4(at, 1.);
    const w = world.prevProj * vec4(own + blown(it.phase, world.up.w), 1.);
    moved = w.xy / max(w.w, 0.05) - q.xy / max(q.w, 0.05);
  }
  return made(at, normalize(cross(it.long.xyz, it.side.xyz)), vec4(vec3(0.1, 0.24, 0.05) * it.at.w, 2.), moved);
}

/** detail of the floor, each octave as far as the footprint of the pixel holds it */
function grain(p: vec2, foot: f32): f32 {
  let s = 0.;
  let size = 0.012;
  for (let i = 0; i < 6; i++) {
    s = s + (valueNoise(p / size + 17. * f32(i)) - 0.5) * (1. - smoothstep(0.35, 1., foot / size));
    size = size * 2.3;
  }
  return s;
}
/** the light that comes through the crowns: spots with soft edges, which go with the wind */
function sunAt(p: vec2, t: f32): f32 {
  const o = world.kind.x * 0.25 * vec2(sin(1.1 * t), sin(0.8 * t + 1.)) + world.kind.x * 0.06 * vec2(sin(3.9 * t + p.x), sin(4.7 * t + p.y));
  return smoothstep(0.5, 0.58, 0.6 * valueNoise((p + o) * 1.7) + 0.4 * valueNoise((p + o) * 5. + 9.));
}
@fragment
export function fsWorld(v: Var): Out {
  const d = length(v.at - world.eye.xyz);
  const dx = dpdx(v.at.xz) * world.fwd.w;
  const dy = dpdy(v.at.xz) * world.fwd.w;
  let c = v.tint.rgb;
  let sun = sunAt(v.at.xz + v.at.y * vec2(0.6, 0.5), world.eye.w);
  if (v.tint.w < 0.5) {
    c = c * clamp(1. + 1.1 * grain(v.at.xz, sqrt(max(dot(dx, dx), dot(dy, dy)))), 0.1, 2.5);
  } else if (v.tint.w < 1.5) {
    c = c * (0.7 + 0.6 * valueNoise(vec2(atan2(v.nrm.x, v.nrm.z) * 9., v.at.y * 4.)));
    sun = sun * max(dot(v.nrm, vec3(0.6, 0.6, 0.5)), 0.);
  }
  const lit = c * (vec3(0.3, 0.36, 0.45) + vec3(2.6, 2.4, 2.) * sun);
  return { color: vec4(mix(vec3(0.75, 0.85, 1.), lit, exp(-0.006 * d)), 1.), moved: v.moved };
}

// ---- the motes of units/air.ts, all of them in the sun
interface Mote {
  pos: builtin<"position">;
  at: vec2;
  light: f32;
}
@vertex
export function vsMote(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Mote {
  const t = world.eye.w;
  const rnd = vec3(r(ii, 1), r(ii, 2), r(ii, 3));
  const own = 0.12 * vec3(sin(t * (0.2 + 0.3 * rnd.y) + 6.28 * rnd.x), sin(t * (0.15 + 0.2 * rnd.z) + 6.28 * rnd.y), sin(t * (0.2 + 0.3 * rnd.x) + 6.28 * rnd.z));
  const rel = (fract((rnd * 14. + t * vec3(0.06, 0.015, 0.04) + own - world.eye.xyz) / 14.) - 0.5) * 14.;
  const z = dot(rel, world.fwd.xyz);
  const clip = world.viewProj * vec4(world.eye.xyz + rel, 1.);
  const c = corner(vi);
  const size = 0.0028 * (0.5 + r(ii, 4));
  const wide = max(size, 0.75 * world.right.w * z);
  const q = vec2i(clamp(clip.xy / max(clip.w, 0.01) * vec2(0.5, -0.5) + 0.5, vec2(0.), vec2(0.9999)) * vec2(textureDimensions(depths)));
  if (z < 0.4 || length(rel) > 7. || textureLoad(depths, q, 0).x < clip.z / clip.w) {
    return { pos: vec4(0., 0., 2., 1.), at: c, light: 0. };
  }
  const k = world.kind.y * (size / wide) * (size / wide) * smoothstep(0.4, 1.2, z) * (1. - dot(rel, rel) / 49.);
  return { pos: world.viewProj * vec4(world.eye.xyz + rel + (world.right.xyz * c.x + world.up.xyz * c.y) * wide, 1.), at: c, light: k };
}
@fragment
export function fsMote(m: Mote): vec4 {
  return vec4(vec3(1., 0.95, 0.85) * m.light * max(1. - dot(m.at, m.at), 0.), 1.);
}

// ---- the mean of the samples of a pixel, as shaders/post.shade.ts presses them
@vertex
export function vsAll(vi: builtin<"vertex_index">): vec4 {
  return vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.);
}
@fragment
export function fsPressed(p: builtin<"position">): vec4 {
  const c = textureLoad(seen, vec2i(p.xy), 0).rgb;
  const m = max(max(c.r, c.g), c.b);
  return vec4(c * (select(m, 1. - 0.16 / max(m - 0.2, 0.4), m > 0.6) / max(m, 0.000001)), 1.);
}
