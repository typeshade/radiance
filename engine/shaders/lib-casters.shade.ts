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
// So little of the high reads says the statistic of the map, where the crowns hide a part of the low casters (parts of the reads)
const GUESS = 0.1;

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
  open: f32;     // the share of the places that no high caster hides which have no low one

  static at(map: texture_2d_array<f32>, smp: sampler, uv: vec2): LowCasters {
    const c = textureSampleLevel(map, smp, uv, 1, 0.);
    return { high: c.x, mean: c.y, open: c.z };
  }
  /** The share of the light they leave. both: the share of some reads with no caster at all, clear: with no high one */
  share(both: f32, clear: f32): f32 {
    const guess = GUESS * (1. - clear);
    return min((both + guess * this.open) / max(clear + guess, 0.0001), 1.);
  }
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

/** The cone from a place to the sun's disc */
export class SunCone {
  spot: SunSpot;
  place: f32;    // the height of the place
  noise: f32;    // 0 to 1, another one for each pixel and frame
  own: f32;      // 0 to 1, the pixel's own: neighbours with the same noise do not read at the same place, or lines show
  a: vec2;       // the sides of what the pixel spans in the map (texels). 0: it is small
  b: vec2;

  static at(spot: SunSpot, pixel: vec2, turn: f32): SunCone {
    return { spot: spot, place: (0.5 - spot.ref) / spot.metre, noise: interleaved(pixel, turn), own: interleaved(pixel.yx + 31., 0.), a: vec2(0.), b: vec2(0.) };
  }
  /** for the point `world` of the picture that right, up and fwd (Frame camRight, camUp, camFwd) look at. turn: another noise for each frame (Frame jit.z) */
  static of(spot: SunSpot, world: vec3, eye: vec3, right: vec4, up: vec4, fwd: vec3, turn: f32): SunCone {
    // (metres a pixel spans at the point, and the pixel, from the middle of the picture. The noise takes any part of a pixel, if it is the same for all)
    const to = world - eye;
    const span = max(-up.w * dot(to, fwd), 0.000001);
    return SunCone.at(spot, vec2(dot(to, right.xyz) / length(right.xyz), -dot(to, up.xyz) / length(up.xyz)) / span + 4096., turn);
  }
  /** a pixel that spans many texels. a, b: its sides (parts of the map) */
  over(a: vec2, b: vec2): SunCone {
    return { spot: this.spot, place: this.place, noise: this.noise, own: this.own, a: a * this.spot.size, b: b * this.spot.size };
  }
  /** how wide the edge of a caster at the height `mean` is: from its middle to its rim (texels) */
  radius(mean: f32): f32 {
    const wide = HALF * max(mean - this.place, 0.) / this.spot.texel;
    return sqrt(wide * wide + LEAST * LEAST);
  }
  /** Of n reads over the disc (an even number), the share with no caster over `above`. mean: how high the casters are */
  open(n: u32, mean: f32, above: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const r = this.radius(mean);
    const ref = 0.5 - max(above, this.place) * this.spot.metre;
    let disc = Disc.turned(this.noise);
    let s = 0.;
    // Two by two, one across the middle from the other. So where the light goes evenly from bright to dark each pair has the light of the middle, and the reads of a frame differ little from
    // those of the next
    const pairs = n / 2;
    for (let k: u32 = 0; k < pairs; k++) {
      const z = fract(7. * this.noise + this.own + 0.5 * f32(k));
      const off = (disc.within(k, pairs, z) * r + this.a * (fract(z + 5. * this.noise) - 0.5) + this.b * ((f32(k) + this.own) / f32(pairs) - 0.5)) / this.spot.size;
      s = s + textureSampleCompareLevel(map, smp, this.spot.uv + off, this.spot.layer, ref) + textureSampleCompareLevel(map, smp, this.spot.uv - off, this.spot.layer, ref);
      disc = disc.quarter();
    }
    return s / f32(2 * pairs);
  }
  /** The share of the sun, with n reads for each question. None where no caster is near the light or where the casters hide all of it, n where all casters are of one group, else up to 3 n */
  light(n: u32, casters: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): Sunlight {
    const c = Casters.at(casters, lin, this.spot.uv);
    if (c.high <= this.place) {
      return { share: 1., reads: 0 };
    }
    if (c.cover > this.place) {
      return { share: 0., reads: 0 };
    }
    // (up in a crown some of the group lie below the place: those above it are half way to the highest, on the mean)
    const share = this.open(n, max(c.mean, 0.5 * (this.place + c.high)), c.split, map, smp);
    if (share <= 0. || c.split <= this.place) {
      return { share: share, reads: n };
    }
    const low = LowCasters.at(casters, lin, this.spot.uv);
    if (low.high <= this.place) {
      return { share: share, reads: n };
    }
    const mean = max(low.mean, 0.5 * (this.place + low.high));
    const both = this.open(n, mean, this.place, map, smp);
    if (both >= 1.) {
      return { share: share, reads: 2 * n };
    }
    // A texel holds its highest caster alone. So the reads that a high one hides do not tell of the low ones: the others do, and the map of the casters where there are none
    const clear = this.open(n, mean, c.split, map, smp);
    return { share: share * low.share(both, clear), reads: 3 * n };
  }
}
