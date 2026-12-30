"use typeshade";

// The sun's shadow on a surface: the place in a shadow map, and the ways to read it. Each surface chooses its way (design record 0113, section 12).
// The soft way is that of percentage closer soft shadows (Fernando 2005): the wider the higher the caster is, as the sun is no point.
import { Taps } from "./math/spline.shade.ts";

/** The soft filter reads the four near maps (src/frame/near-maps.ts), each at a place of its own. First one read a map, FIRST texels from the place along
 *  both axes. Where they agree that all is sun or all is shade, that is the result. At an edge each map gives two reads more, to the two sides of the
 *  first: OUT texels from the place along one axis and IN along the other. It reaches as far as the narrow filter, so a shadow is as dark at its contact.
 *  SEAM: the further reads come in over so much of the first ones' light, so there is no line where the first ones begin to differ. tools/sun measures it,
 *  and docs/sun-shadow.md has the numbers. */
export const FIRST = 0.72;
const OUT = -0.65;
const IN = 0.25;
const SEAM = 0.1;
/** the corner of each map */
const CX = vec4(-1., 1., 1., -1.);
const CY = vec4(-1., 1., -1., 1.);

/** Where the four wide reads lie, a quarter turn from map to map (texels): over the disc of the sun, as a caster 15 m up the light sees it */
const WIDE_X = vec4(2., -2., -0.9, 0.9);
const WIDE_Y = vec4(0.9, -0.9, 2., -2.);

/** The share of the near map in the shadow at `away` metres from the eye. soft: over the last tenth of its reach the far map takes over
 *  little by little. Else all at once */
export function nearPart(away: f32, split: f32, soft: bool): f32 {
  return select(select(1., 0., away > split), 1. - smoothstep(0.9 * split, split, away), soft);
}

/** The history of the near shadow (contact.shade.ts sun): its texels, and the row of nearTex where they begin. src/units/contact.ts has the same numbers */
export const KEPT = vec2(1280., 720.);
export const KEPT_ROW = 540;
/** How far off the plane of a surface a texel of the history may lie and still be of it: all of it counts up to so many metres, and a share of the distance
 *  from the eye more. At twice that nothing counts */
const OFF = 0.002;
const OFF_FAR = 0.0006;
/** The least part of the four texels that must be of the surface. Where they are fewer the draws ask the map themselves. The cone is the better answer, so with it one texel is enough
 *  (ENOUGH_CONE), and each counts so much more (EACH) that this one has a weight at any place between the four */
const ENOUGH = 0.5;
const ENOUGH_CONE = 0.04;
const EACH = 0.05;
/** the distance that the code of a texel ends at (m): the near map ends before it */
const LAST = 32.;
function rootOf(s: f32): f32 {
  return floor(sqrt(clamp(s, 0., 1.)) * 255. + 0.5);
}
/** A texel of the history as a whole number under 2^24 with a sign: the root of the distance z from the eye (14 bits), the axis of the world that the normal n
 *  lies next to (its side is the sign), and the root of the share s of the sun in 255 steps. 0 is a texel that knows nothing.
 *  Without the root a share of 1/255 would never get to 0, as a part of it rounds to itself. Beside a deep shade it shows as a line */
export function keptCode(s: f32, z: f32, n: vec3): f32 {
  const a = abs(n);
  const axis = select(select(2., 1., a.y >= a.z), 0., a.x >= a.y && a.x >= a.z);
  const way = select(select(n.z, n.y, axis == 1.), n.x, axis == 0.);
  const far = clamp(floor(sqrt(z / LAST) * 16383. + 0.5), 1., 16383.);
  return (far * 1024. + axis * 256. + rootOf(s)) * select(-1., 1., way > 0.);
}
/** what such a code holds: the distance (m), the axis, and the share */
export function keptFar(code: f32): f32 {
  const root = floor(abs(code) / 1024.) / 16383.;
  return max(root * root * LAST, 0.0001);
}
export function keptAxis(code: f32): f32 {
  return floor(abs(code) / 256.) - floor(abs(code) / 1024.) * 4.;
}
export function keptShare(code: f32): f32 {
  const root = (abs(code) - floor(abs(code) / 256.) * 256.) / 255.;
  return root * root;
}
/** the same code with another share */
export function keptWith(code: f32, s: f32): f32 {
  return (floor(abs(code) / 256.) * 256. + rootOf(s)) * sign(code);
}
/** The plane of a surface in the picture that the history was made from */
class KeptPlane {
  n: vec3;       // its normal
  at: vec2;      // where the place lies in the history (texels)
  step: vec2;    // how the plane goes from texel to texel, and how it is at the place, for each metre of depth
  own: f32;
  z: f32;        // how far off the place is (m)

  /** Of the four texels at the corners lo and hi those of the surface: the mean share of the sun, and how much they count of `part`. first: the row that the history begins at */
  of(lo: vec2, hi: vec2, part: vec4, first: f32, tex: texture_2d<f32>): vec2 {
    const row = lo.y + first;
    const next = hi.y + first;
    const t = vec4(textureLoad(tex, vec2i(vec2(lo.x, row)), 0).x, textureLoad(tex, vec2i(vec2(hi.x, row)), 0).x, textureLoad(tex, vec2i(vec2(lo.x, next)), 0).x, textureLoad(tex, vec2i(vec2(hi.x, next)), 0).x);
    const code = abs(t);
    const whole = floor(code / 256.);
    const far = floor(code / 1024.);
    const axis = whole - far * 4.;
    // (the texels lie near the place, so the plane there is that at the place and so many steps more)
    const dx = vec4(lo.x, hi.x, lo.x, hi.x) - this.at.x;
    const dy = vec4(lo.y, lo.y, hi.y, hi.y) - this.at.y;
    const off = far * far * (LAST / (16383. * 16383.)) * (this.own + dx * this.step.x + dy * this.step.y) - this.z * this.own;
    const near = select(select(vec4(this.n.z), vec4(this.n.y), axis == vec4(1.)), vec4(this.n.x), axis == vec4(0.)) * sign(t);
    // (the main axis of a normal has 0.58 of it at least. A texel that holds nothing has near = 0)
    const w = select(vec4(0.), part * clamp(2. - abs(off) * (1. / (OFF + OFF_FAR * this.z)), vec4(0.), vec4(1.)), near > vec4(0.45));
    const all = dot(w, vec4(1.));
    const root = code - whole * 256.;
    return vec2(dot(w, root * root) / (65025. * max(all, 0.0001)), all);
  }
}
/** The share of the sun at p in that history, as x, and as y whether it knows the surface of p. n: the normal there, of length 1. first: the row of tex that it begins at.
 *  cone: the history is that of the cone.
 *  proj: world -> clip of the picture that it was made from. The test is that of the temporal filters of light (SVGF, ReBLUR): how far each old point lies off the plane of the surface.
 *  A difference of depth would take a low plant for the ground behind it. Where two surfaces meet the points lie on both planes, so the normals count too */
export function kept(p: vec3, n: vec3, first: f32, proj: mat4, tex: texture_2d<f32>, cone: bool): vec2 {
  const c = proj * vec4(p, 1.);
  const flat = c.xy / c.w;
  const at = flat * (KEPT * vec2(0.5, -0.5)) + (KEPT * 0.5 - 0.5);
  if (c.w < 0.1 || at.x < -1. || at.y < -1. || at.x >= KEPT.x || at.y >= KEPT.y) {
    return vec2(0.);
  }
  const i = floor(at);
  const f = at - i;
  // the plane along the way from the eye through a place of that picture, for each metre of depth: `mid` in its middle and `lean` more to its edges. The rows
  // of proj are the axes of the camera
  const m = proj * vec4(n, 0.);
  const side = vec3(proj[0].x, proj[1].x, proj[2].x);
  const up = vec3(proj[0].y, proj[1].y, proj[2].y);
  const lean = m.xy / vec2(dot(side, side), dot(up, up));
  const plane: KeptPlane = { n: n, at: at, step: lean * (vec2(2., -2.) / KEPT), own: m.w + dot(flat, lean), z: c.w };
  const part = vec4((1. - f.x) * (1. - f.y), f.x * (1. - f.y), (1. - f.x) * f.y, f.x * f.y) + select(0., EACH, cone);
  const four = plane.of(max(i, vec2(0.)), min(i + 1., KEPT - 1.), part, first, tex);
  if (cone && four.y <= ENOUGH_CONE) {
    // (beside a blade the four show the blade. The next ones on the way out of it still have the ground)
    const next = plane.of(max(i - 1., vec2(0.)), min(i + 2., KEPT - 1.), vec4(0.25), first, tex);
    return vec2(next.x, select(0., 1., next.y > ENOUGH_CONE));
  }
  return vec2(four.x, select(0., 1., four.y > select(ENOUGH, ENOUGH_CONE, cone)));
}

/** a place in a shadow map */
export class SunSpot {
  uv: vec2;
  ref: f32;      // the depth that a caster has to be under
  size: f32;     // texels a side of the map
  texel: f32;    // metres
  layer: i32;

  /** The point world of a surface with the normal n, in the map with the matrix `map`. bias: the depth it is moved toward the sun */
  static at(map: mat4, world: vec3, n: vec3, texel: f32, size: f32, bias: f32, layer: i32): SunSpot {
    const c = map * vec4(world + n * (texel * 1.8), 1.);
    return { uv: c.xy * vec2(0.5, -0.5) + 0.5, ref: c.z - bias, size: size, texel: texel, layer: layer };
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

/** the steepest surface that the reads go along: metres up the light a metre across it */
const STEEP = 6.;
/** SunSpot at moves the spot 1.8 texels off the surface. A quarter of that is left for the grain of the map */
const MOVED = 1.35;
/** A surface as the shadow map sees it. What lies below it hides nothing of the sun: a trunk does not shade itself */
export class SunPlane {
  tilt: vec2;    // how much nearer to the sun it gets along the map's u and v (depth a texel)
  over: f32;     // how much nearer to the sun than the surface the spot lies already, at least (depth)

  /** map, n: the matrix of the map, and the normal of the surface */
  static at(spot: SunSpot, map: mat4, n: vec3): SunPlane {
    return { tilt: SunPlane.along(map, n) / spot.size, over: SunPlane.above(map, n, spot.texel) };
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
  /** how far over the spot a caster has to lie at four reads x, y texels off: over the surface there, and `least` at least (depth) */
  raise(x: vec4, y: vec4, least: f32): vec4 {
    return max(vec4(least), x * this.tilt.x + y * this.tilt.y - this.over);
  }
}

/** a place in the four near maps */
export class SunSpots {
  u: vec4;       // texels, by map
  v: vec4;
  ref: vec4;     // the depth that a caster has to be under
  layer: vec4;
  size: f32;     // texels a side of a map

  /** the place of `spot` in each of the maps, which lie n0 to n3 from its own (Frame near0) */
  static at(spot: SunSpot, n0: vec4, n1: vec4, n2: vec4, n3: vec4): SunSpots {
    return { u: spot.uv.x * spot.size + vec4(n0.x, n1.x, n2.x, n3.x), v: spot.uv.y * spot.size + vec4(n0.y, n1.y, n2.y, n3.y), ref: spot.ref + vec4(n0.z, n1.z, n2.z, n3.z),
      layer: vec4(n0.w, n1.w, n2.w, n3.w), size: spot.size };
  }
  /** the same places as seen from further up the light: only the casters more than `up` over them count (depth, by map) */
  raised(up: vec4): SunSpots {
    return { u: this.u, v: this.v, ref: this.ref - up, layer: this.layer, size: this.size };
  }
  /** One read a map, the mean of the four. dx, dy: how far from the place, by map (texels) */
  read(dx: vec4, dy: vec4, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const x = (this.u + dx) / this.size;
    const y = (this.v + dy) / this.size;
    return 0.25 * (textureSampleCompareLevel(map, smp, vec2(x.x, y.x), i32(this.layer.x), this.ref.x) + textureSampleCompareLevel(map, smp, vec2(x.y, y.y), i32(this.layer.y), this.ref.y)
      + textureSampleCompareLevel(map, smp, vec2(x.z, y.z), i32(this.layer.z), this.ref.z) + textureSampleCompareLevel(map, smp, vec2(x.w, y.w), i32(this.layer.w), this.ref.w));
  }
  /** a leaf: it moves itself, and is small on the screen. Four reads */
  leaf(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    return this.read(vec4(0.), vec4(0.), map, smp);
  }
  /** The eight reads of a surface that the history of the cone does not know: two rings, along the surface */
  wide(plane: SunPlane, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const x = CX * FIRST;
    const y = CY * FIRST;
    return 0.5 * (this.raised(plane.raise(WIDE_X, WIDE_Y, 0.)).read(WIDE_X, WIDE_Y, map, smp) + this.raised(plane.raise(x, y, 0.)).read(x, y, map, smp));
  }
  soft(map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const first = this.read(CX * FIRST, CY * FIRST, map, smp);
    if (first < 0.0005 || first > 0.9995) {
      return first;
    }
    const more = this.read(CX * OUT, CY * IN, map, smp) + this.read(CX * IN, CY * OUT, map, smp);
    return mix(first, (first + more) / 3., clamp(min(first, 1. - first) / SEAM, 0., 1.));
  }
  /** the reads that suit a pixel of these sides (parts of the map) */
  across(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    if (max(dot(a, a), dot(b, b)) * this.size * this.size > 9.) {
      return this.over(a, b, map, smp);
    }
    return this.soft(map, smp);
  }
  /** A pixel that spans many texels. a, b: its sides (parts of the map). The reads lie all over it: four, and four more at an edge */
  over(a: vec2, b: vec2, map: texture_depth_2d_array, smp: sampler_comparison): f32 {
    const p = a * this.size;
    const q = b * this.size;
    const s = vec4(-0.125, 0.375, -0.375, 0.125);
    const t = vec4(-0.375, -0.125, 0.125, 0.375);
    const first = this.read(p.x * s + q.x * t, p.y * s + q.y * t, map, smp);
    if (first < 0.0005 || first > 0.9995) {
      return first;
    }
    return mix(first, this.read(q.x * t - p.x * s, q.y * t - p.y * s, map, smp), 0.5 * clamp(min(first, 1. - first) / 0.1, 0., 1.));
  }
}
