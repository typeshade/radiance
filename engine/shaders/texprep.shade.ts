"use typeshade";

// Load-time texture work, one full-screen pass per mip level: unpack the four grey planes of a material into one RGBA
// texture, and build the mip chains (colour in linear light, normals as vectors).

class Prep {
  p: vec4u;   // x: mip level to read, y: size of one plane (unpack), z: opacity gain of the level being built, times 4096 (mipColor)
}
declare const prep: uniform<Prep>;
declare const src: texture_2d<f32>;

@vertex
export function vs(vi: builtin<"vertex_index">): vec4 {
  const xs: array<f32, 3> = [-1, 3, -1];
  const ys: array<f32, 3> = [-1, -1, 3];
  const i = i32(vi);
  return vec4(xs[i], ys[i], 0, 1);
}

// One texel of a plane stored at half the size, read with bilinear weights. a, b: the two texels along each axis.
function halfPlane(org: vec2i, a: vec2i, b: vec2i, fr: vec2): f32 {
  const top = mix(textureLoad(src, org + a, 0).r, textureLoad(src, org + vec2i(b.x, a.y), 0).r, fr.x);
  const bottom = mix(textureLoad(src, org + vec2i(a.x, b.y), 0).r, textureLoad(src, org + b, 0).r, fr.x);
  return mix(top, bottom, fr.y);
}

// planes: normal x | normal y at the full size, below them roughness | occlusion at half the size
@fragment
export function unpack(p: builtin<"position">): vec4 {
  const c = vec2i(p.xy);
  const s = i32(prep.p.y);
  const h = s / 2;
  const u = p.xy * 0.5 - 0.5;
  const i0 = vec2i(floor(u));
  const fr = fract(u);
  const a = clamp(i0, vec2i(0), vec2i(h - 1));
  const b = clamp(i0 + 1, vec2i(0), vec2i(h - 1));
  return vec4(textureLoad(src, c, 0).r, textureLoad(src, c + vec2i(s, 0), 0).r, halfPlane(vec2i(0, s), a, b, fr), halfPlane(vec2i(h, s), a, b, fr));
}

@fragment
export function mipColor(p: builtin<"position">): vec4 {
  const c = vec2i(p.xy) * 2;
  const l = i32(prep.p.x);
  const a = textureLoad(src, c, l);
  const b = textureLoad(src, c + vec2i(1, 0), l);
  const d = textureLoad(src, c + vec2i(0, 1), l);
  const e = textureLoad(src, c + vec2i(1, 1), l);
  // colour weighted by opacity, so the background of a leaf texture does not bleed into its edge
  const wa = max(a.a, 0.004);
  const wb = max(b.a, 0.004);
  const wd = max(d.a, 0.004);
  const we = max(e.a, 0.004);
  const lin = (a.rgb ** vec3(2.2) * wa + b.rgb ** vec3(2.2) * wb + d.rgb ** vec3(2.2) * wd + e.rgb ** vec3(2.2) * we) / (wa + wb + wd + we);
  // the gain keeps the share of a leaf texture that is above the cut-off (tools/bake_tex.py works it out per level)
  return vec4(lin ** vec3(1. / 2.2), clamp((a.a + b.a + d.a + e.a) * 0.25 * (f32(prep.p.z) / 4096.), 0., 1.));
}

// The mean of a block of texels. The pictures of the far trees are drawn larger than they are kept and come down here, and
// their mip levels are made with it: their channels are multiplied by the coverage, so the plain mean is the right one.
@fragment
export function box(p: builtin<"position">): vec4 {
  const k = i32(prep.p.y);
  const c = vec2i(p.xy) * k;
  let s = vec4(0.);
  for (let j = 0; j < k; j++) {
    for (let i = 0; i < k; i++) {
      s = s + textureLoad(src, c + vec2i(i, j), 0);
    }
  }
  return s / f32(k * k);
}

function unpackN(t: vec4): vec3 {
  const xy = (t.xy * 255. - 128.) / 127.5;
  return vec3(xy, sqrt(max(1. - dot(xy, xy), 0.)));
}

@fragment
export function mipNra(p: builtin<"position">): vec4 {
  const c = vec2i(p.xy) * 2;
  const l = i32(prep.p.x);
  const a = textureLoad(src, c, l);
  const b = textureLoad(src, c + vec2i(1, 0), l);
  const d = textureLoad(src, c + vec2i(0, 1), l);
  const e = textureLoad(src, c + vec2i(1, 1), l);
  const n = (unpackN(a) + unpackN(b) + unpackN(d) + unpackN(e)) * 0.25;
  const len = max(length(n), 0.0001);
  const nn = n / len;
  // normals that disagree inside the footprint make the surface rougher, not smoother
  const r = (a.z + b.z + d.z + e.z) * 0.25;
  const rough = sqrt(clamp(r * r + (1. - len) * 0.8, 0., 1.));
  return vec4((nn.xy * 127.5 + 128.) / 255., rough, (a.w + b.w + d.w + e.w) * 0.25);
}
