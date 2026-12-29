"use typeshade";

// The share of the sun's disc that a place sees, by one rule for every caster (docs/sun-rays.md). The edge of a shadow is as wide as the way to its caster makes it. That way comes from a
// small map of the casters (casters.shade.ts), which also tells where no caster is near the light and where casters hide all of it. There the shadow map is not read at all. Else a
// few reads lie over the disc, at other places in each frame, and the temporal filter gathers them.
// A height here is metres up the light, from the plane of the eye.
import { SunSpot } from "./lib-sun.shade.ts";
import { Disc } from "./math/disc.shade.ts";

/** the tangent of half the sun's width */
export const HALF = 0.004625;
/** the height of a caster that is not there */
export const NONE = -1000.;
// The least width of an edge, in texels: the grid of the map shows below it
const LEAST = 0.25;
// The edge of the high casters is this part of what their mean height makes it: the lower ones of them make more of the edges of a gap (measured against exact pictures, docs/sun-rays.md)
const NARROW = 0.85;
// So little counts what the wide reads tell of the low casters, where the crowns hide a part of the narrow reads (parts of the reads)
const GUESS = 0.1;
// So many of the narrow reads that no high caster hides tell enough of the low ones alone
const SURE = 0.5;

/** The casters round a place, in two groups: a low one and a high one, parted half way up from the ground to the highest. The map has two layers of four numbers */
export class Casters {
  high: f32;     // the highest one that may hide the sun from the ground here
  cover: f32;    // the lowest of those that hide the whole disc, NONE where the sky shows between them
  mean: f32;     // the mean of the high group
  split: f32;    // where the high group begins

  static at(map: texture_2d_array<f32>, smp: sampler, uv: vec2): Casters {
    const c = textureSampleLevel(map, smp, uv, 0, 0.);
    return { high: c.x, cover: c.y, mean: c.z, split: c.w };
  }
}
/** the low group */
export class LowCasters {
  high: f32;     // the highest of them
  mean: f32;
  lowTop: f32;   // over this height there is none of them
  top: f32;      // nor any other caster

  static at(map: texture_2d_array<f32>, smp: sampler, uv: vec2): LowCasters {
    const c = textureSampleLevel(map, smp, uv, 1, 0.);
    return { high: c.x, mean: c.y, lowTop: c.z, top: c.w };
  }
}
/** The light with the low casters. high: the share of the wide reads that no high caster hides, bare: that no caster hides at all. both, clear: the same two of the narrow reads, both the one
 *  with no caster at all. A texel of the map holds its highest caster alone, so a read that a high one hides does not tell of the low ones: the other reads do. Where all are hidden the wide
 *  ones stand in, and so the light keeps its mean */
export function lightOf(high: f32, bare: f32, both: f32, clear: f32): f32 {
  const guess = GUESS * max(1. - clear / SURE, 0.);
  return (high * both + guess * bare) / max(clear + guess, 0.0001);
}

/** The reads for a question about the disc (Frame was.z). 0: the frame has another way for its shadow */
export function coneReads(edge: f32): u32 {
  return select(0, u32(edge - 0.5), edge > 1.5);
}

/** Who asks for the light of a place */
export class SunAsk {
  turn: f32;     // another number for each frame, by even steps (Frame jit.z)
  reads: u32;    // for the high casters: 4 or 8
  parts: bool;   // whether the two groups are asked apart. Without it the low casters have an edge as wide as the high ones: enough for a leaf
  a: vec2;       // the sides of what the pixel spans (parts of the map). 0: it is small
  b: vec2;
}
/** the light of a place, and what it took */
export class Sunlight {
  share: f32;    // of the sun
  reads: u32;    // of the shadow map
}

// The steepest surface that the reads go along: metres up the light a metre across it
const STEEP = 6.;
// SunSpot at moves the spot 1.8 texels off the surface. A quarter of that is left for the grain of the map
const MOVED = 1.35;

/** The cone from a place to the sun's disc */
export class SunCone {
  spot: SunSpot;
  tilt: vec2;    // how much nearer to the sun the surface gets along the map's u and v (depth). What lies below it there hides nothing of the sun: a trunk does not shade itself
  over: f32;     // how much nearer to the sun than the surface the spot lies already, at least (depth)
  place: f32;    // the height of the place
  // Two numbers from 0 to 1, that go on by even steps from frame to frame. All pixels of a frame have the same. With a start of its own each pixel keeps a rest that the filter leaves, and
  // the eye sees these as a pattern. So the reads of a frame have to be enough for an even edge (docs/sun-rays.md)
  way: Disc;     // the direction of the first pair of reads
  own: f32;      // how far out they lie
  odd: bool;     // which half of the pairs is asked, where one is enough
  a: vec2;       // the sides of the pixel (SunAsk)
  b: vec2;

  /** map, n: the matrix of the map, and the normal of the surface */
  static at(spot: SunSpot, map: mat4, n: vec3, ask: SunAsk): SunCone {
    return { spot: spot, tilt: SunCone.along(map, n), over: SunCone.above(map, n, spot.texel), place: (0.5 - spot.ref) / spot.metre, way: Disc.turned(0.5 * ask.turn), own: fract(6. * ask.turn), odd: fract(10. * ask.turn) >= 0.5, a: ask.a, b: ask.b };
  }
  /** How much nearer to the sun a surface with the normal n gets along the map's u and v. The map is as wide as it is high */
  static along(map: mat4, n: vec3): vec2 {
    const u = vec3(map[0].x, map[1].x, map[2].x);
    const deep = vec3(map[0].z, map[1].z, map[2].z);
    // (what the clip space has of a metre up the light, over what it has of one across, squared)
    const rate = dot(deep, deep) / dot(u, u);
    const m = vec2(dot(n, u), -dot(n, vec3(map[0].y, map[1].y, map[2].y)));
    const to = dot(n, deep);
    return m * (select(-2., 2., to >= 0.) * rate / max(abs(to), length(m) * sqrt(rate) / STEEP));
  }
  /** How far up the light the spot lies over the surface with the normal n that it was moved off (SunSpot at) (depth) */
  static above(map: mat4, n: vec3, texel: f32): f32 {
    const deep = vec3(map[0].z, map[1].z, map[2].z);
    return MOVED * texel * dot(deep, deep) / max(abs(dot(n, deep)), 0.1 * length(deep));
  }
  /** how wide the edge of a caster at the height `mean` is: from its middle to its rim (texels) */
  radius(mean: f32): f32 {
    const wide = HALF * max(mean - this.place, 0.) / this.spot.texel;
    return sqrt(wide * wide + LEAST * LEAST);
  }
  /** Where the k-th pair of reads over the disc lies: one read there, the other across the middle (parts of the map). So where the light goes evenly from bright to dark each pair has the light
   *  of the middle. way: its direction, pairs: how many there are, r: from the middle of the disc to its rim (texels) */
  spread(way: Disc, k: u32, pairs: u32, r: f32): vec2 {
    const z = fract(this.own + 0.5 * f32(k));
    return way.within(k, pairs, z) * (r / this.spot.size) + this.a * (fract(z + 0.618034 * f32(k)) - 0.5) + this.b * ((f32(k) + this.own) / f32(pairs) - 0.5);
  }
  /** a pair of reads: the share of the texels there with no caster over the height with the depth `ref`, and none over the surface */
  pair(off: vec2, ref: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const up = dot(off, this.tilt);
    return 0.5 * (textureSampleCompareLevel(map, smp, this.spot.uv + off, this.spot.layer, min(ref, this.spot.ref - max(up - this.over, 0.)))
                + textureSampleCompareLevel(map, smp, this.spot.uv - off, this.spot.layer, min(ref, this.spot.ref + min(up + this.over, 0.))));
  }
  /** the share of the sun, by the casters round the place */
  light(n: u32, parts: bool, c: Casters, low: LowCasters, map: texture_depth_2d_array, smp: sampler_comparison): Sunlight {
    // (up in a crown some of the group lie below the place: those above it are half way to the highest, on the mean)
    const far = mix(this.place, max(c.mean, 0.5 * (this.place + low.top)), NARROW);
    // (the next tiles may have in the low group what this one has in the high one. So where there is no low group the reads ask for the casters far below the split too)
    const whole = !parts || low.lowTop <= this.place || c.split <= this.place;
    const split = 0.5 - c.split * this.spot.metre;
    const above = select(select(split, mix(this.spot.ref, min(split, this.spot.ref), 0.5), whole), this.spot.ref, !parts);
    const r = this.radius(far);
    const pairs = n / 2;
    const next = this.way.quarter();
    let one = this.spread(this.way, 0, pairs, r);
    let two = this.spread(next, 1, pairs, r);
    let share = 0.5 * (this.pair(one, above, map, smp) + this.pair(two, above, map, smp));
    if (n > 4) {
      const three = this.spread(this.way.eighth(), 2, pairs, r);
      const four = this.spread(next.eighth(), 3, pairs, r);
      share = 0.5 * share + 0.25 * (this.pair(three, above, map, smp) + this.pair(four, above, map, smp));
      one = select(one, two, this.odd);
      two = select(three, four, this.odd);
    }
    if (whole) {
      return { share: share, reads: n };
    }
    const bare = 0.5 * (this.pair(one, this.spot.ref, map, smp) + this.pair(two, this.spot.ref, map, smp));
    // (two pairs over the smaller disc, each asked for both)
    const s = this.radius(max(low.mean, 0.5 * (this.place + low.lowTop)));
    const near = this.spread(this.way, 0, 2, s);
    const by = this.spread(next, 1, 2, s);
    const both = 0.5 * (this.pair(near, this.spot.ref, map, smp) + this.pair(by, this.spot.ref, map, smp));
    const clear = 0.5 * (this.pair(near, split, map, smp) + this.pair(by, split, map, smp));
    return { share: lightOf(share, bare, both, clear), reads: n + 12 };
  }
}
/** The share of the sun at the spot, for a surface with the normal n. map: the matrix of the shadow map. No read of it where no caster is near the light or where the casters hide all of it,
 *  ask.reads where all casters are of one group, else twelve more. All reads of a place start at once, with no loop and no step that waits for another: on the graphics card
 *  that is half of what the question costs */
export function sunLight(spot: SunSpot, map: mat4, n: vec3, ask: SunAsk, casters: texture_2d_array<f32>, lin: sampler, shadows: texture_depth_2d_array, smp: sampler_comparison): Sunlight {
  const c = Casters.at(casters, lin, spot.uv);
  const low = LowCasters.at(casters, lin, spot.uv);
  const place = (0.5 - spot.ref) / spot.metre;
  if (low.top <= place) {
    return { share: 1., reads: 0 };
  }
  if (c.cover > place) {
    return { share: 0., reads: 0 };
  }
  return SunCone.at(spot, map, n, ask).light(ask.reads, ask.parts, c, low, shadows, smp);
}
