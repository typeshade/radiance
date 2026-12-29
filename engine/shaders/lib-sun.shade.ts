"use typeshade";

// The sun's shadow on a surface: the place in a shadow map, and the ways to read it. Each surface chooses its way (design record 0113, section 12).
// The soft way is that of percentage closer soft shadows (Fernando 2005): the wider the higher the caster is, as the sun is no point.
import { SoftRow, spread4 } from "./math/penumbra.shade.ts";
import { Taps } from "./math/spline.shade.ts";

/** Half the width of the soft filter (texels), by the height of the caster over the surface along the light: LEAST where they touch, as sharp as the
 *  narrow filter of four reads, and MOST from HIGH metres on. The sun alone (0.53 degrees) makes an edge as wide as MOST at 23 m, with texels of
 *  3.1 cm. The filter is wider below that: the map has a leaf in whole texels, and a narrow filter shows each step of a leaf in the wind
 *  (tools/sun measures it). */
const LEAST = 1.75;
const MOST = 3.5;
const HIGH = 3.;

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

  /** Half the width of the shadow's edge here (texels), by the mean height of the casters round the place. shaded: the share of them in the
   *  widest filter. Each read asks for casters above a height of its own, and the 16 heights lie evenly between 0 and HIGH. So the share of the
   *  reads that still find one is the mean height over HIGH. (A comparison is the only read of the map that TypeShade has: Rule 10.5) */
  edge(shaded: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const u = SoftRow.around(this.uv.x * this.size, MOST);
    const v = SoftRow.around(this.uv.y * this.size, MOST);
    let above = 0.;
    for (let j: u32 = 0; j < 4; j++) {
      for (let i: u32 = 0; i < 4; i++) {
        const ref = this.ref - HIGH * spread4(i, j) / this.deep;
        above = above + u.w[i] * v.w[j] * (1. - textureSampleCompareLevel(map, smp, vec2(u.at[i], v.at[j]) / this.size, this.layer, ref));
      }
    }
    return mix(LEAST, MOST, clamp(above / shaded, 0., 1.));
  }
  /** the filter of half the width r (texels, up to 3.5): at most 16 reads */
  filtered(r: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const u = SoftRow.around(this.uv.x * this.size, r);
    const v = SoftRow.around(this.uv.y * this.size, r);
    let s = 0.;
    for (let j: u32 = 0; j < 4; j++) {
      if (v.w[j] > 0.) {
        for (let i: u32 = 0; i < 4; i++) {
          if (u.w[i] > 0.) {
            s = s + u.w[i] * v.w[j] * textureSampleCompareLevel(map, smp, vec2(u.at[i], v.at[j]) / this.size, this.layer, this.ref);
          }
        }
      }
    }
    return s;
  }
  /** As wide as the penumbra. The widest filter comes first: it reads each texel that a narrower one may read, so a place that it finds
   *  all in the sun or all in the shade is done after 16 reads. Another has 32, and up to 16 more where its caster is close */
  soft(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const s = this.filtered(MOST, map, smp);
    if (s < 0.0005 || s > 0.9995) {
      return s;
    }
    const r = this.edge(1. - s, map, smp);
    if (r > MOST - 0.01) {
      return s;
    }
    return this.filtered(r, map, smp);
  }
  /** The same for a pixel with the sides a and b, that spans more texels than the filter: eight reads over it, and over the penumbra */
  softOver(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const s = this.filtered(MOST, map, smp);
    const r = select(MOST, this.edge(max(1. - s, 0.0005), map, smp), s < 0.9995);
    const least = 1.5 * r / this.size;
    return this.over(a * max(1., least / max(length(a), 0.0000001)), b * max(1., least / max(length(b), 0.0000001)), map, smp);
  }
}
