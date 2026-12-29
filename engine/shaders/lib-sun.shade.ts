"use typeshade";

// The sun's shadow on a surface: the place in a shadow map, and the ways to read it. Each surface chooses its way (design record 0113, section 12).
// The soft way is that of percentage closer soft shadows (Fernando 2005): the wider the higher the caster is, as the sun is no point.
import { SoftPair } from "./math/penumbra.shade.ts";
import { Taps } from "./math/spline.shade.ts";

/** The soft filter reads the four near maps (src/frame/near-maps.ts), each with HALF texels to a side: about as sharp as the narrow spline.
 *  Where the casters are more than HIGH metres above the surface along the light, the reads of the maps lie up to APART texels from the place, each
 *  map's in a corner of its own. So the edge gets wider and takes no more reads. */
const HALF = 2.;
const APART = 1.25;
const HIGH = 1.5;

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
  deep: f32;     // metres from the depth 0 to 1
  layer: i32;

  /** The point world of a surface with the normal n, in the map with the matrix `map`. bias: the depth it is moved toward the sun */
  static at(map: mat4, world: vec3, n: vec3, texel: f32, size: f32, bias: f32, layer: i32): SunSpot {
    const c = map * vec4(world + n * (texel * 1.8), 1.);
    return { uv: c.xy * vec2(0.5, -0.5) + 0.5, ref: c.z - bias, size: size, texel: texel, deep: 1. / length(vec3(map[0].z, map[1].z, map[2].z)), layer: layer };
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
  texel: f32;    // metres
  deep: f32;     // metres from the depth 0 to 1

  /** The place of `spot`, which is of the point world and its normal n, in the maps with the matrices m0 to m3. The filter reaches further along a
   *  steep slope than four reads, and would find more of the slope itself: so the point is moved further along the normal */
  static at(spot: SunSpot, world: vec3, n: vec3, m0: mat4, m1: mat4, m2: mat4, m3: mat4, layer: vec4, bias: f32): SunSpots {
    const p = vec4(world + n * (spot.texel * 2.4), 1.);
    const a = m0 * p;
    const b = m1 * p;
    const c = m2 * p;
    const d = m3 * p;
    return { u: (vec4(a.x, b.x, c.x, d.x) * 0.5 + 0.5) * spot.size, v: (0.5 - vec4(a.y, b.y, c.y, d.y) * 0.5) * spot.size, ref: vec4(a.z, b.z, c.z, d.z) - bias,
      layer: layer, size: spot.size, texel: spot.texel, deep: spot.deep };
  }
  /** The mean of the four maps, four reads in each. apart: how far from the place each map is read (texels, along both axes). over: only the
   *  casters more than so many metres above the surface count */
  mean(apart: f32, over: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const x = this.u + vec4(-1., 1., 1., -1.) * apart;
    const y = this.v + vec4(-1., 1., -1., 1.) * apart;
    let s = 0.;
    for (let k: u32 = 0; k < 4; k++) {
      const a = SoftPair.around(x[k], HALF);
      const b = SoftPair.around(y[k], HALF);
      const ref = this.ref[k] - over / this.deep;
      const l = i32(this.layer[k]);
      const p = vec4(a.at, b.at) / this.size;
      s = s + b.w.x * (a.w.x * textureSampleCompareLevel(map, smp, p.xz, l, ref) + a.w.y * textureSampleCompareLevel(map, smp, p.yz, l, ref));
      s = s + b.w.y * (a.w.x * textureSampleCompareLevel(map, smp, p.xw, l, ref) + a.w.y * textureSampleCompareLevel(map, smp, p.yw, l, ref));
    }
    return 0.25 * s;
  }
  /** As wide as the casters are high. The widest filter comes first: it reads each texel that a narrower one may read, so a place that it finds
   *  all in the sun or all in the shade is done after 16 reads. Another reads the same places once more, for the high casters alone: their share
   *  of the shade sets the width. Then come 16 more reads where some casters are low.
   *  (A comparison is the only read of the map that TypeShade has: Rule 10.5) */
  soft(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const s = this.mean(APART, 0., map, smp);
    if (s < 0.0005 || s > 0.9995) {
      return s;
    }
    const high = clamp((1. - this.mean(APART, HIGH, map, smp)) / (1. - s), 0., 1.);
    if (high > 0.99) {
      return s;
    }
    return this.mean(APART * high, 0., map, smp);
  }
  /** 16 reads over a pixel that spans more texels than the filter, four in each map. a, b: its sides (parts of the map) */
  over(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const least = 2. * HALF / this.size;
    const p = a * max(1., least / max(length(a), 0.0000001));
    const q = b * max(1., least / max(length(b), 0.0000001));
    let s = 0.;
    for (let i: u32 = 0; i < 16; i++) {
      const k = i & 3;
      const c = vec2(f32((i * 7) & 15), f32(i)) / 16. - 0.46875;
      s = s + 0.0625 * textureSampleCompareLevel(map, smp, vec2(this.u[k], this.v[k]) / this.size + p * c.x + q * c.y, i32(this.layer[k]), this.ref[k]);
    }
    return s;
  }
}
