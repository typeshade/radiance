"use typeshade";

// What stands within half a metre of the surfaces in the picture hides a part of the indirect light from them (docs/gi.md). The cells of
// the volumes are that wide, so they do not know it. This finds it from the depth of the picture just drawn, at a fixed number of texels, and
// the draws of the next frame read it where each point was (lib-gi.shade.ts nearRead). It is no part of the light of the sun.
//   first       the depth of one pixel a texel;
//   search      along two lines through each point, how high its surroundings rise over it on both sides (the known horizon search, with the
//               light that a surface gets between the two horizons in closed form);
//   soften      the mean over 4 x 4 texels of the same surface: the lines turn from texel to texel and come round in as many.
//   sun         with shadow=history: the near shadow of the sun at each point, mixed with that of the last picture (docs/sun-shadow.md).
import { Frame } from "./lib-common.shade.ts";
import { nearCode, nearDepth, nearOpen } from "./lib-gi.shade.ts";
import { KEPT, SunSpot, SunSpots, kept } from "./lib-sun.shade.ts";

class Near {
  size: vec4;   // x, y: texels, z, w: pixels of the picture
  lens: vec4;   // x, y: tangent of half the field of view across and up, z, w: the near and the far plane
  look: vec4;   // x: metres that are looked at, y: texels at most, z: the part of the last picture in the sun's history
}
declare const near: uniform<Near>;
declare const depthMs: texture_depth_multisampled_2d;
declare const depthOne: texture_2d<f32>;
declare const src: texture_2d<f32>;
declare const dst: texture_storage_2d<"r32float", "write">;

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

/** where the first of four samples lies in its pixel */
const SAMPLE = vec2(0.375, 0.125);
// the point of the world that a pixel shows, and its depth value. ss: where its sample lies in it
function worldOf(q: vec2i, d: f32, ss: vec2): vec4 {
  const at = (vec2f(q) + ss) / near.size.zw * vec2(2., -2.) + vec2(-1., 1.);
  return vec4(frame.eye.xyz + awayOf(d) * (frame.camFwd.xyz + frame.camRight.xyz * at.x + frame.camUp.xyz * at.y), d);
}
function inside(q: vec2i): vec2i {
  return clamp(q, vec2i(0, 0), vec2i(near.size.zw) - vec2i(1, 1));
}
function pointMs(q: vec2i): vec4 {
  const i = inside(q);
  return worldOf(i, textureLoad(depthMs, i, 0), SAMPLE);
}
function pointOne(q: vec2i): vec4 {
  const i = inside(q);
  return worldOf(i, textureLoad(depthOne, i, 0).x, vec2(0.5));
}
// Of the ways to the two neighbours the shorter one: the other may lead to another surface. A way of no length is the border's
function side(before: vec3, after: vec3): vec3 {
  const a = dot(before, before);
  const b = dot(after, after);
  return select(after, before, a > 0. && (a < b || b == 0.));
}
// The code of the near shadow at the middle of a texel, `off` pixels from the point m on the same surface. l, r, t and b: the neighbours of m.
// 0: the history knows nothing there
function sunAt(off: vec2, m: vec4, l: vec4, r: vec4, t: vec4, b: vec4): vec4 {
  // (past the near map the draws read the far one)
  if (m.w >= 1. || distance(m.xyz, frame.eye.xyz) > frame.shadowInfo.x) {
    return vec4(0.);
  }
  const dx = side(m.xyz - l.xyz, r.xyz - m.xyz);
  const dy = side(m.xyz - t.xyz, b.xyz - m.xyz);
  const p = m.xyz + dx * off.x + dy * off.y;
  const c = normalize(cross(dy, dx));
  const n = c * select(-1., 1., dot(c, frame.eye.xyz - p) > 0.);
  const spot = SunSpot.at(frame.shadow0, p, n, frame.shadowInfo.y, frame.shadowInfo.w, frame.fog.w, i32(frame.was.w));
  let s = 1.;
  if (spot.inside(frame.fog.w)) {
    const wide = near.size.zw / KEPT;
    const half = vec2(0.5, -0.5);
    s = SunSpots.at(spot, frame.near0, frame.near1, frame.near2, frame.near3)
      .across((frame.shadow0 * vec4(dx * wide.x, 0.)).xy * half, (frame.shadow0 * vec4(dy * wide.y, 0.)).xy * half, shadowMap, shadowSmp);
  }
  if (frame.near.w > 1.5) {
    const was = kept(p, frame.nearProj, src);
    s = mix(s, was.x, was.y * near.look.z);
  }
  return vec4(nearCode(s, dot(p - frame.eye.xyz, frame.camFwd.xyz)), 0., 0., 1.);
}
// the middle of a texel of the history, in pixels of the picture
function placeKept(g: vec3u): vec2 {
  return (vec2(f32(g.x), f32(g.y)) + 0.5) / KEPT * near.size.zw;
}
@compute([8, 8, 1])
export function sun(gid: builtin<"global_invocation_id">): void {
  const at = placeKept(gid);
  const q = vec2i(at);
  textureStore(dst, gid.xy, sunAt(at - vec2f(q) - SAMPLE, pointMs(q), pointMs(q - vec2i(1, 0)), pointMs(q + vec2i(1, 0)), pointMs(q - vec2i(0, 1)), pointMs(q + vec2i(0, 1))));
}
@compute([8, 8, 1])
export function sunOne(gid: builtin<"global_invocation_id">): void {
  const at = placeKept(gid);
  const q = vec2i(at);
  textureStore(dst, gid.xy, sunAt(at - vec2f(q) - 0.5, pointOne(q), pointOne(q - vec2i(1, 0)), pointOne(q + vec2i(1, 0)), pointOne(q - vec2i(0, 1)), pointOne(q + vec2i(0, 1))));
}
