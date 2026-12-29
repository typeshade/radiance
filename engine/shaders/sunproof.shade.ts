"use typeshade";

// The proof of the soft shadow (tools/sun/build.ts): leaves of voxels over a flat ground, in the wind of the engine, through the engine's own
// code: windOffset, SunSpot. A voxel is a square of its mean outline toward the sun, as putSun of vis.shade.ts and vsVoxelSun of mesh.shade.ts draw it.
import { Frame, windOffset } from "./lib-common.shade.ts";
import { Quarters } from "./math/quarters.shade.ts";
import { wound } from "./math/disc.shade.ts";
import { interleaved } from "./math/noise.shade.ts";
import { sunLight } from "./lib-casters.shade.ts";
import { Crown, DIM, EDGE, FIRST, SEAM, TALL, SunSpot, SunSpots, nearPart } from "./lib-sun.shade.ts";

class Look {
  right: vec4;    // the sun's axes over the map
  up: vec4;     
  way: vec4;      // x: the filter: 0 four reads, 1 the spline, 2 the soft one, 3 a leaf's, 4 the first four reads of the soft one, 5, 7 and 8 those of three versions before (Before), 9 that of a pixel three texels wide, 10 the soft one with no crown map, 11 and 12 the reads of the soft one and of a leaf (parts of 16). y: metres across the picture, z: the slope of the surface (0 the ground), w: the wind (0 or 1)
}
class Rule {
  way: vec4;      // rays, steps, the turn of the noise, 1: casters are solid down to the ground
  from: vec4;     // xy: the middle of the picture (m), z: the height of the highest caster (m up the light), w: texels that a ray is moved by at random
}
declare const frame: uniform<Frame>;
declare const rule: uniform<Rule>;
declare const look: uniform<Look>;
declare const leaves: storage<array<vec4>>;   // two a voxel: its middle at rest, half its edge. The middle of its brick, the plant's phase
declare const shadowMap: texture_depth_2d_array;
declare const depths: texture_2d_array<f32>;    // the same map, its depths as numbers
declare const shadowSmp: sampler_comparison;
declare const crownTex: texture_2d_array<f32>;
declare const crownSmp: sampler;
declare const casterTex: texture_2d_array<f32>;

/** The versions before. The steps of two are measured in a real scene (docs/sun-shadow.md), so that the page can be held against it: `eight` of ff760d3, and `wide` of ccf0e1b. `twelve` is that of 1b0498d */
class Before {
  spots: SunSpots;
  deep: f32;     // metres from the depth 0 to 1

  eight(): f32 {
    const x = vec4(-1., 1., 1., -1.);
    const y = vec4(-1., 1., -1., 1.);
    const a = this.spots.read({ x: x * 0.75, y: y * 0.75 }, 0., shadowMap, shadowSmp);
    if (a < 0.0005 || a > 0.9995) {
      return a;
    }
    return mix(a, this.spots.read({ x: x * -0.25, y: y * -0.25 }, 0., shadowMap, shadowSmp), 0.5 * clamp(min(a, 1. - a) / 0.1, 0., 1.));
  }
  /** 4 reads, 12 at an edge, as wide at every height */
  twelve(): f32 {
    const x = vec4(-1., 1., 1., -1.);
    const y = vec4(-1., 1., -1., 1.);
    const a = this.spots.read({ x: x * 0.72, y: y * 0.72 }, 0., shadowMap, shadowSmp);
    if (a < 0.0005 || a > 0.9995) {
      return a;
    }
    const more = this.spots.read({ x: x * -0.65, y: y * 0.25 }, 0., shadowMap, shadowSmp) + this.spots.read({ x: x * 0.25, y: y * -0.65 }, 0., shadowMap, shadowSmp);
    return mix(a, (a + more) / 3., clamp(min(a, 1. - a) / 0.1, 0., 1.));
  }
  /** 16 reads, `apart` texels from the place. over: for the casters more than so many metres above the surface */
  mean(apart: f32, over: f32): f32 {
    let s = 0.;
    for (let k: u32 = 0; k < 4; k++) {
      const p = vec2(this.spots.u[k] + select(-1., 1., k == 1 || k == 2) * apart, this.spots.v[k] + select(-1., 1., k == 1 || k == 3) * apart);
      const d = floor(p - 1.5) + 0.5 - p;
      const a0 = max(vec2(0.), 1. - d * d / 4.);
      const b0 = max(vec2(0.), 1. - (d + 1.) * (d + 1.) / 4.);
      const a1 = max(vec2(0.), 1. - (d + 2.) * (d + 2.) / 4.);
      const b1 = max(vec2(0.), 1. - (d + 3.) * (d + 3.) / 4.);
      const w0 = a0 + b0;
      const w1 = a1 + b1;
      const at0 = (p + d + b0 / max(w0, vec2(0.000001))) / this.spots.size;
      const at1 = (p + d + 2. + b1 / max(w1, vec2(0.000001))) / this.spots.size;
      const l = i32(this.spots.layer[k]);
      const ref = this.spots.ref[k] - over / this.deep;
      const low = w0.x * textureSampleCompareLevel(shadowMap, shadowSmp, at0, l, ref) + w1.x * textureSampleCompareLevel(shadowMap, shadowSmp, vec2(at1.x, at0.y), l, ref);
      const top = w0.x * textureSampleCompareLevel(shadowMap, shadowSmp, vec2(at0.x, at1.y), l, ref) + w1.x * textureSampleCompareLevel(shadowMap, shadowSmp, at1, l, ref);
      s = s + 0.25 * (w0.y * low + w1.y * top) / ((w0.x + w1.x) * (w0.y + w1.y));
    }
    return s;
  }
  wide(): f32 {
    const s = this.mean(1.25, 0.);
    if (s < 0.0005 || s > 0.9995) {
      return s;
    }
    return this.mean(1.25 * clamp((1. - this.mean(1.25, 1.5)) / (1. - s), 0., 1.), 0.);
  }
}

/** Rays from a place toward points on the sun's disc, each with its steps through the depths of a near map: the plain rule, with nothing that saves a read */
class Plain {
  spots: SunSpots;
  spread: f32;    // texels that the rim of the sun's disc goes aside, a metre up the light
  top: f32;       // metres up the light: no caster is higher

  /** the height of the caster in the map m, metres up the light from the place */
  up(m: u32, off: vec2): f32 {
    return (this.spots.ref[m] - textureLoad(depths, vec2i(floor(vec2(this.spots.u[m], this.spots.v[m]) + off)), i32(this.spots.layer[m]), 0).x) / this.spots.metre;
  }
  /** The share of the rays that no caster hides. solid: a caster hides all that lies under it, down to the ground. Else it is as thick as a step */
  light(pixel: vec2, rays: u32, steps: u32, turn: f32, solid: bool, blur: f32): f32 {
    const step = this.top / f32(steps);
    let seen = 0.;
    for (let k: u32 = 0; k < rays; k++) {
      const t = fract(interleaved(pixel, turn) + f32(k) / f32(rays));
      const m = u32(4. * fract(11. * t));
      const slope = wound(t, 5.) * this.spread;
      const c = fract(17. * t);
      const about = (vec2(fract(29. * t), fract(41. * t)) - 0.5) * blur;
      let open = 1.;
      for (let j: u32 = 0; j < steps; j++) {
        const h = (f32(j) + c) * step;
        const up = this.up(m, slope * h + about);
        if (up > max(h - 0.5 * step, 0.) && (solid || up < h + 0.5 * step || (j == steps - 1))) {
          open = 0.;
        }
      }
      seen = seen + open;
    }
    return seen / f32(rays);
  }
}

/** the reads of the near maps that SunSpots seen and leaf take at a place: their conditions once more */
function readsOf(spots: SunSpots, crown: Crown, leaf: bool): f32 {
  const part = crown.part();
  if (crown.sun <= 0. && crown.under() || part >= 1. && crown.sun <= DIM) {
    return 0.;
  }
  if (leaf) {
    return 4.;
  }
  const first = spots.read(Quarters.of(FIRST), 0., shadowMap, shadowSmp);
  if (first > 0.9995) {
    return 4.;
  }
  const clear = mix(1., spots.read(Quarters.of(FIRST), TALL - crown.over, shadowMap, shadowSmp), part);
  const edge = smoothstep(0.5, 1., clear) * smoothstep(0., SEAM, min(first, clear - first)) * mix(1., crown.told(), part);
  return select(4., 8., part > 0.) + select(0., 8., edge > EDGE);
}

interface Cast {
  clip: builtin<"position">;
}
@vertex
export function vsLeaf(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Cast {
  const a = leaves[ii * 2];
  const b = leaves[ii * 2 + 1];
  const k = vi % 6;
  const at = vec2(select(-1., 1., k == 1 || k == 2 || k == 4), select(-1., 1., k == 2 || k == 4 || k == 5)) * (a.w * 1.2247);
  const swung = windOffset(b.xyz, 0.8, b.w, 0.02, frame.eye.w, 0.15) * look.way.w;
  return { clip: frame.shadow0 * vec4(a.xyz + swung + frame.sun.xyz * a.w + look.right.xyz * at.x + look.up.xyz * at.y, 1.) };
}

interface Seen {
  clip: builtin<"position">;
  at: vec2;
}
@vertex
export function vsGround(vi: builtin<"vertex_index">): Seen {
  const p = vec2(select(-1., 3., vi == 1), select(-1., 3., vi == 2));
  return { clip: vec4(p, 0., 1.), at: p };
}
@fragment
export function fsGround(f: Seen): vec4 {
  const p = f.at * (0.5 * look.way.y) + rule.from.xy;
  const n = normalize(vec3(-look.way.z, 1., 0.));
  const world = vec3(p.x, p.x * look.way.z, p.y);
  const spot = SunSpot.at(frame.shadow0, world, n, frame.shadowInfo.y, frame.shadowInfo.w, frame.fog.w, i32(frame.was.w));
  let s = 0.;
  if (look.way.x > 1.5) {
    const spots = SunSpots.at(spot, frame.near0, frame.near1, frame.near2, frame.near3);
    const was: Before = { spots: spots, deep: 1. / length(vec3(frame.shadow0[0].z, frame.shadow0[1].z, frame.shadow0[2].z)) };
    const crown = Crown.at(spot, crownTex, crownSmp);
    if (look.way.x > 13.5) {
      const light = sunLight(spot, frame.shadow0, n, { pixel: f.clip.xy, turn: rule.way.z, reads: u32(rule.way.x), parts: true, a: vec2(0.), b: vec2(0.) }, casterTex, crownSmp, shadowMap, shadowSmp);
      s = 2. * f32(light.reads) + light.share;
    } else if (look.way.x > 12.5) {
      const plain: Plain = { spots: spots, spread: 0.004625 / frame.shadowInfo.y, top: rule.from.z };
      s = 2. * rule.way.x * rule.way.y + plain.light(f.clip.xy, u32(rule.way.x), u32(rule.way.y), rule.way.z, rule.way.w > 0.5, rule.from.w);
    } else if (look.way.x > 10.5) {
      s = readsOf(spots, crown, look.way.x > 11.5) / 16.;
    } else if (look.way.x > 9.5) {
      s = spots.soft({ sun: 1., over: TALL, uv: vec2(0.), wide: 0. }, crownTex, crownSmp, shadowMap, shadowSmp);
    } else if (look.way.x > 8.5) {
      s = spots.over(crown, vec2(3.2, 0.4) / frame.shadowInfo.w, vec2(-0.1, 0.4) / frame.shadowInfo.w, crownTex, crownSmp, shadowMap, shadowSmp);
    } else if (look.way.x > 7.5) {
      s = was.twelve();
    } else if (look.way.x > 6.5) {
      s = was.wide();
    } else if (look.way.x > 4.5) {
      s = was.eight();
    } else if (look.way.x > 3.5) {
      s = spots.read(Quarters.of(FIRST), 0., shadowMap, shadowSmp);
    } else if (look.way.x > 2.5) {
      s = spots.leaf(crown, crownTex, crownSmp, shadowMap, shadowSmp);
    } else {
      s = spots.soft(crown, crownTex, crownSmp, shadowMap, shadowSmp);
    }
  } else if (look.way.x > 0.5) {
    s = spot.spline(shadowMap, shadowSmp);
  } else {
    const o = 0.6 / frame.shadowInfo.w;
    s = spot.taps({ p: vec4(spot.uv - o, spot.uv + o), w: vec4(0.25) }, shadowMap, shadowSmp);
  }
  return vec4(s * nearPart(0., frame.shadowInfo.x, true), 0., 0., 1.);
}
