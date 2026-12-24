"use typeshade";

// Placement kernel, run once for each run of plants as it is loaded: every plant of the scene is two words (position on the
// map, model, turn, size).
// This kernel stands it on the ground with the same terrainHeight() (the scene's height samples) the terrain's vertex shader and the CPU's groundAt use,
// leans it with the slope, and writes the instance the culling kernel and the vertex shader read.
import { terrainHeight, terrainNormal } from "./lib-common.shade.ts";

class Inst {
  p: vec4;   // xyz position, w scale
  q: vec4;   // rotation quaternion
  m: vec4;   // x model index, y random 0..1, z tint, w unused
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
}
class Placing {
  p: vec4;   // x: metres across the terrain, y: number of plants of this run, z: the first of them
}

declare const placing: uniform<Placing>;
declare const packed: storage<array<u32>>;      // two words per plant
declare const models: storage<array<Model>>;
declare const insts: storage<array<Inst>, "read_write">;
declare const heightTex: texture_2d<f32>;       // the scene's height samples (metres)

function quatMul(a: vec4, b: vec4): vec4 {
  return vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}

@compute([64, 1, 1])
export function place(gid: builtin<"global_invocation_id">): void {
  if (gid.x >= u32(placing.p.y)) {
    return;
  }
  const i = gid.x + u32(placing.p.z);
  const a = packed[i * 2];
  const b = packed[i * 2 + 1];
  const xz = (vec2(f32(a & 0x3FFF), f32((a >> 14) & 0x3FFF)) / 16383. - 0.5) * placing.p.x;
  const tint = f32(a >> 28) / 15.;
  const mi = b & 0x3FF;
  const yaw = f32((b >> 10) & 0xFF) / 256. * 6.2831853;
  const size = f32((b >> 18) & 0x7F) / 127.;
  const rnd = f32(b >> 25) / 127.;
  const md = models[mi];
  const scale = mix(md.place.x, md.place.y, size);
  const up = normalize(mix(vec3(0., 1., 0.), terrainNormal(heightTex, xz, placing.p.x), md.place.z));
  const turn = vec4(0., sin(yaw * 0.5), 0., cos(yaw * 0.5));
  const lean = normalize(vec4(up.z, 0., -up.x, 1. + up.y));      // the rotation that takes +y to `up`
  const y = terrainHeight(heightTex, xz, placing.p.x) - md.place.w * scale;
  insts[i].p = vec4(xz.x, y, xz.y, scale);
  insts[i].q = quatMul(lean, turn);
  insts[i].m = vec4(f32(mi), rnd, tint, 0.);
}
