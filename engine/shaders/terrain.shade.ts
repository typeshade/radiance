"use typeshade";

// The ground of a scene: a grid with no vertex buffer (position from the vertex index), lifted by the scene's height samples
// (terrainHeight, the same sum as the CPU's groundAt), textured with one to four ground materials laid over each other by
// the scene's rules (store/contract.ts GroundMix: value noise, slope, a weight map).
import { Frame, terrainHeight, terrainNormal, applyFog, lightOut, shadeLight, shadowEnd } from "./lib-common.shade.ts";
import { SunCone, coneReads } from "./lib-casters.shade.ts";
import { Crown, SunSpot, SunSpots, nearPart } from "./lib-sun.shade.ts";
import { triGrid, tileUV } from "./lib-detail.shade.ts";
import { GiPlace, giRead, giFacing, logCoded, nearRead, nearShare } from "./lib-gi.shade.ts";
import { valueNoise } from "./math/noise.shade.ts";
import { Patch, Tiling } from "./algorithm/tiling.shade.ts";

class Ground {
  scale: vec4;   // metres one repeat of each of the four ground textures covers
  det0: vec4;    // per layer: colour gain scale
  det1: vec4;    // per layer: normal gain scale
  seed: vec4;    // per layer: seed
  mixes: array<vec4, 20>;   // five rows per layer
  dt: vec4;      // x: tile size, y: grid cell, z: hash span, w: stored texture size
  count: vec4;   // x: number of grounds (1..4)
  noise: array<vec4, 4>;   // per layer: value noise term [scale, offset, lo, hi] (scale 0: none)
  slope: array<vec4, 4>;   // per layer: x, y: slope term [lo, hi] of the normal's up component, z: 1 when the term is on, w: weight map channel + 1 (0: none)
  moss: vec4;    // value noise of the moss [scale, offset, lo, hi] (scale 0: none)
  mossOn: vec4;  // per layer: the share of the moss it shows
  dl: vec4;      // per layer: its detail record's layer in the shared detail arrays (-1: none)
}

declare const frame: uniform<Frame>;
declare const ground: uniform<Ground>;
declare const colorTex: texture_2d_array<f32>;
declare const nraTex: texture_2d_array<f32>;  // normal x, normal y (BC5); or all four planes (roTex 1 x 1)
declare const roTex: texture_2d_array<f32>;   // roughness, occlusion (BC5); 1 x 1 when nraTex holds all four
declare const smp: sampler;
declare const gainTex: texture_2d_array<f32>;
declare const tileTex: texture_2d_array<f32>;
declare const smpTile: sampler;
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;
// the volumes of the indirect light (lib-gi.shade.ts); 1 x 1 x 1 without it
declare const giAt: uniform<GiPlace>;
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giG: texture_3d<f32>;
declare const giB: texture_3d<f32>;
declare const nearTex: texture_2d<f32>;       // what stands close by each point of the last picture (contact.shade.ts)
declare const crownTex: texture_2d_array<f32>;      // what the crowns let through of the sun (crowns.shade.ts)
declare const giSmp: sampler;                 // trilinear, repeat
declare const coverTex: texture_2d<f32>;      // how much of the sky the crowns above a place hide, over the whole map
declare const heightTex: texture_2d<f32>;     // the scene's height samples, metres (lib-common terrainHeight)
declare const mixTex: texture_2d<f32>;        // the scene's weight map (1 x 1 when it has none), texels at the height samples' places

interface VOut {
  clip: builtin<"position">;
  world: vec3;
  nrm: vec3;
}

@vertex
export function vs(vi: builtin<"vertex_index">): VOut {
  const n = u32(frame.ground.y);
  const g = vec2(f32(vi % n), f32(vi / n)) / f32(n - 1);
  const xz = (g - 0.5) * frame.ground.x;
  const world = vec3(xz.x, terrainHeight(heightTex, xz, frame.ground.x), xz.y);
  return { clip: frame.viewProj * vec4(world, 1.), world: world, nrm: terrainNormal(heightTex, xz, frame.ground.x) };
}

// dx, dy: how the point moves from a pixel to the next
function mapShare(world: vec3, n: vec3, dx: vec3, dy: vec3, far: bool, soft: bool): f32 {
  let map = frame.shadow0;
  if (far) {
    map = frame.shadow1;
  }
  const spot = SunSpot.at(map, world, n, select(frame.shadowInfo.y, frame.shadowInfo.z, far), frame.shadowInfo.w, frame.fog.w, select(i32(frame.was.w), 1, far));
  if (!spot.inside(frame.fog.w)) {
    return 1.;
  }
  // Far slopes seen from low: a pixel spans many texels one way, and a few reads in its middle leave dots along a shadow's
  // edge. Eight reads over what the pixel spans (a, b: its sides in the map).
  const a = (map * vec4(dx, 0.)).xy * vec2(0.5, -0.5);
  const b = (map * vec4(dy, 0.)).xy * vec2(0.5, -0.5);
  const wide = max(dot(a, a), dot(b, b)) * frame.shadowInfo.w * frame.shadowInfo.w;
  const reads = coneReads(frame.was.z);
  if (soft && reads > 0) {
    const cone = SunCone.of(spot, map, n, world, frame.eye.xyz, frame.camRight, frame.camUp, frame.camFwd.xyz, frame.jit.z);
    if (wide > 9.) {
      return cone.over(a, b).light(reads, crownTex, giSmp, shadowMap, shadowSmp).share;
    }
    return cone.light(reads, crownTex, giSmp, shadowMap, shadowSmp).share;
  }
  if (soft) {
    const spots = SunSpots.at(spot, frame.near0, frame.near1, frame.near2, frame.near3);
    if (wide > 9.) {
      return spots.over(Crown.at(spot, crownTex, giSmp), a, b, crownTex, giSmp, shadowMap, shadowSmp);
    }
    return spots.soft(Crown.at(spot, crownTex, giSmp), crownTex, giSmp, shadowMap, shadowSmp);
  }
  if (wide > 2.) {
    return spot.over(a, b, shadowMap, shadowSmp);
  }
  return spot.spline(shadowMap, shadowSmp);
}
function sunShadow(world: vec3, n: vec3, dx: vec3, dy: vec3): f32 {
  const soft = frame.was.z > 0.5;
  const near = nearPart(distance(world, frame.eye.xyz), frame.shadowInfo.x, soft);
  let s = 0.;
  if (near > 0.) {
    s = near * mapShare(world, n, dx, dy, false, soft);
  }
  if (near < 1.) {
    s = s + (1. - near) * mapShare(world, n, dx, dy, true, false);
  }
  return mix(1., s, frame.sun.w);
}

/** What the ground is made of at a place, before the light: a sum that each layer adds to. */
class Soil {
  color: vec3;
  slope: vec2;     // the normal's x and y: x east, y north (the picture's right and up)
  matter: vec2;    // roughness, occlusion
  whole: f32;      // the shares of the patches in it
  lead: Patch;     // the patch with the largest share
  top: i32;        // its layer

  static none(): Soil {
    return { color: vec3(0.), slope: vec2(0.), matter: vec2(0.), whole: 0., lead: { uv: vec2(0.), turn: vec2(1., 0.), share: 0. }, top: 0 };
  }
  /** one layer of the ground, its pictures laid so that no repeat shows. dpx, dpy: a pixel's steps on the ground (m) */
  static of(layer: i32, place: vec2, dpx: vec2, dpy: vec2): Soil {
    const metres = ground.scale[layer];
    const tiling = Tiling.at(place / metres, u32(layer));
    const calm = Tiling.calm(dpx / metres, dpy / metres) / metres;
    let mean = vec3(0.);
    if (tiling.mixed()) {
      mean = textureSampleLevel(colorTex, smp, vec2(0.), layer, 16.).rgb;   // (its last level: one texel)
    }
    let soil = Soil.none();
    tiling.each((patch) => { soil.read(patch, layer, dpx * calm, dpy * calm, mean); });
    return soil;
  }
  /** Adds what one patch of a layer's pictures shows. dx, dy: a pixel's steps, in repeats. mean: the mean colour of the picture. */
  read(patch: Patch, layer: i32, dx: vec2, dy: vec2, mean: vec3): void {
    const across = patch.onto(dx);
    const down = patch.onto(dy);
    const color = textureSampleGrad(colorTex, smp, patch.uv, layer, across, down).rgb;
    let n = textureSampleGrad(nraTex, smp, patch.uv, layer, across, down);
    // a 1 x 1 roTex: nraTex holds all four planes (rgba8, or BC7); else the normal and the roughness, occlusion are two BC5
    if (textureDimensions(roTex, 0).x > 1) {
      n = vec4(n.xy, textureSampleGrad(roTex, smp, patch.uv, layer, across, down).xy);
    }
    const share = patch.share * Tiling.standsOut(color, mean);
    this.color += color * share;
    this.slope += Soil.turnedBack(patch, (n.xy * 255. - 128.) / 127.5) * share;
    this.matter += n.zw * share;
    this.whole += share;
    if (share > this.lead.share) {
      this.lead = { uv: patch.uv, turn: patch.turn, share: share };
    }
  }
  /** Adds a layer, the number `from`, that covers `cover` of the ground here. */
  lay(layer: Soil, from: i32, cover: f32): void {
    const share = cover / layer.whole;
    this.color += layer.color * share;
    this.slope += layer.slope * share;
    this.matter += layer.matter * share;
    if (layer.lead.share * share > this.lead.share) {
      this.lead = { uv: layer.lead.uv, turn: layer.lead.turn, share: layer.lead.share * share };
      this.top = from;
    }
  }
  /** the slope that a patch of the picture shows, on the ground. (The picture's v runs down, and its slope's y points up) */
  static turnedBack(patch: Patch, slope: vec2): vec2 {
    return patch.back(slope * vec2(1., -1.)) * vec2(1., -1.);
  }
}

function groundAt(f: VOut): vec4 {
  const p = f.world.xz;
  const dpx = dpdx(p) * frame.jit.w;
  const dpy = dpdy(p) * frame.jit.w;
  // where each ground lies (the scene's rules): layer k covers the layers before it by the largest of its terms
  const nl = i32(ground.count.x);
  const mn = f32(textureDimensions(mixTex, 0).x);
  const mapW = textureSampleLevel(mixTex, smpTile, (p / frame.ground.x + 0.5) * ((mn - 1.) / mn) + 0.5 / mn, 0.);
  let w = vec4(1., 0., 0., 0.);
  let cov = vec4(0.);
  for (let k = 1; k < 4; k++) {
    if (k < nl) {
      const nz = ground.noise[k];
      const sl = ground.slope[k];
      let c = 0.;
      if (nz.x != 0.) { c = max(c, smoothstep(nz.z, nz.w, valueNoise(p * nz.x + nz.y))); }
      if (sl.z > 0.5) { c = max(c, 1. - smoothstep(sl.x, sl.y, f.nrm.y)); }
      if (sl.w > 0.5) { c = max(c, mapW[i32(sl.w) - 1]); }
      w = w * (1. - c);
      w[k] = c;
      cov[k] = c;
    }
  }
  const m1 = cov.y;
  const m2 = cov.z;
  let soil = Soil.none();
  for (let i = 0; i < nl; i++) {
    // (a layer of less than half a code does not show)
    if (w[i] > 0.002) { soil.lay(Soil.of(i, p, dpx, dpy), i, w[i]); }
  }
  let col = soil.color;
  let nxy = soil.slope;
  // the patch that shows most carries the analytic detail
  const lead = soil.lead;
  const top = soil.top;

  const size = ground.dt.w;
  const uvt = lead.uv * size;
  const rho = log2(max(max(length(dpx), length(dpy)) / ground.scale[top] * size, 0.00000001));
  const wgt = clamp(-rho, 0., 1.) * lead.share;
  let shown = vec3(0.);
  if (frame.opts.x > 0.5 && wgt > 0. && ground.dl[top] >= 0.) {
    const uv = lead.uv;
    const q = 0.25 / size;
    const c0 = textureSampleLevel(colorTex, smp, uv, top, 0.).rgb;
    const n0 = textureSampleLevel(nraTex, smp, uv, top, 0.).xy;
    const ca = (textureSampleLevel(colorTex, smp, uv + vec2(-q, -q), top, 0.).rgb + textureSampleLevel(colorTex, smp, uv + vec2(q, -q), top, 0.).rgb
              + textureSampleLevel(colorTex, smp, uv + vec2(-q, q), top, 0.).rgb + textureSampleLevel(colorTex, smp, uv + vec2(q, q), top, 0.).rgb) * 0.25;
    const na = (textureSampleLevel(nraTex, smp, uv + vec2(-q, -q), top, 0.).xy + textureSampleLevel(nraTex, smp, uv + vec2(q, -q), top, 0.).xy
              + textureSampleLevel(nraTex, smp, uv + vec2(-q, q), top, 0.).xy + textureSampleLevel(nraTex, smp, uv + vec2(q, q), top, 0.).xy) * 0.25;
    const layer = i32(ground.dl[top]);
    const seed = u32(ground.seed[top]);
    const pc = uvt * 2.;
    const g = triGrid(pc, ground.dt.y);
    const lv = clamp(rho + 1., 0., 1.);
    const span = u32(ground.dt.z);
    const t = g.w.x * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v0, seed, ground.dt.y, ground.dt.x, span), layer, lv)
            + g.w.y * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v1, seed, ground.dt.y, ground.dt.x, span), layer, lv)
            + g.w.z * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v2, seed, ground.dt.y, ground.dt.x, span), layer, lv);
    const nf = (t * 255. - 128. * (g.w.x + g.w.y + g.w.z)) * ((8. / 255.) / sqrt(dot(g.w, g.w)));
    const gain = textureSampleLevel(gainTex, smp, uv, layer, 0.).rg;
    const dc = vec3(dot(ground.mixes[top * 5], nf), dot(ground.mixes[top * 5 + 1], nf), dot(ground.mixes[top * 5 + 2], nf)) * (gain.x * ground.det0[top]);
    const dn = vec2(dot(ground.mixes[top * 5 + 3], nf), dot(ground.mixes[top * 5 + 4], nf)) * (gain.y * ground.det1[top]);
    shown = dc;
    col = clamp(col + wgt * (c0 - ca + dc), vec3(0.), vec3(1.));
    nxy = nxy + wgt * Soil.turnedBack(lead, (n0 - na) * 2. + dn);
  }
  // large patches of lighter and darker ground, as light and damp vary over a forest floor
  const macro = 0.5 + 0.45 * valueNoise(p * 0.13 + 5.) * valueNoise(p * 0.031 + 9.);
  // moss: green where the ground stays damp, most under the crowns
  const cover = textureSampleLevel(coverTex, smpTile, p / frame.ground.x + 0.5, 0.).r;
  const moss = select(0., smoothstep(ground.moss.z, ground.moss.w, valueNoise(p * ground.moss.x + ground.moss.y)), ground.moss.x != 0.) * (0.35 + 0.5 * cover) * dot(w, ground.mossOn);
  const albedo = mix(col ** vec3(2.2), (col ** vec3(2.2)).ggg * vec3(0.55, 1.05, 0.28), moss) * macro;

  // tangent frame of a height field: x east, z south; the map's +y (up in the image) is north
  const ng = normalize(f.nrm);
  const tx = normalize(vec3(1., 0., 0.) - ng * ng.x);
  const tz = cross(tx, ng);
  const nz = sqrt(max(1. - dot(nxy, nxy), 0.05));
  const n = normalize(tx * nxy.x - tz * nxy.y + ng * nz);

  const L = frame.sun.xyz;
  const V = normalize(frame.eye.xyz - f.world);
  const ndl = max(dot(n, L), 0.);
  const lit = sunShadow(f.world, ng, dpdx(f.world), dpdy(f.world)) * (1. - 0.85 * cover * shadowEnd(frame.shadow1, f.world));
  const rough = max(soil.matter.x, 0.08);
  const h = normalize(L + V);
  const a2 = rough * rough * rough * rough;
  const ndh = max(dot(n, h), 0.);
  const dd = ndh * ndh * (a2 - 1.) + 1.;
  const spec = 0.04 * a2 / (3.14159 * dd * dd) * ndl;
  let amb = shadeLight(n, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, 1., giAt.gi.x) * soil.matter.y;
  if (giAt.gi.x > 0.5) {
    const g = giRead(f.world, ng, giAt.gi, giAt.mid0.xyz, giAt.mid1.xyz, giA, giR, giG, giB, giSmp);
    amb = mix(amb, giFacing(g, n) * nearShare(nearRead(f.world, frame.nearProj, frame.near, nearTex), g.thin, albedo) * soil.matter.y, g.w);
  }
  let rgb = albedo * (frame.sunCol.rgb * (ndl * lit) + amb) + frame.sunCol.rgb * (spec * lit);
  rgb = applyFog(rgb, f.world, frame.eye.xyz, L, frame.fog, frame.expo.z * (0.5 + 0.5 * cover));
  if (frame.opts.y > 31.5) {
    rgb = applyFog(albedo * soil.matter.y, f.world, frame.eye.xyz, L, frame.fog, frame.expo.z * (0.5 + 0.5 * cover)) - applyFog(vec3(0.), f.world, frame.eye.xyz, L, frame.fog, frame.expo.z * (0.5 + 0.5 * cover));
  }
  let outc = lightOut(rgb, frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 1.5 && frame.opts.y < 2.5) { outc = vec3(0.5) + shown * 6.; }
  if (frame.opts.y > 2.5 && frame.opts.y < 3.5) { outc = vec3(lit * soil.matter.y); }
  // the streak hunt (debug=4..8): the value noise terms and the vertex normal, each alone
  if (frame.opts.y > 3.5 && frame.opts.y < 4.5) { outc = vec3(macro); }
  if (frame.opts.y > 4.5 && frame.opts.y < 5.5) { outc = vec3(m1); }
  if (frame.opts.y > 5.5 && frame.opts.y < 6.5) { outc = vec3(m2); }
  if (frame.opts.y > 6.5 && frame.opts.y < 7.5) { outc = ng * 0.5 + 0.5; }
  if (frame.opts.y > 7.5 && frame.opts.y < 8.5) { outc = abs(ng - terrainNormal(heightTex, p, frame.ground.x)) * 8.; }
  // the tiling hunt (debug=9..12): the mixed albedo alone (no light, no macro, no moss), the mip level the heaviest layer's
  // gradients choose (0 black .. 10 white, red where the two axes differ by more than 2 levels: anisotropy), the tile UV,
  // and the heaviest layer's texture at its finest level (no mips)
  if (frame.opts.y > 8.5 && frame.opts.y < 9.5) { outc = col; }
  if (frame.opts.y > 9.5 && frame.opts.y < 10.5) {
    const tx = ground.dt.w / ground.scale[top];
    const la = log2(max(length(dpx) * tx, 1e-6));
    const lb = log2(max(length(dpy) * tx, 1e-6));
    outc = vec3(clamp(max(la, lb) / 10., 0., 1.), clamp(max(la, lb) / 10., 0., 1.) * select(1., 0., abs(la - lb) > 2.), clamp(max(la, lb) / 10., 0., 1.) * select(1., 0., abs(la - lb) > 2.));
  }
  if (frame.opts.y > 10.5 && frame.opts.y < 11.5) { outc = vec3(fract(lead.uv), 0.); }
  if (frame.opts.y > 11.5 && frame.opts.y < 12.5) { outc = textureSampleLevel(colorTex, smp, lead.uv, top, 0.).rgb; }
  // the heaviest layer's texture as it is on the GPU (debug=17): finest resident level, laid flat on the screen, one
  // texel 4 x 4 pixels of the picture's corner (a texture of 128 texels repeats every 512 pixels)
  // debug=18 + L: level L the same way, one texel 4 x 2^L pixels (the texture still repeats every 512 pixels)
  if (frame.opts.y > 16.5 && frame.opts.y < 17.5) {
    const tn = f32(textureDimensions(colorTex, 0).x);
    outc = textureSampleLevel(colorTex, smp, (floor(f.clip.xy / 4.) + 0.5) / tn, top, 0.).rgb;
  }
  if (frame.opts.y > 17.5 && frame.opts.y < 26.5) {
    const lv = floor(frame.opts.y + 0.5) - 18.;
    const tl = f32(textureDimensions(colorTex, 0).x) / exp2(lv);
    outc = textureSampleLevel(colorTex, smp, (floor(f.clip.xy / (4. * exp2(lv))) + 0.5) / tl, top, lv).rgb;
  }
  // the drawn ground's position, for a read-back against the CPU's groundAt (debug=13 x, 14 z, 15 y): a value v in 0..1
  // in 16 bits, r = b = floor(v * 255) / 255, g = fract(v * 255); x and z as x / size + 0.5, y as (y + 512) / 1024
  if (frame.opts.y > 27.5) { outc = select(vec3(0.), logCoded(select(rgb, amb / max(soil.matter.y, 0.01), frame.opts.y < 30.5)), frame.opts.y > 29.5); }   // 28 (mask): the plants alone show, so a picture gives their coverage
  if (frame.opts.y > 12.5 && frame.opts.y < 15.5) {
    let v = clamp((f.world.y + 512.) / 1024., 0., 1.);
    if (frame.opts.y < 13.5) { v = clamp(f.world.x / frame.ground.x + 0.5, 0., 1.); }
    if (frame.opts.y > 13.5 && frame.opts.y < 14.5) { v = clamp(f.world.z / frame.ground.x + 0.5, 0., 1.); }
    const hi = floor(v * 255.) / 255.;
    outc = vec3(hi, fract(v * 255.), hi);
  }
  return vec4(outc, 1.);
}

@fragment
export function fs(f: VOut): vec4 {
  return groundAt(f);
}
// for a picture that the temporal filter gathers (mesh.shade.ts Lit): the ground does not move in the wind
interface Lit {
  color: vec4;
  moved: vec2;
}
@fragment
export function fsMoved(f: VOut): Lit {
  return { color: groundAt(f), moved: vec2(0.) };
}
