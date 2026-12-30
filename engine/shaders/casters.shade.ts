"use typeshade";

// The map of the casters (lib-casters.shade.ts, docs/sun-rays.md), made from the four near shadow maps in each frame, in two steps:
//   cells    the highest and the lowest caster of 2 x 2 texels of the shadow map
//   casters  for tiles of 2 x 2 cells: of the cells round it, those whose caster is in the light of the ground there, by groups
// The reach of a caster is that of the sun's disc at its height. So a low plant counts only close by, and a crown up to 5 texels off.
import { Beam } from "./lib-beam.shade.ts";
import { Casters, HALF, NONE, TILE } from "./lib-casters.shade.ts";
import { Frame } from "./lib-common.shade.ts";

class Part {
  first: vec2;     // the first tile of the map that the picture may ask for
  cell: vec2;      // the first cell that those tiles look at
}
declare const frame: uniform<Frame>;
declare const part: uniform<Part>;
declare const depths: texture_2d_array<f32>;                    // the shadow maps, their depths as numbers
declare const cellW: texture_storage_2d<"rgba16float", "write">;
declare const cellTex: texture_2d<f32>;
declare const heightTex: texture_2d<f32>;
declare const casterW: texture_storage_2d_array<"rgba16float", "write">;

const FAR = 3;            // cells: from the middle of a tile to the last one that may count
const EDGE = 1.5;         // texels that a caster reaches further than the sun's disc: the read's own width, and half a tile

// A place lies between four tiles, and one of them may not have the caster that it looks for. So the heights over which there is none come from casters so many texels further off
const FURTHER = 1.;
const LOW_FURTHER = 2.;
// So much further (metres) than the draws read the near map there are tiles
const ROUND = 1.;
// So high over the ground (metres) a texel counts as hidden
const PLANT = 0.3;

/** the sum of some heights */
class Heights {
  sum: f32;
  n: f32;
  high: f32;

  static none(): Heights {
    return { sum: 0., n: 0., high: 0. };
  }
  with(h: f32, counts: bool): Heights {
    return { sum: this.sum + select(0., h, counts), n: this.n + select(0., 1., counts), high: max(this.high, select(0., h, counts)) };
  }
  mean(): f32 {
    return this.sum / max(this.n, 1.);
  }
}

/** where a place lies in the near map m of the four from its place in the newest one (Frame near0). All four count, so a new map in the place of an old one changes little */
function mapOf(m: u32): vec4 {
  return select(select(frame.near0, frame.near1, m == 1), select(frame.near2, frame.near3, m == 3), m > 1);
}
/** The depth in that map at a texel of the tiles, which has the place `texel` in the newest one. 1 or more: no caster. The maps begin half a texel beside each other, so that place may lie on
 *  the line between two texels: it takes the same one in every frame */
function depthAt(texel: vec2, to: vec4): f32 {
  const at = clamp(floor(texel + 0.75 + to.xy), vec2(0.), vec2(f32(textureDimensions(depths).x) - 1.));
  const z = textureLoad(depths, vec2i(at), i32(to.w), 0).x;
  return select(z - to.z, 1., z >= 1.);
}

/** as Casters has it */
function shiftNow(): vec2 {
  return Casters.shift(frame.shadow0, f32(textureDimensions(depths).x));
}

@compute([8, 8, 1])
export function cells(gid: builtin<"global_invocation_id">): void {
  const here = vec2u(gid.x + u32(part.cell.x), gid.y + u32(part.cell.y));
  const metre = length(vec3(frame.shadow0[0].z, frame.shadow0[1].z, frame.shadow0[2].z));
  const from = vec2(f32(here.x), f32(here.y)) * 2. - shiftNow();
  let near = 1.;
  let far = 0.;
  for (let m: u32 = 0; m < 4; m++) {
    const to = mapOf(m);
    for (let k: u32 = 0; k < 4; k++) {
      const z = depthAt(from + vec2(f32(k & 1), f32(k >> 1)), to);
      near = min(near, z);
      far = max(far, z);
    }
  }
  textureStore(cellW, here, vec4(select((0.5 - near) / metre, NONE, near >= 1.), select((0.5 - far) / metre, NONE, far >= 1.), 0., 0.));
}

/** a caster `far` texels off is before the disc of the sun, for some place of the tile */
function reaches(height: f32, far: f32, texel: f32): bool {
  return height > 0. && far <= HALF * height / texel + EDGE;
}

@compute([8, 8, 1])
export function casters(gid: builtin<"global_invocation_id">): void {
  const here = vec2u(gid.x + u32(part.first.x), gid.y + u32(part.first.y));
  const from = vec2(f32(here.x), f32(here.y)) * TILE - shiftNow();
  const size = f32(textureDimensions(depths).x);
  const texel = frame.shadowInfo.y;
  // (the part is a rectangle, and the near map is read only so far round the eye)
  const eye = frame.shadow0 * vec4(frame.eye.xyz, 1.);
  if (length(from + 0.5 * TILE - (eye.xy * vec2(0.5, -0.5) + 0.5) * size) * texel > frame.shadowInfo.x + ROUND) {
    return;
  }
  const beam = Beam.at(frame.shadow0, (from + 0.5 * TILE) / size);
  // (a light that goes along a slope meets it nowhere for sure. Then the ground counts as far down, and nothing is hidden for certain)
  const g = beam.ground(frame.eye.xz, heightTex, frame.ground.x);
  const ground = 0.5 / beam.metre - g.x;
  const mid = vec2i(i32(here.x) * 2, i32(here.y) * 2);
  let highest = 0.;
  let tallest = 0.;
  for (let y: i32 = 1 - FAR; y <= FAR; y++) {
    for (let x: i32 = 1 - FAR; x <= FAR; x++) {
      const far = 2. * length(vec2(f32(x) - 0.5, f32(y) - 0.5));
      const up = textureLoad(cellTex, mid + vec2i(x, y), 0).x - ground;
      highest = select(highest, max(highest, up), reaches(up, far, texel));
      tallest = select(tallest, max(tallest, up), reaches(up, far - FURTHER, texel));
    }
  }
  const split = 0.5 * highest;
  const reach = HALF * highest / texel + EDGE;
  let cover = highest;
  let top = Heights.none();
  let lowTop = 0.;
  for (let y: i32 = 1 - FAR; y <= FAR; y++) {
    for (let x: i32 = 1 - FAR; x <= FAR; x++) {
      const far = 2. * length(vec2(f32(x) - 0.5, f32(y) - 0.5));
      const cell = textureLoad(cellTex, mid + vec2i(x, y), 0).xy - ground;
      cover = select(cover, min(cover, cell.y), far <= reach);
      for (let k: u32 = 0; k < 2; k++) {
        const up = cell[k];
        top = top.with(up, up > split && reaches(up, far, texel));
        lowTop = select(lowTop, max(lowTop, up), up <= split && reaches(up, far - LOW_FURTHER, texel));
      }
    }
  }
  const hidden = cover > 0. && g.y < 0.5;
  const split0 = ground + split;
  textureStore(casterW, here, 0, vec4(select(0., 1., hidden), select(NONE, ground + cover, hidden), select(0., ground + top.mean(), highest > 0.), select(0., split0, highest > 0.)));
  textureStore(casterW, here, 1, vec4(select(0., 1., highest > 0.), ground + tallest, select(0., 1., lowTop > 0.), select(0., ground + lowTop, lowTop > 0.)));
  // The shares of the tile's own texels that no caster of the high group hides, and that nothing over the ground hides. Each map tells of four, in a corner of its own in each 2 x 2 texels
  let open = 0.;
  let free = 0.;
  for (let m: u32 = 0; m < 4; m++) {
    const to = mapOf(m);
    // (the near maps are the layers 0, 2, 3 and 4. A layer keeps its corner, so a new map in one of them changes no other)
    const corner = u32(max(to.w - 1., 0.));
    for (let k: u32 = 0; k < 4; k++) {
      const z = depthAt(from + vec2(f32((k & 1) * 2 + (corner & 1)), f32((k >> 1) * 2 + ((corner >> 1) & 1))), to);
      const up = (0.5 - z) / beam.metre;
      open = open + select(0., 1. / 16., z >= 1. || up <= split0);
      free = free + select(0., 1. / 16., z >= 1. || up <= ground + PLANT);
    }
  }
  textureStore(casterW, here, 2, vec4(open, free, ground, 0.));
}
