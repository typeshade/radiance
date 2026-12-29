"use typeshade";

// The crown map (docs/sun-shadow.md): how much of the sun's disc the crowns high over the ground let through, over the whole near shadow map. The sun is 0.53 degrees
// wide, so the edge of a shadow is as wide as 0.0093 of the way to its caster: 9 texels of the near map for a crown 30 m up the light. That is too many reads for each pixel, and few enough
// for each texel of this map, which holds what the ground has there. It is made after the near map and read once by a pixel (lib-sun.shade.ts Crowns).
// Layer 0:
//   x        the share of the disc that is seen past the casters more than TALL metres up the light from the ground
//   y        where the ground lies along the light, in metres from the eye
//   z        how high those casters hang on average (metres up the light), 0: there is none.
// Layer 1: of the places round it that no crown hides, the share with no caster more than 0.12 m and 1/4, 1/2 and 3/4 of TALL up the light from the ground (OVER). It stands in for the low casters
// under a crown: the near map holds one depth a texel, that of the crown.
import { Frame } from "./lib-common.shade.ts";
import { Crown, TALL } from "./lib-sun.shade.ts";
import { Disc } from "./math/disc.shade.ts";

class Part {
  first: vec2;     // the first texel of the map that the picture may ask for
}
declare const frame: uniform<Frame>;
declare const part: uniform<Part>;
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;
declare const depths: texture_2d_array<f32>;                    // the same map, its depths as numbers
declare const heightTex: texture_2d<f32>;
declare const crownW: texture_storage_2d_array<"rgba16float", "write">;

const HALF = 0.004625;    // the tangent of half the sun's width
const WIDEST = 34.;       // metres up the light: the widest edge is that of a caster so far up
const LOOKS = 16;
const READS = 24;
const OVER = vec4(0.12, 0.25 * TALL, 0.5 * TALL, 0.75 * TALL);
// The reads weigh less toward the rim of the disc, down to nothing. With one weight for all of them a shadow begins with a step, and the eye finds it beside a deep shade.
// So many times the disc of the sun is as wide as the sun itself (the mean square of the distance from the middle)
const FADED = 1.2247;

/** the light that goes through a place of the near map: from the depth 0 on, a metre a metre */
class Beam {
  from: vec3;
  way: vec3;     // away from the sun
  metre: f32;    // the depth of a metre

  static at(uv: vec2): Beam {
    const m = frame.shadow0;
    const x = vec3(m[0].x, m[1].x, m[2].x);
    const y = vec3(m[0].y, m[1].y, m[2].y);
    const z = vec3(m[0].z, m[1].z, m[2].z);
    const at = vec3(uv.x * 2. - 1. - m[3].x, 1. - uv.y * 2. - m[3].y, -m[3].z);
    const metre = length(z);
    return { from: x * (at.x / dot(x, x)) + y * (at.y / dot(y, y)) + z * (at.z / dot(z, z)), way: z / metre, metre: metre };
  }
  /** how far on it meets the ground: metres, and by how much the last step was off */
  ground(): vec2 {
    let s = (this.from.y - groundAt(frame.eye.xz)) / max(-this.way.y, 0.05);
    let was = s;
    for (let k: u32 = 0; k < 4; k++) {
      was = s;
      s = (this.from.y - groundAt(this.from.xz + this.way.xz * s)) / max(-this.way.y, 0.05);
    }
    return vec2(s, abs(s - was));
  }
}
/** the height of the ground, straight between its samples */
function groundAt(p: vec2): f32 {
  const n = f32(textureDimensions(heightTex, 0).x);
  const u = clamp((p / frame.ground.x + 0.5) * (n - 1.), vec2(0.), vec2(n - 1.001));
  const c = floor(u);
  const f = u - c;
  const i = vec2i(i32(c.x), i32(c.y));
  const a = mix(textureLoad(heightTex, i, 0).x, textureLoad(heightTex, i + vec2i(1, 0), 0).x, f.x);
  const b = mix(textureLoad(heightTex, i + vec2i(0, 1), 0).x, textureLoad(heightTex, i + vec2i(1, 1), 0).x, f.x);
  return mix(a, b, f.y);
}
/** whether the picture may show something within `wide` metres of the point */
function inPicture(p: vec3, wide: f32): bool {
  const m = frame.viewProj;
  const c = m * vec4(p, 1.);
  const x = length(vec3(m[0].w - m[0].x, m[1].w - m[1].x, m[2].w - m[2].x)) * wide;
  const y = length(vec3(m[0].w - m[0].y, m[1].w - m[1].y, m[2].w - m[2].y)) * wide;
  return c.w > -wide && abs(c.x) < c.w + x && abs(c.y) < c.w + y && c.w < frame.shadowInfo.x + wide;
}
function nearOf(k: u32): vec4 {
  return select(select(frame.near0, frame.near1, k == 1), select(frame.near2, frame.near3, k == 3), k > 1);
}

@compute([8, 8, 1])
export function crowns(gid: builtin<"global_invocation_id">): void {
  const size = f32(textureDimensions(crownW).x);
  const here = vec2u(gid.x + u32(part.first.x), gid.y + u32(part.first.y));
  const uv = (vec2(f32(here.x), f32(here.y)) + 0.5) / size + Crown.shift(frame.shadow0[3].xy * vec2(0.5, -0.5), size);
  const beam = Beam.at(uv);
  const g = beam.ground();
  // (a light that goes along a slope meets it nowhere for sure: the draws do without the map there)
  if (g.y > 0.5 || !inPicture(beam.from + beam.way * (g.x - 3.), 4.)) {
    textureStore(crownW, here, 0, vec4(1., -1000., 0., 0.));
    return;
  }
  const texels = frame.shadowInfo.w;
  const wide = HALF * WIDEST / frame.shadowInfo.y;
  const at = uv * texels;
  const deep = g.x * beam.metre;
  let disc = Disc.begin();
  let high = 0.;
  let up = 0.;
  let free = vec4(0.);
  let seen = 0.;
  for (let k: u32 = 0; k < LOOKS; k++) {
    const n = nearOf(k & 3);
    const over = (deep + n.z - textureLoad(depths, vec2i(at + n.xy + disc.at(k, LOOKS) * wide), i32(n.w), 0).x) / beam.metre;
    if (over > TALL) {
      high = high + 1.;
      up = up + over;
    } else {
      free = free + step(vec4(over), OVER);
      seen = seen + 1.;
    }
    disc = disc.next();
  }
  let sun = 1.;
  let mean = 0.;
  if (high > 0.) {
    mean = up / high;
    const r = FADED * HALF * min(mean, WIDEST) / frame.shadowInfo.y;
    sun = 0.;
    disc = Disc.begin();
    for (let k: u32 = 0; k < READS; k++) {
      const n = nearOf(k & 3);
      const weight = 1. - (f32(k) + 0.5) / f32(READS);
      const p = at + n.xy + disc.at(k, READS) * r;
      sun = sun + weight * textureSampleCompareLevel(shadowMap, shadowSmp, p / texels, i32(n.w), deep + n.z - TALL * beam.metre) / (0.5 * f32(READS));
      // (where the light comes through is where the low casters count: the lower part of a crown closes many of the holes that its upper part has)
      const over = (deep + n.z - textureLoad(depths, vec2i(p), i32(n.w), 0).x) / beam.metre;
      if (over <= TALL) {
        free = free + weight * step(vec4(over), OVER);
        seen = seen + weight;
      }
      disc = disc.next();
    }
  }
  textureStore(crownW, here, 0, vec4(sun, g.x - 0.5 / beam.metre, mean, 0.));
  textureStore(crownW, here, 1, free / max(seen, 0.01));
}
