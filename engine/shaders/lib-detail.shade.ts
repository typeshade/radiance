"use typeshade";

// Analytic detail: the octave between the stored texture and its source, rebuilt in the fragment shader from a gain map and a
// small tile of unit variance (tools/bake_tex.py makes both). Three tile lookups on a triangle grid, each at a hashed offset,
// blended so that the variance stays: no repetition shows, and nothing is stored at the source's size.

export function fmix32(h0: u32): u32 {
  let h = h0;
  h = h ^ (h >> 16);
  h = h * 0x85EBCA6B;
  h = h ^ (h >> 13);
  h = h * 0xC2B2AE35;
  return h ^ (h >> 16);
}

// Where grid vertex v reads the tile for source texel coordinate pc. cell: size of a grid cell in source texels.
export function tileUV(pc: vec2, v: vec2, seed: u32, cell: f32, tile: f32, span: u32): vec2 {
  const ax = floor(cell * v.x);
  const ay = floor(cell * (v.y + 0.57735027 * v.x) / 1.15470054);
  const key = ((u32(i32(v.y)) & 0xFFFF) << 16) | (u32(i32(v.x)) & 0xFFFF);
  const h1 = fmix32(key ^ (seed * 0x9E3779B1));
  const h2 = fmix32(h1 ^ 0x68E31DA4);
  const off = vec2(f32(h1 % span), f32(h2 % span));
  return (pc - vec2(ax, ay) + cell + 1. + off) / tile;
}

// Weights and vertices of the triangle of the grid that holds pc.
export class Tri {
  w: vec3;
  v0: vec2;
  v1: vec2;
  v2: vec2;
}
export function triGrid(pc: vec2, cell: f32): Tri {
  const p = (pc - 0.5) / cell;
  const s = vec2(p.x, -0.57735027 * p.x + 1.15470054 * p.y);
  const b = floor(s);
  const fr = s - b;
  const fz = 1. - fr.x - fr.y;
  const up = fz > 0.;
  const w = max(select(vec3(-fz, 1. - fr.y, 1. - fr.x), vec3(fz, fr.y, fr.x), up), vec3(0.));
  const v0 = select(b + vec2(1., 1.), b, up);
  const v1 = select(b + vec2(1., 0.), b + vec2(0., 1.), up);
  const v2 = select(b + vec2(0., 1.), b + vec2(1., 0.), up);
  return { w: w, v0: v0, v1: v1, v2: v2 };
}
