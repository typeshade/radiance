"use typeshade";

// The share of the sun's disc that a place sees, by one rule for every caster (docs/sun-rays.md). The edge of a shadow is as wide as the way to its caster makes it. That way comes from a
// small map of the casters (casters.shade.ts), which also tells where no caster is near the light and where casters hide all of it. There the shadow map is not read at all. Else a
// few reads lie over the disc, at other places in each frame, and the temporal filter gathers them.
// A height here is metres up the light, from the plane of the eye.
import { SunSpot } from "./lib-sun.shade.ts";
import { Disc } from "./math/disc.shade.ts";
import { interleaved } from "./math/noise.shade.ts";

/** the tangent of half the sun's width */
export const HALF = 0.004625;
/** the height of a caster that is not there */
export const NONE = -1000.;
// The least width of an edge, in texels: the grid of the map shows below it
const LEAST = 0.25;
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

/** the light of a place, and what it took */
export class Sunlight {
  share: f32;    // of the sun
  reads: u32;    // of the shadow map
}

// Below so wide an edge (texels) one pair of reads tells as much as all of them: a read is itself two texels wide
const SMALL = 1.2;
// The steepest surface that the reads go along: metres up the light a metre across it
const STEEP = 6.;

/** The cone from a place to the sun's disc */
export class SunCone {
  spot: SunSpot;
  tilt: vec2;    // how far up the light the surface goes, a texel on in the map (metres). What lies below it there hides nothing of the sun: a trunk does not shade itself
  place: f32;    // the height of the place
  // Three numbers from 0 to 1. Each pixel begins with its own, and goes on by the same steps from frame to frame. So the frames of a pixel lie more even over the disc than random ones, and
  // the filtered light has half the grain (docs/sun-rays.md)
  noise: f32;    // the angle of the reads
  own: f32;      // how far out they lie
  pick: f32;     // which pair is asked, where one is enough
  a: vec2;       // the sides of what the pixel spans in the map (texels). 0: it is small
  b: vec2;

  /** map, n: the matrix of the map, and the normal of the surface */
  static at(spot: SunSpot, map: mat4, n: vec3, pixel: vec2, turn: f32): SunCone {
    const far = interleaved(pixel.yx + 31., 0.);
    return { spot: spot, tilt: SunCone.along(map, n) * spot.texel, place: (0.5 - spot.ref) / spot.metre, noise: fract(interleaved(pixel, 0.) + turn), own: fract(far + 6. * turn), pick: fract(7.3 * far + 10. * turn), a: vec2(0.), b: vec2(0.) };
  }
  /** for the point `world` of the picture that right, up and fwd (Frame camRight, camUp, camFwd) look at. turn: another noise for each frame (Frame jit.z) */
  static of(spot: SunSpot, map: mat4, n: vec3, world: vec3, eye: vec3, right: vec4, up: vec4, fwd: vec3, turn: f32): SunCone {
    // (metres a pixel spans at the point, and the pixel, from the middle of the picture. The noise takes any part of a pixel, if it is the same for all)
    const to = world - eye;
    const span = max(-up.w * dot(to, fwd), 0.000001);
    return SunCone.at(spot, map, n, vec2(dot(to, right.xyz) / length(right.xyz), -dot(to, up.xyz) / length(up.xyz)) / span + 4096., turn);
  }
  /** how a surface with the normal n goes up the light along the map's u and v (metres a metre) */
  static along(map: mat4, n: vec3): vec2 {
    const u = vec3(map[0].x, map[1].x, map[2].x);
    const v = vec3(map[0].y, map[1].y, map[2].y);
    const deep = vec3(map[0].z, map[1].z, map[2].z);
    const to = dot(n, deep) / length(deep);
    const up = vec2(dot(n, u) / length(u), -dot(n, v) / length(v)) * (select(-1., 1., to >= 0.) / max(abs(to), 0.0001));
    return up * min(1., STEEP / max(length(up), 0.0001));
  }
  /** a pixel that spans many texels. a, b: its sides (parts of the map) */
  over(a: vec2, b: vec2): SunCone {
    return { spot: this.spot, tilt: this.tilt, place: this.place, noise: this.noise, own: this.own, pick: this.pick, a: a * this.spot.size, b: b * this.spot.size };
  }
  /** how wide the edge of a caster at the height `mean` is: from its middle to its rim (texels) */
  radius(mean: f32): f32 {
    const wide = HALF * max(mean - this.place, 0.) / this.spot.texel;
    return sqrt(wide * wide + LEAST * LEAST);
  }
  /** one read `off` texels from the place: the share of the four texels there with no caster over `above`, and over the surface */
  read(off: vec2, above: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const up = max(above, this.place + max(dot(off, this.tilt), 0.));
    return textureSampleCompareLevel(map, smp, this.spot.uv + off / this.spot.size, this.spot.layer, 0.5 - up * this.spot.metre);
  }
  /** The share of some reads over the disc with no caster over `above`. The disc has a number of pairs of reads, of which the reads are `count` from the first one on. mean: how high the
   *  casters are */
  open(pairs: u32, first: u32, count: u32, mean: f32, above: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const r = this.radius(mean);
    let disc = Disc.turned(0.5 * this.noise + 0.25 * f32(first));
    let s = 0.;
    // Two by two, one across the middle from the other. So where the light goes evenly from bright to dark each pair has the light of the middle, and the reads of a frame differ little from
    // those of the next
    for (let k = first; k < first + count; k++) {
      const z = fract(this.own + 0.5 * f32(k));
      const off = disc.within(k, pairs, z) * r + this.a * (fract(z + 5. * this.noise) - 0.5) + this.b * ((f32(k) + this.own) / f32(pairs) - 0.5);
      s = s + this.read(off, above, map, smp) + this.read(-off, above, map, smp);
      disc = disc.quarter();
    }
    return s / f32(2 * count);
  }
  /** The share of the sun, with n reads for each question. None where no caster is near the light or where the casters hide all of it, n where all casters are of one group, else up to 3 n + 2 */
  light(n: u32, casters: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): Sunlight {
    const c = Casters.at(casters, lin, this.spot.uv);
    const low = LowCasters.at(casters, lin, this.spot.uv);
    if (low.top <= this.place) {
      return { share: 1., reads: 0 };
    }
    if (c.cover > this.place) {
      return { share: 0., reads: 0 };
    }
    // (up in a crown some of the group lie below the place: those above it are half way to the highest, on the mean)
    const far = max(c.mean, 0.5 * (this.place + low.top));
    // (the next tiles may have in the low group what this one has in the high one. So where there is no low group the reads ask for the casters far below the split too)
    const pairs = n / 2;
    const one = low.lowTop <= this.place || c.split <= this.place;
    const share = this.open(pairs, 0, pairs, far, select(c.split, mix(this.place, max(c.split, this.place), 0.5), one), map, smp);
    if (one || share <= 0.) {
      return { share: share, reads: n };
    }
    const mean = max(low.mean, 0.5 * (this.place + low.lowTop));
    const few = select(pairs, 1, this.radius(mean) < SMALL);
    const both = this.open(few, 0, few, mean, this.place, map, smp);
    if (both >= 1.) {
      return { share: share, reads: n + 2 * few };
    }
    const clear = this.open(few, 0, few, mean, c.split, map, smp);
    if (clear >= SURE) {
      return { share: lightOf(share, 0., both, clear), reads: n + 4 * few };
    }
    // (one pair of the high reads is enough, any of them: the frames gather it)
    const any = u32(this.pick * f32(pairs));
    return { share: lightOf(share, this.open(pairs, any, 1, far, this.place, map, smp), both, clear), reads: n + 4 * few + 2 };
  }
}
