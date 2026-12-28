"use typeshade";

// How much of the sun the ground gets, worked out in the plane of the near shadow map each time that map is drawn (docs/sunmask.md). The ground
// is a height field, so one place of the map is one place of the ground, and the map's depth there says how far over it the caster is. The
// sun is a disc of 0.53 degrees: a caster d metres up the ray blurs its shadow over a disc of d times 0.0093 metres. The draws of the ground
// then read one filtered value (terrain.shade.ts, sand.shade.ts), of the map before and of this one, and no shadow moves in steps.
//   floorOf     the depth of the ground in the map, a coarse grid;
//   casters     two texels a side: the share that a caster well over the ground covers, and the radius of its blur;
//   spread      every such caster spread over its own disc;
//   ground      a texel of the map: what stands close to the ground, sharp, and the rest from `spread`.
import { terrainHeightGrad } from "./lib-common.shade.ts";
import { DISC, FLOOR, HIGH0, HIGH1, REACH } from "./lib-sun.shade.ts";

class Sun {
  right: vec4;   // world: half the map's side along its x, w: metres the depth 0..1 spans
  up: vec4;      // world: half the map's side along its y, w: metres a texel of the map spans
  mid: vec4;     // world: the middle of the map, on the plane through the origin across the sunlight, w: the depth's metres at its 0
  dir: vec4;     // xyz: to the sun, w: metres across the terrain
  look: vec4;    // x: the ground under the eye (m), y: how far over the ground, up the ray, a caster begins (m), z: how wide the sun is (1: as it is), w: the layer of softTex
}
declare const sun: uniform<Sun>;
declare const shadowMap: texture_2d_array<f32>;
declare const heightTex: texture_2d<f32>;
declare const floorTex: texture_2d<f32>;
declare const castTex: texture_2d<f32>;
declare const softTex: texture_2d_array<f32>;
declare const lin: sampler;

@vertex
export function vs(vi: builtin<"vertex_index">): vec4 {
  return vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.);
}

// the ground under a ray of the sun: the depth it has in the map. Newton's steps from the height under the eye
@fragment
export function floorOf(p: builtin<"position">): vec4 {
  const at = p.xy / FLOOR * vec2(2., -2.) + vec2(-1., 1.);
  const b = sun.mid.xyz + sun.right.xyz * at.x + sun.up.xyz * at.y;
  let t = (sun.look.x - b.y) / sun.dir.y;
  for (let k: i32 = 0; k < 5; k++) {
    const w = b + sun.dir.xyz * t;
    const h = terrainHeightGrad(heightTex, w.xz, sun.dir.w);
    t = t - (w.y - h.x) / max(sun.dir.y - dot(h.yz, sun.dir.xz), 0.1);
  }
  return vec4((sun.mid.w - t) / sun.right.w, 0., 0., 1.);
}

// the ground's depth at a place of the map (parts), and how it goes on a texel of the map to the right and down
function floorAt(uv: vec2): vec3 {
  const q = clamp(uv * FLOOR - 0.5, vec2(0.), vec2(FLOOR - 1.01));
  const i = vec2i(floor(q));
  const f = q - floor(q);
  const a = textureLoad(floorTex, i, 0).x;
  const b = textureLoad(floorTex, i + vec2i(1, 0), 0).x;
  const c = textureLoad(floorTex, i + vec2i(0, 1), 0).x;
  const d = textureLoad(floorTex, i + vec2i(1, 1), 0).x;
  const s = FLOOR / f32(textureDimensions(shadowMap, 0).x);
  return vec3(mix(mix(a, b, f.x), mix(c, d, f.x), f.y), mix(b - a, d - c, f.y) * s, mix(c - a, d - b, f.x) * s);
}

// Of two by two texels, x: the share that casters well over the ground cover, y: the radius of the sun's disc through them (parts of REACH), z: the share that the others cover
@fragment
export function casters(p: builtin<"position">): vec4 {
  const i = vec2i(p.xy) * 2;
  const g = floorAt(p.xy * 2. / f32(textureDimensions(shadowMap, 0).x));
  let a = 0.;
  let r = 0.;
  let l = 0.;
  for (let k: i32 = 0; k < 4; k++) {
    const d = (g.x - textureLoad(shadowMap, i + vec2i(k % 2, k / 2), 0, 0).x) * sun.right.w;
    const w = smoothstep(HIGH0, HIGH1, d);
    a = a + w * 0.25;
    r = r + w * 0.25 * d;
    l = l + select(0., 0.25 * (1. - w), d > sun.look.y);
  }
  return vec4(a, r / max(a, 0.0001) * sun.look.z * DISC / (2. * sun.up.w * f32(REACH)), l, 1.);
}

// how many texels of the window the three discs cover
const COVER1: f32 = 3.3431;
const COVER2: f32 = 13.1115;
const COVER4: f32 = 50.4231;
function between(s: vec3, q: f32): f32 {
  return select(mix(s.y, s.z, q - 1.), mix(s.x, s.y, q), q < 1.);
}

// The share of the disc that is covered, for discs of three radii at a time (1, 2 and 4 texels), then the one between them that the casters round
// the place ask for (y: its radius, parts of REACH). On the ground (x) a texel whose caster stands low says nothing of the crowns, which go on
// behind it: it is left out of the sum and of what the sum is worth. What stands on the ground (z) is such a caster itself, and no crown hangs there.
@fragment
export function spread(p: builtin<"position">): vec4 {
  const i = vec2i(p.xy);
  let on = vec3(0.);
  let all = vec3(0.);
  let r = 0.;
  let n = 0.;
  for (let y: i32 = -REACH; y <= REACH; y++) {
    for (let x: i32 = -REACH; x <= REACH; x++) {
      const c = textureLoad(castTex, i + vec2i(x, y), 0);
      const far = sqrt(f32(x * x + y * y));
      const k = clamp(vec3(1.5, 2.5, 4.5) - far, vec3(0.), vec3(1.));
      on = on + k * c.x;
      all = all + k * (1. - c.z);
      const near = c.x * (clamp(c.y * f32(REACH) + 1. - far, 0., 1.) + 0.01);
      r = r + near * c.y;
      n = n + near;
    }
  }
  const q = clamp(log2(max(r / max(n, 0.000001) * f32(REACH), 1.)), 0., 2.);
  const s = between(min(on / max(all, vec3(0.001)), vec3(1.)), q);
  return vec4(s, r / max(n, 0.000001), between(on / vec3(COVER1, COVER2, COVER4), q), 1.);
}

// the sun that the place of the ground does not get
@fragment
export function ground(p: builtin<"position">): vec4 {
  const i = vec2i(p.xy);
  const uv = p.xy / f32(textureDimensions(shadowMap, 0).x);
  const g = floorAt(uv);
  let s = 0.;
  for (let y: i32 = -1; y <= 1; y++) {
    for (let x: i32 = -1; x <= 1; x++) {
      const d = (g.x + g.y * f32(x) + g.z * f32(y) - textureLoad(shadowMap, i + vec2i(x, y), 0, 0).x) * sun.right.w;
      if (d > sun.look.y) {
        s = s + (1. - smoothstep(HIGH0, HIGH1, d)) * f32((x == 0 ? 2 : 1) * (y == 0 ? 2 : 1)) / 16.;
      }
    }
  }
  return vec4(min(s + textureSampleLevel(softTex, lin, uv, i32(sun.look.w), 0.).x, 1.), 0., 0., 1.);
}
