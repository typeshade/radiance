"use typeshade";

// Analytic detail: the octave between the stored texture and its source, rebuilt in the fragment shader from a gain map and a
// small tile of unit variance (tools/bake_tex.py makes both). Three tile lookups on a triangle grid, each at a hashed offset,
// blended so that the variance stays: no repetition shows, and nothing is stored at the source's size.
import { murmurPair } from "./math/random.shade.ts";
import { Triangle } from "./math/triangles.shade.ts";

// Where grid vertex v reads the tile for source texel coordinate pc. cell: size of a grid cell in source texels.
export function tileUV(pc: vec2, v: vec2, seed: u32, cell: f32, tile: f32, span: u32): vec2 {
  const ax = floor(cell * v.x);
  const ay = floor(cell * (v.y + 0.57735027 * v.x) / 1.15470054);
  const key = ((u32(i32(v.y)) & 0xFFFF) << 16) | (u32(i32(v.x)) & 0xFFFF);
  const h = murmurPair(key, seed);
  const off = vec2(f32(h.x % span), f32(h.y % span));
  return (pc - vec2(ax, ay) + cell + 1. + off) / tile;
}

/** the triangle of the grid that holds the source texel pc */
export function triGrid(pc: vec2, cell: f32): Triangle {
  return Triangle.at((pc - 0.5) / cell);
}
