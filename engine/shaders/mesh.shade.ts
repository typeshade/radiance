"use typeshade";

// Every plant, rock and log of a scene: one instanced draw per (model, LOD, material). The instance list of the draw
// comes from the culling kernel (cull.shade.ts); the vertex is 12 bytes (tools/bake_geo.py).
// The leaves of trees and shrubs are not a mesh: they are 16-byte card records, and vsCard makes the four corners of a card.
import { Frame, quatRotate, plantDistance, octDecode, windOffset, applyFog, lightOut, hash21, shadeLight, ShadowTaps, rndNow, shadeThin, shadowTaps, windMotion, vnoise } from "./lib-common.shade.ts";
import { triGrid, tileUV } from "./lib-detail.shade.ts";
import { giRead, giLeaf, giRelief, giShine, logCoded, nearRead } from "./lib-gi.shade.ts";
import { Inst, Part, VIS_TILE, VisSet, hashU, nthBit, seedOf, visInvW, voxelColour, voxelCover, voxelGain, voxelLeaf, voxelSamples } from "./lib-plant.shade.ts";
import { DISC, FLOOR, HIGH0, HIGH1, LOW, REACH } from "./lib-sun.shade.ts";
import { Weather } from "./lib-weather.shade.ts";


declare const frame: uniform<Frame>;
declare const part: uniform<Part>;
declare const insts: storage<array<Inst>>;
declare const visible: storage<array<u32>>;
declare const colorTex: texture_2d<f32>;      // rgb gamma-encoded colour, a opacity
declare const nraTex: texture_2d<f32>;        // normal x, normal y (BC5); or all four planes (roTex 1 x 1)
declare const roTex: texture_2d<f32>;         // roughness, ambient occlusion (BC5); 1 x 1 when nraTex holds all four
declare const smp: sampler;                   // trilinear, anisotropic, repeat
declare const gainTex: texture_2d_array<f32>;
declare const tileTex: texture_2d_array<f32>;
declare const smpTile: sampler;               // trilinear, repeat
declare const shadowMap: texture_depth_2d_array;
declare const shadowTexels: texture_2d_array<f32>;   // the same map, its depths as numbers
declare const softTex: texture_2d_array<f32>;        // the shadow of what stands well over the ground, on the ground (sunmask.shade.ts spread): its strength and the radius of its blur, by the near map before and this one
declare const floorTex: texture_2d<f32>;             // the depth of the ground in the near map (sunmask.shade.ts floorOf)
declare const shadowSmp: sampler_comparison;
// the volumes of the indirect light (lib-gi.shade.ts); 1 x 1 x 1 without it
declare const giA: texture_3d<f32>;
declare const giR: texture_3d<f32>;
declare const giG: texture_3d<f32>;
declare const giB: texture_3d<f32>;
declare const nearTex: texture_2d<f32>;       // what stands close by each point of the last picture (contact.shade.ts)
declare const giSmp: sampler;                 // trilinear, repeat
// the four planes (normal x, normal y, roughness, occlusion) from a sample of nraTex and one of roTex at the same
// place: with block compression the normal is one BC5 image and roughness and occlusion another (units/ground.ts);
// a 1 x 1 roTex says that nraTex holds all four (rgba8, or BC7 for all four)
function planes(n: vec4, r: vec4): vec4 {
  return select(vec4(n.xy, r.xy), n, textureDimensions(roTex, 0).x < 2);
}
// Leaf cards, 16 bytes a row. A record: x = centre x | y << 16; y = centre z | half width << 16 | half height << 24 (square roots);
// z = orientation (index of the largest quaternion component << 30, the other three in 10 bits each);
// w = normal (octahedral, two bytes) | texture rectangle << 16 | v flipped << 31. A texture rectangle: u0, v0, u1, v1 in
// steps of 16; the low four bits of u0 are the mean opacity of the rectangle.
declare const cards: storage<array<vec4u>>;
declare const coverTex: texture_2d<f32>;      // how much of the sky the crowns above a place hide, over the whole map

interface VIn {
  pos: vec4u;   // u16 x, y, z; low byte of w: octahedral normal x, high byte: y (128 is zero)
  uv: vec2;
}
interface VOut {
  clip: builtin<"position">;
  world: vec4;  // xyz: the place; w and nrm.w: how far the wind has moved it on the screen since the frame before (windMotion)
  nrm: vec4;
  tile: vec4;   // xy: where the fragment is in the texture rectangle, in rectangles: a mesh has one rectangle (the whole texture) and its uv here;
                // z: the mean opacity of the rectangle (leaf cards; 0 for a mesh); w: a random number of the card
  rect: vec4;   // xy corner and zw size of the rectangle in the texture. A leaf card drawn large repeats its rectangle (vsCard)
  misc: vec4;   // x occlusion of the vertex, y random of the plant, z tint, w how far under the crowns the vertex is (1 at the ground, 0 above them)
  card: vec4;   // leaf cards: xy where the fragment is on the card, -1..1 from side to side; z: 0 for a card of its own size,
                // toward 1 for a card that stands for many, and below 0 the same for a card that shows its rectangle once
                // (all 0 for a mesh). w: how much of the surface is there, where a tree is drawn both as a mesh and as its
                // far picture (1: all of it)
  uvc: location<6, vec2, { interpolate: ["perspective", "centroid"] }>;   // tile.xy at a place inside the triangle: a needle under a pixel wide misses most pixel centres,
                // and the opacity read there is that of the empty texels beside it
}

// What a vertex gets once its place in the model is known: the wind, the sky it sees, the varyings. shape, flutter and sway:
// the draw's values (Part shape, qstep.w, mat.z).
function placeWith(it: Inst, shape: vec4, flutter: f32, sway: f32, local: vec3, nLocal: vec3, tile: vec4, rect: vec4, card: vec4): VOut {
  // how free the vertex is to move in the wind, and how much sky it sees: both from where it sits in the plant
  const hrel = clamp(local.y * shape.x, 0., 1.);
  const rad = clamp(length(local.xz) * shape.y, 0., 1.);
  let free = 0.;
  let occ = clamp(0.55 + 1.35 * hrel, 0., 1.);
  if (shape.z > 1.5) {
    free = hrel ** 1.6 * (0.5 + 0.5 * rad);
    occ = 0.6 + 0.4 * rad;
  } else if (shape.z > 0.5) {
    free = hrel ** 1.3 * (0.55 + 0.45 * rad);
    occ = clamp(0.42 + 0.58 * clamp(rad * 1.25, 0., 1.) ** 0.8 + 0.15 * (hrel - 0.5), 0.3, 1.);
  }
  let world = it.p.xyz + quatRotate(it.q, local * it.p.w);
  const swung = windOffset(world, free, it.m.y, flutter, frame.eye.w, sway) * frame.opts.z;
  let moved = vec2(0.);
  // (past 60 m the wind moves a leaf by about 0.03 pixels a frame)
  const off = world - frame.eye.xyz;
  if (frame.was.y > 0.5 && free > 0. && dot(off, off) < 3600.) {
    moved = windMotion(frame.prevProj, world + swung, swung, windOffset(world, free, it.m.y, flutter, frame.was.x, sway) * frame.opts.z);
  }
  world = world + swung;
  return { clip: frame.viewProj * vec4(world, 1.), world: vec4(world, moved.x), nrm: vec4(quatRotate(it.q, nLocal), moved.y), tile: tile, rect: rect, misc: vec4(occ, it.m.y, it.m.z, 1. - smoothstep(3., 14., (world.y - it.p.y))), card: card, uvc: tile.xy };
}
// How open the wood of a tree is to the light around (Part clo.xy, from the source mesh): much at the foot of the trunk,
// little among the leaves. y: the height of the place in the world.
function woodOpen(p: Part, it: Inst, y: f32): f32 {
  return clamp(p.clo.x + p.clo.y * clamp((y - it.p.y) / it.p.w * p.shape.x, 0., 1.), 0., 1.);
}
// the same for a voxel of a colour, which stands for wood and leaves (voxelLeaf). occ: what a leaf has there (placeWith)
function voxelOpen(p: Part, it: Inst, y: f32, c: vec3, occ: f32): f32 {
  if (p.clo.x <= 0.) {
    return occ * p.lod.w;
  }
  return mix(woodOpen(p, it, y), occ * p.lod.w, voxelLeaf(p, c));
}
function place(it: Inst, local: vec3, nLocal: vec3, tile: vec4, rect: vec4, card: vec4): VOut {
  return placeWith(it, part.shape, part.qstep.w, part.mat.z, local, nLocal, tile, rect, card);
}

@vertex
export function vs(v: VIn, ii: builtin<"instance_index">): VOut {
  const it = insts[visible[part.info.x + ii]];
  const local = part.qmin.xyz + vec3(v.pos.xyz) * part.qstep.xyz;
  const n = octDecode((vec2(f32(v.pos.w & 255), f32(v.pos.w >> 8)) - 128.) / 127.);
  // the last part of the way to the far picture: the picture is there (vsImp), and the mesh goes (fs)
  const stay = 1. - select(0., smoothstep(0.91, 1., plantDistance(it.p, it.q, part.cyl, frame.eye.xyz) * frame.opts.w / part.cyl.w), part.cyl.w > 0.);
  return place(it, local, n, vec4(part.uvo.xy + v.uv * part.uvo.zw, 0., 0.), vec4(0., 0., 1., 1.), vec4(0., 0., 0., stay));
}

// Stage B3: a cluster of a cluster page (clusters.shade.ts chose it). The draw has no vertex buffer: 96 vertices an entry of
// the list, three a triangle; a triangle past the cluster's count is one point (no area). A page is 64 KiB
// (16384 words) of `pages`: cluster records of 16 words from word 4 (word 11: byte offset of the vertices, 12: of the
// triangles, 13: vertex count | triangle count << 8 | part << 16), vertices of 12 bytes (x | y << 16; z | normal << 16,
// octahedral, a byte each; u | v << 16) on the asset's grid (part.qmin, part.qstep), triangles of 3 bytes.
declare const clist: storage<array<u32>>;     // per drawn cluster or brick: the entry of cfound << 8 | brick; each draw's run
declare const cfound: storage<array<vec4u>>;  // the cut's clusters: x plant, y page slot << 8 | cluster index, w (part instance + 1; 0: none) << 8
declare const cstart: storage<array<u32>>;    // per cluster draw: the first entry of its run (part.info.w is the draw)
declare const pages: storage<array<u32>>;
declare const ctris: storage<array<u32>>;     // the masks of the triangles to draw (clusters.shade.ts tris); a view with none: any buffer
// engine-geo/2: the part instances of the assemblies, 4 vec4 each: (position in model space, scale), rotation, cell sphere,
// (cell error, part, 0, 0). A cluster of a part instance is placed by the instance's transform, then the plant's.
declare const pinst: storage<array<vec4>>;

// a list entry: x plant | brick << 24, y page slot << 8 | cluster index, z part instance + 1 (0: none)
function listed(i: u32): vec4u {
  const l = clist[i];
  const f = cfound[l >> 8];
  return vec4u(f.x | ((l & 255) << 24), f.y, f.w >> 8, 0);
}
// the part instance of a list entry: (position, scale) and rotation; none (z 0): the identity, which changes no bit
function instP(e: vec4u): vec4 {
  return select(vec4(0., 0., 0., 1.), pinst[(max(e.z, 1) - 1) * 4], e.z > 0);
}
function instQ(e: vec4u): vec4 {
  return select(vec4(0., 0., 0., 1.), pinst[(max(e.z, 1) - 1) * 4 + 1], e.z > 0);
}
// debug=parts (27, a value the terrain's debug views leave plain): misc.x -1 marks a part instance's cluster (-2 its
// voxels), misc.y the hue of its part (golden-ratio steps, so a few parts get far-apart hues); plants grey
function partsDebug(e: vec4u, o: vec4, mark: f32): vec4 {
  const pt = pinst[(max(e.z, 1) - 1) * 4 + 3].y;
  return select(vec4(0., 0.5, 0.5, o.w), vec4(mark, fract(pt * 0.618034 + 0.05), 0.5, o.w), e.z > 0);
}

// What a cluster's triangle takes to the fragment stage: a triangle of about a pixel pays for every number it carries. The
// rest of a VOut is the same for all of them (one whole texture, no card).
interface CVar {
  clip: builtin<"position">;
  world: vec4;
  nrm: vec4;
  tile: vec3;   // xy the uv, z a random number of the triangle (VOut tile.w)
  misc: vec4;
  uvc: location<4, vec2, { interpolate: ["perspective", "centroid"] }>;
}
function packed(o: VOut): CVar {
  return { clip: o.clip, world: o.world, nrm: o.nrm, tile: vec3(o.tile.xy, o.tile.w), misc: o.misc, uvc: o.uvc };
}
function unpacked(c: CVar): VOut {
  return { clip: c.clip, world: c.world, nrm: c.nrm, tile: vec4(c.tile.xy, 0., c.tile.z), rect: vec4(0., 0., 1., 1.), misc: c.misc, card: vec4(0., 0., 0., 1.), uvc: c.uvc };
}

// a list entry is 32 triangles (or 16 cards): the k-th of its cluster, or (bit 7: clusters.shade.ts trim) of the triangles
// that the cluster's mask names
function entryOf(l: u32): vec4u {
  const some = (l & 128) != 0;
  const f = cfound[select(l >> 8, ctris[select(u32(0), l >> 8, some)], some)];
  return vec4u(f.x, f.y, f.w >> 8, 0);
}
function triangleOf(l: u32, vi: u32): u32 {
  let t = (vi + (l & 3) * 96) / 3;
  if ((l & 128) != 0) {
    const m = ctris.length / 9 + (l >> 8) * 8 + (l & 4);
    let n = t;
    let w: u32 = 0;
    let bits = ctris[m];
    while (w < 3 && n >= countOneBits(bits)) {
      n = n - countOneBits(bits);
      w = w + 1;
      bits = ctris[m + w];
    }
    t = select(u32(255), w * 32 + nthBit(bits, n), n < countOneBits(bits));
  }
  return t;
}

@vertex
export function vsCluster(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): CVar {
  const l = clist[cstart[part.info.w] + ii];
  const e = entryOf(l);
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  if (((pages[r + 13] >> 24) & 8) != 0) {
    return packed(clusterCard(insts[e.x & 0xFFFFFF], e, base, r, vi + (l & 3) * 96));
  }
  return packed(clusterVertex(e, triangleOf(l, vi), vi % 3));
}

// corner k3 of triangle t0 of a cluster (a triangle past the cluster's count: one point)
function clusterVertex(e: vec4u, t0: u32, k3: u32): VOut {
  const it = insts[e.x & 0xFFFFFF];
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  const ip = instP(e);
  const iq = instQ(e);
  const nt = (pages[r + 13] >> 8) & 255;
  const none = t0 >= nt;
  const t = select(t0, 0, none);
  const corner = select(k3, 0, none);
  const ib = pages[r + 12] + t * 3 + corner;
  const idx = (pages[base + ib / 4] >> ((ib % 4) * 8)) & 255;
  const vw = base + (pages[r + 11] + idx * 12) / 4;
  const w0 = pages[vw];
  const w1 = pages[vw + 1];
  const w2 = pages[vw + 2];
  const local = part.qmin.xyz + vec3(f32(w0 & 65535), f32(w0 >> 16), f32(w1 & 65535)) * part.qstep.xyz;
  const n = octDecode((vec2(f32((w1 >> 16) & 255), f32(w1 >> 24)) - 128.) / 127.);
  const uv = vec2(f32(w2 & 65535), f32(w2 >> 16)) / 65535.;
  let o = place(it, ip.xyz + quatRotate(iq, local * ip.w), quatRotate(iq, n), vec4(part.uvo.xy + uv * part.uvo.zw, 0., hashU(seedOf(it.p.xyz, pages[r], pages[r + 1], e.z) + t)), vec4(0., 0., 1., 1.), vec4(0., 0., 0., 1.));
  // the crown over a leaf, or the height of the wood
  if (part.clo.z > 0.) {
    o.misc = vec4(woodOpen(part, it, o.world.y), o.misc.yzw);
  } else {
    o.misc = vec4(o.misc.x * part.lod.w, o.misc.yzw);
  }
  // the debug views 7 (by cluster), 8 (by page slot), 9 (by level): misc.x -1 marks a cluster draw, y and z the colour
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    o.misc = partsDebug(e, o.misc, -1.);
  } else if (frame.opts.y > 6.5 && frame.opts.y < 9.5) {
    const lv = f32(pages[r + 14] & 255);
    const key = select(select(e.y, e.y >> 8, frame.opts.y > 7.5), u32(lv), frame.opts.y > 8.5);
    o.misc = vec4(-1., hashU(key), select(hashU(key * 31 + 7), lv / 8., frame.opts.y > 8.5), o.misc.w);
  }
  return o;
}

// B3b: a card cluster (leaf cards at their own size, 64 at most): six vertices a card (corners 0 1 2, 0 2 3), from a
// 24-byte record (tools/b3/build.ts `page.card`): the centre on the asset grid, the half sizes (square roots, the record's
// [12] the half size that 255 stands for), the orientation, the normal, the texture rectangle in the part's uv units.
function clusterCard(it: Inst, e: vec4u, base: u32, r: u32, vi: u32): VOut {
  const ip = instP(e);
  const iq = instQ(e);
  const n = pages[r + 13] & 255;
  const ci = vi / 6;
  const k6 = vi % 6;
  const none = ci >= n;
  const c = select(ci, 0, none);
  let k = k6;
  if (k6 == 3) {
    k = 0;
  } else if (k6 == 4) {
    k = 2;
  } else if (k6 == 5) {
    k = 3;
  }
  const cw = base + pages[r + 11] / 4 + c * 6;
  const w0 = pages[cw];
  const w1 = pages[cw + 1];
  const w2 = pages[cw + 2];
  const w3 = pages[cw + 3];
  const w4 = pages[cw + 4];
  const w5 = pages[cw + 5];
  const centre = part.qmin.xyz + vec3(f32(w0 & 65535), f32(w0 >> 16), f32(w1 & 65535)) * part.qstep.xyz;
  const hq = vec2(f32((w1 >> 16) & 255), f32(w1 >> 24)) / 255.;
  const half: vec2 = hq * hq * bitcast<f32>(pages[r + 12]);
  const su = select(-1., 1., k == 1 || k == 2);
  const sv = select(-1., 1., k >= 2);
  const tv = select(sv, -sv, (w3 >> 31) != 0);
  const off = quatRotate(quatUnpack(w2), vec3(su * half.x, sv * half.y, 0.));
  const nrm = octDecode((vec2(f32(w3 & 255), f32((w3 >> 8) & 255)) - 128.) / 127.);
  const u0 = vec2(f32(w4 & 65535), f32(w4 >> 16)) / 65535.;
  const u1 = vec2(f32(w5 & 65535), f32(w5 >> 16)) / 65535.;
  const uv = mix(u0, u1, vec2(su * 0.5 + 0.5, tv * 0.5 + 0.5));
  let o = place(it, ip.xyz + quatRotate(iq, (centre + select(off, vec3(0.), none)) * ip.w), quatRotate(iq, nrm), vec4(part.uvo.xy + uv * part.uvo.zw, 0., hashU(seedOf(it.p.xyz, pages[r], pages[r + 1], e.z) + c)), vec4(0., 0., 1., 1.), vec4(0., 0., 0., 1.));
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    o.misc = partsDebug(e, o.misc, -1.);
  } else if (frame.opts.y > 6.5 && frame.opts.y < 9.5) {
    o.misc = vec4(-1., hashU(r), select(hashU(r * 31 + 7), f32(pages[r + 14] & 255) / 8., frame.opts.y > 8.5), o.misc.w);
  }
  return o;
}

// B3b: 64 voxels of a voxel cluster (the list entry's x holds the run << 24; the runs count the cluster's voxels brick by
// brick, as they are stored). Six vertices a voxel, 384 an instance; past the cluster's last voxel a vertex is one point.
// Counting voxels, not bricks, keeps the vertices to what is there: a brick of needles holds a few voxels of its 64.
// A voxel is a square that faces the eye (the sun in a shadow view) and covers the cube's outline; fsVoxel keeps the
// fragments whose ray meets the cube, so a large voxel shows as its cube and a voxel of a pixel as a point. The voxel's
// brick is found by halving the brick list (its records hold the place of their first voxel): at most eight reads. The
// fragment stage reads no cluster data (the varyings carry colour, coverage and the cube).
// Varyings: tile rgb the colour (gamma, as stored), a the coverage; rect xyz the place on the square from the cube's
// centre, w the half edge (model units); card xyz the eye from the cube's centre, w a random number of the voxel.
// A cube of `edge` metres at distance d that is under three pixels wide. The cube test runs once a pixel, at its centre, so
// on such a cube it drops the pixels whose centre misses and whose samples do not: a third of a one-pixel voxel's area. A
// small cube is drawn as a plain square of its mean outline's area instead, and the rasteriser counts the samples.
function fewPixels(edge: f32, d: f32): bool {
  return edge < 3. * select(frame.camUp.w, -frame.camUp.w * d, frame.camUp.w < 0.);
}

// Two voxels at one stored depth: the first drawn stays, and the draws follow the cut's list, whose order changes from frame
// to frame. So each voxel stands up to 63 steps of the depth buffer (2^-24 each) behind its place, by its random number.
function apart(clip: vec4, rnd: f32): vec4 {
  return clip + vec4(0., 0., f32(u32(rnd * 16777216.) & 63) * 0.000000059604645 * clip.w, 0.);
}

// a vertex of voxel vk of the cluster of list entry e: at `at` half edges to the right and up of the cube's front; plain: a
// shape of the mean outline's area with no cube test (fewPixels)
function voxelVertex(e: vec4u, vk: u32, at: vec2, plain: bool): VOut {
  const it = insts[e.x & 0xFFFFFF];
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  const sh = (pages[r + 13] >> 8) & 255;
  const nb = pages[r + 13] & 255;
  const bricks = base + pages[r + 11] / 4;
  // the last brick whose first voxel is not after this one
  let lo: u32 = 0;
  let hi = nb;
  while (hi - lo > 1) {
    const mid = (lo + hi) / 2;
    if ((pages[bricks + mid * 4 + 1] >> 16) <= vk) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const bw = bricks + lo * 4;
  const b0 = pages[bw];
  const b1 = pages[bw + 1];
  const m0 = pages[bw + 2];
  const m1 = pages[bw + 3];
  const n0 = countOneBits(m0);
  const ix = vk - (b1 >> 16);
  const on = ix < n0 + countOneBits(m1);
  let bit: u32 = 0;
  if (on) {
    if (ix < n0) {
      bit = nthBit(m0, ix);
    } else {
      bit = 32 + nthBit(m1, ix - n0);
    }
  }
  const vw = pages[base + pages[r + 12] / 4 + select(u32(0), vk, on)];
  const edge = f32(u32(1) << sh);
  const cq = vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + (vec3(f32(bit & 3), f32((bit >> 2) & 3), f32(bit >> 4)) + 0.5) * edge;
  const centre = part.qmin.xyz + cq * part.qstep.xyz;
  const half = 0.5 * edge * part.qstep.x;
  const inv = vec4(-it.q.xyz, it.q.w);
  // the eye (or the sun) in the frame of the voxels: the plant's, then a part instance's (identity for none)
  const ip = instP(e);
  const iq = instQ(e);
  const iinv = vec4(-iq.xyz, iq.w);
  const shadowView = frame.camRight.w > 0.;
  const eyeL = select(quatRotate(iinv, quatRotate(inv, frame.eye.xyz - it.p.xyz) / it.p.w - ip.xyz) / ip.w, centre + quatRotate(iinv, quatRotate(inv, frame.sun.xyz)) * (half * 10000.), shadowView);
  const toE = normalize(eyeL - centre);
  const right = normalize(cross(select(vec3(0., 1., 0.), vec3(1., 0., 0.), abs(toE.y) > 0.9), toE));
  const up = cross(toE, right);
  const few = plain || fewPixels(2. * half * ip.w * it.p.w, length(eyeL - centre) * ip.w * it.p.w);
  const R = half * select(select(1.75, 1.2247, few), 1., plain);
  const rel = select(vec3(0.), (right * at.x + up * at.y) * R + toE * half, on);
  const n = octDecode(vec2(f32((vw >> 16) & 63), f32((vw >> 22) & 63)) / 31.5 - 1.);
  const rgb = vec3(f32((vw >> 11) & 31) / 31., f32((vw >> 5) & 63) / 63., f32(vw & 31) / 31.);
  const cov = voxelCover(vw, voxelGain(pages[r + 14], toE));
  let o = place(it, ip.xyz + quatRotate(iq, (centre + rel) * ip.w), quatRotate(iq, n), vec4(rgb, cov), vec4(rel, select(half, -half, few)), vec4(eyeL - centre, hashU(seedOf(it.p.xyz, pages[r], pages[r + 1], e.z) + vk)));
  o.misc = vec4(voxelOpen(part, it, o.world.y, rgb, o.misc.x), o.misc.yzw);
  o.clip = apart(o.clip, o.card.w);
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    o.misc = partsDebug(e, o.misc, -2.);
  } else if (frame.opts.y > 6.5 && frame.opts.y < 9.5) {
    o.misc = vec4(-2., hashU(e.y), select(hashU(e.y * 31 + 7), f32(pages[r + 14] & 255) / 8., frame.opts.y > 8.5), o.misc.w);
  }
  return o;
}

@vertex
export function vsVoxel(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): VOut {
  const e = listed(cstart[part.info.z] + ii);
  const k6 = vi % 6;
  let k = k6;
  if (k6 == 3) {
    k = 0;
  } else if (k6 == 4) {
    k = 2;
  } else if (k6 == 5) {
    k = 3;
  }
  return voxelVertex(e, (e.x >> 24) * 64 + vi / 6, vec2(select(-1., 1., k == 1 || k == 2), select(-1., 1., k >= 2)), false);
}

// The voxels of a cluster whose voxels are at most a pixel and a half wide: one triangle each (192 vertices an instance),
// of the same area. At that size no shape shows, and half the vertices do.
@vertex
export function vsVoxelFew(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): VOut {
  const e = listed(cstart[part.info.x] + ii);
  const k = vi % 3;
  return voxelVertex(e, (e.x >> 24) * 64 + vi / 3, vec2(select(select(1.861, 0., k == 1), -1.861, k == 0), select(-1.0745, 2.149, k == 1)), true);
}

// B3b: a brick of a voxel cluster as one splat (the cut sends a voxel cluster here when its brick projects to two pixels
// or less): the brick's cube, the mean colour, normal and optical depth of its voxels. Six vertices; reads: the
// record, the brick, its voxels (64 at most).
@vertex
export function vsBrick(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): VOut {
  return brickVertex(vi, ii);
}

// The voxels and the bricks in a shadow cascade: squares and triangles of a voxel's mean outline. A voxel is there whole or
// not at all (its coverage against its random number), so the vertex stage decides it, and the pass has no fragment stage.
interface DepthOnly {
  clip: builtin<"position">;
}
function voxelSun(e: vec4u, vk: u32, at: vec2): DepthOnly {
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  const it = insts[e.x & 0xFFFFFF];
  const iq = instQ(e);
  const toSun = quatRotate(vec4(-iq.xyz, iq.w), quatRotate(vec4(-it.q.xyz, it.q.w), frame.sun.xyz));
  const cov = voxelCover(pages[base + pages[r + 12] / 4 + vk], voxelGain(pages[r + 14], toSun));
  if (cov < hashU(seedOf(it.p.xyz, pages[r], pages[r + 1], e.z) + vk)) {
    return { clip: vec4(2., 2., 2., 1.) };
  }
  const o = voxelVertex(e, vk, at, true);
  return { clip: o.clip };
}
@vertex
export function vsVoxelFewSun(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): DepthOnly {
  const e = listed(cstart[part.info.x] + ii);
  const k = vi % 3;
  return voxelSun(e, (e.x >> 24) * 64 + vi / 3, vec2(select(select(1.861, 0., k == 1), -1.861, k == 0), select(-1.0745, 2.149, k == 1)));
}
@vertex
export function vsVoxelSun(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): DepthOnly {
  const e = listed(cstart[part.info.z] + ii);
  const k = vi % 6;   // corners 0 1 2, 0 2 3
  return voxelSun(e, (e.x >> 24) * 64 + vi / 6, vec2(select(-1.2247, 1.2247, k == 1 || k == 2 || k == 4), select(-1.2247, 1.2247, k == 2 || k == 4 || k == 5)));
}
@vertex
export function vsBrickSun(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): DepthOnly {
  const o = brickVertex(vi, ii);
  return { clip: select(o.clip, vec4(2., 2., 2., 1.), o.tile.w < o.card.w) };
}

function brickVertex(vi: u32, ii: u32): VOut {
  const e = listed(cstart[part.info.y] + ii);
  const it = insts[e.x & 0xFFFFFF];
  const brick = e.x >> 24;
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  const sh = (pages[r + 13] >> 8) & 255;
  const bw = base + pages[r + 11] / 4 + brick * 4;
  const b0 = pages[bw];
  const b1 = pages[bw + 1];
  // the mean of its voxels, weighted by their optical depth
  const nv = countOneBits(pages[bw + 2]) + countOneBits(pages[bw + 3]);
  const v0 = base + pages[r + 12] / 4 + (b1 >> 16);
  let depth = 0.;
  let rgb = vec3(0.);
  let n = vec3(0.);
  for (let i: u32 = 0; i < nv; i++) {
    const vw = pages[v0 + i];
    const t = -log(1. - min(f32(vw >> 28) / 15., 0.967));
    const vn = octDecode(vec2(f32((vw >> 16) & 63), f32((vw >> 22) & 63)) / 31.5 - 1.);
    depth = depth + t;
    rgb = rgb + t * vec3(f32((vw >> 11) & 31) / 31., f32((vw >> 5) & 63) / 63., f32(vw & 31) / 31.);
    n = n + t * select(vn, -vn, dot(n, vn) < 0.);
  }
  rgb = rgb / max(depth, 0.0001);
  const edge = f32(u32(4) << sh);
  const centre = part.qmin.xyz + (vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + 0.5 * edge) * part.qstep.xyz;
  const half = 0.5 * edge * part.qstep.x;
  const inv = vec4(-it.q.xyz, it.q.w);
  const ip = instP(e);
  const iq = instQ(e);
  const iinv = vec4(-iq.xyz, iq.w);
  const eyeL = select(quatRotate(iinv, quatRotate(inv, frame.eye.xyz - it.p.xyz) / it.p.w - ip.xyz) / ip.w, centre + quatRotate(iinv, quatRotate(inv, frame.sun.xyz)) * (half * 10000.), frame.camRight.w > 0.);
  const toE = normalize(eyeL - centre);
  const right = normalize(cross(select(vec3(0., 1., 0.), vec3(1., 0., 0.), abs(toE.y) > 0.9), toE));
  const up = cross(toE, right);
  const k6 = vi % 6;
  let k = k6;
  if (k6 == 3) {
    k = 0;
  } else if (k6 == 4) {
    k = 2;
  } else if (k6 == 5) {
    k = 3;
  }
  const su = select(-1., 1., k == 1 || k == 2);
  const sv = select(-1., 1., k >= 2);
  // (a brick drawn here is at most two pixels wide: fewPixels, vsVoxel)
  const rel = (right * su + up * sv) * (half * 1.2247) + toE * half;
  // the optical depths of its voxels over the brick's outline (1.5 x 16 faces)
  const gain = voxelGain(pages[r + 14], toE);
  const cov = 1. - exp(-depth / 24. * select(gain, 1., gain == 0.));
  n = select(vec3(0., 1., 0.), normalize(n), dot(n, n) > 0.000001);
  let o = place(it, ip.xyz + quatRotate(iq, (centre + rel) * ip.w), quatRotate(iq, n), vec4(rgb, cov), vec4(rel, -half), vec4(eyeL - centre, hashU(seedOf(it.p.xyz, pages[r], pages[r + 1], e.z) + brick)));
  o.misc = vec4(voxelOpen(part, it, o.world.y, rgb, o.misc.x), o.misc.yzw);
  o.clip = apart(o.clip, o.card.w);
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    o.misc = partsDebug(e, o.misc, -2.);
  } else if (frame.opts.y > 6.5 && frame.opts.y < 9.5) {
    o.misc = vec4(-2., hashU(e.y), select(hashU(e.y * 31 + 7), f32(pages[r + 14] & 255) / 8., frame.opts.y > 8.5), o.misc.w);
  }
  return o;
}

// whether the ray from the eye (card.xyz, from the cube's centre) through the fragment (rect.xyz) meets the cube of half
// edge rect.w (rect.w under 0: a small cube drawn as a plain square, always hit)
function voxelHit(f: VOut): bool {
  if (f.rect.w < 0.) {
    return true;
  }
  const o = f.card.xyz;
  let d = f.rect.xyz - o;
  d = select(d, vec3(0.0000001), abs(d) < vec3(0.0000001));
  const h = vec3(f.rect.w);
  const t1 = (-h - o) / d;
  const t2 = (h - o) / d;
  const tn = min(t1, t2);
  const tf = max(t1, t2);
  const a = max(max(tn.x, tn.y), tn.z);
  const b = min(min(tf.x, tf.y), tf.z);
  return b >= max(a, 0.);
}

// What a draw of the camera's picture gives: the light, and its motion in the wind (VOut world.w, nrm.w), which a picture with no
// temporal filter has no target for
interface Lit {
  color: vec4;
  moved: vec2;
}
interface VoxelOut {
  color: vec4;
  moved: vec2;
  mask: builtin<"sample_mask">;
}
// the light that passes through a part, by colour: its strength (Part mat.y) times the catalog's colour, or a green of old
function throughOf(k: f32, look: f32, tint: vec3): vec3 {
  return k * select(vec3(0.9, 1., 0.5), tint, look > 1.5);
}
// What a voxel shows, by the light of a triangle (surface): a voxel stands for a piece of the same surface, so a tree does
// not change its light where the one takes over from the other. through: the light that passes through the part (Part
// mat.y, and its colour, throughOf); ro: the mean roughness and occlusion of its material, in place of the texel's (Part
// lod.xy). base: the voxel's colour in linear light (voxelColour). shine: Part lod.z (lightOf).
function voxelLit(f: VOut, base: vec3, through: vec3, ro: vec2, shine: f32): vec3 {
  let n = normalize(f.nrm.xyz);
  // the voxel's normal is the mean of the surfaces in it (two-sided leaves): it faces the eye
  if (dot(n, frame.eye.xyz - f.world.xyz) < 0.) {
    n = -n;
  }
  const albedo = base * mix(0.82, 1.12, f.misc.z);
  const l = lightOf(albedo, n, n, f.world.xyz, ro.y, max(ro.x, 0.08), through, f.misc.w, 1., 1., 0., 0., f.misc.x, false, shine);
  let outc = lightOut(l.rgb, frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 4.5 && frame.opts.y < 5.5) { outc = base ** vec3(1. / 2.2); }
  // 7, 8, 9: the voxel draws in magenta tones (the cluster draws in their hues)
  if (frame.opts.y > 6.5 && frame.opts.y < 9.5) { outc = vec3(0.75 + 0.25 * f.misc.y, 0.1, 0.75); }
  // 27 (parts): a part instance's voxels in its part's hue, darker than its triangles; the plants' voxels grey
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    const c = clamp(abs(fract(vec3(f.misc.y) + vec3(0., 0.333, 0.667)) * 6. - 3.) - 1., vec3(0.), vec3(1.));
    outc = select(vec3(0.3), mix(vec3(0.1), c, 0.6), f.misc.x < -0.5);
  }
  if (frame.opts.y > 29.5) { outc = l.rgb; }   // 30: the indirect light
  return outc;
}

@fragment
export function fsVoxel(f: VOut): VoxelOut {
  if (!voxelHit(f)) {
    discard;
  }
  const cov = f.tile.w;
  const mask = voxelSamples(cov, rndNow(f.card.w, frame.jit.z));
  if (mask == 0 || (frame.ground.z > 0.5 && (mask & 1) == 0)) {
    discard;
  }
  if (frame.opts.y > 27.5 && frame.opts.y < 28.5) {
    return { color: vec4(1., 0., 1., 1.), moved: vec2(0.), mask: mask };   // 28 (mask): the plants flat magenta, the ground black
  }
  const outc = voxelLit(f, voxelColour(part, f.tile.rgb), throughOf(part.mat.y * voxelLeaf(part, f.tile.rgb), part.look.w, part.thru.xyz), part.lod.xy, part.lod.z);
  return { color: vec4(outc, 1.), moved: vec2(f.world.w, f.nrm.w), mask: mask };
}

function quatUnpack(w: u32): vec4 {
  const v = (vec3(f32(w & 1023), f32((w >> 10) & 1023), f32((w >> 20) & 1023)) / 1023. - 0.5) * 1.41421356;
  const big = sqrt(max(1. - dot(v, v), 0.));
  const i = (w >> 30) & 3;
  let q = vec4(v.x, v.y, v.z, big);
  if (i == 0) {
    q = vec4(big, v.x, v.y, v.z);
  } else if (i == 1) {
    q = vec4(v.x, big, v.y, v.z);
  } else if (i == 2) {
    q = vec4(v.x, v.y, big, v.z);
  }
  return q;
}

// A leaf card: four vertices from one record. The draw has no vertex buffer; the index buffer is 0 1 2, 0 2 3 for each card.
// An LOD draws the first cards of the list. Through the range of an LOD the cards that the next LOD drops shrink to nothing
// and the others grow, so that the area of the crown stays and the step to the next LOD shows nothing.
@vertex
export function vsCard(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): VOut {
  const it = insts[visible[part.info.x + ii]];
  const ci = vi >> 2;
  const rec = cards[part.info.y + ci];
  const k = vi & 3;
  const su = select(-1., 1., k == 1 || k == 2);
  const sv = select(-1., 1., k >= 2);
  // the distance the culling kernel chose the LOD with
  const d0 = plantDistance(it.p, it.q, part.cyl, frame.eye.xyz) * frame.opts.w;
  const d = max(d0, frame.camFwd.w);
  const t = clamp((d - part.lod.x) * part.lod.y, 0., 1.);
  const area = select(part.csz.w * (1. - t), mix(part.csz.w, part.lod.w, t), f32(ci) < part.lod.z);
  const c = part.clo.xyz + vec3(f32(rec.x & 0xFFFF), f32((rec.x >> 16) & 0xFFFF), f32(rec.y & 0xFFFF)) * part.csz.xyz;
  const hq: vec2 = vec2(f32((rec.y >> 16) & 255), f32((rec.y >> 24) & 255)) / 255.;
  const half0: vec2 = hq * hq * part.clo.w;   // the type is written out: without it TypeShade 4746202 refuses max() of the components (TS8003)
  // A card that stands for many (area > 1) grows toward a square of that area and repeats its rectangle of the texture, so
  // that a leaf keeps a size near its own. A source that models every needle has cards of 1 cm by 7 cm: one of them scaled
  // thirty times would be a board in the crown.
  const own = 1. / (1. + 0.5 * max(area - 1., 0.));           // how much of its own shape the card keeps
  const side = sqrt(half0.x * half0.y * area);
  const asp = (half0.x / half0.y) ** (0.5 * own);
  let half = vec2(side * asp, side / asp);
  half = half * min(1., max(part.shape.w, max(half0.x, half0.y)) / max(max(half.x, half.y), 0.000001));   // a card the next LOD drops ends at no size
  // the last part of the way to the far picture: the picture is there (vsImp), and the cards go. Not in a shadow map: it
  // has the tree whole up to that distance, and the picture after it (cull.shade.ts).
  half = half * sqrt(1. - select(0., smoothstep(0.91, 1., d0 / part.cyl.w), part.cyl.w > 0. && frame.camRight.w <= 0.));
  // Every card goes from one copy of its rectangle to two, and on, at a size of its own: all the cards of a tree at one
  // distance would be a change of the whole crown in one step.
  const rnd = hashU(ci + u32(it.m.y * 4095.) * 80021);
  const reps: vec2 = max(round(half / (half0 * 1.6) + vec2(rnd - 0.5)), vec2(1.));
  const r = cards[part.info.z + ((rec.w >> 16) & 0x7FFF)];
  const mean = (f32(r.x & 15) + 0.5) / 16.;
  // A shadow map where a texel holds many copies of the rectangle: the card is there as a whole or not at all (fsShadow).
  // A card that is not there ends here, at no size, and costs no fragments. `per`: rectangles per metre along the two sides;
  // seen at a slant a texel holds more of them, never fewer.
  const per = reps / (half * 2.);
  if (frame.camUp.w * sqrt(0.5 * dot(per, per)) > 0.7 && rnd >= mean) {
    half = vec2(0.);
  }
  const local = c + quatRotate(quatUnpack(rec.z), vec3(su * half.x, sv * half.y, 0.));
  const tv = select(sv, -sv, ((rec.w >> 31) & 1) == 1);
  const r0 = vec2(f32(r.x & 0xFFF0), f32(r.y)) * part.uvo.zw;
  const r1 = vec2(r.zw) * part.uvo.zw;
  const n = octDecode((vec2(f32(rec.w & 255), f32((rec.w >> 8) & 255)) - 128.) / 127.);
  const wide = (1. - own) * select(-1., 1., reps.x * reps.y > 1.5);
  return place(it, local, n, vec4((vec2(su, tv) * 0.5 + 0.5) * reps, mean, rnd), vec4(part.uvo.xy + r0, r1 - r0), vec4(su, sv, wide, 1.));
}

// Share of the sun that reaches the point: two cascades, four comparison taps each. spline: near the eye they go
// through a cubic B-spline, so a texel does not show as a square.
// The near map, near the ground (docs/sunmask.md): up to LOW over it (up the ray) the shadow of the crowns is the ground's own soft one, in both
// states in time, and only what stands low is asked of the map. Higher up the map is read over the disc that the sun has there: by eight taps on a
// surface, by the four on a leaf.
function sunShadow(world: vec3, n: vec3, spline: bool, leaf: bool): f32 {
  const away = distance(world, frame.eye.xyz);
  const far = away > frame.shadowInfo.x;
  const texel = select(frame.shadowInfo.y, frame.shadowInfo.z, far);
  const wp = vec4(world + n * (texel * 1.8), 1.);
  const c = select(frame.shadow0 * wp, frame.shadow1 * wp, far);
  const uv = c.xy * vec2(0.5, -0.5) + 0.5;
  const layer: i32 = select(0, 1, far);
  const ref = c.z - frame.fog.w;
  const px = 1. / frame.shadowInfo.w;
  let low = false;
  let soft = vec4(0.);
  let ground = 0.;
  let r = 0.6;    // (texels)
  if (!far && frame.sunMix.y > 0.5) {
    ground = textureLoad(floorTex, vec2i(clamp(uv, vec2(0.), vec2(0.999)) * FLOOR), 0).x;
    const up = (ground - c.z) * (0.06 / frame.fog.w);
    if (up < 8.) {
      soft = textureSampleLevel(softTex, smpTile, uv, i32(frame.sunMix.z), 0.);
      low = up < LOW;
      if (!low) {
        r = max((soft.y * f32(REACH) * 2. - up * DISC / texel) * (1. - smoothstep(5., 8., up)), 0.6);
      }
    }
  }
  if (r > 1. && !leaf) {
    let s = 0.;
    for (let k: i32 = 0; k < 8; k++) {
      const a = f32(k) * 2.3999632;
      s = s + textureSampleCompareLevel(shadowMap, shadowSmp, uv + vec2(cos(a), sin(a)) * (r * px * sqrt((f32(k) + 0.5) / 8.)), layer, ref);
    }
    return mix(1., s * 0.125, frame.sun.w);
  }
  const o = min(r, 2.) * px;
  let t: ShadowTaps = { p: vec4(uv - o, uv + o), w: vec4(0.25) };
  // (where a texel is under one and a half pixels wide its square does not show)
  if (spline && r < 1. && away * abs(frame.camUp.w) * 1.5 < texel) {
    t = shadowTaps(uv, frame.shadowInfo.w);
  }
  let s = t.w.x * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.xy, layer, ref);
  s = s + t.w.y * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.zy, layer, ref);
  s = s + t.w.z * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.xw, layer, ref);
  s = s + t.w.w * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.zw, layer, ref);
  if (low) {
    let shade = 1. - s;
    if (shade > 0. && soft.z > 0.002) {
      // the part of it that stands low
      const i = vec2i(floor(uv * frame.shadowInfo.w - 0.5));
      const d = vec4(textureLoad(shadowTexels, i, 0, 0).x, textureLoad(shadowTexels, i + vec2i(1, 0), 0, 0).x, textureLoad(shadowTexels, i + vec2i(0, 1), 0, 0).x, textureLoad(shadowTexels, i + vec2i(1, 1), 0, 0).x);
      const on = select(vec4(0.), vec4(1.), d < vec4(ref));
      shade = shade * dot(on, 1. - smoothstep(vec4(HIGH0), vec4(HIGH1), (ground - d) * (0.06 / frame.fog.w))) / max(dot(on, vec4(1.)), 1.);
    }
    let high = soft.z;
    if (frame.sunMix.x < 1.) {
      high = mix(textureSampleLevel(softTex, smpTile, (frame.sunWas * wp).xy * vec2(0.5, -0.5) + 0.5, 1 - i32(frame.sunMix.z), 0.).z, high, frame.sunMix.x);
    }
    // (a stem stands in both parts: their sum may miss a few hundredths of the sun, and its shaded foot would show them)
    s = 1. - min((shade + high) * 1.05, 1.);
  }
  const inside = uv.x > 0. && uv.x < 1. && uv.y > 0. && uv.y < 1. && c.z < 1.;
  return mix(1., select(1., s, inside), frame.sun.w);
}

// Where a fragment is among the rectangles of its card. A card that stands for many repeats its rectangle, and rows and
// columns that are straight and all alike show as a pattern. The lattice of such a card bends: the rows wave and the cells
// differ in size, with a phase of the card's own. It is one smooth map of the whole card, so no cell has a break in it.
function latticeOf(f: VOut): vec2 {
  const a = 0.28 * max(f.card.z, 0.);
  const ph = f.tile.w * 6.2831853;
  const t = f.tile.xy;
  return t + a * vec2(sin(t.y * 2.4 + ph) + 0.6 * sin(t.x * 2.9 + ph * 3.), sin(t.x * 2.1 + ph * 5.) + 0.6 * sin(t.y * 3.3 + ph * 7.));
}

// The same place with every row after the first moved along by its own amount, so the copies do not line up. The whole
// part of the result is the cell, the fraction is the place in the rectangle.
function cellOf(f: VOut, tl: vec2): vec2 {
  const row = floor(tl.y);
  const shift = select(0., hash21(vec2(row, f.misc.y * 91.)), row >= 1. && part.shape.w > 0.);
  return vec2(tl.x + shift, tl.y);
}

// Where a fragment reads the texture.
function cardUV(f: VOut, tl: vec2): vec2 {
  return f.rect.xy + fract(cellOf(f, tl)) * f.rect.zw;
}

// A random number that is fixed on the surface of a leaf card and changes about once a pixel: `foot` is how many rectangles
// a pixel spans, and the cells of the card double in size with it (two sizes blended, so nothing jumps). Every card of every
// plant has its own. It does not move with the camera, so the far crowns do not sparkle.
function cardRnd(f: VOut, tl: vec2, foot: f32): f32 {
  const lvl = log2(max(foot * 2., 1.));
  const l0 = floor(lvl);
  const s0 = 2. ** l0;
  const seed = vec2(f.misc.y * 57. + f.tile.w * 31., f.misc.z * 113. + f.tile.w * 71.);
  const cells = tl * 2.;
  const h0 = hash21(floor(cells / s0) + seed + l0 * 17.);
  const h1 = hash21(floor(cells / (s0 * 2.)) + seed + (l0 + 1.) * 17.);
  return mix(h0, h1, lvl - l0);
}

// The opacity of a fragment of a cut-out part, as a share of the samples (fsCover) or a yes or no (dropOneSample). a: the opacity the texture gives, aw: how much it
// changes over a pixel, tl: the fragment's place among the rectangles (latticeOf), foot: rectangles of the texture per pixel.
function cutout(a: f32, aw: f32, f: VOut, tl: vec2, foot: f32): f32 {
  // the edge of the cut-out one pixel wide whatever the distance
  const alpha = clamp((a - part.mat.x) / max(aw, 0.0001) + 0.5, 0., 1.);
  // far away a pixel holds many copies of the rectangle: the card shows the rectangle's mean opacity. One value for every
  // pixel would give every card the same coverage mask, and cards behind each other would never close the crown: the
  // value moves around the mean with cardRnd. The range stays inside 0..1, so the mean stays.
  let far = f.tile.z + (cardRnd(f, tl, foot) - 0.5) * 2. * min(f.tile.z, 1. - f.tile.z);
  // A card that stands for many is a square many pixels wide, and the squares show at the rim of the crown. Such a card
  // is cut to a shape with three lobes, turned its own way; what is left is that much denser (the shape is 0.66 of the square).
  const e = max(length(f.card.xy), 0.0001);
  const s = f.card.y / e;
  const c = f.card.x / e;
  const ph = f.tile.w * 6.2831853;
  const rim = 0.92 + 0.22 * ((3. * s - 4. * s * s * s) * cos(ph) + (4. * c * c * c - 3. * c) * sin(ph));
  far = far * mix(1., (1. - smoothstep(rim - 0.12, rim + 0.12, e)) / 0.66, min(abs(f.card.z) * 2., 1.));
  return mix(alpha, min(far, 1.), smoothstep(0.25, 0.7, foot) * step(0.01, f.tile.z));
}

// The one-sample path (frame.ground.z > 0.5: the tier draws with one sample, so a pixel has no share to give).
// A fragment is there or it is not, so the opacity becomes a test: true when a fragment of opacity a is dropped. Where a
// is the sharp edge of the cut-out (sharp 1) the test is at 0.5: the edge falls where the texture crosses the cut-off,
// with no fringe (four samples would draw that pixel half covered). Where a is a share (sharp 0: the far card's mean
// opacity, the fade of a card) the threshold is the card's own random number r (0..1), as in the shadow pass (fsShadow):
// a card is there as a whole or not, and the share of the cards that are there is a. A threshold per pixel (an ordered
// noise) gives the same share, but with one sample and no blend over frames it shows as speckle (B2.1 item 8).
function dropOneSample(a: f32, sharp: f32, r: f32): bool {
  return a < mix(r, 0.5, sharp);
}

// The normal of the surface with the normal map on it, in the frame the screen derivatives of the place and of the uv give
// (GL convention: +y is up in the image, v grows downward).
function bumped(ng: vec3, dp1: vec3, dp2: vec3, du1: vec2, du2: vec2, nxy: vec2): vec3 {
  const p2 = cross(dp2, ng);
  const p1 = cross(ng, dp1);
  const sg = select(-1., 1., dot(dp1, p2) >= 0.);
  const tT = (p2 * du1.x + p1 * du2.x) * sg;
  const tB = (p2 * du1.y + p1 * du2.y) * sg;
  const inv = inverseSqrt(max(max(dot(tT, tT), dot(tB, tB)), 1e-30));
  const nz = sqrt(max(1. - dot(nxy, nxy), 0.05));
  return normalize((tT * nxy.x - tB * nxy.y) * inv + ng * nz);
}

// Sun, sky and fog on a surface. rgb: the light toward the eye, before the tone curve; a: the share of the light that
// reaches the surface. ng: the normal the shadow test moves the point along; thr: light that passes through (leaves), by colour;
// under: how far under the crowns the point is (1 at the ground, 0 above them); geo: 1 where the shadow maps hold the
// shadow on the point, 0 where the crowns above stand in for it at any distance (a far tree is a flat picture, and flat
// pictures shade each other along straight lines); own: the share of the sun the object lets through to the point itself,
// where the shadow maps do not say (1 for a mesh); wrap: how far round the surface the sun reaches (0: a plain surface;
// more for a point that stands for many leaves, which do not all face one way); many: 0 for one surface, toward 1 for a
// leaf card that stands for many leaves: they face every way, so the sun on them is the mean over every way, whatever
// way the card faces. occ: how open the surface's small shapes leave it (the texture's occlusion); open: how open the
// plant's own shape leaves the point to the light around (the occlusion of the vertex; shadeLight). spline: a smooth read of
// the shadow map (sunShadow). Only a material with a look asks for it: for every material it costs half a millisecond.
// shine: the reflectance straight on of a material with a look (Part lod.z), 0 for every other surface. A leaf of such a
// material passes light as it reflects it, by the cosine on the side the light falls on (a path tracer shows it so: straight
// on, at the side and against the sun), and it passes the light of the sky and the ground too.
function lightOf(albedo: vec3, n: vec3, ng: vec3, world: vec3, occ: f32, rough: f32, thr: vec3, under: f32, geo: f32, own: f32, wrap: f32, many: f32, open: f32, spline: bool, shine: f32): vec4 {
  const L = frame.sun.xyz;
  const toEye = frame.eye.xyz - world;
  const V = normalize(toEye);
  const ndl = dot(n, L);
  // the crowns above hide the sky, and beyond the shadow maps they stand in for the shadow
  const cover = textureSampleLevel(coverTex, smpTile, world.xz / frame.ground.x + 0.5, 0.).r * under;
  const rfar = frame.shadowInfo.z * frame.shadowInfo.w * 0.5;
  const lit = mix(1., sunShadow(world, ng, spline, thr.x + thr.y + thr.z > 0.), geo) * own * (1. - 0.85 * cover * max(smoothstep(0.75 * rfar, 0.98 * rfar, length(toEye)), 1. - geo));
  const dif = mix(max((ndl + wrap) / (1. + wrap), 0.), 0.5, many);
  // (its wood passes no light: thr is 0, and the formulas of a leaf are those of any surface)
  const thin = spline || shine > 0.;
  // light through thin leaves: the far side glows when the sun is behind it
  const through = thr * max(-ndl, 0.) * select(0.55 + 0.9 * max(dot(V, -L), 0.) ** 3., 1., thin);
  const a2 = rough * rough * rough * rough;
  const nl = max(ndl, 0.);
  // the light from around: that of the volumes where they know the place (on both sides of a leaf, on the front of anything else), else that of the sky
  let g = vec4(0.);
  let shone = vec3(0.);
  if (frame.gi.x > 0.5) {
    if (thr.x + thr.y + thr.z > 0.) {
      g = giLeaf(world, n, thr, frame.gi, frame.giMid0.xyz, frame.giMid1.xyz, giA, giG, giSmp) * vec4(vec3(occ), 1.);
    } else {
      const l = giRead(world, ng, frame.gi, frame.giMid0.xyz, frame.giMid1.xyz, giA, giR, giG, giB, giSmp);
      const near = nearRead(world, frame.nearProj, frame.near, nearTex);
      g = vec4(giRelief(l, n, ng, near, occ, albedo), l.w);
      shone = giShine(l, n, V, rough, near * occ * occ * l.w);
    }
  }
  let spec = 0.;
  let amb = g.rgb;
  if (thin) {
    // the microfacet lobe in the unit of dif (pi times), with Schlick's rise at the edge. Its height term is the one of
    // Smith with the square root taken as linear between the two ends (Hammon 2017), good to a few percent. The half vector
    // is in it by the angles alone: its length is (2 + 2 V.L) to the half
    const vl = 1. + dot(V, L);
    const ndv = dot(n, V);
    const inv = inverseSqrt(max(2. * vl, 0.0001));
    const ndh = clamp((ndl + ndv) * inv, 0., 1.);
    const dd = ndh * ndh * (a2 - 1.) + 1.;
    const e = 1. - vl * inv;
    const e2 = e * e;
    const nv = abs(ndv);
    spec = 0.5 * a2 * nl * (shine + (1. - shine) * e2 * e2 * e) / max(dd * dd * mix(2. * nl * nv, nl + nv, rough * rough), 0.000001);
    if (g.w < 1.) {
      amb = mix(shadeThin(n, thr, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, open) * occ, g.rgb, g.w);
    }
  } else {
    const ndh = max(dot(n, normalize(L + V)), 0.);
    const dd = ndh * ndh * (a2 - 1.) + 1.;
    spec = 0.04 * a2 / (3.14159 * dd * dd) * nl * min(occ * open * 2., 1.);
    if (g.w < 1.) {
      amb = mix(shadeLight(n, frame.sun, frame.sunCol, cover, frame.expo.y, frame.shade, open) * occ, g.rgb, g.w);
    }
  }
  if (frame.opts.y > 29.5 && frame.opts.y < 30.5) {
    return vec4(logCoded(mix(amb, g.rgb, g.w)), lit);
  }
  const rgb = albedo * (frame.sunCol.rgb * ((dif + through) * lit) + amb) + frame.sunCol.rgb * (spec * lit) + shone;
  if (frame.opts.y > 33.5) {
    return vec4(lit, 1., 0., lit);   // 34 (sun)
  }
  if (frame.opts.y > 30.5) {
    // 31: the light that the draws write; 32: what each unit of the indirect light adds to it
    const f = frame.expo.z * (0.5 + 0.5 * cover);
    const one = applyFog(albedo * occ, world, frame.eye.xyz, L, frame.fog, f) - applyFog(vec3(0.), world, frame.eye.xyz, L, frame.fog, f);
    return vec4(logCoded(select(applyFog(rgb, world, frame.eye.xyz, L, frame.fog, f), one, frame.opts.y > 31.5)), lit);
  }
  // the air on the way: under the crowns as far as the eye is, less where the point is in the open
  return vec4(applyFog(rgb, world, frame.eye.xyz, L, frame.fog, frame.expo.z * (0.5 + 0.5 * cover)), lit * occ * open);
}

// A modelled needle or leaf fills most of its outline; in the coarse levels of the texture it is mixed with the empty texels
// beside it (the fir's needle: 0.92 of the outline at 256 texels a side, 0.44 at 32), and the crown thins out with the
// distance. So a cut-out cluster reads no level coarser than its part's `cut`. g: the footprint of a pixel in uv.
function levelCap(g: f32): f32 {
  return select(1., min(1., 1. / max(g * part.dt.w, 0.00000001)), part.dt.w > 0.);
}

// what a fragment of a mesh, a leaf card or a triangle cluster shows: its colour and its opacity (cut out: discarded, and
// not shaded). samples: its opacity goes into samples of its own (fsCut): one that covers none is discarded too. known: the
// depth has its opacity already (fsCutLit)
function surface(f: VOut, front: bool, samples: bool, look: bool, known: bool): vec4 {
  // every screen derivative first
  const dp1 = dpdx(f.world.xyz);
  const dp2 = dpdy(f.world.xyz);
  const size = part.mat.w;
  const tl = latticeOf(f);
  const uvu = f.rect.xy + tl * f.rect.zw;              // not wrapped: the detail tiles differ from one repeat of the texture to the next
  const uv = cardUV(f, tl);
  const uvt = uvu * size;
  const du1 = dpdx(uvt);
  const du2 = dpdy(uvt);
  // a rectangle of a few texels (one needle) must keep its shape: no level of the texture coarser than a third of it. Past
  // that the samples are too few, and the card shows the mean opacity of its rectangle (below).
  const gs = min(1., min(f.rect.z, f.rect.w) * size / (3. * max(max(length(du1), length(du2)), 0.00000001))) * levelCap(max(length(du1), length(du2)) / size) * frame.jit.w;
  const foot = max(length(dpdx(tl)), length(dpdy(tl)));   // rectangles per pixel
  const c0 = textureSampleGrad(colorTex, smp, uv, du1 * (gs / size), du2 * (gs / size));
  const aw = fwidth(c0.a);

  let alpha = 1.;
  if (known) {
    alpha = 1.;
  } else if (part.mat.x > 0.) {
    // past the part's coarsest level the texture has no edge left to sharpen: its value is the share of the surface
    const mean = 1. - smoothstep(0.5, 1., levelCap(max(length(du1), length(du2)) / size));
    let share = c0.a;
    if (mean > 0.) {
      share = textureSampleGrad(colorTex, smp, f.uvc, du1 * (gs / size), du2 * (gs / size)).a;
    }
    alpha = mix(cutout(c0.a, aw, f, tl, foot), share, mean) * f.card.w;
    // how much of alpha is the sharp edge of the cut-out (cutout's near part, one pixel wide); the rest is a share (the
    // far card's mean opacity, the fade of a card)
    const sharp = select(0., 1., f.card.w > 0.999) * (1. - smoothstep(0.25, 0.7, foot) * step(0.01, f.tile.z));
    if (alpha < 0.004 || (frame.ground.z > 0.5 && dropOneSample(alpha, sharp, rndNow(f.tile.w, frame.jit.z))) || (samples && frame.ground.z < 0.5 && voxelSamples(alpha, f.tile.w) == 0)) {
      discard;
      return vec4(0.);
    }
  } else if (f.card.w <= rndNow(hash21(floor(f.clip.xy)), frame.jit.z)) {
    discard;   // a surface with no cut-out goes pixel by pixel
    return vec4(0.);
  }

  // after the test of the opacity: most fragments of a crown of needles end there
  const n0 = planes(textureSampleGrad(nraTex, smp, uv, du1 * (gs / size), du2 * (gs / size)), textureSampleGrad(roTex, smp, uv, du1 * (gs / size), du2 * (gs / size)));
  let col = c0.rgb;                       // gamma-encoded, as stored
  let nxy = (n0.xy * 255. - 128.) / 127.5;
  const rho = log2(max(max(length(du1), length(du2)), 0.00000001));   // stored texels per pixel as a power of two
  const wgt = clamp(-rho, 0., 1.);        // how much of the source's own level a mip chain would show here
  let shown = vec3(0.);
  if (part.det.z >= 0. && frame.opts.x > 0.5 && wgt > 0.) {
    // magnified: sharpen the stored level (two times the tap minus the mean of four taps a quarter texel out) and add the
    // missing octave from the gain map and the tile
    const q = 0.25 / size;
    const ca = (textureSampleLevel(colorTex, smp, uv + vec2(-q, -q), 0.).rgb + textureSampleLevel(colorTex, smp, uv + vec2(q, -q), 0.).rgb
              + textureSampleLevel(colorTex, smp, uv + vec2(-q, q), 0.).rgb + textureSampleLevel(colorTex, smp, uv + vec2(q, q), 0.).rgb) * 0.25;
    const na = (textureSampleLevel(nraTex, smp, uv + vec2(-q, -q), 0.).xy + textureSampleLevel(nraTex, smp, uv + vec2(q, -q), 0.).xy
              + textureSampleLevel(nraTex, smp, uv + vec2(-q, q), 0.).xy + textureSampleLevel(nraTex, smp, uv + vec2(q, q), 0.).xy) * 0.25;
    const layer = i32(part.det.z);
    const seed = u32(part.det.w);
    const pc = uvt * 2.;                  // source texel coordinates
    const g = triGrid(pc, part.dt.y);
    const lv = clamp(rho + 1., 0., 1.);
    const span = u32(part.dt.z);
    const t = g.w.x * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v0, seed, part.dt.y, part.dt.x, span), layer, lv)
            + g.w.y * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v1, seed, part.dt.y, part.dt.x, span), layer, lv)
            + g.w.z * textureSampleLevel(tileTex, smpTile, tileUV(pc, g.v2, seed, part.dt.y, part.dt.x, span), layer, lv);
    const nf = (t * 255. - 128. * (g.w.x + g.w.y + g.w.z)) * ((8. / 255.) / sqrt(dot(g.w, g.w)));
    const gain = textureSampleLevel(gainTex, smp, uv, layer, 0.).rg * part.det.xy;
    const dc = vec3(dot(part.mix0, nf), dot(part.mix1, nf), dot(part.mix2, nf)) * gain.x;
    const dn = vec2(dot(part.mix3, nf), dot(part.mix4, nf)) * gain.y;
    shown = dc;
    col = clamp(col + wgt * (col - ca + dc), vec3(0.), vec3(1.));
    nxy = nxy + wgt * ((n0.xy - na) * 2. + dn);
  }
  // the tile: what the source holds and the stored image does not, from one patch of it that repeats. Its strength follows the
  // image (gainTex: the strength of the source's detail there), so a smooth place stays smooth and the repeat does not show.
  // Its own mip levels end it with the distance: from about two texels of the image a pixel it is nothing.
  if (look && part.tile.w > 0. && frame.opts.x > 0.5 && rho < 1.) {
    const k = part.tile.x / size;
    const d = (textureSampleGrad(tileTex, smp, uvu * part.tile.x, 0, du1 * k, du2 * k).xyz * 255. - 128.) / 127.;
    const gain = textureSampleLevel(gainTex, smp, uv, 0, 0.).rg * part.tile.yz;
    shown = part.axis.xyz * (d.x * gain.x);
    col = clamp(col + shown, vec3(0.), vec3(1.));
    nxy = nxy + d.yz * gain.y;
  }
  let albedo = col ** vec3(2.2);
  let rough = n0.z;
  let occ = n0.w;
  let thr = throughOf(part.mat.y, select(0., part.look.w, look), part.thru.xyz);
  if (look) {
    // the image's third plane is 0 at full size and grows in the mips, where normals that disagree are one texel (texprep)
    const r0 = clamp(part.rough.x + part.rough.y * dot(col, vec3(0.299, 0.587, 0.114)), part.rough.z, part.rough.w);
    rough = min(sqrt(r0 * r0 + n0.z * n0.z), 1.);
    albedo = albedo * part.look.rgb;
    const grey = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
    albedo = max(vec3(grey) + (albedo - grey) * part.axis.w, vec3(0.));
    nxy = nxy * part.thru.w;
    if (part.look.w > 1.5) {
      thr = thr * (n0.w * 2.);   // stored so that the leaf's mean is a half
      occ = 1.;
    }
  }
  albedo = albedo * mix(0.82, 1.12, f.misc.z);

  let ng = normalize(f.nrm.xyz);
  if (!front) {
    ng = -ng;
  }
  // A card that stands for many leaves is not one flat board in the sun (lightOf, many), and every copy of the rectangle
  // on it is turned its own way while a pixel still tells the copies apart.
  const wide = abs(f.card.z);
  const cell = floor(cellOf(f, tl)) + vec2(f.tile.w * 131., f.misc.y * 57.);
  nxy = nxy + (vec2(hash21(cell), hash21(cell + 19.)) - 0.5) * (wide * (1. - smoothstep(0.25, 0.7, foot)));
  const n = bumped(ng, dp1, dp2, du1, du2, nxy);
  const l = lightOf(albedo, n, ng, f.world.xyz, occ, max(rough, 0.08), thr, f.misc.w, 1., 1., 0., 0.8 * wide, f.misc.x, look, select(0., part.lod.z, look));
  let outc = lightOut(l.rgb, frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 1.5 && frame.opts.y < 2.5) { outc = vec3(0.5) + shown * 6.; }
  if (frame.opts.y > 2.5 && frame.opts.y < 3.5) { outc = vec3(l.a); }
  // 5: the albedo; 6: the occlusion (red: as used, green: the texture's, blue: the vertex's). Of the meshes and the leaf
  // cards only: the ground and the far pictures show their lit picture there.
  if (frame.opts.y > 4.5 && frame.opts.y < 5.5) { outc = albedo ** vec3(1. / 2.2); }
  if (frame.opts.y > 5.5 && frame.opts.y < 6.5) { outc = vec3(occ * f.misc.x, occ, f.misc.x); }
  // 7, 8, 9: the cluster draws by cluster, page slot or level (vsCluster); every other mesh grey. 27: the part instances'
  // clusters by part (misc.y), the plants' own clusters and every other mesh grey
  if ((frame.opts.y > 6.5 && frame.opts.y < 9.5) || (frame.opts.y > 26.5 && frame.opts.y < 27.5)) {
    const lit = 0.35 + 0.65 * max(dot(n, normalize(vec3(0.4, 0.8, 0.3))), 0.);
    const hue = select(f.misc.y, f.misc.z, frame.opts.y > 8.5 && frame.opts.y < 9.5);
    const c = clamp(abs(fract(vec3(hue) + vec3(0., 0.333, 0.667)) * 6. - 3.) - 1., vec3(0.), vec3(1.));
    outc = select(vec3(0.3), mix(vec3(0.2), c, 0.9), f.misc.x < -0.5) * lit;
  }
  if (frame.opts.y > 27.5) { outc = select(vec3(1., 0., 1.), l.rgb, frame.opts.y > 29.5); }   // 28 (mask), 30: the indirect light
  return vec4(outc, alpha);
}

@fragment
export function fs(f: VOut, front: builtin<"front_facing">): Lit {
  return { color: surface(f, front, false, false, false), moved: vec2(f.world.w, f.nrm.w) };
}
// The leaf cards of the LOD files in a picture of four samples a pixel: the opacity as samples, as the clusters have it. Alpha
// to coverage would do it too, but it needs a target with an alpha channel, of twice the bytes.
@fragment
export function fsCover(f: VOut, front: builtin<"front_facing">): VoxelOut {
  const c = surface(f, front, false, false, false);
  return { color: vec4(c.rgb, 1.), moved: vec2(f.world.w, f.nrm.w), mask: voxelSamples(c.a, f.tile.w) };
}
// the opaque triangle clusters
@fragment
export function fsCluster(c: CVar, front: builtin<"front_facing">): Lit {
  return { color: surface(unpacked(c), front, false, false, false), moved: vec2(c.world.w, c.nrm.w) };
}
// the same for a material with a look: an entry of its own, so that the others do not pay for what they do not have (0.1 to
// 0.3 ms in a wood of 200 trees)
@fragment
export function fsClusterLook(c: CVar, front: builtin<"front_facing">): Lit {
  return { color: surface(unpacked(c), front, false, true, false), moved: vec2(c.world.w, c.nrm.w) };
}

// The clusters of a scanned rock with texture tiles (units/tiles.ts, docs/convert.md "The textures of the rocks"). Its picture is
// cut into tiles of 512 texels at every level; those that the camera asks for lie in the layers of a pool, one a layer with 8 more
// texels on each side and two coarser levels of its own. One word of the table says where a tile is, or the finest one above it.
declare const rockA: texture_2d_array<f32>;   // rgb gamma-encoded colour, a: the normal's z (finest level: the occlusion)
declare const rockB: texture_2d_array<f32>;   // the normal's x and y
declare const rockTable: storage<array<u32>>; // per tile: slot | level << 16 | how far it has faded in << 20 | levels finer than what it took over from << 28; all bits: none

interface RockVar {
  clip: builtin<"position">;
  world: vec3;
  nrm: vec3;
  uv: vec2;
  misc: vec4;   // as VOut
  turn: location<4, vec4, { interpolate: "flat" }>;   // the model's space to the world
}
function quatMul(a: vec4, b: vec4): vec4 {
  return vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}
@vertex
export function vsRock(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): RockVar {
  const l = clist[cstart[part.info.w] + ii];
  const e = entryOf(l);
  const o = clusterVertex(e, triangleOf(l, vi), vi % 3);
  return { clip: o.clip, world: o.world.xyz, nrm: o.nrm.xyz, uv: o.tile.xy, misc: o.misc, turn: quatMul(insts[e.x & 0xFFFFFF].q, instQ(e)) };
}

/** the detail is read over this many pixels: at one, its smallest grains are pixels, and they read as salt and pepper */
const DETAIL_SOFT = 1.75;
/** what a rock is at a fragment, before the light */
class Skin {
  albedo: vec3;
  n: vec3;      // with the relief of its tile
  ng: vec3;     // of the mesh
  occ: f32;
  rough: f32;
  dp1: vec3;    // what the pixel spans
  dp2: vec3;
  tile: vec2;   // the level that shows (-1: none) and the level asked for
}
function skinOf(c: RockVar, front: bool): Skin {
  const dp1 = dpdx(c.world);
  const dp2 = dpdy(c.world);
  const du1 = dpdx(c.uv);
  const du2 = dpdy(c.uv);
  let ng = normalize(c.nrm);
  if (!front) {
    ng = -ng;
  }
  // the level by the short side of the pixel's footprint: the sampler takes up to eight places along the long one
  const lx = length(du1);
  const ly = length(du2);
  const lod = log2(max(max(min(lx, ly), max(lx, ly) * 0.125) * part.csz.y * frame.jit.w, 0.000001));
  const l = u32(clamp(floor(lod), 0., part.csz.z));
  const N = u32(part.csz.y) / 512;
  const T = N >> l;
  const uv = fract(c.uv);
  const xy = min(vec2u(uv * f32(T)), vec2u(T - 1, T - 1));
  const word = rockTable[u32(part.csz.x) + (N * N - T * T) * 4 / 3 + xy.y * T + xy.x];
  const have = (word >> 16) & 15;
  let albedo = part.mix0.xyz;
  let n = ng;
  let occ = 1.;
  if (word != 0xFFFFFFFF) {
    const side = f32(N >> have);
    const at = uv * side;
    const p = (at - min(floor(at), vec2(side - 1.))) * (512. / 528.) + 8. / 528.;
    // a tile that has just come starts as soft as what it takes over from
    const k = side * (512. / 528.) * frame.jit.w * exp2(f32((word >> 28) & 3) * (1. - f32((word >> 20) & 255) / 255.));
    const slot = i32(word & 65535);
    const a = textureSampleGrad(rockA, smp, p, slot, du1 * k, du2 * k);
    const b = textureSampleGrad(rockB, smp, p, slot, du1 * k, du2 * k);
    // the scene's tint: the saturation, then a gain that keeps black and white (store/tiles.ts tinted)
    let c0 = a.rgb ** vec3(2.2);
    let grey = dot(c0, vec3(0.2126, 0.7152, 0.0722));
    if (part.mix0.w > 0.) {
      // (its dark and bright places come nearer to its mean)
      const even = part.mix1.x * max(grey, 0.004) ** -part.mix0.w;
      c0 = c0 * even;
      grey = grey * even;
    }
    const c1 = max(vec3(grey) + (c0 - grey) * part.axis.w, vec3(0.));
    albedo = c1 * part.look.rgb / (1. + c1 * (part.look.rgb - 1.));
    const v = (vec3(b.xy, a.a) * 255. - 128.) / 127.5;
    if (have == 0) {
      n = bumped(ng, dp1, dp2, du1, du2, v.xy);
      occ = max(min(a.a * part.axis.z, 1.), 0.2);
    } else {
      // the source's normal in the model's space, whatever level the mesh is at. Where the uvs of a coarse mesh have drifted to
      // another side of the rock it would light the wrong way: there the mesh's own normal stands
      const len = max(length(v), 0.0001);
      const way = quatRotate(c.turn, v / len) * select(-1., 1., front);
      // (the shape of the whole piece is in the indirect light: what counts is what lies under the mean. And where a pixel spans normals
      // that disagree, over the edge of a chart or on a small stone, their mean is short without any occlusion: a fifth is the least)
      occ = max(min((len * 2. - 1.) * part.axis.z, 1.), 0.2);
      n = normalize(mix(ng, way, smoothstep(0.2, 0.6, dot(way, ng))));
    }
    // beyond the coarsest level of the root the picture would only sparkle: there the piece has its mean colour and the mesh's normal
    const far = smoothstep(part.csz.z + 4., part.csz.z + 5.5, lod);
    if (far > 0.) {
      albedo = mix(albedo, part.mix0.xyz, far);
      n = normalize(mix(n, ng, far));
      occ = mix(occ, 1., far);
    }
  }
  // the scene's repeating detail (textures.detail), for scans that hold less than a near view shows: a tile laid on the rock from the three sides of
  // the world, its brightness as a factor and its slopes on the normal. It goes before its coarsest level does
  const px = max(length(dp1), length(dp2)) * part.axis.y * 512.;
  const strength = part.axis.x * (1. - smoothstep(1.5, 5., px));
  if (strength > 0.01) {
    const slot = i32(rockTable[0] & 65535);
    let side = max(abs(ng) - 0.25, vec3(0.)) ** vec3(2.);
    side = side / (side.x + side.y + side.z);
    let gain = 0.;
    let slope = vec3(0.);
    for (let k: i32 = 0; k < 3; k++) {
      const w = side[k];
      if (w < 0.02) {
        continue;
      }
      const q = select(select(c.world.xy, c.world.xz, k == 1), c.world.zy, k == 0) * part.axis.y;
      const q1 = select(select(dp1.xy, dp1.xz, k == 1), dp1.zy, k == 0) * part.axis.y * DETAIL_SOFT;
      const q2 = select(select(dp2.xy, dp2.xz, k == 1), dp2.zy, k == 0) * part.axis.y * DETAIL_SOFT;
      const at = fract(q) * (512. / 528.) + 8. / 528.;
      const g = textureSampleGrad(rockA, smp, at, slot, q1, q2).g;
      const s = (textureSampleGrad(rockB, smp, at, slot, q1, q2).xy * 255. - 128.) / 127.5 * w;
      gain = gain + (g / 0.502) ** 2.2 * w;
      slope = slope + select(select(vec3(s, 0.), vec3(s.x, 0., s.y), k == 1), vec3(0., s.y, s.x), k == 0);
    }
    albedo = albedo * mix(1., gain, strength);
    n = normalize(n + (slope - n * dot(slope, n)) * strength);
  }
  return { albedo: albedo * mix(0.82, 1.12, c.misc.z), n: n, ng: ng, occ: occ, rough: part.csz.w, dp1: dp1, dp2: dp2, tile: vec2(select(f32(have), -1., word == 0xFFFFFFFF), f32(l)) };
}
function litRock(c: RockVar, s: Skin): Lit {
  const albedo = s.albedo;
  const n = s.n;
  const ng = s.ng;
  const occ = s.occ;
  // The relief is in the normal alone and casts no shadow: at a low sun the slopes that face it would burn white beside black ones. The
  // share of the sun that the relief itself would let through (Estevez, Lecocq and Stein 2019, the bump terminator)
  const slant = max(dot(ng, frame.sun.xyz), 0.0001);
  const bend = clamp(dot(n, ng), 0.05, 1.);
  const own = 2. / (1. + sqrt(1. + clamp(0.125 * (1. - bend * bend) / (bend * bend), 0., 1.) * (1. - slant * slant) / (slant * slant)));
  const r = lightOf(albedo, n, ng, c.world, occ, max(s.rough, 0.08), vec3(0.), c.misc.w, 1., own, 0., 0., c.misc.x, false, 0.);
  let outc = lightOut(r.rgb, frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 1.5 && frame.opts.y < 2.5) { outc = vec3(0.5); }
  if (frame.opts.y > 2.5 && frame.opts.y < 3.5) { outc = vec3(r.a); }
  if (frame.opts.y > 4.5 && frame.opts.y < 5.5) { outc = albedo ** vec3(1. / 2.2); }
  if (frame.opts.y > 5.5 && frame.opts.y < 6.5) { outc = vec3(occ * c.misc.x, occ, c.misc.x); }
  if ((frame.opts.y > 6.5 && frame.opts.y < 9.5) || (frame.opts.y > 26.5 && frame.opts.y < 27.5)) {
    const hue = select(c.misc.y, c.misc.z, frame.opts.y > 8.5 && frame.opts.y < 9.5);
    const h = clamp(abs(fract(vec3(hue) + vec3(0., 0.333, 0.667)) * 6. - 3.) - 1., vec3(0.), vec3(1.));
    outc = select(vec3(0.3), mix(vec3(0.2), h, 0.9), c.misc.x < -0.5) * (0.35 + 0.65 * max(dot(ng, normalize(vec3(0.4, 0.8, 0.3))), 0.));
  }
  if (frame.opts.y > 27.5) { outc = select(vec3(1., 0., 1.), r.rgb, frame.opts.y > 29.5); }
  // 33: the level that shows and the level asked for, in sixteenths of red and green; blue: neither the tile nor one above it is there
  if (frame.opts.y > 32.5 && frame.opts.y < 33.5) { outc = select(vec3(s.tile / 16., 0.), vec3(0., 0., 1.), s.tile.x < 0.); }
  return { color: vec4(outc, 1.), moved: vec2(0.) };
}
@fragment
export function fsRock(c: RockVar, front: builtin<"front_facing">): Lit {
  return litRock(c, skinOf(c, front));
}

// The weather over the rocks (docs/weather.md): dust, the ground at their feet, drip streaks, stains and a painting. It counts in the
// world, so it goes on from piece to piece. An entry of its own: a scene without it does not pay for it.
declare const weather: uniform<Weather>;
declare const noiseTex: texture_3d<f32>;       // rgb: the noise's slope, a: its value; repeats (weather.shade.ts)
declare const noiseSmp: sampler;               // trilinear, repeat, between its levels too
declare const landTex: texture_2d<f32>;        // the scene's height samples, metres
declare const sandTex: texture_2d_array<f32>;  // the grounds' colours, gamma encoded
declare const artTex: texture_2d<f32>;         // the painting, gamma encoded, a: how much paint there is

// the ground under a point: its height and its slopes, straight between the samples (the drawn ground is a smooth surface through them, and the two differ by millimetres)
function landAt(p: vec2): vec3 {
  const n = i32(textureDimensions(landTex, 0).x);
  const u = clamp((p / weather.foot.y + 0.5) * f32(n - 1), vec2(0.), vec2(f32(n) - 1.001));
  const i = vec2i(floor(u));
  const f = fract(u);
  const a = textureLoad(landTex, i, 0).x;
  const b = textureLoad(landTex, i + vec2i(1, 0), 0).x;
  const c = textureLoad(landTex, i + vec2i(0, 1), 0).x;
  const d = textureLoad(landTex, i + vec2i(1, 1), 0).x;
  const k = f32(n - 1) / weather.foot.y;
  return vec3(mix(mix(a, b, f.x), mix(c, d, f.x), f.y), mix(b - a, d - c, f.y) * k, mix(c - a, d - b, f.x) * k);
}

// the slope of a read of the noise (weather.shade.ts wordOf), and what a slope makes of a normal
function slopeOf(v: vec4): vec3 {
  return (v.xyz - 0.5) * 2.;
}
function tilted(n: vec3, g: vec3): vec3 {
  return normalize(n - (g - n * dot(n, g)));
}

interface AgedVar {
  clip: builtin<"position">;
  world: vec3;
  nrm: vec3;
  uv: vec2;
  misc: vec4;
  turn: location<4, vec4, { interpolate: "flat" }>;
  land: vec4;    // x: how high the point stands over the ground (m), y, z: the ground's slope, w: the wide noise
  near: vec4;    // the stains near here: x: how far outside of the nearest one (0: on its edge, -1: its middle), y: how strong, z: how far it runs down in streaks, w: the fine noise
  stain: vec4;   // rgb: their colour, w: how damp
  dust: vec4;    // rgb: the mean of the ground's texture near here
}
// The triangles are about as small as the pixels, and each pixel is shaded for more than one of them. So whatever is smooth is found here, once a vertex
@vertex
export function vsRockAged(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): AgedVar {
  const l = clist[cstart[part.info.w] + ii];
  const e = entryOf(l);
  const o = clusterVertex(e, triangleOf(l, vi), vi % 3);
  const p = o.world.xyz;
  const w = weather;
  const land = landAt(p.xz);
  const noise = textureSampleLevel(noiseTex, noiseSmp, p * 0.18, 0.);
  let out = 9.;
  let sum = 0.;
  let much = vec2(0.);
  let color = vec4(0.);
  for (let k: i32 = 0; k < i32(w.count.x); k++) {
    let q = (p - w.at[k].xyz) * w.inv[k].xyz;
    const low = select(0., w.inv[k].w, q.y < 0.);
    q.y = q.y * (1. - 0.62 * low);
    const d = length(q) - 1.;
    const share = exp(-6. * min(d, 9.));
    out = min(out, d);
    sum = sum + share;
    much = much + vec2(w.at[k].w, low) * share;
    color = color + w.colour[k] * share;
  }
  sum = max(sum, 1e-30);
  const sand = textureSampleLevel(sandTex, noiseSmp, p.xz * w.dust.w, i32(max(w.count.w - 1., 0.)), 6.).rgb ** vec3(2.2) * 0.64;
  return { clip: o.clip, world: p, nrm: o.nrm.xyz, uv: o.tile.xy, misc: o.misc, turn: quatMul(insts[e.x & 0xFFFFFF].q, instQ(e)),
    land: vec4(p.y - land.x, land.yz, noise.a - 0.5), near: vec4(min(out, 2.), much / sum, (noise.r + noise.b - 1.) * 0.9), stain: color / sum, dust: vec4(sand, 0.) };
}

function weathered(c: AgedVar, s: Skin): Skin {
  const w = weather;
  const p = c.world;
  // Two reads of the noise a pixel serve every part, beside the wide one of the vertices. The noise's slopes are noise as well, finer than its
  // value. The level of a read at p times f is px + log2(f)
  const px = log2(max(max(length(s.dp1), length(s.dp2)) * 64., 0.000001));
  const big = c.land.w;
  const fine = c.near.w;
  const grit = textureSampleLevel(noiseTex, noiseSmp, p * 2.3, px + 1.2);
  const g = grit.a - 0.5;
  // (read far stretched along y: what runs down)
  const down = textureSampleLevel(noiseTex, noiseSmp, p * vec3(1.5, 0.07, 1.5) + g * vec3(0.03, 0., 0.03), px + 0.58);
  const streak = (down.a - 0.5) * 1.1 + (down.r + down.b - 1.) * 1.2;
  const mean = max(dot(part.mix0.xyz, vec3(0.2126, 0.7152, 0.0722)), 0.001);
  let albedo = s.albedo;
  let n = s.n;
  let occ = s.occ;
  // (what counts as a hollow for dust, stains and paint: of the deepest ones it asks no more than of one that is half closed)
  let hollow = max(occ, 0.5);
  let rough = s.rough;
  // the relief that a smooth scan of a dripstone lacks: flutes that run down it, rings round it, which stand at uneven heights and break off,
  // and the grain of its drops
  if (part.mix1.y + part.mix1.z + part.mix1.w > 0.) {
    const ring = textureSampleLevel(noiseTex, noiseSmp, p * vec3(0.9, 2.1, 0.9) + vec3(0., big * 2.4 + streak * 0.35 + fine * 0.5, 0.), px + 1.1);
    const whole = part.mix1.z * clamp(0.35 + fine * 2.6 + g * 1.2, 0., 1.3);
    n = tilted(n, slopeOf(down) * vec3(1.3, 0., 1.3) * part.mix1.y + slopeOf(ring) * vec3(0.1, 1., 0.1) * whole + slopeOf(grit) * part.mix1.w);
    const deep = streak * 0.6 * part.mix1.y + (ring.a - 0.5) * whole + g * part.mix1.w;
    albedo = albedo * clamp(1. + deep * 0.9, 0.4, 1.5);
    occ = clamp(occ + min(deep, 0.) * 0.7, 0.2, 1.);
    hollow = clamp(hollow + min(deep, 0.) * 0.7, 0.3, 1.);
  }
  // how dark or bright the rock's own pattern is here: what comes over the rock keeps some of it
  const pattern = clamp(dot(albedo, vec3(0.2126, 0.7152, 0.0722)) / mean, 0.25, 2.5);
  const shown = mix(sqrt(pattern), pattern, 0.5);
  const steep = smoothstep(0.8, 0.35, abs(s.ng.y));
  // the stains of the places: a soft body with a ragged edge that runs down in streaks. They lie thicker where the rock is dark or hollow
  const holds = clamp(0.62 + fine * 1.5 + g * 0.8 + (1. - pattern) * 0.45 + (1. - hollow) * 0.5, 0.12, 1.);
  let damp = 0.;
  if (c.near.x < 0.9) {
    const low = c.near.z;
    const m = smoothstep(0.15, -0.45, c.near.x + (big * 0.8 + fine * 0.9) * (1. - 0.6 * low) + streak * 1.5 * low * steep) * c.near.y * holds;
    const wet = m * c.stain.w;
    albedo = mix(albedo, c.stain.rgb * shown, m - wet);
    albedo = albedo * mix(vec3(1.), c.stain.rgb, wet);
    damp = wet;
  }
  // the dark streaks of dripping water, on what is steep
  if (w.drip.w * steep > 0.) {
    const from = mix(0.5, -0.12, w.drip.w) - big * 0.7;
    const m = smoothstep(from, from + 0.34, streak) * steep * (0.75 + fine * 0.6);
    albedo = mix(albedo, w.drip.rgb * shown, m);
    rough = mix(rough, 0.55, m);
  }
  const h = c.land.x;
  // the ground stands up the foot of a rock, higher on a flat one, to a ragged line. Over it the rock is dark with damp
  if (w.foot.w > 0.) {
    damp = max(damp, w.foot.w * smoothstep(-0.12, 0.2, big + steep * 0.12) * (1. - smoothstep(0.9, 3.2, h / max(w.foot.x, 0.01) + fine * 2.2)));
  }
  albedo = albedo * mix(vec3(1.), vec3(0.5, 0.47, 0.44), damp);
  rough = mix(rough, 0.42, damp);
  // the painting: laid on through the wall, gone where the wall is rubbed, where it is hollow or cracked and where the plaster fell off
  if (w.count.y > 0.5) {
    const at = p - w.artAt.xyz;
    const u = vec3(dot(at, w.artX.xyz), dot(at, w.artY.xyz), dot(at, w.artZ.xyz));
    if (all(abs(u) < vec3(0.5))) {
      const g1 = vec2(dot(s.dp1, w.artX.xyz), -dot(s.dp1, w.artY.xyz));
      const g2 = vec2(dot(s.dp2, w.artX.xyz), -dot(s.dp2, w.artY.xyz));
      const a = textureSampleGrad(artTex, smp, vec2(u.x + 0.5, 0.5 - u.y), g1, g2);
      const face = smoothstep(0.05, 0.4, dot(s.ng, normalize(w.artZ.xyz)));
      const gone = w.artZ.w * 1.5 - 0.75 + big * 0.7 + fine * 2.2 + g * 1.7 + (0.93 - hollow) * 1.6 + (0.95 - pattern) * 0.6 - streak * 0.5;
      const m = a.a * w.artAt.w * face * smoothstep(0.14, -0.1, gone) * smoothstep(0.5, 0.42, max(abs(u.x), abs(u.y)));
      albedo = mix(albedo, a.rgb ** vec3(2.2) * mix(shown, 1., 0.25), m);
      rough = mix(rough, 0.85, m);
    }
  }
  // the dust lies on what looks up, in the relief's own ledges and hollows and in its dark cracks, and more of it near the ground. It is
  // thin: the rock's relief and pattern show through it. On what is flat it lies thicker, with a grain of its own
  const lies = s.ng.y * 0.9 + (n.y - s.ng.y) * 1.6 + (1. - hollow) * 1.3 + (0.85 - min(pattern, 1.3)) * 0.8 + (big * 1.1 + fine * 0.5) * w.dust.y + 0.25 * exp(-max(h, 0.) * 0.9) - mix(1.5, -0.1, w.dust.x);
  const film = w.dust.z * smoothstep(-0.9, 0.3, lies) * 0.3;
  const dust = clamp(smoothstep(0., 0.3, lies) * 0.75 + film, 0., 0.9) * smoothstep(-0.1, 0.45, s.ng.y * 0.6 + n.y * 0.4) * step(0.001, w.dust.x + w.dust.z);
  if (dust > 0.004) {
    const thick = dust * smoothstep(0.6, 0.92, s.ng.y) * smoothstep(0.1, 0.5, lies);
    let speck = 0.;
    n = normalize(mix(n, s.ng, 0.25 * dust));
    if (thick > 0.02) {
      const grain = textureSampleLevel(noiseTex, noiseSmp, p * 13., px + 3.7);
      speck = ((grain.a - 0.5) * 1.3 - smoothstep(0.1, 0.22, grain.a - 0.5 + g * 0.3) * 0.4) * thick;
      n = tilted(n, (slopeOf(grain) * 0.8 + slopeOf(grit) * 0.4) * thick);
    }
    albedo = mix(albedo, c.dust.rgb * w.count.z * mix(pattern, 1., 0.3 + 0.3 * thick) * (1. + speck), dust);
    rough = mix(rough, 1., dust);
  }
  if (h < w.foot.x * 1.4) {
    const reach = w.foot.x * mix(1., clamp(0.5 + big * 1.2 + fine * 1.6 + g * 1.2, 0.05, 1.6), w.foot.z) * mix(0.3, 1., clamp(s.n.y + 0.35, 0., 1.));
    const foot = (1. - smoothstep(reach * 0.55, reach, h)) * (0.75 + 0.5 * clamp(g + 0.5, 0., 0.5));
    // the ground's own texture where the ground has it, so its colour goes on up the rock (terrain.shade.ts and sand.shade.ts: a ground, and its large patches)
    const bare = min(w.count.w, 1.);
    const sand = textureSampleGrad(sandTex, smp, p.xz * w.dust.w, i32(max(w.count.w - 1., 0.)), s.dp1.xz * w.dust.w, s.dp2.xz * w.dust.w).rgb ** vec3(2.2);
    const patch = mix(0.5 + 0.45 * vnoise(p.xz * 0.13 + 5.) * vnoise(p.xz * 0.031 + 9.), 0.64 * (1. + 0.6 * big) * (1. + g * 1.4), bare);
    albedo = mix(albedo, sand * patch, foot);
    // (bare ground is rough: there the rock's own relief goes on under the sand, with a grain)
    n = normalize(mix(n, tilted(normalize(vec3(-c.land.y, 1., -c.land.z)), slopeOf(grit) * 0.7 * bare), foot * mix(0.85, 0.5, bare)));
    occ = mix(occ, 1., foot);
    rough = mix(rough, 1., foot);
  }
  return { albedo: albedo, n: n, ng: s.ng, occ: occ, rough: rough, dp1: s.dp1, dp2: s.dp2, tile: s.tile };
}
// the depth of the rocks before their colour, a hair behind it (src/units/clusters.ts): a rock behind another one is then not shaded
@fragment
export function fsRockDepth(c: RockVar): vec4 {
  return vec4(0.);
}
@fragment
export function fsRockAged(c: AgedVar, front: builtin<"front_facing">): Lit {
  const r: RockVar = { clip: c.clip, world: c.world, nrm: c.nrm, uv: c.uv, misc: c.misc, turn: c.turn };
  return litRock(r, weathered(c, skinOf(r, front)));
}

// The cut-out triangle clusters: the opacity as samples of the triangle's own (voxelSamples; tile.w is its random number),
// not alpha to coverage. A needle narrower than a pixel is an opacity of about a half on each of a crown's many layers, and
// with equal masks the layers would never close the crown.
@fragment
export function fsCut(v: CVar, front: builtin<"front_facing">): VoxelOut {
  const f = unpacked(v);
  const c = surface(f, front, true, false, false);
  return { color: vec4(c.rgb, 1.), moved: vec2(v.world.w, v.nrm.w), mask: select(voxelSamples(c.a, f.tile.w), u32(15), frame.ground.z > 0.5) };
}

// With more than one sample the cut-out clusters are drawn twice. First their depth: the samples that fsCut gives, and nothing
// else. Then their colour (fsCutLit) where the depth is equal, so a leaf behind another is not shaded.
interface MaskOut {
  mask: builtin<"sample_mask">;
}
@fragment
export function fsCutDepth(v: CVar): MaskOut {
  const f = unpacked(v);
  const tl = latticeOf(f);
  const uvt = tl * part.mat.w;
  const du = dpdx(uvt);
  const dv = dpdy(uvt);
  const long = max(length(du), length(dv));
  const cap = levelCap(long / part.mat.w);
  const gs = min(1., part.mat.w / (3. * max(long, 0.00000001))) * cap / part.mat.w;
  const a = textureSampleGrad(colorTex, smp, cardUV(f, tl), du * gs, dv * gs).a;
  const aw = fwidth(a);
  let alpha = clamp((a - part.mat.x) / max(aw, 0.0001) + 0.5, 0., 1.);
  const mean = 1. - smoothstep(0.5, 1., cap);
  if (mean > 0.) {
    alpha = mix(alpha, textureSampleGrad(colorTex, smp, v.uvc, du * gs, dv * gs).a, mean);
  }
  const mask = voxelSamples(alpha, v.tile.z);
  if (alpha < 0.004 || mask == 0) {
    discard;
  }
  return { mask: mask };
}
@fragment
export function fsCutLit(c: CVar, front: builtin<"front_facing">): vec4 {
  return surface(unpacked(c), front, false, false, true);
}

// Shadow pass of the cut-out parts: only the opacity matters. Opaque parts draw with no fragment stage at all.
function shadowHole(f: VOut): bool {
  const tl = latticeOf(f);
  const tx = dpdx(tl);
  const ty = dpdy(tl);
  const gx = tx * f.rect.zw;
  const gy = ty * f.rect.zw;
  const gs = min(1., min(f.rect.z, f.rect.w) / (3. * max(max(length(gx), length(gy)), 0.00000001))) * levelCap(max(length(gx), length(gy)));
  const foot = max(length(tx), length(ty));
  const a = textureSampleGrad(colorTex, smp, cardUV(f, tl), gx * gs, gy * gs).a;
  // The opacity of the main pass before its cut of large cards and its fade to the far picture, for a pass with no coverage. Near: the cut-out of the texture. Far, where a texel of
  // the shadow map holds many copies of the rectangle: the card as a whole is there or not, and the share of the cards that
  // are there is the rectangle's mean opacity. (A random value for every texel gives the same share at the same cost, and a
  // depth map that is noise from texel to texel.)
  const far = smoothstep(0.25, 0.7, foot) * step(0.01, f.tile.z) > 0.5;
  return part.mat.x > 0. && select(a < part.mat.x, f.tile.w >= f.tile.z, far);
}
@fragment
export function fsShadow(f: VOut): vec4 {
  if (shadowHole(f)) {
    discard;
  }
  return vec4(0.);
}
@fragment
export function fsClusterShadow(c: CVar): vec4 {
  if (shadowHole(unpacked(c))) {
    discard;
  }
  return vec4(0.);
}

// ---- the far trees
// A far tree is one picture on a quad that faces the viewer. The page draws every tree model from a ring of directions at
// two heights (fsCapture), when it loads and again when finer meshes or images of the model have come, so the pictures
// cost no bytes of the store; the quad shows the picture that was
// drawn from nearest the direction the tree is seen from. Between the two heights it shows both pictures, one over the
// other, more of the one and less of the other as the viewer goes up: the side of a tree and its top are not alike, and a
// change from one to the other in one step would show. For a shadow map the viewer is the sun.
// The Part of such a draw: clo.xyz the middle of the pictures in the model, clo.w their half width (m); cyl as every draw
// has it; csz.x, csz.y the half height of the low and of the high ring, csz.z the pictures in a ring, csz.w the sine of the
// height that divides the rings; lod: sine and cosine of the low ring's height, then of the high ring's; uvo.xy the size of
// a picture in the texture.
@vertex
export function vsImp(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): VOut {
  const it = insts[visible[part.info.x + ii]];
  const k = vi & 3;
  const su = select(-1., 1., k == 1 || k == 2);
  const sv = select(-1., 1., k >= 2);
  const centre = it.p.xyz + quatRotate(it.q, part.clo.xyz * it.p.w);
  const toW = select(normalize(frame.eye.xyz - centre), frame.sun.xyz, frame.camRight.w > 0.);
  const to = quatRotate(vec4(-it.q.xyz, it.q.w), toW);   // toward the viewer, in the model's frame
  const na = part.csz.z;
  let ai = floor(fract(atan2(to.x, to.z) / 6.2831853 + 1.) * na + 0.5);
  ai = select(ai, 0., ai >= na);
  const phi = ai * 6.2831853 / na;
  // how much of the high ring's picture: all of the low one below 0.72 of the dividing height, all of the high one above 1.28 of it
  const high = smoothstep(0.72 * part.csz.w, 1.28 * part.csz.w, to.y);
  // the quad faces the viewer, and is as high as the higher of the two pictures
  const right = normalize(vec3(to.z + 0.0001, 0., -to.x));
  const up = cross(to, right);
  const hy = max(part.csz.x, part.csz.y);
  const local = part.clo.xyz + right * (su * part.clo.w) + up * (sv * hy);
  // the picture comes in over the first part of the way on which the tree is drawn both ways (cull.shade.ts)
  const come = smoothstep(0.85, 0.94, plantDistance(it.p, it.q, part.cyl, frame.eye.xyz) * frame.opts.w / part.cyl.w);
  // nrm: the tree's up, as long as the quad's half height (m); tile: the right of the pictures in the world (the same for
  // both rings), and the quad's half width (m); rect: which picture of a ring, how much of the high ring, and where on the
  // quad (-1..1); card.w: how much of the picture is there
  return place(it, local, vec3(0., hy * it.p.w, 0.), vec4(quatRotate(it.q, vec3(cos(phi), 0., -sin(phi))), part.clo.w * it.p.w), vec4(ai, high, su, sv), vec4(0., 0., 0., come));
}

// Where the fragment of a far tree is in the picture of a ring (ring: 0 low, 1 high). xy: the place in the texture;
// z: 1 inside the picture, 0 above or below it (the quad is as high as the higher picture).
function impUV(f: VOut, ring: f32): vec3 {
  const v = f.rect.w * max(part.csz.x, part.csz.y) / select(part.csz.x, part.csz.y, ring > 0.5);
  return vec3((vec2(f.rect.x, ring) + vec2(f.rect.z, -v) * 0.5 + 0.5) * part.uvo.xy, step(abs(v), 1.));
}

// The normal a picture holds, in the world. cdir: the direction the picture was drawn from, cright: its right.
function impNormal(b: vec4, inv: f32, cdir: vec3, cright: vec3): vec3 {
  const nv = b.xy * inv * 2. - 1.;
  return cright * nv.x + cross(cdir, cright) * nv.y + cdir * sqrt(max(1. - dot(nv, nv), 0.05));
}

@fragment
export function fsImp(f: VOut): Lit {
  const u0 = impUV(f, 0.);
  const u1 = impUV(f, 1.);
  const k0 = (1. - f.rect.y) * u0.z;
  const k1 = f.rect.y * u1.z;
  // colour in linear light and coverage; normal x, y in the picture's frame, occlusion, light that passes through. Every
  // channel is times the coverage, so the two pictures add.
  const al = textureSample(colorTex, smp, u0.xy) * k0;
  const ah = textureSample(colorTex, smp, u1.xy) * k1;
  const bl = textureSample(nraTex, smp, u0.xy) * k0;
  const bh = textureSample(nraTex, smp, u1.xy) * k1;
  const a0 = al + ah;
  const b0 = bl + bh;
  if (a0.a < 0.02) {
    discard;
  }
  const inv = 1. / a0.a;
  const upW = normalize(f.nrm.xyz);
  const cright = normalize(f.tile.xyz);
  const fw = cross(cright, upW);
  const n = normalize(impNormal(bl, 1. / max(al.a, 0.0001), fw * part.lod.y + upW * part.lod.x, cright) * al.a
                    + impNormal(bh, 1. / max(ah.a, 0.0001), fw * part.lod.w + upW * part.lod.z, cright) * ah.a);
  // The crown is round, the quad is flat. The light is worked out for the near half of an ellipsoid that fills the quad:
  // its side toward the sun is lit and its other side is in its own shade (`own`). The shade of the other trees comes
  // from the crowns above the place, not from the shadow maps (lightOf, geo).
  const L = frame.sun.xyz;
  const toEye = normalize(frame.eye.xyz - f.world.xyz);
  const rb = normalize(cross(vec3(0., 1., 0.), toEye) + vec3(0.0001, 0., 0.));
  const ub = cross(toEye, rb);
  const hx = f.tile.w;
  const bulge = sqrt(max(1. - dot(f.rect.zw, f.rect.zw), 0.));
  const ne = normalize(rb * f.rect.z + ub * (f.rect.w * hx / length(f.nrm.xyz)) + toEye * max(bulge, 0.2));
  const own = smoothstep(-0.45, 0.35, dot(ne, L));
  const world = f.world.xyz + toEye * (bulge * 0.7 * hx);
  const leaf = clamp(b0.w * inv * 2., 0., 1.);
  // The picture holds one occlusion: the texture's times the shape's (fsCapture). The light through the crowns is cut by
  // the two in different measure (shadeLight), so they are taken apart again the way the meshes have them: the textures'
  // is near 0.85, and what is under that is the shape's. The product stays what the picture holds.
  const both = b0.z * inv;
  const fine = max(both, 0.85);
  const l = lightOf(a0.rgb * inv * mix(0.82, 1.12, f.misc.z), n, L, world, fine, 0.7, throughOf(b0.w * inv, 0., vec3(0.)), f.misc.w, 0., own, 0.6 * leaf, 0., both / fine, false, 0.);
  let outc = lightOut(l.rgb, frame.opts.y);
  if (frame.opts.y > 0.5 && frame.opts.y < 1.5) { outc = n * 0.5 + 0.5; }
  if (frame.opts.y > 2.5 && frame.opts.y < 3.5) { outc = vec3(l.a); }
  if (frame.opts.y > 3.5) { outc = mix(outc, vec3(1., 0., 1.), 0.5); }
  return { color: vec4(outc, a0.a * f.card.w), moved: vec2(f.world.w, f.nrm.w) };
}

interface Depth {
  depth: builtin<"frag_depth">;
}

// The far tree in a shadow map: its picture from the sun's side. The crown is round, so the depth stands out of the flat
// picture toward the sun like half an ellipsoid; a flat one would cut the trees beside it along a straight line.
@fragment
export function fsImpShadow(f: VOut): Depth {
  const u0 = impUV(f, 0.);
  const u1 = impUV(f, 1.);
  if (textureSample(colorTex, smp, u0.xy).a * (1. - f.rect.y) * u0.z + textureSample(colorTex, smp, u1.xy).a * f.rect.y * u1.z < 0.35) {
    discard;
  }
  const bulge = sqrt(max(1. - dot(f.rect.zw, f.rect.zw), 0.));
  return { depth: max(f.clip.z - bulge * 0.7 * f.tile.w * frame.camRight.w, 0.) };
}

interface Capture {
  a: vec4;   // colour in linear light, 1
  b: vec4;   // normal x, y in the frame of the picture, occlusion, light that passes through
}

// The picture of a tree for its far stand-in: what the surface is, not how it is lit. A sample is there or it is not; the
// page draws the picture larger than it keeps it and takes the mean (texprep.shade.ts, box), so every channel ends
// multiplied by the coverage. The frame of the pass has the picture's right and up as unit vectors.
@fragment
export function fsCapture(f: VOut, front: builtin<"front_facing">): Capture {
  const dp1 = dpdx(f.world.xyz);
  const dp2 = dpdy(f.world.xyz);
  const size = part.mat.w;
  const tl = latticeOf(f);
  const uv = cardUV(f, tl);
  const uvt = (f.rect.xy + tl * f.rect.zw) * size;
  const du1 = dpdx(uvt);
  const du2 = dpdy(uvt);
  const gs = min(1., min(f.rect.z, f.rect.w) * size / (3. * max(max(length(du1), length(du2)), 0.00000001)));
  const foot = max(length(dpdx(tl)), length(dpdy(tl)));
  const c0 = textureSampleGrad(colorTex, smp, uv, du1 * (gs / size), du2 * (gs / size));
  const n0 = planes(textureSampleGrad(nraTex, smp, uv, du1 * (gs / size), du2 * (gs / size)), textureSampleGrad(roTex, smp, uv, du1 * (gs / size), du2 * (gs / size)));
  const aw = fwidth(c0.a);
  // the foot of the trunk is under the ground (frame.ground.w: how deep the model stands in it); the quad is not
  if (f.world.y < frame.ground.w || (part.mat.x > 0. && cutout(c0.a, aw, f, tl, foot) <= hash21(floor(f.clip.xy) + vec2(f.tile.w * 91., 7.)))) {
    discard;
  }
  let ng = normalize(f.nrm.xyz);
  if (!front) {
    ng = -ng;
  }
  // A card that stands for many leaves is not one flat board in the sun (fs: lightOf, many): its leaves face their own ways.
  // The picture keeps one normal a texel and is lit as one surface (fsImp), so such a card would be a patch of one light.
  // Here each sample of the pass turns the normal its own way, as much as the card stands for many (frame.opts.y: how
  // much, 0 none), by an amount whose mean is nothing: the mean of the samples in a texel of the picture keeps its way.
  const wide = abs(f.card.z) * frame.opts.y;
  const hc = floor(f.clip.xy) + vec2(f.tile.w * 131., f.misc.y * 57.);
  let n = bumped(ng, dp1, dp2, du1, du2, (n0.xy * 255. - 128.) / 127.5);
  if (wide > 0.) {
    n = bumped(ng, dp1, dp2, du1, du2, (n0.xy * 255. - 128.) / 127.5 + (vec2(hash21(hc), hash21(hc + 19.)) - 0.5) * (2. * wide));
  }
  return { a: vec4(c0.rgb ** vec3(2.2), 1.), b: vec4(dot(n, frame.camRight.xyz) * 0.5 + 0.5, dot(n, frame.camUp.xyz) * 0.5 + 0.5, n0.w * f.misc.x, part.mat.y) };
}

// ---- the visibility buffer's resolve (stage vis)
// vis.shade.ts keeps the nearest voxel (or brick) of each sample as a key: y holds 1 / w (visInvW), x the entry of the cut's
// clusters << 14 | the voxel. This pass runs once a sample over the tiles that a cluster of it reaches, first in the main pass: it makes the
// voxel's place, colour, normal and coverage again from its cluster page, shades it as fsVoxel does, and writes its depth, so
// the terrain and the hardware draws after it test against it.
declare const vset: uniform<VisSet>;
declare const visb: storage<array<vec2u>>;
declare const parts: storage<array<Part>>;

interface FullOut {
  clip: builtin<"position">;
}
declare const tileb: storage<array<u32>>;    // per tile of the picture: 1 when its samples may hold a key of this phase
@vertex
export function vsResolve(vi: builtin<"vertex_index">): FullOut {
  const t = vi / 6;
  const k = vi % 6;   // corners 0 1 2, 0 2 3
  if (tileb[t] == 0) {
    return { clip: vec4(0., 0., 0., 1.) };
  }
  const across = (vset.size.x + VIS_TILE - 1) / VIS_TILE;
  const p = vec2u(t % across, t / across) + vec2u(select(u32(0), u32(1), k == 1 || k == 2 || k == 4), select(u32(0), u32(1), k == 2 || k == 4 || k == 5));
  const at = vec2(p * VIS_TILE) / vec2(f32(vset.size.x), f32(vset.size.y)) * 2. - 1.;
  return { clip: vec4(at.x, -at.y, 0., 1.) };
}

interface ResolveOut {
  color: vec4;
  moved: vec2;
  depth: builtin<"frag_depth">;
}

@fragment
export function fsResolve(v: FullOut, si: builtin<"sample_index">): ResolveOut {
  const px = vec2u(v.clip.xy);
  const k = visb[(px.y * vset.size.x + px.x) * vset.size.z + si];
  // the lowest bit: the phase of the occlusion culling that wrote it, whose own resolve shades it
  if (k.y == 0 || (k.y & 1) != u32(vset.depth.w)) {
    discard;
  }
  const depth = vset.depth.x + vset.depth.y * visInvW(k.y);
  if (frame.opts.y > 27.5 && frame.opts.y < 28.5) {
    return { color: vec4(1., 0., 1., 1.), moved: vec2(0.), depth: depth };   // 28 (mask), as fsVoxel
  }
  const c = cfound[k.x >> 14];
  const vk = k.x & 16383;
  const e = vec4u(c.x, c.y, c.w >> 8, 0);
  const d = c.z % vset.size.w;
  const it = insts[e.x];
  const base = (e.y >> 8) * 16384;
  const r = base + 4 + (e.y & 255) * 16;
  const sh = (pages[r + 13] >> 8) & 255;
  const bricks = base + pages[r + 11] / 4;
  const v0 = base + pages[r + 12] / 4;
  let q = vec3(0.);
  let rgb = vec3(0.);
  let n = vec3(0.);
  let edge = f32(u32(1) << sh);
  if (c.z >= 3 * vset.size.w) {
    // a voxel: its brick is the last whose first voxel is not after it
    let lo: u32 = 0;
    let hi = pages[r + 13] & 255;
    while (hi - lo > 1) {
      const mid = (lo + hi) / 2;
      if ((pages[bricks + mid * 4 + 1] >> 16) <= vk) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const b0 = pages[bricks + lo * 4];
    const b1 = pages[bricks + lo * 4 + 1];
    const m0 = pages[bricks + lo * 4 + 2];
    const n0 = countOneBits(m0);
    const ix = vk - (b1 >> 16);
    const bit = select(32 + nthBit(pages[bricks + lo * 4 + 3], max(ix, n0) - n0), nthBit(m0, min(ix, n0)), ix < n0);
    q = vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + (vec3(f32(bit & 3), f32((bit >> 2) & 3), f32(bit >> 4)) + 0.5) * edge;
    const vw = pages[v0 + vk];
    rgb = vec3(f32((vw >> 11) & 31) / 31., f32((vw >> 5) & 63) / 63., f32(vw & 31) / 31.);
    n = octDecode(vec2(f32((vw >> 16) & 63), f32((vw >> 22) & 63)) / 31.5 - 1.);
  } else {
    // a brick: the mean of its voxels, weighted by their optical depth (vsBrick)
    const bw = bricks + vk * 4;
    const b0 = pages[bw];
    const b1 = pages[bw + 1];
    const nv = countOneBits(pages[bw + 2]) + countOneBits(pages[bw + 3]);
    let sum = 0.;
    for (let i: u32 = 0; i < nv; i++) {
      const vw = pages[v0 + (b1 >> 16) + i];
      const t = -log(1. - min(f32(vw >> 28) / 15., 0.967));
      const vn = octDecode(vec2(f32((vw >> 16) & 63), f32((vw >> 22) & 63)) / 31.5 - 1.);
      sum = sum + t;
      rgb = rgb + t * vec3(f32((vw >> 11) & 31) / 31., f32((vw >> 5) & 63) / 63., f32(vw & 31) / 31.);
      n = n + t * select(vn, -vn, dot(n, vn) < 0.);
    }
    rgb = rgb / max(sum, 0.0001);
    n = select(vec3(0., 1., 0.), normalize(n), dot(n, n) > 0.000001);
    edge = 4. * edge;
    q = vec3(f32(b0 & 65535), f32(b0 >> 16), f32(b1 & 65535)) + 0.5 * edge;
  }
  const ip = instP(e);
  const iq = instQ(e);
  const qs = parts[d].qstep;
  const half = 0.5 * edge * qs.x * ip.w;
  let local = ip.xyz + quatRotate(iq, (parts[d].qmin.xyz + q * qs.xyz) * ip.w);
  // the front of the cube, as the hardware draw's square
  const eyeL = quatRotate(vec4(-it.q.xyz, it.q.w), frame.eye.xyz - it.p.xyz) / it.p.w;
  local = local + normalize(eyeL - local) * half;
  let o = placeWith(it, parts[d].shape, qs.w, parts[d].mat.z, local, quatRotate(iq, n), vec4(rgb, 1.), vec4(0.), vec4(0.));
  o.misc = vec4(voxelOpen(parts[d], it, o.world.y, rgb, o.misc.x), o.misc.yzw);
  if (frame.opts.y > 26.5 && frame.opts.y < 27.5) {
    o.misc = partsDebug(e, o.misc, -2.);
  } else if (frame.opts.y > 6.5 && frame.opts.y < 9.5) {
    o.misc = vec4(-2., hashU(e.y), select(hashU(e.y * 31 + 7), f32(pages[r + 14] & 255) / 8., frame.opts.y > 8.5), o.misc.w);
  }
  return { color: vec4(voxelLit(o, voxelColour(parts[d], rgb), throughOf(parts[d].mat.y * voxelLeaf(parts[d], rgb), parts[d].look.w, parts[d].thru.xyz), parts[d].lod.xy, parts[d].lod.z), 1.), moved: vec2(o.world.w, o.nrm.w), depth: depth };
}
