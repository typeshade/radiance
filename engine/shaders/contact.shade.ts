"use typeshade";

// What stands within half a metre of the surfaces in the picture hides a part of the indirect light from them (docs/gi.md). The cells of
// the volumes are that wide, so they do not know it. This finds it from the depth of the picture just drawn, at a fixed number of texels, and
// the draws of the next frame read it where each point was (lib-gi.shade.ts nearRead). It is no part of the light of the sun.
//   first       the depth of one pixel a texel;
//   search      along two lines through each point, how high its surroundings rise over it on both sides (the known horizon search, with the
//               light that a surface gets between the two horizons in closed form);
//   soften      the mean over 4 x 4 texels of the same surface: the lines turn from texel to texel and come round in as many.
//   sun         with shadow=history: the near shadow of the sun at each point, mixed with that of the last picture (docs/sun-shadow.md);
//   rays        with shadow=rays: the same with the cone to the sun's disc in the place of the soft filter (docs/sun-rays.md);
//   calm        and the mean over 3 x 3 texels of the same surface, for the draws. The history itself is not made wider.
import { Frame } from "./lib-common.shade.ts";
import { nearCode, nearDepth, nearOpen } from "./lib-gi.shade.ts";
import { SunAsk, sunLight } from "./lib-casters.shade.ts";
import { KEPT, KEPT_ROW, SunSpot, SunSpots, kept, keptAxis, keptCode, keptFar, keptShare, keptWith } from "./lib-sun.shade.ts";

class Near {
  size: vec4;   // x, y: texels, z, w: pixels of the picture
  lens: vec4;   // x, y: tangent of half the field of view across and up, z, w: the near and the far plane
  look: vec4;   // x: metres that are looked at, y: texels at most, z: the part of the last picture in the sun's history
  cone: vec4;   // x: how far the reads of the cone are turned in this frame (parts of a turn), y: how many, z: how far two texels may lie apart that the kernel calm mixes (share of the sun), w: as x, for how far out they lie
}
declare const near: uniform<Near>;
declare const depthMs: texture_depth_multisampled_2d;
declare const depthOne: texture_2d<f32>;
declare const src: texture_2d<f32>;
declare const dst: texture_storage_2d<"r32float", "write">;
/** the sun's history once more, for the next picture's: the draws hold `dst`, and a kernel cannot read what it writes */
declare const again: texture_storage_2d<"r32float", "write">;

function pixelOf(g: vec3u): vec2i {
  return vec2i((vec2(f32(g.x), f32(g.y)) + 0.5) / near.size.xy * near.size.zw);
}
function awayOf(d: f32): f32 {
  return near.lens.z * near.lens.w / max(near.lens.w - d * (near.lens.w - near.lens.z), 0.0001);
}
@compute([8, 8, 1])
export function first(gid: builtin<"global_invocation_id">): void {
  textureStore(dst, gid.xy, vec4(nearCode(1., awayOf(textureLoad(depthMs, pixelOf(gid), 0))), 0., 0., 1.));
}
@compute([8, 8, 1])
export function firstOne(gid: builtin<"global_invocation_id">): void {
  textureStore(dst, gid.xy, vec4(nearCode(1., awayOf(textureLoad(depthOne, pixelOf(gid), 0).x)), 0., 0., 1.));
}

function inPicture(q: vec2i): bool {
  return q.x >= 0 && q.y >= 0 && q.x < i32(near.size.x) && q.y < i32(near.size.y);
}
// the point that a texel of the picture shows, from the eye: right, up, back
function pointOf(q: vec2i): vec3 {
  const z = nearDepth(textureLoad(src, q, 0).x);
  const at = (vec2f(q) + 0.5) / near.size.xy * 2. - 1.;
  return vec3(at.x * near.lens.x * z, -at.y * near.lens.y * z, -z);
}
function angleOf(c: f32): f32 {
  const x = abs(c);
  const a = (1.5707963 - 0.1565827 * x) * sqrt(max(1. - x, 0.));
  return select(3.1415927 - a, a, c >= 0.);
}
@compute([8, 8, 1])
export function search(gid: builtin<"global_invocation_id">): void {
  const q = vec2i(i32(gid.x), i32(gid.y));
  const p = pointOf(q);
  const z = -p.z;
  const reach = min(near.look.x * near.size.y * 0.5 / (near.lens.y * z), near.look.y);
  // (nothing to see at the sky, and nothing smaller than a texel and a half)
  if (z > near.lens.w * 0.9 || reach < 1.5) {
    textureStore(dst, gid.xy, vec4(nearCode(1., z), 0., 0., 1.));
    return;
  }
  // the surface: of the two neighbours on a line the one that is less far off, at the border the one that the picture has
  const l = p - pointOf(max(q - vec2i(1, 0), vec2i(0, 0)));
  const r = pointOf(min(q + vec2i(1, 0), vec2i(near.size.xy) - vec2i(1, 1))) - p;
  const t = pointOf(max(q - vec2i(0, 1), vec2i(0, 0))) - p;
  const b = p - pointOf(min(q + vec2i(0, 1), vec2i(near.size.xy) - vec2i(1, 1)));
  const dx = select(l, r, q.x == 0 || (inPicture(q + vec2i(1, 0)) && abs(r.z) < abs(l.z)));
  const dy = select(b, t, q.y > 0 && (!inPicture(q + vec2i(0, 1)) || abs(t.z) < abs(b.z)));
  const n = normalize(cross(dx, dy));
  const v = normalize(-p);
  // 16 turns and 16 starts in 4 x 4 texels, each once
  const h = (gid.x & 3) * 4 + (gid.y & 3);
  const turn = f32((h * 7 + 3) & 15) / 16.;
  const start = f32((h * 11 + 5) & 15) / 16.;
  let sum = 0.;
  for (let s: u32 = 0; s < 2; s++) {
    const a = (f32(s) + turn) * 1.5707963;
    const w = vec3(cos(a), sin(a), 0.);
    const o = w - v * dot(w, v);
    const axis = normalize(cross(w, v));
    const m = n - axis * dot(n, axis);
    const ml = max(length(m), 0.0001);
    const cn = clamp(dot(m, v) / ml, -1., 1.);
    const g = angleOf(cn) * select(-1., 1., dot(o, m) >= 0.);
    let arc = 0.;
    for (let e = -1.; e < 1.5; e = e + 2.) {
      // the lowest that a horizon is: the surface's own plane
      const c0 = cos(g + e * 1.5707963);
      let c = c0;
      for (let k = 0.; k < 2.5; k = k + 1.) {
        const f = (k + start) / 3.;
        const d = e * w.xy * (f * f * reach + 1.) * vec2(1., -1.);
        const to = q + vec2i(round(d));
        // (nobody knows what stands outside the picture: it hides nothing)
        if (!inPicture(to)) {
          break;
        }
        const x = pointOf(to) - p;
        const far = length(x);
        // (what lies farther off than the reach fades out)
        const have = dot(x, v) / max(far, 0.0001);
        c = max(c, mix(have, c0, clamp(far / near.look.x * 2.5 - 1.5, 0., 1.)));
      }
      const hi = g + clamp(e * angleOf(clamp(c, -1., 1.)) - g, -1.5707963, 1.5707963);
      arc = arc + 0.25 * (cn + 2. * hi * sin(g) - cos(2. * hi - g));
    }
    sum = sum + ml * arc * 0.5;
  }
  textureStore(dst, gid.xy, vec4(nearCode(clamp(sum, 0.03, 1.), z), 0., 0., 1.));
}
@compute([8, 8, 1])
export function soften(gid: builtin<"global_invocation_id">): void {
  const q = vec2i(i32(gid.x), i32(gid.y));
  const hi = vec2i(near.size.xy) - vec2i(1, 1);
  const own = textureLoad(src, q, 0).x;
  const z = nearDepth(own);
  // (the slope of the surface: what lies on it is as far off as it says)
  const sx = nearDepth(textureLoad(src, min(q + vec2i(1, 0), hi), 0).x) - nearDepth(textureLoad(src, max(q - vec2i(1, 0), vec2i(0, 0)), 0).x);
  const sy = nearDepth(textureLoad(src, min(q + vec2i(0, 1), hi), 0).x) - nearDepth(textureLoad(src, max(q - vec2i(0, 1), vec2i(0, 0)), 0).x);
  const slope = clamp(vec2(sx, sy) * 0.5, vec2(-0.02 * z), vec2(0.02 * z));
  let sum = nearOpen(own) * 0.001;
  let all = 0.001;
  for (let j = -2; j < 2; j++) {
    for (let i = -2; i < 2; i++) {
      const c = textureLoad(src, clamp(q + vec2i(i, j), vec2i(0, 0), hi), 0).x;
      const w = clamp(1.5 - abs(nearDepth(c) - z - slope.x * f32(i) - slope.y * f32(j)) / (0.01 * z), 0., 1.);
      sum = sum + w * nearOpen(c);
      all = all + w;
    }
  }
  textureStore(dst, gid.xy, vec4(nearCode(sum / all, z), 0., 0., 1.));
}

declare const frame: uniform<Frame>;
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;
declare const casterTex: texture_2d_array<f32>;
declare const lin: sampler;

/** where the first of four samples lies in its pixel */
const SAMPLE = vec2(0.375, 0.125);
/** how far a pixel may lie off the line through the two beside it, in lengths of a pixel at that distance and of the slope: past it they are not one surface */
const LINE = 0.3;
/** one over the share of its distance that a texel may lie off a plane and still be of it (the kernel calm) */
const SAME = 300.;
// One over the distance of a depth value. Over a plane it changes by the same amount from pixel to pixel. 0: outside the picture
function shareOf(d: f32, q: vec2i): f32 {
  return select(0., (near.lens.w - d * (near.lens.w - near.lens.z)) / (near.lens.z * near.lens.w), q.x >= 0 && q.y >= 0 && f32(q.x) < near.size.z && f32(q.y) < near.size.w);
}
function shareMs(q: vec2i): f32 {
  return shareOf(textureLoad(depthMs, q, 0), q);
}
function shareOne(q: vec2i): f32 {
  return shareOf(textureLoad(depthOne, q, 0).x, q);
}
// How one over the distance changes a pixel, as x, from two pixels a side: a2, a, m, b, b2. The three that lie best on a line say it. y: how far off it they are
function slope(a2: f32, a: f32, m: f32, b: f32, b2: f32): vec2 {
  const mid = vec2(0.5 * (b - a), abs(a + b - 2. * m));
  const last = vec2(m - a, abs(a2 + m - 2. * a));
  const next = vec2(b - m, abs(b2 + m - 2. * b));
  const one = select(last, next, next.y < last.y);
  return select(one, mid, mid.y <= one.y);
}
/** The point that a texel of the history shows, and its surface */
class Seen {
  known: bool;   // false: the history knows nothing there. A blade as wide as a pixel shows no plane, so its normal is not known, and the draws run the filter for it
  p: vec3;
  n: vec3;
  a: vec2;       // the sides of the texel (parts of the shadow map)
  b: vec2;

  /** `off` pixels from the sample of the pixel q (which lies ss in it) on the same surface. x, y: the slopes there, m: one over its distance */
  static at(q: vec2i, ss: vec2, off: vec2, m: f32, x: vec2, y: vec2): Seen {
    const z = 1. / max(m, 0.000001);
    const wide = z * z * vec2(abs(x.x), abs(y.x)) + z * 2. * length(frame.camUp.xyz) / near.size.w;
    // (past the near map the draws read the far one)
    const known = !(z > frame.shadowInfo.x || x.y * z * z > LINE * wide.x || y.y * z * z > LINE * wide.y);
    const at = (vec2f(q) + ss) / near.size.zw * vec2(2., -2.) + vec2(-1., 1.);
    const way = frame.camFwd.xyz + frame.camRight.xyz * at.x + frame.camUp.xyz * at.y;
    const dx = z * (frame.camRight.xyz * (2. / near.size.z) - way * (x.x * z));
    const dy = z * (frame.camUp.xyz * (-2. / near.size.w) - way * (y.x * z));
    const p = frame.eye.xyz + way * z + dx * off.x + dy * off.y;
    const c = normalize(cross(dy, dx));
    const texel = near.size.zw / KEPT;
    const half = vec2(0.5, -0.5);
    return { known: known, p: p, n: c * select(-1., 1., dot(c, frame.eye.xyz - p) > 0.), a: (frame.shadow0 * vec4(dx * texel.x, 0.)).xy * half, b: (frame.shadow0 * vec4(dy * texel.y, 0.)).xy * half };
  }
  spot(): SunSpot {
    return SunSpot.at(frame.shadow0, this.p, this.n, frame.shadowInfo.y, frame.shadowInfo.w, frame.fog.w, i32(frame.was.w));
  }
  /** the share s of the sun, mixed with that of the last picture, as the code of the texel */
  code(s: f32): vec4 {
    let mean = s;
    if (frame.near.w > 1.5) {
      const was = kept(this.p, this.n, 0., frame.nearProj, src);
      mean = mix(s, was.x, was.y * near.look.z);
    }
    return vec4(keptCode(mean, dot(this.p - frame.eye.xyz, frame.camFwd.xyz), this.n), 0., 0., 1.);
  }
}
function spotsOf(spot: SunSpot): SunSpots {
  return SunSpots.at(spot, frame.near0, frame.near1, frame.near2, frame.near3);
}
/** through the soft filter */
function sunAt(o: Seen): vec4 {
  if (!o.known) {
    return vec4(0.);
  }
  const spot = o.spot();
  let s = 1.;
  if (spot.inside(frame.fog.w)) {
    s = spotsOf(spot).across(o.a, o.b, shadowMap, shadowSmp);
  }
  return o.code(s);
}
/** A number from 0 to 1 for each texel, and any 3 x 3 of them lie about evenly (Jimenez 2014, interleaved gradient noise) */
function evenly(q: vec2): f32 {
  return fract(52.9829189 * fract(dot(q, vec2(0.06711056, 0.00583715))));
}
/** through the cone to the sun. Its reads turn from texel to texel and from frame to frame */
function rayAt(o: Seen, g: vec2): vec4 {
  if (!o.known) {
    return vec4(0.);
  }
  const spot = o.spot();
  let s = 1.;
  if (spot.inside(frame.fog.w)) {
    const ask: SunAsk = { reads: u32(near.cone.y), parts: true, turn: fract(evenly(g) + near.cone.x), out: fract(evenly(g.yx + 19.) + near.cone.w), a: o.a, b: o.b };
    s = sunLight(spot, spotsOf(spot), frame.shadow0, o.n, ask, casterTex, lin, shadowMap, shadowSmp).sun();
  }
  return o.code(s);
}
function keep(at: vec2u, code: vec4): void {
  textureStore(dst, at + vec2u(0, u32(KEPT_ROW)), code);
  textureStore(again, at, code);
}
// the middle of a texel of the history, in pixels of the picture
function placeKept(g: vec3u): vec2 {
  return (vec2(f32(g.x), f32(g.y)) + 0.5) / KEPT * near.size.zw;
}
function seenMs(g: vec3u): Seen {
  const at = placeKept(g);
  const q = vec2i(at);
  const m = shareMs(q);
  const x = slope(shareMs(q - vec2i(2, 0)), shareMs(q - vec2i(1, 0)), m, shareMs(q + vec2i(1, 0)), shareMs(q + vec2i(2, 0)));
  const y = slope(shareMs(q - vec2i(0, 2)), shareMs(q - vec2i(0, 1)), m, shareMs(q + vec2i(0, 1)), shareMs(q + vec2i(0, 2)));
  return Seen.at(q, SAMPLE, at - vec2f(q) - SAMPLE, m, x, y);
}
function seenOne(g: vec3u): Seen {
  const at = placeKept(g);
  const q = vec2i(at);
  const m = shareOne(q);
  const x = slope(shareOne(q - vec2i(2, 0)), shareOne(q - vec2i(1, 0)), m, shareOne(q + vec2i(1, 0)), shareOne(q + vec2i(2, 0)));
  const y = slope(shareOne(q - vec2i(0, 2)), shareOne(q - vec2i(0, 1)), m, shareOne(q + vec2i(0, 1)), shareOne(q + vec2i(0, 2)));
  return Seen.at(q, vec2(0.5), at - vec2f(q) - 0.5, m, x, y);
}
@compute([8, 8, 1])
export function sun(gid: builtin<"global_invocation_id">): void {
  keep(gid.xy, sunAt(seenMs(gid)));
}
@compute([8, 8, 1])
export function sunOne(gid: builtin<"global_invocation_id">): void {
  keep(gid.xy, sunAt(seenOne(gid)));
}
@compute([8, 8, 1])
export function rays(gid: builtin<"global_invocation_id">): void {
  textureStore(again, gid.xy, rayAt(seenMs(gid), vec2(f32(gid.x), f32(gid.y))));
}
@compute([8, 8, 1])
export function raysOne(gid: builtin<"global_invocation_id">): void {
  textureStore(again, gid.xy, rayAt(seenOne(gid), vec2(f32(gid.x), f32(gid.y))));
}
function codeAt(q: vec2i): f32 {
  return textureLoad(src, clamp(q, vec2i(0, 0), vec2i(KEPT) - vec2i(1, 1)), 0).x;
}
/** Of the nine texels round one those of its surface, whose light is about the same. A hard edge keeps its place */
@compute([8, 8, 1])
export function calm(gid: builtin<"global_invocation_id">): void {
  const q = vec2i(i32(gid.x), i32(gid.y));
  const own = codeAt(q);
  const at = vec2u(gid.x, gid.y + u32(KEPT_ROW));
  if (own == 0. || near.cone.z <= 0.) {
    textureStore(dst, at, vec4(own, 0., 0., 1.));
    return;
  }
  const s = keptShare(own);
  // (over a plane one over the distance changes by the same amount from texel to texel)
  const m = 1. / keptFar(own);
  const x = slope(0., 1. / keptFar(codeAt(q - vec2i(1, 0))), m, 1. / keptFar(codeAt(q + vec2i(1, 0))), 0.);
  const y = slope(0., 1. / keptFar(codeAt(q - vec2i(0, 1))), m, 1. / keptFar(codeAt(q + vec2i(0, 1))), 0.);
  let sum = 0.;
  let all = 0.;
  for (let j = -1; j < 2; j++) {
    for (let i = -1; i < 2; i++) {
      const c = codeAt(q + vec2i(i, j));
      const t = keptShare(c);
      const off = abs(1. / keptFar(c) - m - x.x * f32(i) - y.x * f32(j)) / m;
      const w = select(0., clamp(2. - off * SAME, 0., 1.) * clamp(2. - 2. * abs(t - s) / near.cone.z, 0., 1.), c * own > 0. && keptAxis(c) == keptAxis(own));
      sum = sum + w * t;
      all = all + w;
    }
  }
  textureStore(dst, at, vec4(keptWith(own, sum / max(all, 0.0001)), 0., 0., 1.));
}
