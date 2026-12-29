"use typeshade";

// The share of the sun's disc that a place sees, by one rule for every caster (docs/sun-rays.md). The edge of a shadow is as wide as the way to its caster makes it. That way comes from a
// small map of the casters (casters.shade.ts), which also tells where no caster is near the light and where casters hide all of it. There the shadow map is not read at all. Else a
// few reads lie over the disc, spread over the four near maps. They lie the same way in every pixel and in every frame. So no pixel differs from the next one by its reads alone, and nothing
// changes from frame to frame where nothing moves. The temporal filter has nothing to gather: it holds its history to the pixels round a place, and would show reads that differ.
// A height here is metres up the light, from the plane of the eye.
import { SunSpot, SunSpots } from "./lib-sun.shade.ts";
import { Disc } from "./math/disc.shade.ts";
import { Quarters } from "./math/quarters.shade.ts";

/** the tangent of half the sun's width */
export const HALF = 0.004625;
/** the height of a caster that is not there */
export const NONE = -1000.;
// The least width of an edge, in texels: the grid of the map shows below it
const LEAST = 1.;
// The edge of the high casters is this part of what their mean height makes it: the lower ones of them make more of the edges of a gap (measured against exact pictures, docs/sun-rays.md)
const NARROW = 0.85;
// Where high casters hide a part of the reads, the rest tell less of the low ones. What the tiles tell counts so much for each hidden part
const GUESS = 0.15;
const NOTHING = 0.0015;

/** The casters round a place, in two groups: a low one and a high one, parted half way up from the ground to the highest. The map has three layers of four numbers. A tile without the casters
 *  that a height is of has 0 there, and its share (near, some) is taken out of the mean of the four tiles round the place. Else a height falls to the ground over the last tile, and the edge of
 *  a shadow gets as narrow as at the ground */
export class Casters {
  hidden: f32;   // the share of the tiles where casters hide all of the disc
  cover: f32;    // the lowest of these casters, NONE where the sky shows between them. Where some of the tiles have none it lies far down
  mean: f32;     // the mean of the high group
  split: f32;    // where the high group begins
  near: f32;     // the share of the tiles with a caster near the light
  top: f32;      // over this height there is no caster
  some: f32;     // the share of the tiles with a low group
  lowTop: f32;   // over this height there is none of it

  static at(map: texture_2d_array<f32>, smp: sampler, uv: vec2): Casters {
    const a = textureSampleLevel(map, smp, uv, 0, 0.);
    const b = textureSampleLevel(map, smp, uv, 1, 0.);
    const all = 1. / max(b.x, 0.02);
    return { hidden: a.x, cover: a.y, mean: a.z * all, split: a.w * all, near: b.x, top: b.y, some: b.z, lowTop: b.w / max(b.z, 0.02) };
  }
  /** How much of the light is left by the tiles round the place that have all of it hidden. A step to them would show as a square */
  left(place: f32): f32 {
    const lowest = (this.cover - (1. - this.hidden) * NONE) / max(this.hidden, 0.1);
    return 1. - select(0., smoothstep(0.6, 1., this.hidden), lowest > place);
  }
}
/** the shares of the texels round a place that no caster of the high group hides (x), and that nothing hides from the ground (y), and the height of the ground (z) */
function openAt(map: texture_2d_array<f32>, smp: sampler, uv: vec2): vec3 {
  return textureSampleLevel(map, smp, uv, 2, 0.).xyz;
}
/** What the reads tell of the light of a place */
export class Told {
  high: f32;     // the share of the sun past the high casters
  free: f32;     // of all reads: the share that no caster hides, as far as they tell of the low casters
  clear: f32;    // of the same reads: the share that no high caster hides
  reads: f32;    // of the shadow map

  /** the low casters take nothing */
  static of(high: f32, reads: f32): Told {
    return { high: high, free: 1., clear: 1., reads: reads };
  }
  /** The share of the sun. Where no read tells of the low casters they take nothing, so no line shows where they begin */
  sun(): f32 {
    return clamp(this.high * (this.free + NOTHING) / (this.clear + NOTHING), 0., 1.);
  }
}

/** Who asks for the light of a place */
export class SunAsk {
  reads: u32;    // for the high casters: 4, 8 or 16
  parts: bool;   // whether the two groups are asked apart. Without it the low casters have an edge as wide as the high ones: enough for a leaf
  turn: f32;     // how far the reads are turned (parts of a quarter), and how far out each lies in its ring (0 to 1)
  out: f32;
  a: vec2;       // the sides of what the pixel spans (parts of the map). 0: it is small
  b: vec2;
}

// The steepest surface that the reads go along: metres up the light a metre across it
const STEEP = 6.;
// SunSpot at moves the spot 1.8 texels off the surface. A quarter of that is left for the grain of the map
const MOVED = 1.35;

// From so many texels between the middle of the disc and its rim on the tiles stand in for the reads of the shadow map, and from so many on they do alone
const FEW = 2.6;
const MANY = 3.6;
// What a read between four tiles adds to the square of that radius
const TENT = 10.7;
// The reads of the tiles lie at least so many texels from the middle: the four of them hide the squares
const ROUND = 2.2;

/** the depth of a metre along the light, in the map with this matrix */
function metreOf(map: mat4): f32 {
  return length(vec3(map[0].z, map[1].z, map[2].z));
}

/** The cone from a place to the sun's disc */
export class SunCone {
  spots: SunSpots;
  uv: vec2;      // the place in the map of the casters
  texel: f32;    // of the shadow map (metres)
  tilt: vec2;    // how much nearer to the sun the surface gets along the map's u and v (depth a texel). What lies below it there hides nothing of the sun: a trunk does not shade itself
  over: f32;     // how much nearer to the sun than the surface the spot lies already, at least (depth)
  metre: f32;    // the depth of a metre along the light
  place: f32;    // the height of the place
  turn: f32;     // as in SunAsk
  out: f32;
  a: vec2;       // the sides of the pixel (texels)
  b: vec2;

  /** map, n: the matrix of the map, and the normal of the surface */
  static at(spot: SunSpot, spots: SunSpots, map: mat4, n: vec3, ask: SunAsk): SunCone {
    const metre = metreOf(map);
    return { spots: spots, uv: spot.uv, texel: spot.texel, tilt: SunCone.along(map, n) / spot.size, over: SunCone.above(map, n, spot.texel), metre: metre, place: (0.5 - spot.ref) / metre, turn: 0.25 * ask.turn, out: ask.out, a: ask.a * spot.size, b: ask.b * spot.size };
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
    const wide = HALF * max(mean - this.place, 0.) / this.texel;
    return sqrt(wide * wide + LEAST * LEAST);
  }
  /** The k-th four of `fours` that lie evenly over the disc (texels). Each four lies on a ring of its own, turned from the last. turn: how far (parts of a turn), r: from the middle of the disc
   *  to its rim */
  ring(k: u32, fours: u32, turn: f32, r: f32): Quarters {
    return Quarters.of(Disc.turned(this.turn + turn).within(k, this.out, fours) * r).over(this.a, this.b, (k & 1) == 1);
  }
  /** four reads, one of each map: the share with no caster more than `up` (depth) over the spot, and none over the surface */
  read(at: Quarters, up: f32, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    return this.spots.raised(max(vec4(up), at.x * this.tilt.x + at.y * this.tilt.y - this.over)).read(at.x, at.y, map, smp);
  }
  /** the light of the place, by the casters round it */
  light(n: u32, parts: bool, c: Casters, casters: texture_2d_array<f32>, lin: sampler, map: texture_depth_2d_array, smp: sampler_comparison): Told {
    // (up in a crown some of the group lie below the place: those above it are half way to the highest, on the mean)
    const far = mix(this.place, max(c.mean, 0.5 * (this.place + c.top)), NARROW);
    // (the next tiles may have in the low group what this one has in the high one. So where there is no low group the reads ask for the casters far below the split too)
    const low = select(0., smoothstep(0., 0.5, c.some) * smoothstep(0., 0.2, c.lowTop - this.place), parts);
    const split = max(c.split - this.place, 0.) * this.metre;
    const above = select(0., split * mix(0.5, 1., low), parts);
    const r = this.radius(far);
    const fours = n / 4;
    let share = this.read(this.ring(0, fours, 0., r), above, map, smp);
    if (n > 4) {
      share = 0.5 * (share + this.read(this.ring(1, fours, 0.125, r), above, map, smp));
    }
    if (n > 8) {
      share = 0.5 * share + 0.25 * (this.read(this.ring(2, fours, 0.0625, r), above, map, smp) + this.read(this.ring(3, fours, 0.1875, r), above, map, smp));
    }
    if (!parts) {
      return Told.of(share, f32(n));
    }
    // A wide disc has more texels than there are reads, and each hole between two leaves would show as many small spots. There the tiles tell how much of them is open
    const wide = smoothstep(FEW, MANY, r) * smoothstep(0., 1., c.split - this.place);
    const off = Disc.turned(this.turn).way * (max(sqrt(0.5 * max(r * r - TENT, 0.)), ROUND) / this.spots.size);
    const by = vec2(-off.y, off.x);
    const open = 0.25 * (openAt(casters, lin, this.uv + off) + openAt(casters, lin, this.uv - off) + openAt(casters, lin, this.uv + by) + openAt(casters, lin, this.uv - by));
    share = mix(share, open.x, wide);
    if (low <= 0.) {
      return Told.of(share, f32(n));
    }
    // (eight places over the smaller disc of the low casters, each asked for both. A texel of the map holds its highest caster alone, so a read that a high one hides does not tell of the low
    // ones. Where all are hidden the tiles stand in, near the ground)
    const s = this.radius(mix(this.place, c.lowTop, NARROW));
    const near = this.ring(0, 2, 0., s);
    const next = this.ring(1, 2, 0.125, s);
    const seen = 0.5 * (this.read(near, 0., map, smp) + this.read(next, 0., map, smp));
    const past = 0.5 * (this.read(near, split, map, smp) + this.read(next, split, map, smp));
    const guess = GUESS * (1. - past);
    const rest = mix(open.y / max(open.x, 0.01), 1., smoothstep(0.3, 1.5, this.place - open.z));
    const free = seen + guess * min(rest, 1.);
    const clear = past + guess;
    return { high: share, free: mix(clear, free, low), clear: clear, reads: f32(n + 16) };
  }
}
/** What the reads of a pixel tell of the sun at the spot, for a surface with the normal n. map: the matrix of the shadow map. No read of it where no caster is near the light or where the casters hide all of it,
 *  ask.reads where all casters are of one group, else sixteen more. All reads of a place start at once, with no loop and no step that waits for another: on the graphics card
 *  that is half of what the question costs */
export function sunLight(spot: SunSpot, spots: SunSpots, map: mat4, n: vec3, ask: SunAsk, casters: texture_2d_array<f32>, lin: sampler, shadows: texture_depth_2d_array, smp: sampler_comparison): Told {
  const c = Casters.at(casters, lin, spot.uv);
  const place = (0.5 - spot.ref) / metreOf(map);
  if (c.top <= place) {
    return Told.of(1., 0.);
  }
  if (c.cover > place) {
    return Told.of(0., 0.);
  }
  const told = SunCone.at(spot, spots, map, n, ask).light(ask.reads, ask.parts, c, casters, lin, shadows, smp);
  // (the light goes to that of the tiles with no caster over a part of a tile too)
  return { high: mix(1., told.high, smoothstep(0., 0.4, c.near)) * c.left(place), free: told.free, clear: told.clear, reads: told.reads };
}
