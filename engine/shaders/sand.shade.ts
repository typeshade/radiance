"use typeshade";

// Bare ground (docs/sand.md): the surface of a scene with `terrain.sand`, in place of terrain.shade.ts. Nothing is stored for it.
//   bake, mip   once at the start: four small reliefs that repeat (crust, gravel, ripples, grain), with their mip levels. A texel holds the slope
//               (rg), the height (b) and a number of its own (a: how pale, which stone). The mip levels are plain means, so a part of the
//               relief that falls under a pixel goes over into the mean slope and the mean colour, and nothing flickers;
//   vs, fs      the drawn ground: where each relief lies (slope, hollows, noise), a short march through the relief near the eye, the light.
import { Frame, applyFog, hash21, lightOut, shadeLight, shadowTaps, terrainHeight, terrainNormal, vnoise } from "./lib-common.shade.ts";
import { fmix32, triGrid } from "./lib-detail.shade.ts";
import { giFacing, giRead, logCoded, nearRead, nearShare } from "./lib-gi.shade.ts";

class Sand {
  share: vec4;   // how strong: ripples, crust, gravel, grain
  wind: vec4;    // x, y: the way the wind goes (unit, x and z), z: how strong the relief is seen as depth (0: shading alone), w: metres of a ripple over 0.1
  look: vec4;    // x: patches of colour, y: damp, z: how far the march reaches (m), w: glints
  more: vec4;    // x: where the patches of the ripples lie (the noise's offset)
  stone: vec4;   // rgb: the colour of the gravel, over the sand's, w: ground texture's metres
}

declare const frame: uniform<Frame>;
declare const sand: uniform<Sand>;
declare const bakeW: texture_storage_2d_array<"rgba8unorm", "write">;
declare const bakeR: texture_2d_array<f32>;
declare const relief: texture_2d_array<f32>;
declare const colorTex: texture_2d_array<f32>;
declare const smp: sampler;                      // anisotropic, repeat
declare const smpTile: sampler;                  // trilinear, repeat
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giG: texture_3d<f32>;
declare const giB: texture_3d<f32>;
declare const nearTex: texture_2d<f32>;
declare const giSmp: sampler;
declare const coverTex: texture_2d<f32>;
declare const heightTex: texture_2d<f32>;

// ---- the reliefs. Metres across one repeat, metres from the lowest to the highest point, the largest slope a texel holds
const SIDE: f32 = 1024.;
function acrossOf(l: i32): f32 { return select(select(select(0.25, 4.8, l == 2), 1.1, l == 1), 3.1, l == 0); }
function tallOf(l: i32): f32 { return select(select(select(0.0007, 0.011, l == 2), 0.024, l == 1), 0.11, l == 0); }
function steepOf(l: i32): f32 { return select(select(select(1.5, 1., l == 2), 2.5, l == 1), 3., l == 0); }

// ---- making them
function rnd(c: vec2, n: f32, s: f32): vec2 {
  const w = c - floor(c / n) * n;   // (the cells repeat with the relief)
  const h = fmix32((u32(w.x) << 16) ^ u32(w.y) ^ (u32(s) * 0x9E3779B1));
  const k = fmix32(h ^ 0x68E31DA4);
  return vec2(f32(h & 0xFFFFFF), f32(k & 0xFFFFFF)) / 16777216.;
}
/** noise over n cells a repeat, -1..1. p: 0..1 */
function pn(p: vec2, n: f32, s: f32): f32 {
  const q = p * n;
  const i = floor(q);
  const f = q - i;
  const u = f * f * f * (f * (f * 6. - 15.) + 10.);
  const a = mix(rnd(i, n, s).x, rnd(i + vec2(1., 0.), n, s).x, u.x);
  const b = mix(rnd(i + vec2(0., 1.), n, s).x, rnd(i + vec2(1., 1.), n, s).x, u.x);
  return mix(a, b, u.y) * 2. - 1.;
}
function fbm(p: vec2, n0: f32, oct: i32, s: f32): f32 {
  let v = 0.;
  let a = 0.5;
  let n = n0;
  for (let k = 0; k < oct; k++) {
    v = v + a * pn(p, n, s + f32(k));
    a = a * 0.5;
    n = n * 2.;
  }
  return v;
}
/** the broken crust: rounded clods of four sizes that lie half in the ground, some thin flakes with broken edges, lumps and crumbs. x: height 0..1, y: how pale */
function crustOf(p0: vec2): vec2 {
  const p = p0 + 0.010 * vec2(fbm(p0, 14., 5, 71.), fbm(p0, 14., 5, 91.));
  const lump = fbm(p, 4., 7, 3.);
  const rough = fbm(p, 40., 5, 17.);
  let h = 0.30 + 0.36 * lump;
  let pale = 0.6 * lump;
  for (let o = 0; o < 4; o++) {
    const n = array<f32, 4>(7., 15., 31., 64.)[o];
    const tall = array<f32, 4>(0.40, 0.26, 0.15, 0.08)[o];
    const many = array<f32, 4>(0.45, 0.5, 0.5, 0.55)[o];
    const q = p * n;
    const c = floor(q);
    let best = 0.;
    let tone = 0.;
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const g = c + vec2(f32(i), f32(j));
        const r = rnd(g, n, 11. + f32(o));
        const e = rnd(g, n, 31. + f32(o));
        const t = rnd(g, n, 51. + f32(o)) - 0.5;
        // the clods come in groups: there are few where the ground lies low
        if (e.x < many + 0.5 * lump) {
          const v = q - g - 0.1 - 0.8 * r;
          const an = e.y * 6.2832;
          const w = vec2(v.x * cos(an) + v.y * sin(an), (v.y * cos(an) - v.x * sin(an)) * (1. + 0.8 * abs(t.x)));
          // the outline: a circle cut by five sides, frayed
          let side = 0.;
          for (let m = 0; m < 5; m++) {
            const am = f32(m) * 1.2566 + 0.9 * fract(e.y * 7.3 + f32(m) * 0.37);
            side = max(side, w.x * cos(am) + w.y * sin(am));
          }
          const d = mix(length(w), side * 1.12, 0.7) / (0.32 + 0.3 * r.y) + 0.45 * rough;
          // a flat top that leans, a side that falls off steeply
          const y = (1. - smoothstep(0.62, 1., d)) * (0.55 + 0.45 * e.y + 1.2 * dot(t, w));
          if (y > best) {
            best = y;
            tone = e.y;
          }
        }
      }
    }
    h = h + tall * best;
    pale = pale + tall * 1.5 * best * (tone - 0.35);
  }
  h = h + 0.12 * rough + 0.07 * abs(fbm(p, 90., 3, 27.));
  return vec2(clamp(h, 0., 1.), clamp(0.5 + pale + 0.35 * rough, 0., 1.));
}
/** gravel: stones with flat sides, four sizes. x: height 0..1, y: 0 between them, else which stone (0.25..1) */
function gravelOf(p: vec2): vec2 {
  let h = 0.09 + 0.05 * fbm(p, 20., 5, 5.);
  let id = 0.;
  for (let o = 0; o < 4; o++) {
    const n = array<f32, 4>(14., 27., 55., 110.)[o];
    const many = array<f32, 4>(0.3, 0.5, 0.62, 0.7)[o];
    const q = p * n;
    const c = floor(q);
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const g = c + vec2(f32(i), f32(j));
        const r = rnd(g, n, 101. + f32(o));
        const e = rnd(g, n, 131. + f32(o));
        const k = rnd(g, n, 151. + f32(o));
        if (e.x < many) {
          const v = q - g - 0.15 - 0.7 * r;
          const an = k.x * 6.2832;
          const w = vec2(v.x * cos(an) + v.y * sin(an), (v.y * cos(an) - v.x * sin(an)) * (1.2 + 0.7 * k.y));
          // the outline: a circle cut by five sides
          let side = 0.;
          for (let m = 0; m < 5; m++) {
            const am = f32(m) * 1.2566 + 0.9 * fract(k.y * 7.3 + f32(m) * 0.37);
            side = max(side, w.x * cos(am) + w.y * sin(am));
          }
          const rad = 0.24 + 0.24 * e.y;
          const d = mix(length(w), side * 1.12, 0.65) / rad;
          if (d < 1.) {
            // a top that leans, and steep sides
            const top = 0.75 + 0.35 * (w.x * (k.x - 0.5) + w.y * (k.y - 0.5)) / rad;
            const y = 0.05 + min(sqrt(1. - d * d) * 1.05, top) * rad * (1.1 / n) * 0.95 / 0.024;
            if (y > h) {
              h = y;
              id = 0.25 + 0.75 * fract(r.x * 17.3 + r.y * 5.1);
            }
          }
        }
      }
    }
  }
  return vec2(clamp(h, 0., 1.), id);
}
/** wind ripples: many short trains of waves that lie nearly alike are added up, and the crests follow the sum's phase. Where trains meet out of step
 *  a crest forks or ends, as the wind makes them. The wind goes along x: a long side toward it, a short one behind the crest */
function rippleOf(p: vec2): vec2 {
  const n = 15.;
  const q = p * n;
  const c = floor(q);
  let z = vec2(0.);
  let all = 0.;
  for (let j = -2; j <= 2; j++) {
    for (let i = -2; i <= 2; i++) {
      const g = c + vec2(f32(i), f32(j));
      for (let k = 0; k < 2; k++) {
        const r = rnd(g, n, 201. + f32(k));
        const e = rnd(g, n, 221. + f32(k));
        const v = q - g - r;
        const w = exp(-1.5 * dot(v, v));
        const an = (e.x - 0.5) * 1.05;
        const f = 3.2 * (0.86 + 0.28 * e.y);    // waves a cell: 48 a repeat
        const ph = 6.2832 * (f * (v.x * cos(an) + v.y * sin(an)) + fract(e.x * 9.7 + r.x * 3.1));
        z = z + w * vec2(cos(ph), sin(ph));
        all = all + w;
      }
    }
  }
  const t = atan2(z.y, z.x) / 6.2832 + 0.5;
  const up = 0.5 - 0.5 * cos(3.14159 * min(t / 0.66, 1.));
  const down = 0.5 + 0.5 * cos(3.14159 * clamp((t - 0.66) / 0.34, 0., 1.));
  const strong = clamp(2.6 * length(z) / max(all, 0.001), 0., 1.);
  const h = select(down, up, t < 0.66) ** 1.25;
  return vec2(clamp(0.1 + 0.8 * mix(0.4, h, strong) + 0.1 * fbm(p, 14., 3, 7.), 0., 1.), clamp(h * strong + 0.3 * fbm(p, 200., 2, 9.), 0., 1.));
}
function grainOf(p: vec2): vec2 {
  const a = pn(p, 250., 301.);
  const b = pn(p, 500., 311.);
  return vec2(clamp(0.5 + 0.32 * a + 0.25 * b, 0., 1.), rnd(floor(p * 300.), 300., 321.).x);
}
function reliefOf(p: vec2, l: i32): vec2 {
  if (l == 0) { return crustOf(p); }
  if (l == 1) { return gravelOf(p); }
  if (l == 2) { return rippleOf(p); }
  return grainOf(p);
}
@compute([8, 8, 1])
export function bake(gid: builtin<"global_invocation_id">): void {
  const l = i32(gid.z);
  const p = (vec2(gid.xy) + 0.5) / SIDE;
  const e = 0.5 / SIDE;
  const m = reliefOf(p, l);
  const k = tallOf(l) / (acrossOf(l) / SIDE) / steepOf(l);
  const sx = reliefOf(p + vec2(e, 0.), l).x - reliefOf(p - vec2(e, 0.), l).x;
  const sy = reliefOf(p + vec2(0., e), l).x - reliefOf(p - vec2(0., e), l).x;
  textureStore(bakeW, gid.xy, l, vec4(clamp(vec2(sx, sy) * k, vec2(-1.), vec2(1.)) * (127. / 255.) + 128. / 255., m));
}
@compute([8, 8, 1])
export function mip(gid: builtin<"global_invocation_id">): void {
  const p = vec2i(gid.xy) * 2;
  const l = i32(gid.z);
  const s = textureLoad(bakeR, p, l, 0) + textureLoad(bakeR, p + vec2i(1, 0), l, 0) + textureLoad(bakeR, p + vec2i(0, 1), l, 0) + textureLoad(bakeR, p + vec2i(1, 1), l, 0);
  textureStore(bakeW, gid.xy, l, s * 0.25);
}

// ---- the drawn ground
interface VOut {
  clip: builtin<"position">;
  world: vec3;
  nrm: vec3;
}
@vertex
export function vs(vi: builtin<"vertex_index">): VOut {
  const n = u32(frame.ground.y);
  const g = vec2(f32(vi % n), f32(vi / n)) / f32(n - 1);
  const xz = (g - 0.5) * frame.ground.x;
  const world = vec3(xz.x, terrainHeight(heightTex, xz, frame.ground.x), xz.y);
  return { clip: frame.viewProj * vec4(world, 1.), world: world, nrm: terrainNormal(heightTex, xz, frame.ground.x) };
}
/** the sun's shadow map, as terrain.shade.ts reads it */
function sunShadow(world: vec3, n: vec3): f32 {
  const far = distance(world, frame.eye.xyz) > frame.shadowInfo.x;
  const texel = select(frame.shadowInfo.y, frame.shadowInfo.z, far);
  const wp = vec4(world + n * (texel * 1.8), 1.);
  const c = select(frame.shadow0 * wp, frame.shadow1 * wp, far);
  const uv = c.xy * vec2(0.5, -0.5) + 0.5;
  const layer: i32 = select(0, 1, far);
  const ref = c.z - frame.fog.w;
  const t = shadowTaps(uv, frame.shadowInfo.w);
  let s = t.w.x * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.xy, layer, ref);
  s = s + t.w.y * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.zy, layer, ref);
  s = s + t.w.z * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.xw, layer, ref);
  s = s + t.w.w * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.zw, layer, ref);
  const inside = uv.x > 0. && uv.x < 1. && uv.y > 0. && uv.y < 1. && c.z < 1.;
  return mix(1., select(1., s, inside), frame.sun.w);
}

// Where a relief is read round a place. The crust and the gravel lie in patches on a grid of triangles, each patch read from another part of the
// relief, so no repeat shows. The patches meet in a narrow seam. The ripples keep their crests: one read, turned into the wind and bent by noise.
class Lie {
  w0: vec3;      // the weights of the crust's three patches
  a0: vec2;
  b0: vec2;
  c0: vec2;
  w1: vec3;      // the gravel's
  a1: vec2;
  b1: vec2;
  c1: vec2;
  bend: vec2;    // how far the ripples are bent (m)
  few: f32;      // the stones with a number above this one lie here
  share: vec4;   // how much of each relief lies here: crust, gravel, ripples, grain
}
function offOf(v: vec2, s: f32): vec2 {
  return vec2(hash21(v + s), hash21(v.yx + s + 17.));
}
function seam(w: vec3): vec3 {
  const a = w * w;
  const b = a * a * a;
  return b / (b.x + b.y + b.z);
}
function windOf(p: vec2): vec2 {
  return vec2(dot(p, sand.wind.xy), p.y * sand.wind.x - p.x * sand.wind.y);
}
/** whether the stone with the number a lies here, by how many do */
function hasStone(a: f32, few: f32): f32 {
  return smoothstep(few - 0.06, few + 0.06, a);
}
function stoneTall(t: vec4, few: f32): f32 {
  return max(t.b - 0.09, 0.) * hasStone(t.a, few);
}
/** the height of the ground's relief (m) at the place q near p, at the mip levels lod */
function heightAt(q: vec2, k: Lie, lod: vec3): f32 {
  let h = 0.;
  if (k.share.x > 0.01) {
    const u = q / acrossOf(0);
    let s = 0.;
    if (k.w0.x > 0.02) { s = s + k.w0.x * textureSampleLevel(relief, smpTile, u + k.a0, 0, lod.x).b; }
    if (k.w0.y > 0.02) { s = s + k.w0.y * textureSampleLevel(relief, smpTile, u + k.b0, 0, lod.x).b; }
    if (k.w0.z > 0.02) { s = s + k.w0.z * textureSampleLevel(relief, smpTile, u + k.c0, 0, lod.x).b; }
    h = h + k.share.x * tallOf(0) * s;
  }
  if (k.share.y > 0.01) {
    const u = q / acrossOf(1);
    let s = 0.;
    if (k.w1.x > 0.02) { s = s + k.w1.x * stoneTall(textureSampleLevel(relief, smpTile, u + k.a1, 1, lod.y), k.few); }
    if (k.w1.y > 0.02) { s = s + k.w1.y * stoneTall(textureSampleLevel(relief, smpTile, u + k.b1, 1, lod.y), k.few); }
    if (k.w1.z > 0.02) { s = s + k.w1.z * stoneTall(textureSampleLevel(relief, smpTile, u + k.c1, 1, lod.y), k.few); }
    h = h + tallOf(1) * s;
  }
  if (k.share.z > 0.01) {
    h = h + k.share.z * tallOf(2) * sand.wind.w * textureSampleLevel(relief, smpTile, (windOf(q) + k.bend) / (acrossOf(2) * sand.wind.w), 2, lod.z).b;
  }
  return h;
}
function two(p: vec2): f32 {
  return 0.65 * vnoise(p) + 0.35 * vnoise(p * 2.3 + 7.1);
}
function wide(q: vec2, off: vec2, l: i32, dx: vec2, dy: vec2): vec4 {
  return textureSampleGrad(relief, smp, q / acrossOf(l) + off, l, dx / acrossOf(l), dy / acrossOf(l));
}
/** the slope that a texel holds */
function slopeOf(t: vec4, l: i32): vec2 {
  return (t.xy * 255. - 128.) / 127. * steepOf(l);
}

function groundAt(f: VOut): vec4 {
  const p = f.world.xz;
  const dx = dpdx(p) * frame.jit.w;
  const dy = dpdy(p) * frame.jit.w;
  const away = distance(f.world, frame.eye.xyz);
  const V = (frame.eye.xyz - f.world) / away;
  const L = frame.sun.xyz;
  const ng = normalize(f.nrm);
  const flat = smoothstep(0.9, 0.985, ng.y);

  // ---- where what lies
  // the hollow of the ground over a metre: the sand gathers there, out of the wind
  const hollow = terrainHeight(heightTex, p + sand.wind.xy * 1.2, frame.ground.x) + terrainHeight(heightTex, p - sand.wind.xy * 1.2, frame.ground.x) - 2. * f.world.y;
  const n1 = two(p * 0.31 + 3.7);
  const n2 = two(p * 0.83 + 19.1);
  const n3 = two(p * 2.9 + 41.7);
  const rip = sand.share.x * flat * smoothstep(0.66, 0.74, two(p * 0.43 + sand.more.x) + 0.2 * (n3 - 0.5) + clamp(hollow, -0.1, 0.1));
  const grav = sand.share.z * (0.3 + 0.7 * smoothstep(0.4, 0.8, n2 + 0.35 * (n3 - 0.5) + 0.25 * (1. - flat))) * (1. - 0.85 * rip);
  const crust = sand.share.y * (1. - 0.96 * rip) * (0.35 + 0.65 * smoothstep(0.25, 0.6, n3 * 0.5 + (1. - n1) * 0.5));
  let k: Lie = { w0: vec3(0.), a0: vec2(0.), b0: vec2(0.), c0: vec2(0.), w1: vec3(0.), a1: vec2(0.), b1: vec2(0.), c1: vec2(0.), bend: vec2(0.), few: 1.05 - 0.85 * min(grav, 1.), share: vec4(crust, grav, rip, sand.share.w) };
  const g0 = triGrid(p, 1.6);
  k.w0 = seam(g0.w);
  k.a0 = offOf(g0.v0, 0.);
  k.b0 = offOf(g0.v1, 0.);
  k.c0 = offOf(g0.v2, 0.);
  const g1 = triGrid(p, 0.7);
  k.w1 = seam(g1.w);
  k.a1 = offOf(g1.v0, 31.);
  k.b1 = offOf(g1.v1, 31.);
  k.c1 = offOf(g1.v2, 31.);
  k.bend = (vec2(vnoise(p * 0.9 + 5.3), vnoise(p * 0.7 + 23.9)) - 0.5) * 0.34;

  // ---- into the depth: the way of the eye goes on through the relief until it is under it
  const foot = max(min(length(dx), length(dy)), 0.0001);
  const lod = log2(vec3(foot) * SIDE / vec3(acrossOf(0), acrossOf(1), acrossOf(2) * sand.wind.w));
  const tall = crust * tallOf(0) + 0.8 * tallOf(1) + rip * tallOf(2) * sand.wind.w;
  const vt = max(dot(V, ng), 0.1);
  const way = (V.xz - ng.xz * dot(V, ng)) / vt;     // metres along the ground for a metre of depth
  const deep = sand.wind.z * (1. - smoothstep(0.6, 1., away / sand.look.z));
  let q = p;
  let h = 0.5 * tall;
  if (deep > 0.01 && tall > 0.0005) {
    const STEPS = 10;
    let y = 0.5 * tall;
    let last = y - 0.5 * tall;
    let hit = 1.;
    const dy0 = tall / f32(STEPS);
    let gapWas = tall;
    for (let i = 0; i <= STEPS; i++) {
      y = tall - dy0 * f32(i);
      const at = p + way * ((y - 0.5 * tall) * deep);
      const gap = y - heightAt(at, k, lod);
      if (gap <= 0.) {
        hit = f32(i) - gap / min(gap - gapWas, -0.000001);
        break;
      }
      gapWas = gap;
      hit = f32(i);
    }
    last = tall - dy0 * clamp(hit, 0., f32(STEPS));
    q = p + way * ((last - 0.5 * tall) * deep);
  }

  // ---- what lies there
  let slope = vec2(0.);
  let pale = 0.5;
  let stone = 0.;
  let id = 0.;
  // the larger lumps: the crust again, four times as large, as slopes and colour alone
  const swell = textureSampleGrad(relief, smp, p.yx * (0.23 / acrossOf(0)) + 0.31, 0, dx.yx * (0.23 / acrossOf(0)), dy.yx * (0.23 / acrossOf(0)));
  slope = slope + slopeOf(swell, 0).yx * (0.6 * sand.share.y * (1. - 0.75 * rip));
  if (crust > 0.01) {
    const t = wide(q, k.a0, 0, dx, dy) * k.w0.x + wide(q, k.b0, 0, dx, dy) * k.w0.y + wide(q, k.c0, 0, dx, dy) * k.w0.z;
    slope = slope + slopeOf(t, 0) * crust;
    pale = mix(0.5, t.a, crust);
  }
  if (grav > 0.01) {
    const t = wide(q, k.a1, 1, dx, dy) * k.w1.x + wide(q, k.b1, 1, dx, dy) * k.w1.y + wide(q, k.c1, 1, dx, dy) * k.w1.z;
    stone = hasStone(t.a, k.few);
    slope = slope * (1. - 0.7 * stone) + slopeOf(t, 1) * max(stone, 0.4 * grav);
    id = clamp((t.a - k.few) / max(1. - k.few, 0.05), 0., 1.);
  }
  if (rip > 0.01) {
    const m = 1. / (acrossOf(2) * sand.wind.w);
    const t = textureSampleGrad(relief, smp, (windOf(q) + k.bend) * m, 2, windOf(dx) * m, windOf(dy) * m);
    const s = slopeOf(t, 2) * rip;
    slope = slope + sand.wind.xy * s.x + vec2(-sand.wind.y, sand.wind.x) * s.y;
    pale = pale + 0.35 * (t.a - 0.4) * rip;
  }
  let speck = 0.5;
  if (away < 6. && sand.share.w > 0.) {
    const t = wide(q, vec2(0.), 3, dx, dy);
    slope = slope + slopeOf(t, 3) * (0.5 * sand.share.w * (1. - stone));
    speck = t.a;
  }
  h = heightAt(q, k, lod);
  // how closed in: the height against the mean of the ground round it (a coarser level of the relief), two sizes
  const low = heightAt(q, k, max(lod, vec3(0.)) + 3.);
  const lower = heightAt(q, k, max(lod, vec3(0.)) + 5.);
  const open = clamp(1. + 30. * min(h - low, 0.) + 18. * min(h - lower, 0.), 0.2, 1.);

  // ---- the colour
  const wideCol = textureSampleGrad(colorTex, smp, p / sand.stone.w, 0, dx / sand.stone.w, dy / sand.stone.w).rgb ** vec3(2.2);
  const n4 = two(p * 0.47 + 61.3);
  const damp = sand.look.y * smoothstep(0.5, 0.72, n4 + 0.2 * (n3 - 0.5) + clamp(hollow, 0., 0.15)) * (1. - 0.5 * stone);
  const patch = 1. + sand.look.x * (0.9 * (n1 - 0.5) + 0.7 * (n2 - 0.5) + 0.5 * (n3 - 0.5));
  let albedo = wideCol * 0.64 * patch * (0.45 + 1.1 * pale) * (1. + 0.7 * sand.look.x * (swell.a - 0.5)) * (0.93 + 0.14 * speck);
  albedo = albedo * mix(vec3(1.), vec3(1.06, 1., 0.9), clamp(2. * (n2 - 0.5) + 0.5, 0., 1.) * sand.look.x);
  albedo = mix(albedo, wideCol * 0.64 * sand.stone.rgb * (0.55 + 0.9 * id), stone);
  albedo = albedo * mix(vec3(1.), vec3(0.56, 0.53, 0.5), damp);

  // ---- the light
  const n = normalize(vec3(ng.x / ng.y - slope.x, 1., ng.z / ng.y - slope.y));
  const cover = textureSampleLevel(coverTex, smpTile, p / frame.ground.x + 0.5, 0.).r;
  const rfar = frame.shadowInfo.z * frame.shadowInfo.w * 0.5;
  let lit = sunShadow(f.world, ng) * (1. - 0.85 * cover * smoothstep(0.75 * rfar, 0.98 * rfar, away));
  // the ground itself turned away from the sun: no crest on it is lit from behind. Then the relief's own shadow, three places toward the sun
  const up = max(dot(L, ng), 0.);
  lit = lit * smoothstep(0., 0.12, up);
  if (lit > 0.01 && deep > 0.01) {
    const toward = (L.xz - ng.xz * dot(L, ng)) / max(up, 0.1);
    let over = 0.;
    for (let i = 1; i <= 3; i++) {
      const y = 0.0035 * f32(i * i) + 0.5 * foot * f32(i);   // (no step under a pixel, or single pixels turn black)
      over = max(over, (heightAt(q + toward * y, k, lod) - h - y) / (0.002 + 0.25 * y + 0.4 * foot));
    }
    lit = lit * (1. - deep * clamp(over, 0., 1.));
  }
  const ndl = max(dot(n, L), 0.);
  const rough = mix(0.95, 0.55, damp);
  const hv = normalize(L + V);
  const a2 = rough * rough * rough * rough;
  const ndh = max(dot(n, hv), 0.);
  const dd = ndh * ndh * (a2 - 1.) + 1.;
  const spec = 0.04 * a2 / (3.14159 * dd * dd) * ndl;
  // light that comes back out of the hollows of a pale ground
  const shut = vec3(open) / (1. - min(albedo, vec3(0.9)) * (1. - open));
  let amb = shadeLight(n, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, 1.) * shut;
  if (frame.gi.x > 0.5) {
    const g = giRead(f.world, ng, frame.gi, frame.giMid0.xyz, frame.giMid1.xyz, giA, giR, giG, giB, giSmp);
    amb = mix(amb, giFacing(g, n) * nearShare(nearRead(f.world, frame.nearProj, frame.near, nearTex), g.thin, albedo) * shut, g.w);
  }
  let rgb = albedo * (frame.sunCol.rgb * (ndl * lit) + amb) + frame.sunCol.rgb * (spec * lit);
  // a grain that throws the sun back: each turns its own way, so few of them shine at a time
  if (sand.look.w > 0. && lit > 0.01 && foot < 0.003) {
    const c = floor(q / 0.003);
    const a = hash21(c) * 6.2832;
    const e = hash21(c + 57.) * 0.5;
    const s = smoothstep(0.996, 0.999, dot(normalize(vec3(cos(a) * e, 1., sin(a) * e)), hv)) * (1. - smoothstep(0.0012, 0.003, foot));
    rgb = rgb + frame.sunCol.rgb * (lit * s * sand.look.w * 1.5 * step(0.5, hash21(c + 91.)));
  }
  rgb = applyFog(rgb, f.world, frame.eye.xyz, L, frame.fog, frame.expo.z * (0.5 + 0.5 * cover));
  // the debug views that the measurements use (terrain.shade.ts has the full list)
  let outc = lightOut(select(rgb, albedo, frame.opts.y > 31.5), frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 2.5 && frame.opts.y < 3.5) { outc = vec3(lit * open); }
  if (frame.opts.y > 3.5 && frame.opts.y < 4.5) { outc = vec3(crust, grav, rip); }
  if (frame.opts.y > 8.5 && frame.opts.y < 9.5) { outc = albedo ** vec3(1. / 2.2); }
  if (frame.opts.y > 27.5 && frame.opts.y < 31.5) { outc = select(vec3(0.), logCoded(select(rgb, amb, frame.opts.y < 30.5)), frame.opts.y > 29.5); }
  return vec4(outc, 1.);
}
@fragment
export function fs(f: VOut): vec4 {
  return groundAt(f);
}
// for a picture that the temporal filter gathers: the ground does not move in the wind
interface Lit {
  color: vec4;
  moved: vec2;
}
@fragment
export function fsMoved(f: VOut): Lit {
  return { color: groundAt(f), moved: vec2(0.) };
}
