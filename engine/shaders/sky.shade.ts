"use typeshade";

// The sky behind everything: one triangle at the far plane.
import { Frame, skyColor, lightOut, dithered } from "./lib-common.shade.ts";

declare const frame: uniform<Frame>;

interface VOut {
  clip: builtin<"position">;
  ndc: vec2;
}

@vertex
export function vs(vi: builtin<"vertex_index">): VOut {
  const xs: array<f32, 3> = [-1, 3, -1];
  const ys: array<f32, 3> = [-1, -1, 3];
  const i = i32(vi);
  return { clip: vec4(xs[i], ys[i], 1, 1), ndc: vec2(xs[i], ys[i]) };
}

function skyAt(f: VOut): vec4 {
  const dir = normalize(frame.camFwd.xyz + frame.camRight.xyz * (f.ndc.x - frame.jit.x) + frame.camUp.xyz * (f.ndc.y - frame.jit.y));
  let c = skyColor(dir, frame.sun.xyz);
  // haze toward the horizon, the colour the fog fades to
  const hz = (1. - clamp(dir.y * 4., 0., 1.)) ** 2.;
  const s = max(dot(dir, frame.sun.xyz), 0.);
  c = mix(c, mix(vec3(0.55, 0.66, 0.74), vec3(1., 0.88, 0.66), s ** 6. * 0.7), hz * 0.85);
  return vec4(lightOut(dithered(c, f.clip.xy, frame.jit.z), frame.opts.y), 1.);
}

@fragment
export function fs(f: VOut): vec4 {
  return skyAt(f);
}
// for a picture that the temporal filter gathers (mesh.shade.ts Lit): the sky stands still
interface Lit {
  color: vec4;
  moved: vec2;
}
@fragment
export function fsMoved(f: VOut): Lit {
  return { color: skyAt(f), moved: vec2(0.) };
}
