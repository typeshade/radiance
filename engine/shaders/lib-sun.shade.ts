"use typeshade";

// The sun's shadow on a surface: the place in a shadow map, and the ways to read it. Each surface chooses its way (design record 0113, section 12).
// The soft way is that of percentage closer soft shadows (Fernando 2005): the wider the higher the caster is, as the sun is no point.
import { Quarters } from "./math/quarters.shade.ts";
import { Taps } from "./math/spline.shade.ts";

/** The soft filter reads the four near maps (src/frame/near-maps.ts) at places of their own, in texels from the asked one. First one read a map, at FIRST. Where they
 *  agree that all is sun or all is shade, that is the result. Else each map gives three reads more:
 *  1. at FIRST again, for the casters more than TALL metres up the light alone. That gives the share of the shade that comes from high up
 *  2. two between those of LOW, as narrow as a shadow at its contact, and those of HIGH, by that share.
 *  The result is the mean of all but those of step 1. The reads of step 2 come in over SEAM of the light of the first ones, so no line shows where these begin to differ.
 *  FIRST is as far out as it can be with no gap in the middle: past it a thin blade, or a small spot of light, is missed. So it also ends the reach of the filter.
 *  The sun is 0.53 degrees wide. HIGH is as wide as it makes the edge of a caster 14 m up the light, 13 cm or 4 texels, and LOW as for one 9 m up. A real edge at the
 *  ground is narrower, but then the texels show. tools/sun measures it, and docs/sun-shadow.md has the numbers. */
export const FIRST = vec2(1.1, 0.45);
const LOW_OUT = vec2(-0.24, -0.62);
const LOW_IN = vec2(-0.08, 0.41);
const HIGH_OUT = vec2(-0.8, -1.7);
const HIGH_IN = vec2(0.1, 0.8);
const TALL = 8.;
const SEAM = 0.12;

/** The share of the near map in the shadow at `away` metres from the eye. soft: over the last tenth of its reach the far map takes over
 *  little by little. Else all at once */
export function nearPart(away: f32, split: f32, soft: bool): f32 {
  return select(select(1., 0., away > split), 1. - smoothstep(0.9 * split, split, away), soft);
}

/** a place in a shadow map */
export class SunSpot {
  uv: vec2;
  ref: f32;      // the depth that a caster has to be under
  size: f32;     // texels a side of the map
  texel: f32;    // metres
  metre: f32;    // the depth of a metre along the light
  layer: i32;

  /** The point world of a surface with the normal n, in the map with the matrix `map`. bias: the depth it is moved toward the sun */
  static at(map: mat4, world: vec3, n: vec3, texel: f32, size: f32, bias: f32, layer: i32): SunSpot {
    const c = map * vec4(world + n * (texel * 1.8), 1.);
    return { uv: c.xy * vec2(0.5, -0.5) + 0.5, ref: c.z - bias, size: size, texel: texel, metre: length(vec3(map[0].z, map[1].z, map[2].z)), layer: layer };
  }
  /** whether the map holds the place: past it the sun is seen */
  inside(bias: f32): bool {
    return this.uv.x > 0. && this.uv.x < 1. && this.uv.y > 0. && this.uv.y < 1. && this.ref + bias < 1.;
  }

  /** four reads with their weights */
  taps(t: Taps, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    let s = t.w.x * textureSampleCompareLevel(map, smp, t.p.xy, this.layer, this.ref);
    s = s + t.w.y * textureSampleCompareLevel(map, smp, t.p.zy, this.layer, this.ref);
    s = s + t.w.z * textureSampleCompareLevel(map, smp, t.p.xw, this.layer, this.ref);
    return s + t.w.w * textureSampleCompareLevel(map, smp, t.p.zw, this.layer, this.ref);
  }
  /** through a cubic B-spline, so a texel does not show as a square */
  spline(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    return this.taps(Taps.bSpline(this.uv, this.size), map, smp);
  }
  /** Eight reads over a pixel that spans many texels. a, b: its sides (parts of the map) */
  over(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    let s: f32 = 0.;
    for (let k: u32 = 0; k < 8; k++) {
      const q = vec2(f32((k * 5) & 7), f32(k)) / 8. - 0.4375;
      s = s + 0.125 * textureSampleCompareLevel(map, smp, this.uv + a * q.x + b * q.y, this.layer, this.ref);
    }
    return s;
  }
}

/** a place in the four near maps */
export class SunSpots {
  u: vec4;       // texels, by map
  v: vec4;
  ref: vec4;     // the depth that a caster has to be under
  layer: vec4;
  size: f32;     // texels a side of a map
  metre: f32;    // the depth of a metre along the light

  /** the place of `spot` in each of the maps, which lie n0 to n3 from its own (Frame near0) */
  static at(spot: SunSpot, n0: vec4, n1: vec4, n2: vec4, n3: vec4): SunSpots {
    return { u: spot.uv.x * spot.size + vec4(n0.x, n1.x, n2.x, n3.x), v: spot.uv.y * spot.size + vec4(n0.y, n1.y, n2.y, n3.y), ref: spot.ref + vec4(n0.z, n1.z, n2.z, n3.z),
      layer: vec4(n0.w, n1.w, n2.w, n3.w), size: spot.size, metre: spot.metre };
  }
  /** One read a map, the mean of the four. at: by map (texels). up: only the casters more than so many metres up the light */
  read(at: Quarters, up: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const x = (this.u + at.x) / this.size;
    const y = (this.v + at.y) / this.size;
    const ref = this.ref - up * this.metre;
    return 0.25 * (textureSampleCompareLevel(map, smp, vec2(x.x, y.x), i32(this.layer.x), ref.x) + textureSampleCompareLevel(map, smp, vec2(x.y, y.y), i32(this.layer.y), ref.y)
      + textureSampleCompareLevel(map, smp, vec2(x.z, y.z), i32(this.layer.z), ref.z) + textureSampleCompareLevel(map, smp, vec2(x.w, y.w), i32(this.layer.w), ref.w));
  }
  /** whether the first reads agree that all is sun or all is shade */
  static agree(first: f32): bool {
    return first < 0.0005 || first > 0.9995;
  }
  /** the first reads and those after them. share: how much of the result the later ones are */
  static joined(first: f32, more: f32, share: f32): f32 {
    return mix(first, more, share * smoothstep(0., SEAM, min(first, 1. - first)));
  }
  /** a leaf: it moves itself, and is small on the screen. Four reads */
  leaf(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    return this.read(Quarters.of(vec2(0.)), 0., map, smp);
  }
  /** as wide as the sun makes it: four reads, 16 at an edge */
  soft(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const at = Quarters.of(FIRST);
    const first = this.read(at, 0., map, smp);
    if (SunSpots.agree(first)) {
      return first;
    }
    const high = clamp((1. - this.read(at, TALL, map, smp)) / (1. - first), 0., 1.);
    const out = this.read(Quarters.of(mix(LOW_OUT, HIGH_OUT, high)), 0., map, smp);
    const inner = this.read(Quarters.of(mix(LOW_IN, HIGH_IN, high)), 0., map, smp);
    return SunSpots.joined(first, 0.5 * (out + inner), 2. / 3.);
  }
  /** A pixel that spans many texels. a, b: its sides (parts of the map). The reads lie all over it, and about as
   *  far out as those of `soft` between low and high: four, and four more at an edge */
  over(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const p = a * this.size;
    const q = b * this.size;
    const first = this.read(Quarters.of(FIRST).over(p, q, false), 0., map, smp);
    if (SunSpots.agree(first)) {
      return first;
    }
    return SunSpots.joined(first, this.read(Quarters.of(LOW_OUT).over(p, q, true), 0., map, smp), 0.5);
  }
}
