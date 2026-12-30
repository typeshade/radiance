"use typeshade";

// Shared by the engine's shaders: the frame uniform, the terrain height, wind, light and fog.
// The file name starts with lib-, so the build does not compile it as a program of its own.
import { interleaved3 } from "./math/noise.shade.ts";
import { Quat } from "./math/quat.shade.ts";
import { catmullRom, catmullRomSlope } from "./math/spline.shade.ts";

export class Frame {
  viewProj: mat4;
  shadow0: mat4;      // world -> clip of the near shadow cascade
  shadow1: mat4;      // far cascade
  eye: vec4;          // xyz camera position, w time in seconds
  sun: vec4;          // xyz direction to the sun, w shadow strength
  sunCol: vec4;       // rgb sun colour times intensity, w ambient intensity
  fog: vec4;          // x density, y height falloff, z start height, w depth bias of the shadow test
  opts: vec4;         // x analytic detail on, y debug view, z wind strength, w LOD scale of the picture (the culling kernel's)
  shadowInfo: vec4;   // x split distance, y texel size cascade 0, z texel size cascade 1, w shadow map size
  camRight: vec4;     // xyz: camera right times tan(half fov) times aspect, w: 0 for the camera; a shadow map (the viewer is the sun): depth per metre along the light
  camUp: vec4;        // xyz: camera up times tan(half fov), w: metres a texel of this shadow map spans; for the camera less than 0: minus the metres a pixel spans at 1 m
  camFwd: vec4;       // xyz: view direction, w: the least distance the LOD is chosen for (a shadow map shows no more than its texels)
  ground: vec4;       // x: metres across the terrain, y: vertices along one side of its grid, z: 1 when the tier draws with one sample (mesh.shade.ts dropOneSample), else 0, w: how deep a far picture's model stands in the ground (m; no far pictures: 0)
  expo: vec4;         // x: exposure of the picture: the eye's adaptation to the shade under the crowns (1 in the open),
                      // y: how strong the sunlight is that the crowns let through (shadeLight), z: how far the eye has adapted to the
                      // shade under the crowns (0 the open .. 1 closed crowns, times the adapt option; applyFog),
                      // w: the toe of the tone curve (tonemap)
  shade: vec4;        // xyz: where the sunlight comes from that the surroundings throw back (unit), w: how strong it is (shadeLight)
  // the temporal filter (post.shade.ts); 0 in a shadow map, and all but texLod in a picture without the filter
  jit: vec4;          // xy: how far this frame's picture is shifted (clip space), z: how far every random number of the coverage is turned in
                      // this frame (rndNow), w: factor on the footprint of a texture read (1: as it is; under 1: sharper, for a picture that is enlarged)
  was: vec4;          // x: the wind's time of the frame before, y: 1 when the draws give their motion (windMotion), z: 1 when the near shadow is as soft as the sun makes it (lib-sun.shade.ts), 0: a narrow filter, w: the layer of the shadow maps that shadow0 is the matrix of
  prevProj: mat4;     // world -> clip of the frame before, without its shift
  // the indirect light that follows the sun (docs/gi.md); where its volumes lie is lib-gi.shade.ts GiPlace
  nearProj: mat4;     // world -> clip of the picture that nearTex was made from (contact.shade.ts)
  near: vec4;         // x, y: the texels of nearTex, z: how strong it is, w: 1 when it is there, 2 when it has the sun's history too, 3 when that comes from the cone (docs/sun-rays.md)
  // the near shadow maps of the last four frames (src/frame/near-maps.ts). xy: how far a place lies from its place in the map of shadow0 (texels), z: how much
  // deeper it is, w: the layer
  near0: vec4;
  near1: vec4;
  near2: vec4;
  near3: vec4;
}

// What a plant that can sway adds to its motion on the screen (clip space): about a thousandth of a pixel. The temporal filter knows a plant by it, also
// where the wind is still or far off (post.shade.ts, sways)
export const PLANT_MOVES: f32 = 0.000002;
// How far a point has moved on the screen in the wind since the frame before (clip space, xy). world: its place now, swung: the
// wind's offset now, last: the wind's offset then. What the camera did is not in it: the filter knows that from the depth.
export function windMotion(prevProj: mat4, world: vec3, swung: vec3, last: vec3): vec2 {
  const a = prevProj * vec4(world, 1.);
  const b = prevProj * vec4(world - swung + last, 1.);
  return b.xy / max(b.w, 0.05) - a.xy / max(a.w, 0.05);
}

// The random number of a surface in this frame. With the temporal filter every frame turns the numbers (frame.jit.z), so what is
// there in a share of the frames is there by that share in the picture. 0: the number itself.
export function rndNow(r: f32, turn: f32): f32 {
  return fract(r + turn);
}

// One row of four samples (columns i - 1 .. i + 2, clamped to the map), weighted by w and by the slopes s: (value, slope).
function crRow(heightTex: texture_2d<f32>, i: i32, j: i32, m: i32, w: vec4, s: vec4): vec2 {
  const r = clamp(j, 0, m);
  const h = vec4(textureLoad(heightTex, vec2i(clamp(i - 1, 0, m), r), 0).x, textureLoad(heightTex, vec2i(i, r), 0).x,
                 textureLoad(heightTex, vec2i(min(i + 1, m), r), 0).x, textureLoad(heightTex, vec2i(min(i + 2, m), r), 0).x);
  return vec2(dot(h, w), dot(h, s));
}

// Height of the ground and its slope at world (x, z): x the height in metres, y dh/dx, z dh/dz. The scene's height samples
// are an n x n r32float texture of metres, texel (i, j) at x = (i / (n - 1) - 0.5) * size, z = (j / (n - 1) - 0.5) * size.
// Between them a Catmull-Rom (bicubic) surface: it passes through every sample, and its slope has no step at a cell's
// edge (a bilinear surface's slope jumps there, and the plants' lean and the light on the ground showed the cells). The
// slope is the surface's own derivative, not a difference of heights. The same sum as the CPU's groundAt
// (store/plants.ts), clamp included, so a camera, the need estimate, the placement kernel and the terrain grid stand on the
// same ground.
export function terrainHeightGrad(heightTex: texture_2d<f32>, p: vec2, size: f32): vec3 {
  const nn = i32(textureDimensions(heightTex, 0).x);
  const n = f32(nn);
  const u = clamp((p / size + 0.5) * (n - 1.), vec2(0., 0.), vec2(n - 1.001, n - 1.001));
  const c = floor(u);
  const f = u - c;
  const i = i32(c.x);
  const j = i32(c.y);
  const m = nn - 1;
  const wx = catmullRom(f.x);
  const sx = catmullRomSlope(f.x);
  const wz = catmullRom(f.y);
  const sz = catmullRomSlope(f.y);
  const r0 = crRow(heightTex, i, j - 1, m, wx, sx);
  const r1 = crRow(heightTex, i, j, m, wx, sx);
  const r2 = crRow(heightTex, i, j + 1, m, wx, sx);
  const r3 = crRow(heightTex, i, j + 2, m, wx, sx);
  const h = vec4(r0.x, r1.x, r2.x, r3.x);
  const hx = vec4(r0.y, r1.y, r2.y, r3.y);
  // per metre: one cell is size / (n - 1) metres
  const k = (n - 1.) / size;
  return vec3(dot(h, wz), dot(hx, wz) * k, dot(h, sz) * k);
}

// Height of the ground in metres at world (x, z) (terrainHeightGrad).
export function terrainHeight(heightTex: texture_2d<f32>, p: vec2, size: f32): f32 {
  return terrainHeightGrad(heightTex, p, size).x;
}

// The ground's normal at (x, z): from the surface's own slope (terrainHeightGrad).
export function terrainNormal(heightTex: texture_2d<f32>, p: vec2, size: f32): vec3 {
  const g = terrainHeightGrad(heightTex, p, size);
  return normalize(vec3(-g.y, 1., -g.z));
}

// How far a point is from a plant, for the choice of its LOD: the distance to the upright cylinder round the model.
// p: the plant's position and scale, q: its rotation; cyl.x: the radius of the cylinder, cyl.y and cyl.z: its lowest and
// its highest point, in the model's frame. (A sphere round a tall tree reaches far past its branches: under the trees
// every tree near the viewer would be at distance zero.)
export function plantDistance(p: vec4, q: Quat, cyl: vec4, eye: vec3): f32 {
  const e = q.inverse().rotate(eye - p.xyz) / p.w;
  const dh = max(length(e.xz) - cyl.x, 0.);
  const dv = max(max(cyl.y - e.y, e.y - cyl.z), 0.);
  return sqrt(dh * dh + dv * dv) * p.w;
}

// Sway of a plant in the wind. w: how free the vertex is (0 at the root, 1 at the tips), phase: one number per plant,
// sway: how far the top of the plant bends (m), flutter: how far the small parts (leaves, twigs) shake on their own (m).
export function windOffset(world: vec3, w: f32, phase: f32, flutter: f32, time: f32, sway: f32): vec3 {
  const gust = 0.6 + 0.4 * sin(time * 0.31 + world.x * 0.05 + world.z * 0.04);
  const s1 = sin(time * 1.1 + phase * 6.283 + world.x * 0.11);
  const s2 = sin(time * 1.7 + phase * 3.1 + world.z * 0.13);
  const bend = vec3(0.8 * s1 + 0.3, 0., 0.5 * s2) * (w * w * gust);
  const f1 = sin(time * 5.3 + world.x * 3.1 + world.y * 2.3 + phase * 11.);
  const f2 = sin(time * 6.1 + world.z * 2.7 + world.y * 3.3);
  const shake = vec3(f1, 0.35 * f1 * f2, f2) * (flutter * w * gust);
  return bend * sway + shake;
}

export function skyColor(dir: vec3, sun: vec3): vec3 {
  const h = clamp(dir.y, 0., 1.);
  const top = vec3(0.20, 0.42, 0.78);
  const horizon = vec3(0.66, 0.78, 0.88);
  let c = mix(horizon, top, h ** 0.55);
  const s = max(dot(dir, sun), 0.);
  c = c + vec3(1., 0.90, 0.72) * (s ** 8. * 0.18 + s ** 300. * 2.5);
  return c;
}

// The light of the haze a long way off in the direction dir. The sky has it at its horizon, the plain fog fades to it, and the air past the edge of
// the map holds it (air.shade.ts): so a far place, the haze behind it and the sky meet in one colour, whatever the camera's height.
export function hazeFar(dir: vec3, sun: vec3): vec3 {
  return mix(vec3(0.55, 0.66, 0.74), vec3(1., 0.88, 0.66), max(dot(dir, sun), 0.) ** 6. * 0.7);
}

// How far the place is toward the edge of the far shadow map: 0 where the map tells its shadow, 1 past the map. The shade cover takes over there.
// It goes by the map's own square, not by the way to the eye: the map of an eye high up lies on the ground under it (src/frame/uniforms.ts farMap).
export function shadowEnd(shadow1: mat4, world: vec3): f32 {
  const c = shadow1 * vec4(world, 1.);
  return max(smoothstep(0.9, 0.99, max(abs(c.x), abs(c.y))), smoothstep(0.97, 1., c.z));
}

// Height fog: thick near the ground, lit by the sun where the view looks toward it. shade: how far under the crowns the way
// from the eye to the point is (0 the open .. 1 closed crowns). The callers do not walk that way: they give the eye's
// adaptation to the shade (frame.expo.z, so it follows the adapt option and takes the eye's half second) times a half to
// one by the cover over the point. The air there is lit by the light that is there, less than
// in the open and less blue (the sky's part of shadeLight under closed crowns, and some sunlight through the gaps).
export function applyFog(col: vec3, world: vec3, eye: vec3, sun: vec3, fog: vec4, shade: f32): vec3 {
  const d = world - eye;
  const dist = length(d);
  const dir = d / max(dist, 1e-4);
  const h0 = eye.y - fog.z;
  const k = fog.y * dir.y;
  // optical depth of an exponential height fog along the ray, in closed form
  const kk = select(k, 1e-4, abs(k) < 1e-4);
  const od = fog.x * exp(-fog.y * h0) * (1. - exp(-kk * dist)) / kk;
  const t = 1. - exp(-max(od, 0.));
  const fc = hazeFar(dir, sun) * mix(vec3(1., 1., 1.), vec3(0.26, 0.28, 0.18), shade);
  return mix(col, fc, t);
}

// The light that comes to a surface with no straight way from the sun, for the surface normal n. sun: frame.sun (xyz toward
// the sun), sunCol: frame.sunCol (rgb the sun, w how strong the sky is), cover: how much of the sky the crowns above hide,
// k: frame.expo.y, back: frame.shade, open: how much of the light around the plant's own shape lets to the point (1: all).
// Four parts. The sky, from above: blue in the open; under the crowns less of it, and
// green. The ground, from below. The other two are sunlight that something else passed on. The crowns let it through and
// scatter it: green, less so than the leaves it passed, and it keeps the way of the sun. The side of a trunk toward the sun gets most of it and the far
// side little: under closed crowns the near side has about three times the light of the far side, and that is what shows
// a trunk in the shade as round. On the ground it is about a sixth of the sunlight in the open. And what stands in the sun around (ground, trunks, leaves) throws sunlight back: warm, from the
// side away from the sun and from below; next to nothing under the crowns, where little stands in the sun (were the two
// alike in strength there, they would light a trunk from both sides and leave it flat). The plant's own shape
// cuts the sky, the ground and the thrown-back light. Of the light through the crowns it cuts half as much: a trunk's
// own crown is what that light came through, the inner leaves of a bush are still behind the outer ones.
// gi: GiPlace.gi.x. Above 0 this light stands where the volumes of the indirect light end or are not ready, so it agrees with
// them (skyShare): the numbers for gi = 0 were chosen for a picture without volumes, and under crowns they are far brighter.
/** The share of the open sky's light that comes down to a place whose cover is c (docs/gi.md, The light by rule). The cover is 1 - exp(-s), and light
 *  from all sides crosses the crowns on longer ways than light from above: CROWN times s. A real crown has holes, so a share
 *  of at least DEEP comes through the thickest ones */
const CROWN: f32 = 6.;
const DEEP: f32 = 0.02;
export function skyShare(c: f32): f32 {
  return mix(DEEP, 1., max(1. - c, 0.) ** CROWN);
}
/** How far under the crowns a place of a plant is, for the light by rule beside the volumes: 1 below, 0 above them. y: metres above the plant's foot,
 *  tall: the plant's height. The fade ends at the top of a tree. A low plant stands under the crowns of others (docs/gi.md, The light by rule) */
export function underCrowns(y: f32, tall: f32): f32 {
  return 1. - smoothstep(max(3., 0.3 * tall), max(14., tall), y);
}
/** The cover whose depth of crowns (skyShare) is the mean of that at five places */
export function meanCover(here: f32, round: vec4): f32 {
  // (exp of the mean depth is the fifth root of the product of the open shares. A texel says no more than 254 of 255)
  const o = max(1. - round, vec4(0.004));
  return 1. - (max(1. - here, 0.004) * o.x * o.y * o.z * o.w) ** 0.2;
}
/** The cover of the ground at p (metres) for the light by rule beside the volumes. here: the cover at p itself. The light of the sky comes from all sides, so the crowns
 *  round a gap count: four places AROUND metres from p, and p. size: metres of the map a side */
const AROUND: f32 = 4.;
export function coverAround(cover: texture_2d<f32>, smp: sampler, p: vec2, size: f32, here: f32): f32 {
  const k = AROUND * 0.70710678;
  const lo = clamp((p - k) / size + 0.5, vec2(0.), vec2(1.));
  const hi = clamp((p + k) / size + 0.5, vec2(0.), vec2(1.));
  return meanCover(here, vec4(textureSampleLevel(cover, smp, lo, 0.).r, textureSampleLevel(cover, smp, vec2(hi.x, lo.y), 0.).r,
    textureSampleLevel(cover, smp, vec2(lo.x, hi.y), 0.).r, textureSampleLevel(cover, smp, hi, 0.).r));
}
export function shadeLight(n: vec3, sun: vec4, sunCol: vec4, cover: f32, k: f32, back: vec4, open: f32, gi: f32): vec3 {
  const share = select(1. - 0.55 * cover, skyShare(cover), gi > 0.);
  const sky = mix(vec3(0.42, 0.56, 0.78), vec3(0.20, 0.27, 0.12), cover * select(0.7, 0., gi > 0.));   // under the crowns the light from above is less, and green
  const ground = vec3(0.18, 0.16, 0.10);
  const base = mix(ground, sky, n.y * 0.5 + 0.5) * (sunCol.w * share);
  const through = vec3(0.120, 0.160, 0.117) * (k * cover * select(1., share, gi > 0.) * (0.12 + 0.55 * max(dot(n, sun.xyz) + 0.6, 0.)));
  const gap = 1. - cover;
  const thrown = vec3(0.105, 0.085, 0.045) * (back.w * gap * gap * (0.5 + 0.5 * dot(n, back.xyz)));
  return base * open + sunCol.rgb * (through * (0.5 + 0.5 * open) + thrown * open);
}

// shadeLight of a thin leaf, from one evaluation: the light on the side n faces, and thr times the light on its back. The
// light is a part that both sides get (all) and a part that changes its sign with the side (one)
export function shadeThin(n: vec3, thr: vec3, sun: vec4, sunCol: vec4, cover: f32, k: f32, back: vec4, open: f32, gi: f32): vec3 {
  const share = select(1. - 0.55 * cover, skyShare(cover), gi > 0.);
  const sky = mix(vec3(0.42, 0.56, 0.78), vec3(0.20, 0.27, 0.12), cover * select(0.7, 0., gi > 0.));
  const ground = vec3(0.18, 0.16, 0.10);
  const s = dot(n, sun.xyz);
  const front = max(0.6 + s, 0.);
  const rear = max(0.6 - s, 0.);
  const gap = 1. - cover;
  const b = 0.5 * sunCol.w * share * open;
  const t = k * cover * select(1., share, gi > 0.) * (0.5 + 0.5 * open);
  const r = 0.5 * back.w * gap * gap * open;
  const green = sunCol.rgb * vec3(0.120, 0.160, 0.117);
  const brown = sunCol.rgb * (vec3(0.105, 0.085, 0.045) * r);
  const all = (sky + ground) * b + green * (t * (0.12 + 0.275 * (front + rear))) + brown;
  const one = (sky - ground) * (b * n.y) + green * (t * 0.275 * (front - rear)) + brown * dot(n, back.xyz);
  return all + one + thr * (all - one);
}

// The light of a smooth surface with a noise of one step of the target (rg11b10: 1/64 of the value in red and green, 1/32 in blue).
// Without it a clear sky shows the steps as bands. p: the pixel, turn: another noise every frame, so the filter gathers the mean.
export function dithered(c: vec3, p: vec2, turn: f32): vec3 {
  const step = exp2(floor(log2(max(c, vec3(0.0001))))) * vec3(0.015625, 0.015625, 0.03125);
  return c + (interleaved3(p, turn) - 0.5) * step;
}

// What a draw writes: the light toward the eye (post.shade.ts exposes it, blooms it and puts it through the tone curve), or, in a debug view,
// the colour of the screen as it is (view: frame.opts.y).
export function lightOut(c: vec3, view: f32): vec3 {
  if (view > 0.5) {
    return clamp(c, vec3(0.), vec3(1.)) ** vec3(1. / 2.2);
  }
  return c;
}
