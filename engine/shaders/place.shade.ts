"use typeshade";

// Placement kernel, run once for each run of plants as it is loaded: every plant of the scene is two words (position on the
// map, model, turn, size).
// This kernel stands it on the ground with the same terrainHeight() (the scene's height samples) the terrain's vertex shader and the CPU's groundAt use,
// leans it with the slope, and writes the instance the culling kernel and the vertex shader read.
// The second kernel, grow, sets the size at which each plant of a model with `keep` (docs/scene.md) stands for the camera of this frame. All that
// draws a plant reads that size, so the picture, the shadows and the depth agree. The size that it was placed with stays beside it, for the indirect light.
import { orderOf, Thinning } from "./algorithm/thinning.shade.ts";
import { plantDistance, terrainHeight, terrainNormal } from "./lib-common.shade.ts";
import { bits } from "./math/bits.shade.ts";
import { unorm } from "./math/packed.shade.ts";
import { Quat } from "./math/quat.shade.ts";

class Inst {
  p: vec4;   // xyz position, w scale (0: it is not drawn)
  q: Quat;   // rotation
  m: vec4;   // x model index, y random 0..1, z tint, w the scale it was placed with (0: no plant is here)
}
class Model {
  sphere: vec4;
  lodA: vec4;
  lodB: vec4;
  info: vec4;
  place: vec4;    // x smallest scale, y largest scale, z how much it leans with the ground (0..1), w how deep it sinks into the ground (metres at scale 1)
  cyl: vec4;      // this and the next two: used by the culling kernel (cull.shade.ts)
  boxC: vec4;
  boxH: vec4;
  keep: Thinning;
}
class Placing {
  p: vec4;   // x: metres across the terrain, y: number of plants of this run, z: the first of them
}

class Growing {
  eye: vec4;     // xyz: the camera that the distances are measured from, w: the LOD scale of its picture
  many: vec4u;   // x: the slots of plants
}

declare const placing: uniform<Placing>;
declare const growing: uniform<Growing>;
declare const packed: storage<array<u32>>;      // two words per plant
declare const models: storage<array<Model>>;
declare const insts: storage<array<Inst>, "read_write">;
declare const heightTex: texture_2d<f32>;       // the scene's height samples (metres)

@compute([64, 1, 1])
export function place(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= u32(placing.p.y)) {
    return;
  }
  const i = gid.x + u32(placing.p.z);
  const a = packed[i * 2];
  const b = packed[i * 2 + 1];
  const xz = (vec2(unorm(a, 0, 14), unorm(a, 14, 14)) - 0.5) * placing.p.x;
  const tint = unorm(a, 28, 4);
  const mi = bits(b, 0, 10);
  const yaw = f32(bits(b, 10, 8)) / 256. * 6.2831853;
  const size = unorm(b, 18, 7);
  const rnd = unorm(b, 25, 7);
  const md = models[mi];
  const scale = mix(md.place.x, md.place.y, size);
  const up = normalize(mix(vec3(0., 1., 0.), terrainNormal(heightTex, xz, placing.p.x), md.place.z));
  const y = terrainHeight(heightTex, xz, placing.p.x) - md.place.w * scale;
  insts[i].p = vec4(xz.x, y, xz.y, scale);
  insts[i].q = Quat.fromUp(up).times(Quat.aboutY(yaw));
  insts[i].m = vec4(f32(mi), rnd, tint, scale);
}

@compute([64, 1, 1])
export function grow(gid: builtin<"global_invocation_id">): void {
  const i = gid.x;
  if (i >= growing.many.x) {
    return;
  }
  const m = insts[i].m;
  const keep = models[u32(m.x)].keep;
  if (m.w <= 0. || keep.start <= 0.) {
    return;
  }
  const p = insts[i].p.xyz;
  const d = plantDistance(vec4(p, m.w), Quat.of(insts[i].q.xyzw), models[u32(m.x)].cyl, growing.eye.xyz) * growing.eye.w;
  const up = (growing.eye.y - p.y) / max(length(growing.eye.xyz - p), 0.001);
  insts[i].p.w = m.w * keep.size(orderOf(packed[i * 2], packed[i * 2 + 1]), d, up);
}
