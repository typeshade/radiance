"use typeshade";

// The sun's shadow on a surface: the place in a shadow map, and the ways to read it. Each surface chooses its way (design record 0113, section 12).
// The soft way is that of percentage closer soft shadows (Fernando 2005): the wider the higher the caster is, as the sun is no point.
import { Quarters } from "./math/quarters.shade.ts";
import { Taps } from "./math/spline.shade.ts";

/** Where the soft filter reads the four near maps (src/frame/near-maps.ts), in texels from the asked place: first at FIRST, one read a map. At the edge of a low caster two more a map, at
 *  LOW_OUT and LOW_IN. These come in over SEAM of the light of the first ones, so no line shows where they begin. FIRST is as far out as it can be with no gap in the middle: past it a thin
 *  blade, or a small spot of light, is missed. The filter is as wide as the edge of a caster 9 m up the light. A real edge at a low plant is narrower, but then the texels show.
 *  The casters more than TALL metres up the light from the ground are the crown map's. tools/sun measures it, and docs/sun-shadow.md has the numbers. */
export const FIRST = vec2(1.1, 0.45);
const LOW_OUT = vec2(-0.24, -0.62);
const LOW_IN = vec2(-0.08, 0.41);
export const TALL = 6.;
export const SEAM = 0.12;
export const EDGE = 0.1;     // (where the further reads would count for less than that, they are left out)
// So little of the sun is none: a place in the shade then takes no reads. Crown lightOf goes down to it with no step. (Cut off, it shows as a hard rim: beside a deep shade 0.004 of
// the sun is 11 of 255 levels)
const DARK = 0.004;
// Where the crowns leave less of the sun, a few reads tell less of what the whole disc sees, and the squares of the crowns show in them. So the shares of the crown map count for more: up to
// DIM of the sun they alone, and no read is taken. From CLEAR on the reads alone
export const DIM = 0.08;
const CLEAR = 0.6;
// The filter of the low casters is as wide as the edge of a caster 9 m up the light. So where the casters of the crown map hang no higher (metres up the light), their light comes from it too
const LOWEST = 7.;
const HIGHER = 12.;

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
  mid: vec2;     // where the world's origin lies in the map, from its middle (parts of the map)

  /** The point world of a surface with the normal n, in the map with the matrix `map`. bias: the depth it is moved toward the sun */
  static at(map: mat4, world: vec3, n: vec3, texel: f32, size: f32, bias: f32, layer: i32): SunSpot {
    const c = map * vec4(world + n * (texel * 1.8), 1.);
    return { uv: c.xy * vec2(0.5, -0.5) + 0.5, ref: c.z - bias, size: size, texel: texel, metre: length(vec3(map[0].z, map[1].z, map[2].z)), layer: layer, mid: map[3].xy * vec2(0.5, -0.5) };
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

/** What the crown map has at a place (crowns.shade.ts) */
export class Crown {
  sun: f32;      // the share of the sun's disc seen past the casters more than TALL metres up the light from the ground
  over: f32;     // metres up the light from the ground to the place
  uv: vec2;
  wide: f32;     // 1: the casters that the map counts hang high there, 0: about as low as TALL, or there is none

  static at(spot: SunSpot, crownTex: texture_2d_array<f32>, smp: sampler): Crown {
    const uv = spot.uv - Crown.shift(spot.mid, f32(textureDimensions(crownTex, 0).x));
    const c = textureSampleLevel(crownTex, smp, uv, 0, 0.);
    return { sun: Crown.lightOf(c.x), over: c.y - (spot.ref - 0.5) / spot.metre, uv: uv, wide: smoothstep(LOWEST, HIGHER, c.z) };
  }
  /** the light of a share of the sun: none up to DARK, and little less than the share where there is more (1/10 of DARK at ten times DARK) */
  static lightOf(share: f32): f32 {
    return max(share - DARK * DARK / max(share, DARK), 0.);
  }
  /** How far the texels of the crown map lie from those of a grid over the near map (parts of the map). They stand still in the world, and the near map moves by parts
   *  of its texels from frame to frame. mid: SunSpot mid, n: texels a side */
  static shift(mid: vec2, n: f32): vec2 {
    return fract(mid * n) / n;
  }
  /** whether no caster that the map counts may lie below the place */
  under(): bool {
    return this.over <= 0.8 * TALL;
  }
  /** how far the map serves the place: all of it near the ground, not at all where a caster the map counts may lie below the place */
  part(): f32 {
    return (1. - smoothstep(0.8 * TALL, 0.97 * TALL, this.over)) * this.wide;
  }
  /** how much the reads of the near maps count: not at all up to DIM of the sun, alone from CLEAR on */
  told(): f32 {
    const t = clamp((CLEAR - this.sun) / (CLEAR - DIM), 0., 1.);
    return 1. - t * t;
  }
  /** The share of the light that the low casters above a place leave, `over` metres up the light from the ground. free: the shares of the crown map with no caster above 0.12 m and 1/4, 1/2 and 3/4 of TALL.
   *  Between two of them the share goes straight. solid: the place lies on a thing that is itself a caster of its height (a log). Then the first of these heights that is over the place
   *  and what it stands on counts, for as many casters as the way from the place up to TALL has */
  static open(free: vec4, over: f32, solid: bool): f32 {
    if (!solid) {
      const past = clamp((vec4(over) - vec4(0.12, 0.25 * TALL, 0.5 * TALL, 0.75 * TALL)) / vec4(0.25 * TALL - 0.12, 0.25 * TALL, 0.25 * TALL, 0.25 * TALL), vec4(0.), vec4(1.));
      return mix(mix(mix(mix(free.x, free.y, past.x), free.z, past.y), free.w, past.z), 1., past.w);
    }
    const up = smoothstep(vec4(0.2, 0.16 * TALL, 0.41 * TALL, 0.66 * TALL), vec4(0.5, 0.21 * TALL, 0.46 * TALL, 0.71 * TALL), vec4(over));
    const shade = (1. - free) * vec4(1., (TALL - over) / (0.75 * TALL), (TALL - over) / (0.5 * TALL), (TALL - over) / (0.25 * TALL));
    return 1. - clamp(mix(mix(mix(shade.x, shade.y, up.x), shade.z, up.y), shade.w, up.z) * (1. - up.w), 0., 1.);
  }
  /** The light with the low casters. first: the share of some reads that no caster hides, clear: the share of them that no crown hides. The crown map stands in as far as the crowns hide
   *  the reads, or the sun (told) */
  lit(first: f32, clear: f32, solid: bool, crownTex: texture_2d_array<f32>, smp: sampler): f32 {
    const told = this.told();
    const guess = 1. - told + 0.1 * (1. - clear);
    if (guess < 0.0001) {
      return this.sun * first;
    }
    return this.sun * min((told * first + guess * Crown.open(textureSampleLevel(crownTex, smp, this.uv, 1, 0.), this.over, solid)) / (told * clear + guess), 1.);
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
    return this.past(at, vec4(up * this.metre), map, smp);
  }
  /** the same, for the casters more than `up` (depth, by map) over the place */
  past(at: Quarters, up: vec4, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const x = (this.u + at.x) / this.size;
    const y = (this.v + at.y) / this.size;
    const ref = this.ref - up;
    return 0.25 * (textureSampleCompareLevel(map, smp, vec2(x.x, y.x), i32(this.layer.x), ref.x) + textureSampleCompareLevel(map, smp, vec2(x.y, y.y), i32(this.layer.y), ref.y)
      + textureSampleCompareLevel(map, smp, vec2(x.z, y.z), i32(this.layer.z), ref.z) + textureSampleCompareLevel(map, smp, vec2(x.w, y.w), i32(this.layer.w), ref.w));
  }
  /** One read of two maps for the places as they are (x), and one of the same two for the casters more than `up` metres up the light alone (y) */
  pair(up: f32, map: texture_depth_2d_array, smp: sampler_comparison): vec2 {
    const a = vec2(this.u.x, this.v.x) / this.size;
    const b = vec2(this.u.y, this.v.y) / this.size;
    const lift = up * this.metre;
    return 0.5 * vec2(textureSampleCompareLevel(map, smp, a, i32(this.layer.x), this.ref.x) + textureSampleCompareLevel(map, smp, b, i32(this.layer.y), this.ref.y),
      textureSampleCompareLevel(map, smp, a, i32(this.layer.x), this.ref.x - lift) + textureSampleCompareLevel(map, smp, b, i32(this.layer.y), this.ref.y - lift));
  }
  /** a leaf: it moves itself, and is small on the screen. Four reads, none where the crowns let little light through */
  leaf(crown: Crown, crownTex: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    if (crown.sun <= 0. && crown.under()) {
      return 0.;
    }
    const part = crown.part();
    if (part <= 0.) {
      return this.read(Quarters.of(vec2(0.)), 0., map, smp);
    }
    if (part >= 1. && crown.sun <= DIM) {
      return crown.lit(0., 0., false, crownTex, lin);
    }
    const p = this.pair(TALL - crown.over, map, smp);
    return mix(p.x, crown.lit(p.x, p.y, false, crownTex, lin), part);
  }
  /** As wide as the sun makes it. Near the ground the crowns' light comes from their map, and the reads are for the low casters: none where the crowns let little light through, 4 in the sun, 8 where
   *  something hides it, 16 at the edge of a low caster. High in a crown all casters are low ones: 4 reads, 12 at an edge */
  soft(crown: Crown, crownTex: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    return this.seen(crown, Quarters.of(FIRST), Quarters.of(LOW_OUT), Quarters.of(LOW_IN), crownTex, lin, map, smp);
  }
  /** A pixel that spans many texels. a, b: its sides (parts of the map). The reads lie all over it, and about as far out as those of `soft` */
  over(crown: Crown, a: vec2, b: vec2, crownTex: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const p = a * this.size;
    const q = b * this.size;
    return this.seen(crown, Quarters.of(FIRST).over(p, q, false), Quarters.of(LOW_OUT).over(p, q, true), Quarters.of(LOW_IN).over(p, q, false), crownTex, lin, map, smp);
  }
  /** a: the first reads, b and c: those at an edge */
  seen(crown: Crown, a: Quarters, b: Quarters, c: Quarters, crownTex: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    if (crown.sun <= 0. && crown.under()) {
      return 0.;
    }
    const part = crown.part();
    if (part >= 1. && crown.sun <= DIM) {
      return crown.lit(0., 0., true, crownTex, lin);
    }
    const first = this.read(a, 0., map, smp);
    if (first > 0.9995) {
      if (part <= 0.) {
        return 1.;
      }
      return mix(1., crown.lit(1., 1., true, crownTex, lin), part);
    }
    let clear = 1.;
    if (part > 0.) {
      clear = this.read(a, TALL - crown.over, map, smp);
    }
    // (the edge of a low caster, where crowns hide little of it, and of the sun)
    const free = mix(1., clear, part);
    const edge = smoothstep(0.5, 1., free) * smoothstep(0., SEAM, min(first, free - first)) * mix(1., crown.told(), part);
    let s = first;
    if (edge > EDGE) {
      s = mix(first, 0.5 * (this.read(b, 0., map, smp) + this.read(c, 0., map, smp)), 2. / 3. * (edge - EDGE) / (1. - EDGE));
    }
    if (part <= 0.) {
      return s;
    }
    return mix(s, crown.lit(s, clear, true, crownTex, lin), part);
  }
}
