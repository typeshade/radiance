"use typeshade";

// GPU-driven visibility: one invocation per plant. Frustum and distance test, LOD choice, then the instance index goes into
// the list of its (model, LOD) batch, or of its far picture, or in the camera's view of both for a short way. A second entry turns the batch counters into the instance counts of the indirect draws.
// When asked to (view.occ), the camera's view leaves out a plant whose box was behind everything in the picture before this
// one, and a shadow view leaves out a plant whose shadow the camera cannot see (hidden, below).
// The kernel also says what the page should fetch (needs, below): of each model the finest LOD it would draw, and how near
// its nearest plant is, over the plants of a view that is a little larger than the picture (view.need: the picture
// widened by how far the camera may turn and move before a file comes; the same as the picture for a camera at rest).
import { Thinning } from "./algorithm/thinning.shade.ts";
import { plantDistance } from "./lib-common.shade.ts";
import { Quat } from "./math/quat.shade.ts";

class Inst {
  p: vec4;   // xyz position, w scale (0: it is not drawn)
  q: Quat;   // rotation
  m: vec4;   // x model index, y random 0..1, z tint, w the scale it was placed with
}
class Model {
  sphere: vec4;   // xyz centre in model space, w radius
  lodA: vec4;     // distances at which LOD 1, 2, 3, 4 start
  lodB: vec4;     // x: LOD 5 starts, y: beyond this the plant is not drawn, z: beyond this it casts no shadow, w: thinning start (share of the draw distance)
  info: vec4;     // x first batch, y number of LODs, z: batch of the far stand-in plus one (0: the model has none), w: distance at which it takes over
  place: vec4;    // used by the placement kernel (place.shade.ts)
  cyl: vec4;      // the upright cylinder round the model, for the LOD: x radius, y lowest point, z highest point
  boxC: vec4;     // the model's box: xyz its middle, w: how far a leaf card or the wind takes a vertex out of it
  boxH: vec4;     // xyz: half the size of the box, w: the finest LOD the page has loaded (the number of LODs: none yet)
  keep: Thinning;           // start over 0: the plants of the model thin out and grow with the distance (place.shade.ts grow), and the draw distance is where the last one goes
}
class View {
  planes: array<vec4, 6>;   // frustum planes, pointing inward
  eye: vec4;                // xyz: the camera the LOD is measured from, w LOD scale
  opts: vec4;               // x: 0 for the picture; a shadow view: the factor on the shadow distance (1, and more for a far map that has grown: src/frame/uniforms.ts farMap), y: number of instances, z: LODs coarser than the main view,
                            // w: the least distance the LOD is chosen for (a shadow map shows no more than its texels do)
  prev: mat4;               // world -> clip of the camera's picture the depth pyramid is from
  cam: mat4;                // world -> clip of the camera's picture of this frame (a shadow view: the picture its casters are chosen for, src/frame/cascades.ts: is the shadow in it at all)
  occ: vec4;                // x: 1: leave out what the camera cannot see, y: levels of the pyramid (a shadow view: 0 when there is none to use),
                            // z: 1: a box that reaches over the edge of that picture is tested on the part inside it (0: it is drawn),
                            // w: metres added to the box (a shadow view: the reach of the shadow filter)
  sweep: vec4;              // xyz: the way the sunlight goes, w: the height of the lowest ground (a shadow view)
  need: array<vec4, 6>;     // the planes of the view the page fetches for: the picture's, widened by the lead (pointing inward)
  lead: vec4;               // x: how much nearer the camera may come before a file is here (metres times the LOD scale)
}

declare const view: uniform<View>;
declare const insts: storage<array<Inst>>;
declare const models: storage<array<Model>>;
declare const batchBase: storage<array<u32>>;                      // first slot of each batch in `visible`
declare const counts: storage<array<atomic<u32>>, "read_write">;   // per batch; one more at the end: the plants left out because the camera cannot see them (hidden)
declare const visible: storage<array<u32>, "read_write">;
declare const partBatch: storage<array<u32>>;                      // batch of each draw
declare const args: storage<array<u32>, "read_write">;             // 5 words per draw: indexCount, instanceCount, firstIndex, baseVertex, firstInstance
declare const hzb: texture_2d<f32>;                                // the farthest depth of the last picture, over ever larger squares (hzb.shade.ts)
// Six words per model, all zero at the start of a frame; each is raised to the largest value a plant gives. Of the plants
// in the view the page fetches for: 0: 8 less the finest LOD one is to be drawn with, 1: the bits of the least distance
// (times the LOD scale, less the lead) to one, inverted, 2: the same distance over the plant's scale, inverted. Of the
// plants drawn in this picture: 3: 8 less the finest LOD the rules give, whether it is here or not, 4: as 2, without the
// lead; 5: as 2, to the plant's axis in place of its cylinder. (The bits of a positive float grow with it: the largest inverted bits are those of the least distance.)
declare const needs: storage<array<atomic<u32>>, "read_write">;

// raise a word of needs to v, reading it first: most plants of a model change nothing
function raise(at: u32, v: u32): void {
  if (atomicLoad(needs[at]) < v) {
    atomicMax(needs[at], v);
  }
}

// True when the camera cannot see anything of a volume: the box with middle c and half axes ext, turned by q, and with
// count = 16 the same box moved by shift as well and all between the two (a shadow view: the box of a plant and the way
// its shadow goes down to the lowest ground; the camera sees the shadow only on what is in that volume).
// The volume is out of sight when it is off the camera's picture of this frame (asked of a shadow only: the frustum
// test of the kernel has done it for the camera's own view), or when it lay behind every sample of the last picture under
// it. Then nothing in it could be seen in that picture. One frame on the same holds but for what that frame changed: a rim
// that the camera's step uncovers, and what the wind moved aside. So the depth test is exact only for a picture that
// stands still; the test against this frame's picture has no such lag. The box holds the plant's mesh and the reach of
// its leaf cards and of the wind. Its far picture is a quad through the middle of the box, taken from the nearest of eight
// directions: its rim can pass the box by a little, and that reach is what covers it. A volume at the lens of the last
// picture is not judged by the depth, nor one over the picture's edge unless view.occ.z asks for the part inside.
function hidden(c: vec3, q: Quat, ext: vec3, shift: vec3, count: i32): bool {
  const ax: vec3 = q.rotate(vec3(ext.x, 0., 0.));
  const ay: vec3 = q.rotate(vec3(0., ext.y, 0.));
  const az: vec3 = q.rotate(vec3(0., 0., ext.z));
  let lo: vec2 = vec2(4., 4.);
  let hi: vec2 = vec2(-4., -4.);
  let near: f32 = 2.;
  let front: bool = true;
  let offL: bool = count > 8;
  let offR: bool = offL;
  let offB: bool = offL;
  let offT: bool = offL;
  let offN: bool = offL;
  let offF: bool = offL;
  for (let k: i32 = 0; k < count; k++) {
    const sx: f32 = select(-1., 1., k % 2 == 1);
    const sy: f32 = select(-1., 1., (k / 2) % 2 == 1);
    const sz: f32 = select(-1., 1., (k / 4) % 2 == 1);
    const w: vec3 = c + ax * sx + ay * sy + az * sz + shift * select(0., 1., k >= 8);
    const g: vec4 = view.cam * vec4(w, 1.);
    offL = offL && g.x < -g.w;
    offR = offR && g.x > g.w;
    offB = offB && g.y < -g.w;
    offT = offT && g.y > g.w;
    offN = offN && g.z < 0.;
    offF = offF && g.z > g.w;
    const p: vec4 = view.prev * vec4(w, 1.);
    if (p.w < 0.2) {
      front = false;
    } else {
      const n: vec3 = p.xyz / p.w;
      lo = min(lo, n.xy);
      hi = max(hi, n.xy);
      near = min(near, n.z);
    }
  }
  if (offL || offR || offB || offT || offN || offF) {
    return true;
  }
  if (!front || view.occ.y < 0.5) {
    return false;
  }
  if (hi.x < -1. || lo.x > 1. || hi.y < -1. || lo.y > 1.) {
    return false;
  }
  if (view.occ.z < 0.5 && (lo.x < -1. || hi.x > 1. || lo.y < -1. || hi.y > 1.)) {
    return false;
  }
  // the rectangle in texels of level 0; the picture's y points down
  const size: vec2u = textureDimensions(hzb, 0);
  const top: vec2 = vec2(size) - vec2(1., 1.);
  const a: vec2u = vec2u(clamp(floor(vec2(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * vec2(size)), vec2(0., 0.), top));
  const b: vec2u = vec2u(clamp(floor(vec2(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * vec2(size)), vec2(0., 0.), top));
  // The level at which the rectangle is three texels across at most: with n < 2^bits texels between its ends, the ends
  // are two texels apart or less at level bits - 1.
  let n: u32 = max(b.x - a.x, b.y - a.y);
  let bits: u32 = 0;
  for (let j: i32 = 0; j < 16 && n > 0; j++) {
    n = n / 2;
    bits = bits + 1;
  }
  const lv: u32 = min(max(bits, 1) - 1, u32(view.occ.y) - 1);
  const a2: vec2u = vec2u(a.x >> lv, a.y >> lv);
  const b2: vec2u = vec2u(b.x >> lv, b.y >> lv);
  let far: f32 = 0.;
  for (let y: u32 = a2.y; y <= b2.y; y++) {
    for (let x: u32 = a2.x; x <= b2.x; x++) {
      far = max(far, textureLoad(hzb, vec2u(x, y), lv).x);
    }
  }
  // The box's depth is worked out here and the stored depth by the rasterizer, both from sums over world coordinates of
  // hundreds of metres: the two can be a few millionths apart (the most near the camera, where that is millimetres of way).
  // Without the margin a far rock of which a sliver at its nearest corner shows could hide itself.
  return near > far + 0.000004;
}

@compute([64, 1, 1])
export function cull(gid: builtin<"global_invocation_id">): void {
  const i = gid.x;
  if (i >= u32(view.opts.y)) {
    return;
  }
  const it = insts[i];
  // a plant the placement kernel has not stood on the ground yet (its part of the scene is not loaded) has no size, nor has one that is thinned out
  if (it.p.w <= 0.) {
    return;
  }
  const mi = u32(it.m.x);
  const md = models[mi];
  // nothing of the model is loaded yet
  if (md.boxH.w >= md.info.y) {
    return;
  }
  const q = Quat.of(it.q.xyzw);   // (one read of the buffer for all that turns with the plant)
  // the distance first: most small plants are past it in the views of the shadow maps
  const d = plantDistance(it.p, q, md.cyl, view.eye.xyz) * view.eye.w;
  const dn = max(d - view.lead.x, 0.);   // as near as the camera may come before a file is here
  const shadowView = view.opts.x > 0.5;
  const far = select(md.lodB.y, min(md.lodB.y, md.lodB.z * view.opts.x), shadowView);
  if (dn > far) {
    return;
  }
  const c = it.p.xyz + q.rotate(md.sphere.xyz * it.p.w);
  const r = md.sphere.w * it.p.w;
  // The sphere first, then the box. A tall tree fills little of its sphere: under the trees the spheres of the trees
  // beside and behind the viewer reach into the picture, and each of them would be drawn in full.
  const bc = it.p.xyz + q.rotate(md.boxC.xyz * it.p.w);
  const qi = q.inverse();
  for (let k = 0; k < 6; k++) {
    const pl = view.need[k];
    if (dot(pl.xyz, c) + pl.w < -r) {
      return;
    }
    if (dot(pl.xyz, bc) + pl.w < -(dot(abs(qi.rotate(pl.xyz)), md.boxH.xyz) + md.boxC.w) * it.p.w) {
      return;
    }
  }
  let draw: bool = true;
  for (let k = 0; k < 6; k++) {
    const pl = view.planes[k];
    if (dot(pl.xyz, c) + pl.w < -r) {
      draw = false;
    }
    if (dot(pl.xyz, bc) + pl.w < -(dot(abs(qi.rotate(pl.xyz)), md.boxH.xyz) + md.boxC.w) * it.p.w) {
      draw = false;
    }
  }
  // thin the small plants out gradually before the draw distance, so they do not end in a line
  // (in the picture the plants of a model with `keep` have done so already: their size says it)
  const t0 = far * select(md.lodB.w, 1., !shadowView && md.keep.start > 0.);
  if (dn > t0 && it.m.y > 1. - (dn - t0) / max(far - t0, 1e-3)) {
    return;
  }
  if (d > far || (d > t0 && it.m.y > 1. - (d - t0) / max(far - t0, 1e-3))) {
    draw = false;
  }
  // A shadow view: a plant whose shadow the camera cannot see is not wanted either (the camera's view is the frame's,
  // so a plant whose shadow a turn brings in is wanted a frame late; its shadow is drawn from the far LODs meanwhile).
  if (view.occ.x > 0.5 && (draw || shadowView)) {
    const ext: vec3 = (md.boxH.xyz + vec3(md.boxC.w, md.boxC.w, md.boxC.w)) * it.p.w + vec3(view.occ.w, view.occ.w, view.occ.w);
    // a shadow goes from the plant down the sunlight; below the lowest ground nothing is left to take it
    const topY: f32 = bc.y + dot(abs(qi.rotate(vec3(0., 1., 0.))), ext);
    const reach: f32 = select(0., max(topY - view.sweep.w, 0.) / max(-view.sweep.y, 0.05), shadowView);
    // A tree drawn as a mesh casts its shadow from inside its box. A tree that a shadow map holds as its far picture (the
    // same test as below) does not: the picture is a quad through the middle of the box, square to the sunlight, and its
    // depth stands out toward the sun by up to 0.7 of the quad's half width (mesh.shade.ts: vsImp, fsImpShadow; the half
    // width is 1.04 times the half diagonal of the box's floor). Along a ray of the sun the quad is up the light from the
    // box by no more than the box reaches down the light from its middle. The volume starts that far up, and the 0.7 more
    // (0.73 of the half diagonal). The picture is from the nearest of eight directions round the tree, not from the sun's:
    // a texel of it can lie a little beside the box as the sun sees it. The margins of ext (the reach of the cards and of
    // the wind, and the texels of the shadow map) hold that.
    const asPicture: bool = shadowView && md.info.z > 0.5 && d > md.info.w;
    const pull: f32 = select(0., 0.73 * length(md.boxH.xz) * it.p.w + dot(abs(qi.rotate(view.sweep.xyz)), ext), asPicture);
    if (hidden(bc - view.sweep.xyz * pull, q, ext, view.sweep.xyz * (reach + pull), select(8, 16, shadowView))) {
      if (draw) {
        atomicAdd(counts[counts.length - 1], 1);
      }
      return;
    }
  }
  // what the page should fetch for this plant: the LOD the rules below give at the distance less the lead, when the
  // plant is drawn as a mesh there (not as its far picture alone)
  if (md.info.z < 0.5 || dn <= md.info.w) {
    const dln = max(dn, view.opts.w);
    let ln: u32 = 0;
    if (dln > md.lodA.x) { ln = 1; }
    if (dln > md.lodA.y) { ln = 2; }
    if (dln > md.lodA.z) { ln = 3; }
    if (dln > md.lodA.w) { ln = 4; }
    if (dln > md.lodB.x) { ln = 5; }
    ln = min(ln + u32(view.opts.z), u32(md.info.y) - 1);
    raise(mi * 6, 8 - ln);
    raise(mi * 6 + 1, ~bitcast<u32>(dn));
    raise(mi * 6 + 2, ~bitcast<u32>(dn / it.p.w));
    // the same to the plant's axis: the trunk's images are asked for by it (units/need.ts)
    raise(mi * 6 + 5, ~bitcast<u32>(max(plantDistance(it.p, q, vec4(0., md.cyl.yzw), view.eye.xyz) * view.eye.w - view.lead.x, 0.) / it.p.w));
  }
  if (!draw) {
    return;
  }
  const dl = max(d, view.opts.w);
  let lod: u32 = 0;
  if (dl > md.lodA.x) { lod = 1; }
  if (dl > md.lodA.y) { lod = 2; }
  if (dl > md.lodA.z) { lod = 3; }
  if (dl > md.lodA.w) { lod = 4; }
  if (dl > md.lodB.x) { lod = 5; }
  lod = lod + u32(view.opts.z);
  if (md.info.z < 0.5 || d <= md.info.w) {
    raise(mi * 6 + 3, 8 - min(lod, u32(md.info.y) - 1));
    raise(mi * 6 + 4, ~bitcast<u32>(d / it.p.w));
  }
  // The page loads the far LODs of a model first and a nearer one when a plant comes near enough to want it; until it
  // is there the plant is drawn with the finest that is.
  lod = min(max(lod, u32(md.boxH.w)), u32(md.info.y) - 1);
  // A far tree is one picture on a quad (mesh.shade.ts, vsImp). Over the last part of the way there the tree is in both
  // lists: the picture comes in, then the leaves go (mesh.shade.ts: vsImp, vsCard), so nothing changes in one step.
  // A shadow map has one or the other: the picture's depth stands out toward the sun, and it would shade the tree's own mesh.
  if (md.info.z > 0.5 && d > md.info.w * select(0.85, 1., shadowView)) {
    const bi = u32(md.info.z) - 1;
    const si = atomicAdd(counts[bi], 1);
    visible[batchBase[bi] + si] = i;
    if (d > md.info.w) {
      return;
    }
  }
  const b = u32(md.info.x) + lod;
  const slot = atomicAdd(counts[b], 1);
  visible[batchBase[b] + slot] = i;
}

@compute([64, 1, 1])
export function finish(gid: builtin<"global_invocation_id">): void {
  const p = gid.x;
  if (p >= args.length / 5) {   // the list of draws has no padding; a buffer of batch indices may have
    return;
  }
  args[p * 5 + 1] = atomicLoad(counts[partBatch[p]]);
}
