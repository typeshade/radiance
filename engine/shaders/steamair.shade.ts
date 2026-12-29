"use typeshade";

// The air over a hot spring: a step of its motion on a grid that stands still in the world. A texel of `air` has the velocity through the low faces of its cell (x, y, z; m/s),
// one of `wet` has the heat and the water of its middle above those of the still air at its height (K, g/m3), and the droplets that the two give.
//   carry     each place takes what the air brings to it, by a look back along its way;
//   settle    the smear of that is estimated by a way there and back, and taken out (MacCormack; Selle and others 2008). Then what the water, the lift, the wind and a body do;
//   split     how much more air leaves each cell than comes in;
//   red, black  the pressure that evens this out, in place, from that of the last step;
//   project   the velocity after that pressure;
//   shade     for each 2 x 2 x 2 cells: the droplets toward the sun and upward, and whether any are near.
// The outer layer of cells at the sides and the top is the air outside: it has the wind's velocity and that of the cold
// air on the ground, no steam and no pressure. So the sides and the top are open: the pressure moves the faces between it and the cells inside, and air comes and goes there.
import { Steam, droplets, extinction, lift, stillAir, toBody, toShore, withinBox } from "./lib-steam.shade.ts";
import { randomVec3 } from "./math/random.shade.ts";
import { eased5 } from "./math/noise.shade.ts";

declare const st: uniform<Steam>;
declare const lin: sampler;                                      // trilinear, clamped
declare const around: sampler;                                   // trilinear, repeating
declare const airR: texture_3d<f32>;
declare const wetR: texture_3d<f32>;
declare const airOne: texture_3d<f32>;                           // after carry
declare const wetOne: texture_3d<f32>;
declare const airW: texture_storage_3d<"rgba16float", "write">;
declare const wetW: texture_storage_3d<"rgba16float", "write">;
declare const noiseW: texture_storage_3d<"rgba8unorm", "write">;
declare const noiseR: texture_3d<f32>;
declare const shadeW: texture_storage_3d<"rgba16float", "write">;
declare const gap: storage<array<f32>, "read_write">;            // by cell: what leaves less what comes (m/s)
declare const press: storage<array<f32>, "read_write">;          // by cell: the pressure times dt / (density x side), so its steps are velocities (m/s)

const X = vec3(0.5, 0., 0.);
const Y = vec3(0., 0.5, 0.);
const Z = vec3(0., 0., 0.5);

function one(c: vec3i): vec4 {
  return textureLoad(airR, clamp(c, vec3i(0, 0, 0), vec3i(st.cells.xyz) - 1), 0);
}
/** the velocity at p (cells). Each part of it lies on its own faces */
function flowAt(p: vec3): vec3 {
  const n = 1. / st.cells.xyz;
  return vec3(textureSampleLevel(airR, lin, (p + X) * n, 0.).x, textureSampleLevel(airR, lin, (p + Y) * n, 0.).y, textureSampleLevel(airR, lin, (p + Z) * n, 0.).z);
}
/** the way of the air at p in a step (cells) */
function wayAt(p: vec3): vec3 {
  const k = st.cells.w / st.box.w;
  return flowAt(p - 0.5 * k * flowAt(p)) * k;
}

@compute([4, 4, 4])
export function carry(gid: builtin<"global_invocation_id">): void {
  const p = vec3(gid) + 0.5;
  const n = 1. / st.cells.xyz;
  textureStore(wetW, gid, textureSampleLevel(wetR, lin, (p - wayAt(p)) * n, 0.));
  const fx = p - X;
  const fy = p - Y;
  const fz = p - Z;
  textureStore(airW, gid, vec4(
    textureSampleLevel(airR, lin, (fx - wayAt(fx) + X) * n, 0.).x,
    textureSampleLevel(airR, lin, (fy - wayAt(fy) + Y) * n, 0.).y,
    textureSampleLevel(airR, lin, (fz - wayAt(fz) + Z) * n, 0.).z, 0.));
}

/** q less the share `k` of half of what a way there and back changed, within what the eight texels round the place `at` (texels) have. was: the value before, back: after both ways */
function sharpened(t: texture_3d<f32>, q: vec4, was: vec4, back: vec4, at: vec3, k: f32): vec4 {
  const lo = vec3i(floor(at - 0.5));
  const top = vec3i(st.cells.xyz) - 1;
  let least = vec4(1e9);
  let most = vec4(-1e9);
  for (let i = 0; i < 8; i++) {
    const v = textureLoad(t, clamp(lo + vec3i(i & 1, (i >> 1) & 1, i >> 2), vec3i(0, 0, 0), top), 0);
    least = min(least, v);
    most = max(most, v);
  }
  return clamp(q + 0.5 * k * (was - back), least, most);
}
/** a part of the velocity on its face, sharpened as heat and water are */
function sharpFace(c: vec3i, p: vec3, half: vec3): vec4 {
  const n = 1. / st.cells.xyz;
  const way = wayAt(p);
  return sharpened(airR, textureLoad(airOne, c, 0), textureLoad(airR, c, 0), textureSampleLevel(airOne, lin, (p + way + half) * n, 0.), p - way + half, st.tune.y);
}
/** How strongly the water gives off heat and vapour at (x, z): 1 is about the mean. All of the water gives some. Patches of 1 to 2 m, where the water turns over or the draught
 *  touches it, drift and are others after a few seconds */
function spring(p: vec2): f32 {
  const t = st.wind.w;
  const q = p - 0.35 * t * st.wind.xz;
  const a = textureSampleLevel(noiseR, around, vec3(0.8 * q.x - 0.6 * q.y, t * 0.35, 0.6 * q.x + 0.8 * q.y) / 6.5, 0.).x;
  return (1. - smoothstep(-0.5, 0.1, toShore(p, st))) * (0.3 + 2.8 * smoothstep(0.48, 0.72, a));
}

/** The steam that blows out of the rock at (x, z). x: how fast (m/s), y: the share of the cell that it fills. It is ground full of cracks: a few
 *  mouths of about half a metre blow in it, and others open as these close, so no straight jet stands over it */
function ventAt(p: vec2): vec2 {
  let fast = 0.;
  let share = 0.;
  for (let i = 0; i < 3; i++) {
    const v = st.vents[i];
    if (v.z > 0.) {
      const k = 1. - smoothstep(-0.5 * st.box.w, 0.5 * st.box.w, length(p - v.xy) - v.z);
      const a = textureSampleLevel(noiseR, around, vec3(p.x / 2.6, st.wind.w * 0.37 + f32(i) * 0.31, p.y / 2.6), 0.).x;
      fast = fast + k * v.w * 2.6 * smoothstep(0.48, 0.68, a);
      share = max(share, k * smoothstep(0.44, 0.56, a));
    }
  }
  return vec2(fast, share);
}

/** The cold air on the ground outside the box: it runs away from the place below the hole, in a layer, and swells and ebbs. xyz: its speed (m/s), w: its share of `cold` */
function coldAir(p: vec3): vec4 {
  const d = p.xz - st.hole.xz;
  const r = max(length(d), 1.);
  const way = d / r;
  const swell = 1. + 2.2 * (textureSampleLevel(noiseR, around, vec3(way.x * 0.4 - st.wind.w * 0.03, 0.7, way.y * 0.4 + st.wind.w * 0.05), 0.).y - 0.5);
  const h = p.y / (st.cold.w * r);
  const share = clamp(swell, 0., 2.) * exp(-h * h) / r;
  return vec4(vec3(way.x, 0., way.y) * (st.cold.z * share), share);
}

@compute([4, 4, 4])
export function settle(gid: builtin<"global_invocation_id">): void {
  const c = vec3i(gid);
  const last = vec3i(st.cells.xyz) - 1;
  const p = vec3(gid) + 0.5;
  const at = st.box.xyz + p * st.box.w;
  const n = 1. / st.cells.xyz;
  const dt = st.cells.w;
  const way = wayAt(p);
  let wet = sharpened(wetR, textureLoad(wetOne, c, 0), textureLoad(wetR, c, 0), textureSampleLevel(wetOne, lin, (p + way) * n, 0.), p - way, 1.);
  let v = textureLoad(airOne, c, 0).xyz;
  if (st.tune.y > 0.) {
    v = vec3(sharpFace(c, p - X, X).x, sharpFace(c, p - Y, Y).y, sharpFace(c, p - Z, Z).z);
  }
  // (what rises comes to warmer still air, so it is less warm beside it)
  wet.x = wet.x - st.pool.z * way.y * st.box.w;
  // (a dense billow keeps its droplets longer than a thin one, so the steam ends unevenly and not at a level)
  const taken = exp(-dt * st.above.x * smoothstep(0.33, 0.95, p.y * n.y));
  wet = vec4(wet.xy * taken, wet.zw);
  const outside = c.x == 0 || c.z == 0 || c.x == last.x || c.z == last.z || c.y == last.y;
  if (c.y == 0) {
    const share = 1. - exp(-st.pool.w * spring(at.xz) * dt / st.box.w);
    wet = wet + vec4(st.air.z - st.air.x - wet.x, st.air.w - st.air.y - wet.y, 0., 0.) * share;
  }
  const vent = ventAt(at.xz);
  if (c.y == 0 && vent.y > 0.) {
    // (what blows in takes the place of what was in the cell)
    wet = mix(wet, vec4(st.vent.xy, 0., 0.), vent.y * (1. - exp(-vent.x * dt / st.box.w)));
  }
  const draught = coldAir(at);
  if (outside) {
    wet = vec4(st.cold.xy * draught.w, 0., 0.);
  }
  const l = droplets(stillAir(at.y, st) + wet.x, st.air.y + wet.y);
  textureStore(wetW, gid, vec4(wet.xy, l, 0.));

  // (the face lies between this cell and the one below)
  const under = textureSampleLevel(wetOne, lin, (p - Y) * n, 0.);
  const up = lift(under.x, under.y, under.z, st.air.x);
  v.y = v.y + dt * up;
  // What rises fast breaks up into whirls that are smaller than a few cells, which the grid loses. They are as strong as the lift that makes them, and they rise with the steam
  const churn = textureSampleLevel(noiseR, around, (at - vec3(0., 1.1 * st.wind.w, 0.)) / 3.7 + 0.29 * st.wind.w * vec3(0.3, 0.1, -0.2), 0.).zxy - 0.5;
  v = v + dt * st.vent.w * abs(up) * churn;
  // the wind drives all of the air alike, and its eddies are larger than the steam's own
  const eddy = textureSampleLevel(noiseR, around, at / 11. + vec3(0.013, 0.021, 0.017) * st.wind.w, 0.).xyz - 0.5;
  // Close to the water the air is stirred in small: by the edges of the pool and the stones, and by the water's own heat below the size of a cell. It breaks the plumes up
  const small = textureSampleLevel(noiseR, around, at.zxy / 4.3 + vec3(-0.05, 0.09, 0.04) * st.wind.w, 0.).yzx - 0.5;
  v = v + dt * (st.push.xyz + st.push.w * (eddy + 1.8 * exp(-at.y / 1.8) * small));
  if (c.y == 0) {
    v = vec3(v.x * exp(-1.5 * dt), vent.x, v.z * exp(-1.5 * dt));
  }
  if (st.bodyA.w > 0.) {
    v = mix(st.bodyV.xyz, v, smoothstep(-0.5 * st.box.w, 0.7 * st.box.w, toBody(at, st)));
  }
  const w = st.wind.xyz + draught.xyz;
  const sideX = c.z == 0 || c.z == last.z || c.y == last.y;
  const sideZ = c.x == 0 || c.x == last.x || c.y == last.y;
  if (c.x == 0 || sideX) {
    v.x = w.x;
  }
  if (c.z == 0 || sideZ) {
    v.z = w.z;
  }
  if (c.x == 0 || c.x == last.x || c.z == 0 || c.z == last.z) {
    v.y = 0.;
  }
  textureStore(airW, gid, vec4(v, 0.));
}

function cellAt(c: vec3i): i32 {
  const n = vec3i(st.cells.xyz);
  return c.x + n.x * (c.y + n.y * c.z);
}
function inside(c: vec3i): bool {
  const n = vec3i(st.cells.xyz);
  return c.x > 0 && c.z > 0 && c.x < n.x - 1 && c.z < n.z - 1 && c.y < n.y - 1;
}
@compute([4, 4, 4])
export function split(gid: builtin<"global_invocation_id">): void {
  const c = vec3i(gid);
  let d = 0.;
  if (inside(c)) {
    const v = one(c);
    d = one(c + vec3i(1, 0, 0)).x - v.x + one(c + vec3i(0, 1, 0)).y - v.y + one(c + vec3i(0, 0, 1)).z - v.z;
  }
  gap[cellAt(c)] = d;
}
/** every second cell takes the pressure that evens out its own gap: its neighbours are the other half, and stay as they are */
function even(gid: vec3u, colour: u32): void {
  const c = vec3i(vec3u(gid.x * 2 + ((gid.y + gid.z + colour) & 1), gid.y, gid.z));
  if (!inside(c)) {
    return;
  }
  const n = vec3i(st.cells.xyz);
  const i = cellAt(c);
  let sum = press[i - 1] + press[i + 1] + press[i + n.x] + press[i - n.x * n.y] + press[i + n.x * n.y];
  let sides = 5.;
  if (c.y > 0) {
    sum = sum + press[i - n.x];
    sides = 6.;
  }
  press[i] = mix(press[i], (sum - gap[i]) / sides, st.tune.x);
}
@compute([4, 4, 4])
export function red(gid: builtin<"global_invocation_id">): void {
  even(gid, 0);
}
@compute([4, 4, 4])
export function black(gid: builtin<"global_invocation_id">): void {
  even(gid, 1);
}
@compute([4, 4, 4])
export function project(gid: builtin<"global_invocation_id">): void {
  const c = vec3i(gid);
  const n = vec3i(st.cells.xyz);
  let v = textureLoad(airR, c, 0).xyz;
  const i = cellAt(c);
  const here = press[i];
  // (a face counts when the cell on one side of it at least is inside)
  if (c.x > 0 && (inside(c) || inside(c - vec3i(1, 0, 0)))) {
    v.x = v.x - here + press[i - 1];
  }
  if (c.y > 0 && (inside(c) || inside(c - vec3i(0, 1, 0)))) {
    v.y = v.y - here + press[i - n.x];
  }
  if (c.z > 0 && (inside(c) || inside(c - vec3i(0, 0, 1)))) {
    v.z = v.z - here + press[i - n.x * n.y];
  }
  textureStore(airW, gid, vec4(v, 0.));
}

/** the droplets at p (m) as the light meets them */
function dropsAt(p: vec3): f32 {
  return textureSampleLevel(wetR, lin, (p - st.box.xyz) / (st.box.w * st.cells.xyz), 0.).z;
}
@compute([4, 4, 4])
export function shade(gid: builtin<"global_invocation_id">): void {
  const h = st.box.w * 2.;
  const p = st.box.xyz + (vec3(gid) + 0.5) * h;
  let toSun = 0.;
  let long = 0.5 * h;
  let at = 0.25 * h;
  for (let i = 0; i < 12; i++) {
    const q = p + st.sun.xyz * (at + 0.5 * long);
    toSun = toSun + dropsAt(q) * withinBox(q, st) * long;
    at = at + long;
    long = long * 1.18;
  }
  let toSky = 0.;
  const up = normalize(st.hole.xyz - p);
  for (let i = 0; i < 5; i++) {
    const q = p + up * (0.4 + f32(i) * 0.8);
    toSky = toSky + dropsAt(q) * withinBox(q, st) * 0.8;
  }
  let most = 0.;
  for (let i: u32 = 0; i < 8; i++) {
    const v = textureLoad(wetR, vec3i(gid * 2 + vec3u(i & 1, (i >> 1) & 1, i >> 2)), 0);
    // (an uneven cell may have droplets where its mean has none: what the drawing adds at most)
    most = max(most, max(v.z, droplets(stillAir(p.y, st) + v.x * (1. + st.drop.y), st.air.y + v.y * (1. + st.drop.y))));
  }
  textureStore(shadeW, gid, vec4(extinction(toSun, st.drop.x), extinction(toSky, st.drop.x), most, 0.));
}

// ---- the noise, once: it repeats after SIDE texels
const SIDE: u32 = 64;
function corner(c: vec3u, cells: u32, seed: u32, f: vec3): f32 {
  return dot(randomVec3((c % vec3u(cells, cells, cells)) + vec3u(seed * 131, seed * 57, seed * 211)), f);
}
/** a noise of slopes (Perlin 2002) with `cells` cells across the texture, about -0.7 to 0.7 */
function slopes(p: vec3, cells: u32, seed: u32): f32 {
  const q = fract(p) * f32(cells);
  const i = vec3u(floor(q));
  const f = fract(q);
  const u = eased5(f);
  const a = mix(mix(corner(i, cells, seed, f), corner(i + vec3u(1, 0, 0), cells, seed, f - vec3(1., 0., 0.)), u.x), mix(corner(i + vec3u(0, 1, 0), cells, seed, f - vec3(0., 1., 0.)), corner(i + vec3u(1, 1, 0), cells, seed, f - vec3(1., 1., 0.)), u.x), u.y);
  const b = mix(mix(corner(i + vec3u(0, 0, 1), cells, seed, f - vec3(0., 0., 1.)), corner(i + vec3u(1, 0, 1), cells, seed, f - vec3(1., 0., 1.)), u.x), mix(corner(i + vec3u(0, 1, 1), cells, seed, f - vec3(0., 1., 1.)), corner(i + vec3u(1, 1, 1), cells, seed, f - vec3(1., 1., 1.)), u.x), u.y);
  return mix(a, b, u.z);
}
/** x, y, z: three noises of four cells and their halves. w: threads, a noise that others have pulled out of shape */
@compute([4, 4, 4])
export function noise(gid: builtin<"global_invocation_id">): void {
  const p = (vec3(gid) + 0.5) / f32(SIDE);
  let v = vec3(0.);
  for (let k: u32 = 0; k < 3; k++) {
    v[k] = slopes(p, 4, k + 1) + 0.5 * slopes(p, 8, k + 4) + 0.25 * slopes(p, 16, k + 7);
  }
  const bent = p + 0.11 * v;
  const line = 1. - abs(slopes(bent, 5, 11)) * 2.6;
  const fine = 1. - abs(slopes(bent + 0.03 * v.yzx, 11, 12)) * 2.6;
  textureStore(noiseW, gid, vec4(0.5 + 0.75 * v, 0.62 * line + 0.38 * fine));
}
