"use typeshade";

// The picture chain after the scene's passes (units/post.ts). The draws write light (linear, not exposed). Then:
//   blend      one sample a pixel, moved by a part of a pixel every frame, gathered over the frames: the last result is read where
//              each point was (the camera's motion from the depth, the wind's from the draws) and held to the colours round it now;
//   gather     in place of it, a picture of four samples a pixel: their mean; copy: a picture of one sample with no filter;
//   cells      the light of the places of the picture, coarse: what surrounds each pixel (local exposure);
//   fs         to the screen: a little sharper, darker or brighter by what surrounds it, then the tone curve.
// A gathered picture is kept coded (coded, light): exposed, pressed under 1, ten bits a channel. The mean of
// pressed values is near the mean of what the screen shows, so one bright sample does not win over its pixel.
import { change, level, nearby } from "./lib-local.shade.ts";
import { interleaved, interleaved3 } from "./math/noise.shade.ts";

class Post {
  back: mat4;    // clip space of this frame -> of the last one, both without their shift, for a point that stands still
  size: vec4;    // x, y: the picture on the screen (pixels), z, w: one over them
  src: vec4;     // x, y: the picture that is drawn, z, w: one over them
  jit: vec4;     // xy: this frame's shift in drawn pixels (right, down), z: the least share of the four texels of the last picture that must hold a point, or it starts anew (keptOf. 1: no history, a cut), w: this frame's place in the noise (0..1)
  taa: vec4;     // x: the least weight of a frame, y: how far a colour of the history may be from the mean round the pixel (sigmas), z: how sharp the
                 // current frame is read (post.ts), w: how many pixels a frame a nearer surface may go off the way of the pixel beside it, and the pixel goes with it. Under 0 a test: this frame alone
  hide: vec4;    // x: the last picture holds nothing of a point where what stood there moves this many pixels less or more in a frame than the point does, y: the weight of this frame beside such a surface,
                 // z: how sharp the current frame is read where there is no history, w: 1 nothing in the picture has moved for a while: the history is not held to the colours of now
  calm: vec4;    // x: how far a colour of the history may be from the colours of now at least, where thin things are and nothing near moves, y: the motion (pixels a frame) at which that ends (post.ts),
                 // z: how much a pixel with little history takes from its neighbours on the screen, w: taa.y beside a place that a nearer thing left
  look: vec4;    // x: the share of the bloom in the picture, y: the strength of the colours (1: as they are; 0: the first tone curve, a test), z: the toe of that one, w: 1 the coded picture goes to the screen (a test)
  fine: vec4;    // x: the strength of the sharpening, y: how much a colour of the history that lies too far off keeps in a frame, on one surface where nothing moves, z: how sharp the history is read
                 // (0.5: Catmull-Rom), w: more weight of this frame where the history is read half a pixel off its grid
  eye: vec4;     // x, y: the least and the most exposure (stops), z, w: the share of the way to a brighter and to a darker picture in this frame
  key: vec4;     // x: the exposure (stops) for a picture of the mean luminance 1, y: the share of a change of the light that the
                 // exposure takes up, z: the exposure stays while it is less than this off (stops), w: 1 at once (a cut)
  near: vec4;    // the local exposure (near). x: the contrast of a picture of normal range, y: how much of its depth a deep shade loses, z: the same of a
                 // light far over the middle, w: the strength of the detail
  zone: vec4;    // x: the middle (log2 of the exposed luminance), y, z: how many stops under and over it the deep shade and the bright light begin, w: 0 no local exposure
}

declare const post: uniform<Post>;
declare const hdr: texture_2d<f32>;                 // the scene's light, one sample a pixel
declare const hdrMs: texture_multisampled_2d<f32>;  // the same, four samples
declare const depthOne: texture_2d<f32>;
declare const depthWas: texture_2d<f32>;            // the last frame's depth
declare const moved: texture_2d<f32>;               // the wind's part of the motion (clip space)
declare const history: texture_2d<f32>;             // the last result: rgb coded, a: how many frames it holds (heldOf)
declare const picture: texture_2d<f32>;             // this frame's result
declare const lin: sampler;                         // bilinear, clamped
declare const glow: texture_2d<f32>;                // the bloom: level 0 of its chain, light
declare const src: texture_2d<f32>;                 // a level of the chain
declare const bins: storage<array<atomic<u32>>, "read_write">;   // the metering's histogram, a quarter stop a bin
declare const eyeW: storage<array<f32>, "read_write">;           // x: the exposure, y: over the last frame's, z: the mean log2 luminance, w: log2 of the exposure
declare const eyeR: storage<array<f32>>;
declare const cellsW: texture_storage_2d<"rgba16float", "write">;   // the coarse light: 32 x 18 places, 16 layers of a stop one under the other. x: the sum of the weights times the light, y: of the weights. After `soften` x: the change of that layer (stops)
declare const cellsR: texture_2d<f32>;

@vertex
export function vs(vi: builtin<"vertex_index">): vec4 {
  return vec4(select(-1., 3., vi == 1), select(-1., 3., vi == 2), 0., 1.);
}

// Exposed light pressed under 1: as it is up to 0.6, then nearer and nearer to 1. This is close to what the screen shows of it (show), so
// the mean of a pixel's samples is the mean of what is seen: half a pixel of sun beside half a pixel of shade comes out half as
// bright, however far the sun is over white. (x / (1 + x) made that pixel nearly white, and the edges had steps.)
function pressed(c: vec3): vec3 {
  const m = max(max(c.r, c.g), c.b);
  return c * (select(m, 1. - 0.16 / max(m - 0.2, 0.4), m > 0.6) / max(m, 0.000001));
}
// pressed light as it is kept: finer steps near black and near white (a sunlit floor seen from a dark passage is 20 times over white, and the
// local exposure brings it back). Within a pass its square root does, at a tenth of the cost.
function kept(t: vec3): vec3 {
  return asin(sqrt(clamp(t, vec3(0.), vec3(1.)))) * 0.63661977;
}
function unkept(s: vec3): vec3 {
  const x = sin(s * 1.57079633);
  return x * x;
}
function coded(c: vec3): vec3 {
  return kept(pressed(c));
}
// the exposed light of a coded colour
function light(s: vec3): vec3 {
  return unpressed(unkept(s));
}
function unpressed(t: vec3): vec3 {
  const m = max(max(t.r, t.g), t.b);
  return t * (select(m, 0.2 + 0.16 / max(1. - m, 0.001), m > 0.6) / max(m, 0.000001));
}
function toYCoCg(c: vec3): vec3 {
  return vec3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b);
}
function fromYCoCg(c: vec3): vec3 {
  return vec3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z);
}
// What a pass writes, with a noise that is another one every frame. It turns the
// rounding to ten bits into noise: a value that is rounded the same way every frame would never reach its mean.
function stored(s: vec3, p: vec2, held: f32): vec4 {
  return vec4(s + (interleaved3(p, post.jit.w) - 0.5) / 1023., held);
}

// The history at uv through a cubic filter in five bilinear reads. A picture that is read between its texels every frame loses
// its fine detail: half a pixel off, a bilinear read keeps 71 % of what repeats every four pixels, a Catmull-Rom filter (0.5) keeps 88 % of it, and
// 0.8 keeps it (calculated). What it adds is held by the colours round the pixel.
function historyAt(uv: vec2): vec3 {
  const sp = uv * post.size.xy;
  const tc = floor(sp - 0.5) + 0.5;
  const f = sp - tc;
  const c = post.fine.z;
  const w0 = -c * f * (1. - f) * (1. - f);
  const w1 = 1. + f * f * (c - 3. + (2. - c) * f);
  const w2 = f * (c + f * (3. - 2. * c - (2. - c) * f));
  const w3 = -c * f * f * (1. - f);
  const w12 = w1 + w2;
  const t0 = (tc - 1.) * post.size.zw;
  const t3 = (tc + 2.) * post.size.zw;
  const t12 = (tc + w2 / w12) * post.size.zw;
  const s = textureSampleLevel(history, lin, vec2(t12.x, t0.y), 0.).rgb * (w12.x * w0.y)
          + textureSampleLevel(history, lin, vec2(t0.x, t12.y), 0.).rgb * (w0.x * w12.y)
          + textureSampleLevel(history, lin, t12, 0.).rgb * (w12.x * w12.y)
          + textureSampleLevel(history, lin, vec2(t3.x, t12.y), 0.).rgb * (w3.x * w12.y)
          + textureSampleLevel(history, lin, vec2(t12.x, t3.y), 0.).rgb * (w12.x * w3.y);
  const n = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return clamp(s / n, vec3(0.), vec3(1.));
}

// The history from those of four texels of the drawn picture that hold the point (keptOf)
function historyOf(first: vec2<i32>, share: vec4): vec3 {
  return heldAt(first) * share.x + heldAt(first + vec2i(1, 0)) * share.y + heldAt(first + vec2i(0, 1)) * share.z + heldAt(first + vec2i(1, 1)) * share.w;
}
function heldAt(q: vec2<i32>): vec3 {
  return textureLoad(history, vec2i(clamp((vec2(q) + 0.5) * post.src.zw * post.size.xy, vec2(0.), post.size.xy - 1.)), 0).rgb;
}

// The frames that a pixel of the history holds, in the two bits beside its colour: 1, 2, 4, 8 or more.
function heldOf(a: f32): f32 {
  return exp2(floor(a * 3. + 0.5));
}

// What the last picture holds of a point, at the four texels round the place where the point was.
class Kept {
  share: vec4;   // how much each of them counts: lower left, right, upper left, right as the texels lie. 0: another surface lay there
  thin: f32;     // 1: not all of what lay there or next to it is one surface
  beside: f32;   // 1: a nearer surface that goes another way over the screen lay there or next to it
}
// A texel is of another surface when its depth is another one than the point's and what lay there goes another way over the screen than the point:
// a stem close by uncovers the ground behind it, and a leaf passes over the ground. Where both go the same way (a still camera, plants far away) the
// texel counts, whatever its depth: a leaf thinner than a pixel is in some of the frames, and the mean of all of them is right.
// first: the lowest of the four texels, f: where the place lies between them (0..1), hi: the last texel, was: that place and its depth (clip space),
// size: screen pixels a unit of it, least: how many pixels a frame another surface may go off the point's way, front: 1 when the pixel only goes with this
// point and is of a farther surface itself: a farther texel counts then
export function keptOf(last: texture_2d<f32>, first: vec2<i32>, f: vec2, hi: vec2<i32>, back: mat4, ndc: vec2, was: vec3, size: vec2, least: f32, front: f32): Kept {
  let share = vec4((1. - f.x) * (1. - f.y), f.x * (1. - f.y), (1. - f.x) * f.y, f.x * f.y);
  let beside: f32 = 0.;
  let thin: f32 = 0.;
  const o0 = back * vec4(ndc, 0., 1.);     // (the matrix once: a depth goes along its third column)
  const o1 = back[2];
  const d0 = 1. - was.z;
  for (let j = -1; j < 3; j++) {
    for (let i = -1; i < 3; i++) {
      const z = textureLoad(last, clamp(first + vec2i(i, j), vec2i(0, 0), hi), 0).x;
      const nearer = 1. - z > 1.05 * d0;
      const farther = 1.05 * (1. - z) < d0;
      const mid = i >= 0 && i < 2 && j >= 0 && j < 2;
      if (nearer || farther) {
        thin = 1.;
      }
      if (nearer || (mid && farther && front < 0.5)) {
        const o = o0 + o1 * z;
        const away = (o.xy / o.w - was.xy) * size;
        if (dot(away, away) > least * least) {
          if (nearer) {
            beside = 1.;
          }
          if (mid) {
            share[i + 2 * j] = 0.;
          }
        }
      }
    }
  }
  return { share: share, thin: thin, beside: beside };
}

// How much of what lies too far off the colours of now a history keeps in a frame. rest: of a picture where nothing moves at all, soft: of one
// surface (thin 0) where nothing near moves (slow 1)
export function excessOf(rest: f32, soft: f32, slow: f32, thin: f32): f32 {
  return max(rest, soft * slow * (1. - thin));
}

// The weight of the frame of now after `held` frames: the mean of all of them at first, then `least`. more: what an edge or a place that changed
// adds, say: how much this frame has to say here. Never over 1: the result would lie beyond the colour of now
export function weightOf(held: f32, least: f32, more: f32, say: f32): f32 {
  return min((select(max(least, 1. / (held + 1.)), least, held > 7.5) + more) * say, 1.);
}

@fragment
export function blend(p: builtin<"position">): vec4 {
  const uv = p.xy * post.size.zw;
  // the middle of this pixel in the drawn picture, and the drawn pixel whose sample is nearest to it: the samples lie off
  // the middles of their pixels by the frame's shift
  const at = uv * post.src.xy;
  const near = vec2i(floor(at + post.jit.xy));
  const hi = vec2i(post.src.xy) - vec2i(1, 1);
  const k = post.size.xy * post.src.zw;       // screen pixels a drawn pixel spans
  let m1 = vec3(0.);
  let m2 = vec3(0.);
  let mp = vec3(0.);
  let cs = vec3(0.);
  let ws = 0.;
  let cw = vec3(0.);   // the same, wider: for a pixel with no history
  let ww = 0.;
  let dn = 1.;
  let fast = 0.;       // the fastest of the wind's motions round the pixel, squared (clip space)
  let qn = near;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const q = clamp(near + vec2i(i, j), vec2i(0, 0), hi);
      const t = pressed(textureLoad(hdr, q, 0).rgb * eyeR[0]);
      const s = sqrt(t);
      const c = toYCoCg(s);
      m1 = m1 + c;
      m2 = m2 + c * c;
      mp = mp + t;
      const d = (vec2(near + vec2i(i, j)) + 0.5 - post.jit.xy - at) * k;
      const w = exp(-post.taa.z * dot(d, d));
      cs = cs + t * w;
      ws = ws + w;
      const v = exp(-post.hide.z * dot(d, d));
      cw = cw + t * v;
      ww = ww + v;
      if (i * j != 0 || i == j) {   // (five of the nine say enough)
        const o = textureLoad(moved, q, 0).xy * post.size.xy * 0.5;
        fast = max(fast, dot(o, o));
      }
      const z = textureLoad(depthOne, q, 0).x;
      if (z < dn) {
        dn = z;
        qn = q;
      }
    }
  }
  const cur = cs / max(ws, 0.0001);                    // pressed, not coded
  if (post.taa.w < 0.) {
    return stored(coded(textureLoad(hdr, clamp(near, vec2i(0, 0), hi), 0).rgb * eyeR[0]), p.xy, 0.);
  }
  // Where this point was in the last picture. At an edge the pixel moves with what is in front of it. On one surface it moves
  // with its own point: the motion of the next pixel, frame after frame, would carry the ground of a walk off its place.
  const own = clamp(near, vec2i(0, 0), hi);
  const z0 = textureLoad(depthOne, own, 0).x;
  let edge = (1. - dn) > 1.05 * (1. - z0);
  let ndc = ((vec2(qn) + 0.5 - post.jit.xy) * post.src.zw * 2. - 1.) * vec2(1., -1.);
  let was = post.back * vec4(ndc, dn, 1.);
  // (the history follows the stem, and the half of the pixel that is behind it goes another way. A little apart, this frame counts for more. Far
  // apart, the pixel moves with its own point, and keptOf leaves out what the stem had covered)
  let split: f32 = 0.;
  if (edge) {
    const o = post.back * vec4(ndc, z0, 1.);
    const apart = length((o.xy / o.w - was.xy / was.w) * post.size.xy) * 0.5;
    edge = apart <= post.taa.w;
    split = select(0., min(apart, 1.), edge);
  }
  if (!edge) {
    dn = z0;
    qn = own;
    ndc = ((vec2(own) + 0.5 - post.jit.xy) * post.src.zw * 2. - 1.) * vec2(1., -1.);
    was = post.back * vec4(ndc, z0, 1.);
  }
  const step = (was.xy / was.w - ndc + textureLoad(moved, qn, 0).xy) * vec2(0.5, -0.5);
  const from = uv + step;
  const inside = post.jit.z < 0.999 && was.w > 0. && from.x > 0. && from.x < 1. && from.y > 0. && from.y < 1.;
  if (!inside) {
    return stored(kept(cw / ww), p.xy, 0.);
  }
  const there = from * post.src.xy - 0.5;
  const old = keptOf(depthWas, vec2i(floor(there)), fract(there), hi, post.back, ndc, was.xyz / was.w, post.size.xy * 0.5, post.hide.x, select(0., 1., edge));
  // A thing that left one or two texels off did not hide the point, but it coloured the pixel there: the samples of an edge are a mix of
  // both sides. Such a history is held closer to the colours of now, or each frame of a walk leaves a line along the edge
  const beside = old.beside > 0.5;
  const all = dot(old.share, vec4(1.));
  if (all < post.jit.z) {
    return stored(kept(cw / ww), p.xy, 0.);
  }
  m1 = m1 / 9.;
  // (a leaf thinner than a pixel is not in all of the frames: nine samples of one colour do not say that it is gone. Where nothing
  // moves, the history may lie off them. On one surface the shadow of a crown moves in the wind, and
  // nothing says so: there the history comes back to the colours of now, but over a few frames, for a fine line of the ground is not in all frames either)
  const go = step * post.size.xy;
  const slow = select(1. - smoothstep(0., post.calm.y, sqrt(max(fast, dot(go, go)))), 0., beside);
  const calm = post.calm.x * slow * old.thin;
  const box = sqrt(max(m2 / 9. - m1 * m1, vec3(0.))) * select(post.taa.y, post.calm.w, beside) + 0.002 + calm;
  // (the history is a mean of pressed values, so its box lies round such a mean: the mean of their roots is less, and a history
  // that is held to it grows darker where leaves are seen before the sky)
  m1 = toYCoCg(sqrt(mp / 9.));
  let h = vec3(0.);
  if (all > 0.999) {
    h = historyAt(from);
  } else {
    h = historyOf(vec2i(floor(there)), old.share / all);
  }
  h = sqrt(unkept(h));
  if (abs(eyeR[1] - 1.) > 0.0005) {
    h = sqrt(pressed(unpressed(h * h) * eyeR[1]));                 // the last frame's exposure was another one
  }
  // clipped along the line to the mean round the pixel: what was there and is gone, goes
  const v = toYCoCg(h) - m1;
  const u = abs(v / box);
  const far = max(max(u.x, u.y), u.z);
  const hc = mix(clamp(fromYCoCg(m1 + v / max(far, 1.)), vec3(0.), vec3(1.)), h, excessOf(post.hide.w, post.fine.y, slow, old.thin));
  const held = heldOf(textureLoad(history, vec2i(from * post.size.xy), 0).a);
  // a sample far from the pixel's middle says less of it (a picture that is enlarged)
  const say = select(1., min(ws, 1.), post.src.x < post.size.x);
  // (between the texels of the history every reading takes some of its detail: there this frame counts for more)
  const g = fract(from * post.size.xy - 0.5);
  const off = 2. * dot(g, 1. - g);
  const w = weightOf(held, post.taa.x, max(post.fine.w * off, post.hide.y * split), say);
  // 1 -> 2 -> 4 -> 8: a step up in one, a half and a quarter of the frames
  const up = select(1., 0., interleaved(p.yx + 17., post.jit.w) * max(held, 1.) > 1.);
  const level = clamp(log2(held) + up, 0., 3.);
  return stored(kept(mix(hc * hc, cur, w)), p.xy, level / 3.);
}

@fragment
export function gather(p: builtin<"position">): vec4 {
  const q = vec2i(p.xy);
  const e = eyeR[0];
  const c = pressed(textureLoad(hdrMs, q, 0).rgb * e) + pressed(textureLoad(hdrMs, q, 1).rgb * e)
          + pressed(textureLoad(hdrMs, q, 2).rgb * e) + pressed(textureLoad(hdrMs, q, 3).rgb * e);
  return stored(kept(c * 0.25), p.xy, 0.);
}

@fragment
export function copy(p: builtin<"position">): vec4 {
  return stored(coded(textureLoad(hdr, vec2i(p.xy * post.size.zw * post.src.xy), 0).rgb * eyeR[0]), p.xy, 0.);
}

// ---- exposure. The light of 160 x 96 places of this frame's picture goes into a histogram of quarter stops, the middle of the
// picture up to three times. The mean of its middle 80 % is the light that the eye is set for: a gap of bright sky or a dark
// trunk close by moves it little.
function count(gid: vec3u, c: vec3): void {
  const l = log2(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0001));
  const d = (vec2(gid.xy) + 0.5) / vec2(160., 96.) * 2. - 1.;
  if (l > -12.) {   // (nothing was drawn where there is no light)
    atomicAdd(bins[u32(clamp((l + 12.) * 4., 0., 63.))], 1 + u32(2.99 * max(1. - dot(d, d), 0.)));
  }
}
@compute([8, 8, 1])
export function meter(gid: builtin<"global_invocation_id">): void {
  count(gid, textureLoad(hdr, vec2i((vec2(gid.xy) + 0.5) / vec2(160., 96.) * post.src.xy), 0).rgb);
}
@compute([8, 8, 1])
export function meterMs(gid: builtin<"global_invocation_id">): void {
  count(gid, textureLoad(hdrMs, vec2i((vec2(gid.xy) + 0.5) / vec2(160., 96.) * post.src.xy), 0).rgb);
}
@compute([1, 1, 1])
export function adapt(): void {
  let all: f32 = 0.;
  for (let i = 0; i < 64; i++) {
    all = all + f32(atomicLoad(bins[i]));
  }
  let before: f32 = 0.;
  let sum: f32 = 0.;
  let n: f32 = 0.;
  for (let i = 0; i < 64; i++) {
    const c = f32(atomicLoad(bins[i]));
    const w = max(min(before + c, 0.9 * all) - max(before, 0.1 * all), 0.);
    sum = sum + w * ((f32(i) + 0.5) * 0.25 - 12.);
    n = n + w;
    before = before + c;
    atomicStore(bins[i], 0);
  }
  const mean = select(0., sum / max(n, 1.), n > 0.);
  const goal = clamp(post.key.x - post.key.y * mean, post.eye.x, post.eye.y);
  const old = eyeW[3];
  const d = goal - old;
  const step = sign(d) * max(abs(d) - post.key.z, 0.) * select(post.eye.w, post.eye.z, d > 0.);
  const now = select(old + step, goal, post.key.w > 0.5);
  eyeW[0] = exp2(now);
  eyeW[1] = exp2(now - old);
  eyeW[2] = mean;
  eyeW[3] = now;
}

// ---- bloom: the picture at a quarter of its side, four times halved and gathered back up. The means are of coded values, so a
// lone bright pixel does not make a blob.
@fragment
export function shrinkFirst(p: builtin<"position">): vec4 {
  const uv = p.xy * 4. * post.size.zw;
  const d = post.size.zw;
  const s = textureSampleLevel(picture, lin, uv + vec2(-d.x, -d.y), 0.).rgb + textureSampleLevel(picture, lin, uv + vec2(d.x, -d.y), 0.).rgb
          + textureSampleLevel(picture, lin, uv + vec2(-d.x, d.y), 0.).rgb + textureSampleLevel(picture, lin, uv + vec2(d.x, d.y), 0.).rgb;
  return vec4(min(light(s * 0.25), vec3(60.)), 1.);
}
@fragment
export function shrink(p: builtin<"position">): vec4 {
  const ts: vec2u = textureDimensions(src);
  const d = 1. / vec2(ts);
  const uv = p.xy * 2. * d;
  const s = textureSampleLevel(src, lin, uv, 0.).rgb * 4.
          + textureSampleLevel(src, lin, uv + vec2(-d.x, -d.y), 0.).rgb + textureSampleLevel(src, lin, uv + vec2(d.x, -d.y), 0.).rgb
          + textureSampleLevel(src, lin, uv + vec2(-d.x, d.y), 0.).rgb + textureSampleLevel(src, lin, uv + vec2(d.x, d.y), 0.).rgb;
  return vec4(s * 0.125, 1.);
}
// a 3 x 3 tent of the smaller level, mixed (blend) with this one
@fragment
export function widen(p: builtin<"position">): vec4 {
  const ts: vec2u = textureDimensions(src);
  const d = 1. / vec2(ts);
  const uv = p.xy * 0.5 * d;
  const s = textureSampleLevel(src, lin, uv + vec2(-0.5, -0.5) * d, 0.).rgb + textureSampleLevel(src, lin, uv + vec2(0.5, -0.5) * d, 0.).rgb
          + textureSampleLevel(src, lin, uv + vec2(-0.5, 0.5) * d, 0.).rgb + textureSampleLevel(src, lin, uv + vec2(0.5, 0.5) * d, 0.).rgb;
  return vec4(s * 0.25, 1.);
}

// ---- local exposure: a picture whose shade and whose sun lie too far apart for one exposure. Each pixel is made brighter or
// darker by the light of what surrounds it, and keeps its own detail. What surrounds it is the mean of the picture near it, of the pixels
// about as bright as it is (the bilateral grid of Chen, Paris and Durand 2007): so a dark wall beside a bright opening does not take part of
// its light, and there is no halo. A pixel counts for a place by its distance and for a layer by its light, both without a step, so
// nothing jumps while the camera moves. `cells` fills the grid, `soften` makes the change of each layer of it, `local` reads that.
@compute([8, 2, 1])
export function cells(gid: builtin<"global_invocation_id">): void {
  const ts: vec2u = textureDimensions(src);
  const size = vec2(ts);
  const per = size / vec2(32., 18.);
  const mid = (vec2(gid.xy) + 0.5) * per;
  const lo = vec2i(max(ceil(mid - per - 0.5), vec2(0.)));
  const hi = vec2i(min(floor(mid + per - 0.5), size - 1.));
  let sum: array<f32, 16> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  let n: array<f32, 16> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  let all: f32 = 0.;
  for (let y = lo.y; y <= hi.y; y++) {
    for (let x = lo.x; x <= hi.x; x++) {
      const d = 1. - abs(vec2(vec2i(x, y)) + 0.5 - mid) / per;
      const w = max(d.x, 0.) * max(d.y, 0.);
      const l = layerOf(dot(textureLoad(src, vec2i(x, y), 0).rgb, vec3(0.2126, 0.7152, 0.0722)));
      const k = i32(l);
      const f = l - f32(k);
      n[k] = n[k] + w * (1. - f);
      sum[k] = sum[k] + w * (1. - f) * l;
      n[k + 1] = n[k + 1] + w * f;
      sum[k + 1] = sum[k + 1] + w * f * l;
      all = all + w;
    }
  }
  for (let k = 0; k < 16; k++) {
    let a = vec2(0.);
    for (let j = max(k - 4, 0); j <= min(k + 4, 15); j++) {
      a = a + vec2(sum[j], n[j]) * nearby(f32(j - k));
    }
    textureStore(cellsW, vec2u(gid.x, gid.y + u32(k) * 18), vec4(a / max(all, 0.0001), 0., 1.));
  }
}
@compute([8, 2, 1])
export function soften(gid: builtin<"global_invocation_id">): void {
  const dim = smoothstep(2., 3.2, eyeR[3]);
  let n: array<f32, 16> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  let v: array<f32, 16> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  for (let k = 0; k < 16; k++) {
    let a = vec2(0.);
    let all: f32 = 0.;
    for (let j = -2; j <= 2; j++) {
      for (let i = -2; i <= 2; i++) {
        const w = exp(-0.5 * f32(i * i + j * j));
        const q = vec2i(clamp(i32(gid.x) + i, 0, 31), clamp(i32(gid.y) + j, 0, 17) + k * 18);
        a = a + textureLoad(cellsR, q, 0).xy * w;
        all = all + w;
      }
    }
    // (a layer that nothing near holds has itself for its surroundings)
    const l = f32(k);
    n[k] = a.y / all;
    v[k] = change(l, (a.x / all + l * 0.0001) / (n[k] + 0.0001), dim, post.zone.x, post.zone.y, post.zone.z, post.near.x, post.near.y, post.near.z, post.near.w);
  }
  const o = level(v, n);
  for (let k = 0; k < 16; k++) {
    textureStore(cellsW, vec2u(gid.x, gid.y + u32(k) * 18), vec4(o[k], 0., 0., 1.));
  }
}
function layerOf(y: f32): f32 {
  return clamp(log2(max(y, 0.0002)) + 12., 0., 14.999);
}
function layerAt(uv: vec2, k: f32): f32 {
  return textureSampleLevel(cellsR, lin, vec2(clamp(uv.x * 32., 0.5, 31.5) / 32., (k * 18. + clamp(uv.y * 18., 0.5, 17.5)) / 288.), 0.).x;
}
// the change of a pixel in stops, by its place and its light (lib-local.shade.ts)
function local(uv: vec2, y: f32): f32 {
  const l = layerOf(y);
  const k = floor(l);
  return mix(layerAt(uv, k), layerAt(uv, k + 1.), l - k);
}

// toe: 0.03 is the curve as fitted: it presses the darkest few hundredths of the range down to a quarter or a third of themselves, which suits a
// picture in the sun. An eye in the shade sees into the dark parts: the host raises the toe as the eye adapts.
function tonemap(c: vec3, toe: f32): vec3 {
  // ACES fitted (Narkowicz), then display gamma
  const x = c * 0.72;
  const m = (x * (2.51 * x + toe)) / (x * (2.43 * x + 0.59) + 0.14);
  return clamp(m, vec3(0.), vec3(1.)) ** vec3(1. / 2.2);
}

// The tone curve: light under 0.76 is shown as it is, down to the darkest shade. Over that its largest channel nears 1 and it goes
// slowly to white (the shoulder of the Khronos PBR neutral curve). That curve also takes up to 0.04 off every colour, for the light
// that a glossy surface throws back. Here that light is not in the shade, and what was taken off was the shade. Its one good
// effect was a stronger colour, and the strength (look.y) gives that without the loss.
function show(c0: vec3): vec3 {
  const y = dot(c0, vec3(0.2126, 0.7152, 0.0722));
  let c = max(y + post.look.y * (c0 - y), vec3(0.));
  const top = max(max(c.r, c.g), c.b);
  if (top > 0.76) {
    const n = 1. - 0.0576 / (top + 0.24 - 0.76);
    c = mix(c * (n / top), vec3(n), 1. - 1. / (0.15 * (top - n) + 1.));
  }
  c = clamp(c, vec3(0.), vec3(1.));
  return select(1.055 * c ** vec3(1. / 2.4) - 0.055, c * 12.92, c <= vec3(0.0031308));
}

@fragment
export function fs(p: builtin<"position">): vec4 {
  const q = vec2i(p.xy);
  const got = textureLoad(picture, q, 0);
  let s = got.rgb;
  if (post.fine.x > 0.) {
    // sharper where the neighbours leave room for it (after AMD's CAS)
    const hi = vec2i(post.size.xy) - vec2i(1, 1);
    const a = textureLoad(picture, vec2i(q.x, max(q.y - 1, 0)), 0).rgb;
    const b = textureLoad(picture, vec2i(q.x, min(q.y + 1, hi.y)), 0).rgb;
    const c = textureLoad(picture, vec2i(max(q.x - 1, 0), q.y), 0).rgb;
    const d = textureLoad(picture, vec2i(min(q.x + 1, hi.x), q.y), 0).rgb;
    const lo = min(min(min(a, b), min(c, d)), s);
    const top = max(max(max(a, b), max(c, d)), s);
    const k = sqrt(clamp(min(lo, 1. - top) / max(top, vec3(0.0001)), vec3(0.), vec3(1.))) * (-0.2 * post.fine.x);
    // (a pixel with one frame or two, beside the edge of a turning picture or where a stem uncovered it, is noise: it takes the mean of the five)
    const young = post.calm.z * (1. - got.a) * (1. - got.a);
    s = mix(clamp((s + k * (a + b + c + d)) / (1. + 4. * k), vec3(0.), vec3(1.)), (s + a + b + c + d) * 0.2, young);
  }
  if (post.look.w > 0.5) {
    return vec4(s, 1.);
  }
  let c = light(s);
  if (post.look.x > 0.) {
    c = mix(c, textureSampleLevel(glow, lin, p.xy * post.size.zw, 0.).rgb, post.look.x);
  }
  if (post.look.y >= 0.5 && post.zone.w > 0.5) {
    c = c * exp2(local(p.xy * post.size.zw, dot(c, vec3(0.2126, 0.7152, 0.0722))));
  }
  if (post.look.y < 0.5) {
    return vec4(tonemap(c, post.look.z), 1.);
  }
  return vec4(show(c), 1.);
}

// a debug view: the draws wrote the screen's colours
@fragment
export function fsPlain(p: builtin<"position">): vec4 {
  return vec4(textureLoad(hdr, vec2i(p.xy * post.size.zw * post.src.xy), 0).rgb, 1.);
}
@fragment
export function fsPlainMs(p: builtin<"position">): vec4 {
  const q = vec2i(p.xy);
  return vec4((textureLoad(hdrMs, q, 0).rgb + textureLoad(hdrMs, q, 1).rgb + textureLoad(hdrMs, q, 2).rgb + textureLoad(hdrMs, q, 3).rgb) * 0.25, 1.);
}
