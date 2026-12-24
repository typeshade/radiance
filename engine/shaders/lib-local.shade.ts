"use typeshade";

// The local exposure's arithmetic (post.shade.ts cells, soften, local; docs/picture.md "The local exposure"), on plain numbers:
// src/units/local.test.ts runs these very functions.
// Light is counted in stops from 0 (a luminance of 0.0002 and less) to 15, a layer of the grid each. 12 is a luminance of 1.

// how much a layer that lies e stops off counts for a layer: they run into each other, so that the grain of a wall stays detail
export function nearby(e: f32): f32 {
  return exp(-0.35 * e * e);
}
// over an edge without a corner, 0.7 stops to each side
export function past(v: f32): f32 {
  const t = clamp(v + 0.7, 0., 1.4);
  return select(max(v, 0.), t * t / 2.8, abs(v) < 0.7);
}
// The change of light l (stops) in surroundings of light `around`. dim: 0 a picture of normal range, 1 one so dark that the eye is wide open.
// In normal range what lies under the middle gets a little darker, as a camera shows it. The deep shade rises. Only a dark picture has its
// brightest parts held back. middle (log2), low, high: where the deep shade and the bright light begin. con, shade, bright, detail: Post.near
export function change(l: f32, around: f32, dim: f32, middle: f32, low: f32, high: f32, con0: f32, shade: f32, bright: f32, detail: f32): f32 {
  const under = middle - (around - 12.);
  const con = con0 * (1. - dim);
  return min((shade + con) * past(under - low), 4.) - con * max(under, 0.) - bright * dim * past(-under - high)
       + 0.25 * con * clamp(-under, 0., 1.) + (detail - 1.) * clamp(l - around, -2., 2.);
}

// The changes of the 16 layers of a place, held so that no light comes out darker than less light beside it. Where shade and sun meet in a
// place, the light between them has the shade's surroundings and then, within a stop, the sun's. The shade's lift ends there, so the edge
// had a bright and a dark line. What falls is made level: the result is the one that never falls and that is nearest to v by the layers'
// weights n (isotonic regression). The layers that hold the shade and the sun weigh the most, so they stay as they are.
export function level(v: array<f32, 16>, n: array<f32, 16>): array<f32, 16> {
  let sum: array<f32, 17> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  let all: array<f32, 17> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  for (let k = 0; k < 16; k++) {
    const w = n[k] + 0.001;
    sum[k + 1] = sum[k] + (f32(k) + v[k]) * w;
    all[k + 1] = all[k] + w;
  }
  let o: array<f32, 16> = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0.];
  for (let k = 0; k < 16; k++) {
    let best: f32 = -1000.;
    for (let i = 0; i <= k; i++) {
      let least: f32 = 1000.;
      for (let j = k + 1; j <= 16; j++) {
        least = min(least, (sum[j] - sum[i]) / (all[j] - all[i]));
      }
      best = max(best, least);
    }
    o[k] = best - f32(k);
  }
  return o;
}
