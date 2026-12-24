"use typeshade";

// The depth pyramid the culling kernel tests the plants against (cull.shade.ts, hidden). Level 0 has fewer texels than the
// picture has pixels: each holds the farthest depth of every sample of every pixel that lies under it in part or in full.
// A texel of a further level holds the farthest of the four below it. So a texel never says "nearer" than any sample
// under it, and a box that is behind the texels over it is behind every sample of the picture there.

declare const depthMs: texture_depth_multisampled_2d;                // the camera's depth, several samples a pixel
declare const depthOne: texture_2d<f32>;                             // the same with one sample a pixel (textureLoad of texture_depth_2d is not in the language yet: the depth aspect binds as floats)
declare const src: texture_2d<f32>;                                  // one level of the pyramid
declare const dst: texture_storage_2d<"r32float", "write">;         // the level under construction

@compute([8, 8, 1])
export function first(gid: builtin<"global_invocation_id">): void {
  const hs: vec2u = textureDimensions(dst);
  if (gid.x >= hs.x || gid.y >= hs.y) {
    return;
  }
  const ps: vec2u = textureDimensions(depthMs);
  // pixels x0 .. x1 - 1 and y0 .. y1 - 1 lie under this texel
  const x0: u32 = gid.x * ps.x / hs.x;
  const x1: u32 = ((gid.x + 1) * ps.x + hs.x - 1) / hs.x;
  const y0: u32 = gid.y * ps.y / hs.y;
  const y1: u32 = ((gid.y + 1) * ps.y + hs.y - 1) / hs.y;
  const ns: u32 = textureNumSamples(depthMs);
  let far: f32 = 0.;
  for (let y: u32 = y0; y < y1; y++) {
    for (let x: u32 = x0; x < x1; x++) {
      for (let s: u32 = 0; s < ns; s++) {
        far = max(far, textureLoad(depthMs, vec2u(x, y), s));
      }
    }
  }
  textureStore(dst, gid.xy, vec4(far, 0., 0., 1.));
}

@compute([8, 8, 1])
export function firstOne(gid: builtin<"global_invocation_id">): void {
  const hs: vec2u = textureDimensions(dst);
  if (gid.x >= hs.x || gid.y >= hs.y) {
    return;
  }
  const ps: vec2u = textureDimensions(depthOne);
  const x1: u32 = ((gid.x + 1) * ps.x + hs.x - 1) / hs.x;
  const y1: u32 = ((gid.y + 1) * ps.y + hs.y - 1) / hs.y;
  let far: f32 = 0.;
  for (let y: u32 = gid.y * ps.y / hs.y; y < y1; y++) {
    for (let x: u32 = gid.x * ps.x / hs.x; x < x1; x++) {
      far = max(far, textureLoad(depthOne, vec2u(x, y), 0).x);
    }
  }
  textureStore(dst, gid.xy, vec4(far, 0., 0., 1.));
}

// Level 0 for the next frame's first phase, of a picture that the temporal filter shifts by a part of a pixel every frame: the
// farthest depth of this frame, or of the last ones while it fades. The next picture sees through other small holes than this
// one, and what it sees there was mostly in sight in one of the last frames. A guess that is too near or too far costs time
// and no pixel: the second phase tests what waited against the frame's own depth.
declare const held: texture_2d<f32>;                                 // this level as the last frame left it (0 after a cut)
@compute([8, 8, 1])
export function keep(gid: builtin<"global_invocation_id">): void {
  const hs: vec2u = textureDimensions(dst);
  if (gid.x >= hs.x || gid.y >= hs.y) {
    return;
  }
  const ps: vec2u = textureDimensions(depthOne);
  const x1: u32 = ((gid.x + 1) * ps.x + hs.x - 1) / hs.x;
  const y1: u32 = ((gid.y + 1) * ps.y + hs.y - 1) / hs.y;
  let far: f32 = 0.;
  for (let y: u32 = gid.y * ps.y / hs.y; y < y1; y++) {
    for (let x: u32 = gid.x * ps.x / hs.x; x < x1; x++) {
      far = max(far, textureLoad(depthOne, vec2u(x, y), 0).x);
    }
  }
  textureStore(dst, gid.xy, vec4(max(far, mix(textureLoad(held, gid.xy, 0).x, far, 0.01)), 0., 0., 1.));
}

@compute([8, 8, 1])
export function next(gid: builtin<"global_invocation_id">): void {
  const hs: vec2u = textureDimensions(dst);
  if (gid.x >= hs.x || gid.y >= hs.y) {
    return;
  }
  // The sizes are powers of two: the level below is twice as large, or one texel where this level is one texel.
  const top: vec2u = textureDimensions(src) - vec2u(1, 1);
  const a: vec2u = min(gid.xy * 2, top);
  const b: vec2u = min(gid.xy * 2 + vec2u(1, 1), top);
  const far: f32 = max(max(textureLoad(src, a, 0).x, textureLoad(src, vec2u(b.x, a.y), 0).x), max(textureLoad(src, vec2u(a.x, b.y), 0).x, textureLoad(src, b, 0).x));
  textureStore(dst, gid.xy, vec4(far, 0., 0., 1.));
}
