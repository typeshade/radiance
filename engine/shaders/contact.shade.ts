"use typeshade";

// What stands within half a metre of the surfaces in the picture hides a part of the indirect light from them (docs/gi.md). The cells of
// the volumes are that wide, so they do not know it. This finds it from the depth of the picture just drawn, at a fixed number of texels, and
// the draws of the next frame read it where each point was (lib-gi.shade.ts nearRead). It is no part of the light of the sun.
//   first       the depth of one pixel a texel;
//   search      along two lines through each point, how high its surroundings rise over it on both sides (the known horizon search, with the
//               light that a surface gets between the two horizons in closed form), and which
//               way the open part of them lies;
//   soften      the mean over 4 x 4 texels of the same surface: the lines turn from texel to texel and come round in as many.
import { nearCode, nearDepth, nearOpen, tiltCode, tiltOf } from "./lib-gi.shade.ts";

class Near {
  size: vec4;   // x, y: texels, z, w: pixels of the picture
  lens: vec4;   // x, y: tangent of half the field of view across and up, z, w: the near and the far plane
  look: vec4;   // x: metres that are looked at, y: texels at most
  proj: mat4;   // world -> clip
}
declare const near: uniform<Near>;
declare const depthMs: texture_depth_multisampled_2d;
declare const depthOne: texture_2d<f32>;
declare const src: texture_2d<f32>;
declare const dst: texture_storage_2d<"rg32float", "write">;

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
// The light from all sides that a surface takes from the angles between its view way and the horizon h: the integral of cos(a - g) |sin a|
export function shareOf(h: f32, g: f32): f32 {
  return 0.25 * (cos(g) + 2. * h * sin(g) - cos(2. * h - g));
}
// The light that a surface takes from the angles between its view way and the horizon h, for each part of a way: x toward the view, y across it
// (as o below). g: the angle of the normal. In closed form: the integral of (cos a, sin a) cos(a - g) |sin a| from 0 to h
export function partOf(h: f32, g: f32): vec2 {
  return vec2(4. * cos(g) - cos(3. * h - g) - 3. * cos(h + g), 6. * sin(h - g) - sin(3. * h - g) - 3. * sin(h + g) + 8. * sin(g)) / 12.;
}
// the way right (0), up (1) or into (3) the picture, in the world
function row(i: u32): vec3 {
  return normalize(vec3(near.proj[0][i], near.proj[1][i], near.proj[2][i]));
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
    textureStore(dst, gid.xy, vec4(nearCode(1., z), tiltCode(vec3(0.)), 0., 1.));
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
  let whole = 0.;   // the sum with nothing close by
  // the mean way to what is open, and what it is with nothing close by. The two lines alone would turn it, so their difference counts
  let open = vec3(0.);
  let free = vec3(0.);
  for (let s: u32 = 0; s < 2; s++) {
    const a = (f32(s) + turn) * 1.5707963;
    const w = vec3(cos(a), sin(a), 0.);
    const o = w - v * dot(w, v);
    const aside = normalize(o);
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
      const lo = g + clamp(e * angleOf(clamp(c0, -1., 1.)) - g, -1.5707963, 1.5707963);
      const got = partOf(hi, g);
      const all = partOf(lo, g);
      open = open + (v * got.x + aside * got.y) * ml;
      free = free + (v * all.x + aside * all.y) * ml;
      arc = arc + shareOf(hi, g);
      whole = whole + shareOf(lo, g) * ml * 0.5;
    }
    sum = sum + ml * arc * 0.5;
  }
  // (a mean way over half the sphere has two thirds of the length of the normal, and half of each is in the sums)
  const tilt = (open / max(sum, 0.03) - free / max(whole, 0.03)) * 0.75;
  textureStore(dst, gid.xy, vec4(nearCode(clamp(sum, 0.03, 1.), z), tiltCode(row(0) * tilt.x + row(1) * tilt.y - row(3) * tilt.z), 0., 1.));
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
  let tilt = tiltOf(textureLoad(src, q, 0).y) * 0.001;
  for (let j = -2; j < 2; j++) {
    for (let i = -2; i < 2; i++) {
      const c = textureLoad(src, clamp(q + vec2i(i, j), vec2i(0, 0), hi), 0);
      const w = clamp(1.5 - abs(nearDepth(c.x) - z - slope.x * f32(i) - slope.y * f32(j)) / (0.01 * z), 0., 1.);
      sum = sum + w * nearOpen(c.x);
      tilt = tilt + tiltOf(c.y) * w;
      all = all + w;
    }
  }
  textureStore(dst, gid.xy, vec4(nearCode(sum / all, z), tiltCode(tilt / all), 0., 1.));
}
