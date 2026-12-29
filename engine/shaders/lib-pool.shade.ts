"use typeshade";

// The parts of still water that need no binding (design record 0115): a ripple, and a walk over the depth of the picture. src/features/pool/shader.test.ts
// runs both on the CPU.

/** the depth along the view of a depth buffer's value (near 0.15 m, far 3000 m) */
export function awayOf(d: f32): f32 {
  return 0.15 * 3000. / max(3000. - d * (3000. - 0.15), 0.0001);
}

/** One plane wave at the place p of the surface (m). wave: x, y: radians a metre along x and z, z: the height of its crest (m), w: its phase now.
 *  dx, dy: how the place moves from a pixel to the next. A wave that a pixel cannot show goes, and its slope stays as roughness.
 *  x: the height, y, z: the slope along x and z, w: the variance of the slope that went, along one axis */
export function ripple(p: vec2, wave: vec4, dx: vec2, dy: vec2): vec4 {
  const turn = dot(wave.xy, p) - wave.w;
  const across = vec2(dot(wave.xy, dx), dot(wave.xy, dy));
  const shown = exp(-0.25 * dot(across, across));
  const steep = wave.z * shown * cos(turn);
  return vec4(wave.z * shown * sin(turn), wave.xy * steep, 0.25 * wave.z * wave.z * dot(wave.xy, wave.xy) * (1. - shown * shown));
}

/** How far a point of the picture (x, y: -1..1, z: its depth value) lies behind what the picture shows there (m). Less than 0: before it */
function behind(at: vec3, shown: f32): f32 {
  return awayOf(at.z) - awayOf(shown);
}

/** A ray through the picture, which is a straight line there with its depth value. It begins at `from` and ends at `from + way`. It meets a surface where it
 *  passes from before it to behind it. Behind an edge it goes on, when it lies more than `thick` metres behind what stands there. Where it comes out of
 *  the back of such a thing and lies behind the next surface too, it has met that one out of sight, and the place where it comes out stands for it.
 *  read: the depth value that the picture shows at a place. start: 0..1, where in a step it looks. xyz: the place, w: 1 when it met one */
export function walk(from: vec3, way: vec3, steps: i32, start: f32, thick: f32, read: (at: vec2) => f32): vec4 {
  let last = 0.;
  let hidden = false;   // the ray lies behind what the picture shows
  let cover = 0.;       // how far off that is (m)
  for (let i = 0; i < steps; i++) {
    const x = (f32(i) + 0.05 + 0.95 * start) / f32(steps);
    const here = x * (0.3 + 0.7 * x);   // (short steps first: what stands at the shore is mirrored at once)
    const p = from + way * here;
    const shown = read(p.xy);
    const gap = behind(p, shown);
    if (gap > 0. && !hidden) {
      let a = last;
      let b = here;
      for (let k = 0; k < 4; k++) {
        const m = 0.5 * (a + b);
        const q = from + way * m;
        if (behind(q, read(q.xy)) > 0.) {
          b = m;
        } else {
          a = m;
        }
      }
      // (depth values are linear over a flat surface, so the last bit is a line through both ends)
      const pa = from + way * a;
      const pb = from + way * b;
      const da = read(pa.xy);
      const db = read(pb.xy);
      const met = select(b, mix(a, b, clamp((da - pa.z) / max((pb.z - db) - (pa.z - da), 1e-9), 0., 1.)), pa.z < da);
      if (behind(pb, db) < thick + abs(awayOf(pb.z) - awayOf(pa.z))) {
        return vec4(from + way * met, 1.);
      }
      hidden = true;
      cover = awayOf(shown);
    } else if (gap > 0.) {
      const away = awayOf(shown);
      if (gap < thick || away > cover + thick) {
        return vec4(p, 1.);
      }
      cover = away;
    } else {
      hidden = false;
    }
    last = here;
  }
  return vec4(from + way, 0.);
}

/** the part of a line from `from` along `way` that stays in the picture (x, y: -1..1), 0..1 */
export function inPicture(from: vec2, way: vec2): f32 {
  const far = (select(vec2(-1.), vec2(1.), way > vec2(0.)) - from) / select(way, vec2(1e-6), abs(way) < vec2(1e-6));
  return clamp(min(select(far.x, 1., abs(way.x) < 1e-6), select(far.y, 1., abs(way.y) < 1e-6)), 0., 1.);
}
