"use typeshade";

// What the plant raster's programs share (mesh.shade.ts, vis.shade.ts): the records of a plant and of a draw, the random
// number of a primitive, the constants of the visibility buffer, and the samples a voxel covers. The file name starts with lib-: it is no program of its own.

export class Inst {
  p: vec4;   // xyz position, w scale
  q: vec4;   // rotation quaternion
  m: vec4;   // x model index, y random 0..1, z tint, w unused
}
export class Part {
  qmin: vec4;    // xyz: corner of the model's box, w: unused
  qstep: vec4;   // xyz: metres per position step, w: how much the small parts flutter in the wind (m)
  uvo: vec4;     // xy: uv offset, zw: uv range
  mat: vec4;     // x: alpha cutoff (0 = opaque), y: light that passes through (leaves), z: sway of the top in the wind (m), w: stored texture size
  det: vec4;     // x: colour gain scale, y: normal gain scale, z: layer of the detail record (-1: none), w: seed
  mix0: vec4;    // rows that turn the four tile channels into r, g, b, normal x, normal y
  mix1: vec4;
  mix2: vec4;
  mix3: vec4;
  mix4: vec4;
  dt: vec4;      // x: tile size, y: grid cell, z: hash span, w: cut-out clusters: no texture level under this many texels a side is read (0: any)
  shape: vec4;   // x: 1 / height of the model, y: 1 / radius of its footprint, z: 0 rigid (rock, wood), 1 leaf, 2 stem, w: cards: largest half size drawn (m)
  cyl: vec4;     // the cylinder round the model, as the culling kernel has it (lib-common.shade.ts, plantDistance);
                 // w: the distance at which the far picture takes over (0: the model has none)
  clo: vec4;     // cards: xyz corner of the box of the card centres, w: the half size (m) that the stored value 255 stands for.
                 // clusters: x, y: how open the tree's wood is to the light around, at the foot and what the top adds (mesh.shade.ts woodOpen; x 0: not given),
                 // z: 1 where the part itself is wood
  csz: vec4;     // cards: xyz metres per step of a centre, w: area of a drawn card over the area of its source card, at the start of this LOD.
                 // clusters with texture tiles (mesh.shade.ts fsRock): x: the piece's first word in the tile table, y: texels of its picture a side
                 // (0: no tiles), z: the level of its root, w: roughness. look.rgb, axis.w: tint and saturation, mix0: the mean colour (linear light).
                 // axis.x: how strongly it takes the scene's repeating detail (0: not), axis.y: how often that repeats in a metre,
                 // axis.z: 1 / the mean occlusion, mix0.w: how far dark and bright places come to the mean, mix1.x: that power of the mean
  lod: vec4;     // cards: x: distance at which this LOD starts, y: 1 / length of its range, z: cards the next LOD keeps, w: the area factor of the next LOD.
                 // clusters: x, y: the mean roughness and occlusion of the material's images (clusters.shade.ts mean); z: the reflectance
                 // straight on of a material with a look (mesh.shade.ts lightOf; 0: no look), w: the share of the light around that comes through
                 // the crown to a leaf (1: not given)
  info: vec4u;   // x: first slot of this draw's batch in `visible`, y: cards: first record, z: cards: first texture rectangle
  // The look of a material that the catalog gives as numbers (docs/scene.md, "The look of a material"). look.w 0: none of it.
  look: vec4;    // rgb: factor on the image's colour (linear light), w: 1 an opaque surface, 2 a thin leaf (the image's fourth plane is its translucency)
  rough: vec4;   // roughness = x + y * the colour's grey value, held between z and w
  thru: vec4;    // rgb: colour of the light that passes through, beside the surface's own colour; w: factor on the normal image's slope
  tile: vec4;    // the detail tile: x repeats per repeat of the image, y: gain of its light channel, z: of its two slopes, w: 1 when the material has one
  axis: vec4;    // rgb: the colour (gamma encoded) that the tile's light channel moves along; w: saturation of the image's colour (1: as it is)
  voxA: vec4;    // voxels: the colour (gamma encoded) that the store's builder gave the first material, w: 1 / |voxD|^2 (0: the voxels keep their colour)
  voxD: vec4;    // the second material's colour less the first's
  voxP: vec4;    // the mean colour (linear light) of the first material's image
  voxQ: vec4;    // of the second's
}

// The colour of a voxel in linear light. The builder mixes the flat colours of a tree's two materials by their area, so the
// place between the two is the share of the second: the voxel shows the same mix of the images' means.
export function voxelColour(p: Part, c: vec3): vec3 {
  if (p.voxA.w <= 0.) { return c ** vec3(2.2); }
  return mix(p.voxP.xyz, p.voxQ.xyz, voxelLeaf(p, c));
}
// The share of the second material (the leaves) in a voxel: the light that passes through counts for that share only.
export function voxelLeaf(p: Part, c: vec3): f32 {
  return select(1., clamp(dot(c - p.voxA.xyz, p.voxD.xyz) * p.voxA.w, 0., 1.), p.voxA.w > 0.);
}

// The visibility buffer's constants (vis.shade.ts writes it, mesh.shade.ts fsResolve reads it)
export class VisSet {
  size: vec4u;   // x width, y height, z samples a pixel, w the cut's draws (one a part)
  depth: vec4;   // x, y: the depth of a key: x + y / w; z: pixels a metre spans at 1 m, w: 1 in phase 2 of the occlusion culling
}

/** the side (pixels) of the picture's tiles that vis.shade.ts marks and mesh.shade.ts vsResolve draws */
export const VIS_TILE: u32 = 16;

// The high word of a sample's key: 1 / w in its 23 highest bits (the nearest is the largest), then 8 bits that decide between
// voxels at one depth, then the phase. The low word names an entry of the cut's list, whose order changes from frame to
// frame, so without those bits the winner would change too. `tie`: the voxel's random number (0..1), which does not change.
// 1 / w: the float's bits less those of 2^-12, without the lowest four (two millionths of the distance).
export function visKey(w: f32, tie: f32, phase: u32): u32 {
  return (((bitcast<u32>(1. / min(w, 4000.)) - 964689920) >> 4) << 9) | ((u32(tie * 16777216.) & 255) << 1) | phase;
}
/** 1 / w of a key's high word */
export function visInvW(key: u32): f32 {
  return bitcast<f32>(((key >> 9) << 4) + 964689920);
}

// A random number in 0..1 from an integer: every bit of the input moves every bit of the result (one step of PCG).
export function hashU(x: u32): f32 {
  let h: u32 = x * 747796405 + 2891336453;
  h = ((h >> ((h >> 28) + 4)) ^ h) * 277803737;
  h = (h >> 22) ^ h;
  return f32(h >> 8) / 16777216.;
}

// The seed of the random numbers of one cluster of one plant, from what does not change from one load of the page to the next:
// the plant's place, the middle of the cluster's sphere (cx, cy: the bits of its x and y) and the part of the plant it is in.
// (The slots of the pages and the numbers of the instances follow the order in which the files arrive.)
export function seedOf(plant: vec3, cx: u32, cy: u32, tag: u32): u32 {
  return (bitcast<u32>(plant.x) * 40503) ^ (bitcast<u32>(plant.z) * 2246822519) ^ (cx * 16411) ^ (cy * 3266489917) ^ (tag * 2654435761);
}

// the place of the n-th set bit (n from 0) of a word that has more than n
export function nthBit(w: u32, n: u32): u32 {
  let at: u32 = 0;
  let left = n;
  for (let h: u32 = 16; h > 0; h = h / 2) {
    const c = countOneBits((w >> at) & ((u32(1) << h) - 1));
    if (left >= c) {
      left = left - c;
      at = at + h;
    }
  }
  return at;
}

// How much of a cluster's leaves faces the direction v (a unit vector in the frame of its grid), over their mean over all
// directions: word 14 of its record holds a factor for each axis (8 bits, 32 steps a doubling, 128 = 1). 0: the cluster has none.
export function voxelGain(w14: u32, v: vec3): f32 {
  const g = exp2((vec3(f32((w14 >> 8) & 255), f32((w14 >> 16) & 255), f32(w14 >> 24)) - 128.) / 32.);
  // Between level and upright the share is the sum of the two parts with the power p: 2 where the leaves lie every way, up to
  // 2.5 where all lie level or all stand. That is within 3 % of the true mean of |n . v| (fitted to turned leaves)
  const flat = sqrt(0.5 * (g.x * g.x + g.z * g.z));
  const p = 2.5 - 0.5 * min(flat, g.y) / max(flat, g.y);
  const f = (length(g.xz * v.xz) ** p + (g.y * abs(v.y)) ** p) ** (1. / p);
  return select(f, 0., (w14 >> 8) == 0);
}
// A voxel's opacity on the outline that it is drawn with (1.5 faces). stored: the share of the voxel's face that its content
// covers. The same optical depth, turned by gain, lies over 1.5 times the area. A solid voxel stays solid, where no gain is given.
export function voxelCover(vw: u32, gain: f32): f32 {
  const open = 1. - f32(vw >> 28) / 15.;
  return 1. - select(max(open, 0.0333), open, gain == 0.) ** (0.6667 * select(gain, 1., gain == 0.));
}

// The samples a voxel covers: its coverage against four evenly spaced thresholds that its own random number turns round.
// The mean share of samples is the coverage, and voxels behind each other take samples independently of each other, so
// the layers of a crown add up to its real opacity. Alpha to coverage does not do that: it gives equal alphas the same
// samples, so ten layers of 0.3 stay 0.3 and a crown of voxels is a veil. With one sample only the first bit counts.
export function voxelSamples(cov: f32, rnd: f32): u32 {
  const t = fract(vec4(rnd) + vec4(0., 0.25, 0.5, 0.75));
  return select(u32(0), u32(1), t.x < cov) | select(u32(0), u32(2), t.y < cov) | select(u32(0), u32(4), t.z < cov) | select(u32(0), u32(8), t.w < cov);
}
