"use typeshade";

// The proof of the soft shadow (tools/sun/build.ts): leaves of voxels over a flat ground, in the wind of the engine, through the engine's own
// code: windOffset, SunSpot. A voxel is a square of its mean outline toward the sun, as putSun of vis.shade.ts and vsVoxelSun of mesh.shade.ts draw it.
import { randomOf } from "./math/random.shade.ts";
import { evenTexels } from "./math/penumbra.shade.ts";
import { Frame, windOffset } from "./lib-common.shade.ts";
import { SunSpot, SunSpots, nearPart } from "./lib-sun.shade.ts";

class Look {
  right: vec4;    // the sun's axes over the map
  up: vec4;       // w: 1 when a voxel takes a whole number of texels that stays (putSun with the soft shadow)
  way: vec4;      // x: the filter: 0 four reads, 1 the spline, 2 the soft one. y: metres across the picture, z: the slope of the surface (0 the ground), w: the wind (0 or 1)
}
declare const frame: uniform<Frame>;
declare const look: uniform<Look>;
declare const leaves: storage<array<vec4>>;   // two a voxel: its middle at rest, half its edge. The middle of its brick, the plant's phase
declare const shadowMap: texture_depth_2d_array;
declare const shadowSmp: sampler_comparison;

interface Cast {
  clip: builtin<"position">;
}
@vertex
export function vsLeaf(vi: builtin<"vertex_index">, ii: builtin<"instance_index">): Cast {
  const a = leaves[ii * 2];
  const b = leaves[ii * 2 + 1];
  const k = vi % 6;
  const at = vec2(select(-1., 1., k == 1 || k == 2 || k == 4), select(-1., 1., k == 2 || k == 4 || k == 5)) * (a.w * 1.2247);
  const swung = windOffset(b.xyz, 0.8, b.w, 0.02, frame.eye.w, 0.15) * look.way.w;
  if (look.up.w > 0.5) {
    const c = frame.shadow0 * vec4(a.xyz + swung + frame.sun.xyz * a.w, 1.);
    const t = evenTexels((c.xy * 0.5 + 0.5) * frame.shadowInfo.w, 2. * a.w * 1.2247 / frame.shadowInfo.y, vec2(randomOf(ii * 31 + 7), randomOf(ii * 31 + 19)));
    const q = mix(t.xy, t.zw, max(sign(at), vec2(0.)));
    return { clip: vec4(q / frame.shadowInfo.w * 2. - 1., c.z, 1.) };
  }
  return { clip: frame.shadow0 * vec4(a.xyz + swung + frame.sun.xyz * a.w + look.right.xyz * at.x + look.up.xyz * at.y, 1.) };
}

interface Seen {
  clip: builtin<"position">;
  at: vec2;
}
@vertex
export function vsGround(vi: builtin<"vertex_index">): Seen {
  const p = vec2(select(-1., 3., vi == 1), select(-1., 3., vi == 2));
  return { clip: vec4(p, 0., 1.), at: p };
}
@fragment
export function fsGround(f: Seen): vec4 {
  const p = f.at * (0.5 * look.way.y);
  const n = normalize(vec3(-look.way.z, 1., 0.));
  const world = vec3(p.x, p.x * look.way.z, p.y);
  const spot = SunSpot.at(frame.shadow0, world, n, frame.shadowInfo.y, frame.shadowInfo.w, frame.fog.w, i32(frame.was.w));
  let s = 0.;
  if (look.way.x > 1.5) {
    s = SunSpots.at(spot, world, n, frame.near0, frame.near1, frame.near2, frame.near3, frame.nearAt, frame.fog.w).soft(shadowMap, shadowSmp);
  } else if (look.way.x > 0.5) {
    s = spot.spline(shadowMap, shadowSmp);
  } else {
    const o = 0.6 / frame.shadowInfo.w;
    s = spot.taps({ p: vec4(spot.uv - o, spot.uv + o), w: vec4(0.25) }, shadowMap, shadowSmp);
  }
  return vec4(s * nearPart(0., frame.shadowInfo.x, true), 0., 0., 1.);
}
