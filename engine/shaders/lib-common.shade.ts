"use typeshade";

// Shared by the engine's shaders: the frame uniform, the terrain height, wind, light and fog.
// The file name starts with lib-, so the build does not compile it as a program of its own.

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
  camUp: vec4;        // xyz: camera up times tan(half fov), w: metres a texel of this shadow map spans (0 for the camera)
  camFwd: vec4;       // xyz: view direction, w: the least distance the LOD is chosen for (a shadow map shows no more than its texels)
  ground: vec4;       // x: metres across the terrain, y: vertices along one side of its grid, z: not used, w: how deep a far picture's model stands in the ground (m; no far pictures: 0)
  expo: vec4;         // x: exposure of the picture: the eye's adaptation to the shade under the crowns (1 in the open),
                      // y: how strong the sunlight is that the crowns let through (shadeLight), z: how far the eye has adapted to the
                      // shade under the crowns (0 the open .. 1 closed crowns, times the adapt option; applyFog),
                      // w: the toe of the tone curve (tonemap)
  shade: vec4;        // xyz: where the sunlight comes from that the surroundings throw back (unit), w: how strong it is (shadeLight)
}

export function hash21(p: vec2): f32 {
  let q = fract(vec3(p.x, p.y, p.x) * 0.1031);
  q = q + dot(q, vec3(q.y, q.z, q.x) + 33.33);
  return fract((q.x + q.y) * q.z);
}

export function vnoise(p: vec2): f32 {
  const i = floor(p);
  const f = fract(p);
  const u = f * f * (3. - 2. * f);
  const a = hash21(i);
  const b = hash21(i + vec2(1., 0.));
  const c = hash21(i + vec2(0., 1.));
  const d = hash21(i + vec2(1., 1.));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Height of the ground in metres at world (x, z): the scene's height samples (an n x n r32float texture of metres,
// texel (i, j) at x = (i / (n - 1) - 0.5) * size, z = (j / (n - 1) - 0.5) * size), bilinear between them. The same
// sum as the CPU's groundAt (store/plants.ts), clamp included, so a camera, the need estimate, the placement
// kernel and the terrain grid stand on the same ground.
export function terrainHeight(heightTex: texture_2d<f32>, p: vec2, size: f32): f32 {
  const n = f32(textureDimensions(heightTex, 0).x);
  const u = clamp((p / size + 0.5) * (n - 1.), vec2(0., 0.), vec2(n - 1.001, n - 1.001));
  const i = floor(u);
  const f = u - i;
  const a = vec2i(i);
  const h00 = textureLoad(heightTex, a, 0).x;
  const h10 = textureLoad(heightTex, a + vec2i(1, 0), 0).x;
  const h01 = textureLoad(heightTex, a + vec2i(0, 1), 0).x;
  const h11 = textureLoad(heightTex, a + vec2i(1, 1), 0).x;
  return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
}

// The ground's normal at (x, z): central differences of terrainHeight one sample step apart.
export function terrainNormal(heightTex: texture_2d<f32>, p: vec2, size: f32): vec3 {
  const e = size / (f32(textureDimensions(heightTex, 0).x) - 1.);
  const hx = terrainHeight(heightTex, p + vec2(e, 0.), size) - terrainHeight(heightTex, p - vec2(e, 0.), size);
  const hz = terrainHeight(heightTex, p + vec2(0., e), size) - terrainHeight(heightTex, p - vec2(0., e), size);
  return normalize(vec3(-hx, 2. * e, -hz));
}

export function quatRotate(q: vec4, v: vec3): vec3 {
  const t = 2. * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

// How far a point is from a plant, for the choice of its LOD: the distance to the upright cylinder round the model.
// p: the plant's position and scale, q: its rotation; cyl.x: the radius of the cylinder, cyl.y and cyl.z: its lowest and
// its highest point, in the model's frame. (A sphere round a tall tree reaches far past its branches: under the trees
// every tree near the viewer would be at distance zero.)
export function plantDistance(p: vec4, q: vec4, cyl: vec4, eye: vec3): f32 {
  const e = quatRotate(vec4(-q.xyz, q.w), eye - p.xyz) / p.w;
  const dh = max(length(e.xz) - cyl.x, 0.);
  const dv = max(max(cyl.y - e.y, e.y - cyl.z), 0.);
  return sqrt(dh * dh + dv * dv) * p.w;
}

export function octDecode(e: vec2): vec3 {
  const z = 1. - abs(e.x) - abs(e.y);
  const t = max(-z, 0.);
  const x = e.x + select(t, -t, e.x >= 0.);
  const y = e.y + select(t, -t, e.y >= 0.);
  return normalize(vec3(x, y, z));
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
  const s = max(dot(dir, sun), 0.);
  const fc = mix(vec3(0.55, 0.66, 0.74), vec3(1., 0.88, 0.66), s ** 6. * 0.7) * mix(vec3(1., 1., 1.), vec3(0.26, 0.28, 0.18), shade);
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
export function shadeLight(n: vec3, sun: vec4, sunCol: vec4, cover: f32, k: f32, back: vec4, open: f32): vec3 {
  const sky = mix(vec3(0.42, 0.56, 0.78), vec3(0.20, 0.27, 0.12), cover * 0.7);   // under the crowns the light from above is less, and green
  const ground = vec3(0.18, 0.16, 0.10);
  const base = mix(ground, sky, n.y * 0.5 + 0.5) * (sunCol.w * (1. - 0.55 * cover));
  const through = vec3(0.120, 0.160, 0.117) * (k * cover * (0.12 + 0.55 * max(dot(n, sun.xyz) + 0.6, 0.)));
  const gap = 1. - cover;
  const thrown = vec3(0.105, 0.085, 0.045) * (back.w * gap * gap * (0.5 + 0.5 * dot(n, back.xyz)));
  return base * open + sunCol.rgb * (through * (0.5 + 0.5 * open) + thrown * open);
}

// toe: frame.expo.w. 0.03 is the curve as fitted: it presses the darkest few hundredths of the range down to a quarter or a third of themselves, which suits a
// picture in the sun. An eye in the shade sees into the dark parts: the host raises the toe as the eye adapts (main.js).
export function tonemap(c: vec3, toe: f32): vec3 {
  // ACES fitted (Narkowicz), then display gamma
  const x = c * 0.72;
  const m = (x * (2.51 * x + toe)) / (x * (2.43 * x + 0.59) + 0.14);
  return clamp(m, vec3(0.), vec3(1.)) ** vec3(1. / 2.2);
}
