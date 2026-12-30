"use typeshade";

// Which cells of the indirect light look along other ways (docs/gi.md, Other ways at rest): those that the picture reads, and no others. So the work
// follows the picture, whatever the scene holds. src/units/gi-see.ts runs these kernels when the plan asks for a look (giplan.shade.ts finish):
// - see: SAMPLES places of the last picture, from its depth, each onto the cells that a draw reads there.
// - rank: how much one more set helps the picture, for each cell near those (lib-gifine.shade.ts rankOf).
// - level: the ranks that fit onto the list. pick: the cells of these ranks.
import { GiPlace, insideFar, insideOf, nearDepth } from "./lib-gi.shade.ts";
import { COUNT_AT, LISTED, NEAR_AT, RANKS, RANK_AT, ROOM_AT, SHARE_AT, WANTED, cellAt, rankOf, rankOfCell, setsOfCell, shareOf } from "./lib-gifine.shade.ts";
import { cubePlace } from "./math/bits.shade.ts";
import { randomOf } from "./math/random.shade.ts";
import { pointAt } from "./math/view.shade.ts";

class Look {
  proj: mat4;   // world -> clip of the picture that nearTex was made from
  near: vec4;   // x, y: its texels there, z, w: which part of a sample's room this look takes (0..1)
}
declare const eye: uniform<Look>;
declare const giAt: uniform<GiPlace>;
declare const nearTex: texture_2d<f32>;                            // contact.shade.ts
declare const cells: storage<array<u32>>;                          // gi.shade.ts
declare const readsW: storage<array<atomic<u32>>, "read_write">;   // per cell: the samples that read it, in UNITS
declare const reads: storage<array<u32>>;
declare const readsR: storage<array<u32>, "read_write">;
declare const doneW: storage<array<u32>, "read_write">;            // per cell: its sets and its rank (lib-gifine.shade.ts)
declare const asked: storage<array<atomic<u32>>, "read_write">;    // (lib-gifine.shade.ts LISTED and on)
declare const seenW: storage<array<u32>, "read_write">;            // the list

const SAMPLES: vec2 = vec2(160., 90.);
const UNITS: f32 = 64.;    // of a sample
const ROOM: u32 = 73728;   // of the list

// the place that a texel of the picture shows
function shown(q: vec2): vec3 {
  const t = clamp(floor(q), vec2(0.), eye.near.xy - 1.);
  return pointAt(eye.proj, ((t + 0.5) / eye.near.xy * 2. - 1.) * vec2(1., -1.), nearDepth(textureLoad(nearTex, vec2i(t), 0).x));
}
// the way along the surface from p, by the nearer of the two neighbours on a line: the other one may lie on another surface
function side(p: vec3, q: vec2, d: vec2): vec3 {
  const a = shown(q + d) - p;
  const b = p - shown(q - d);
  // (at the border one of the two is p itself)
  return select(b, a, dot(b, b) == 0. || (dot(a, a) > 0. && dot(a, a) < dot(b, b)));
}
// the 8 cells round p0 (metres) of volume lv, for the share `part` of a sample. How much weight fell on open ones
function reach(lv: u32, p0: vec3, cell: f32, part: f32): f32 {
  const g = p0 / cell - 0.5;
  const i = floor(g);
  const f = g - i;
  let open = 0.;
  for (let k: u32 = 0; k < 8; k++) {
    const o = vec3(cubePlace(k, 1));
    const s = mix(1. - f, f, o);
    const w = s.x * s.y * s.z;
    const at = cellAt(lv, vec3i(i + o));
    if ((cells[at] >> 31) != 0) {
      open = open + w;
    }
    const n = u32(w * part * UNITS + 0.5);
    if (n > 0) {
      atomicAdd(readsW[at], n);
    }
    // the blocks of the cells next to these
    const b = cellAt(lv, vec3i(i + o * 3. - 1.)) >> 9;
    const bit = u32(1) << (b & 31);
    if ((atomicLoad(asked[NEAR_AT + (b >> 5)]) & bit) == 0) {
      atomicOr(asked[NEAR_AT + (b >> 5)], bit);
    }
  }
  return open;
}
@compute([8, 8, 1])
export function see(gid: builtin<"global_invocation_id">): void {
  const g = vec2(f32(gid.x), f32(gid.y));
  if (eye.near.x < 1. || g.x >= SAMPLES.x || g.y >= SAMPLES.y) {
    return;
  }
  const q = (g + eye.near.zw) / SAMPLES * eye.near.xy;
  const p = shown(q);
  // (toward the eye, as `giRead` gets the normal of a surface)
  const n = normalize(cross(side(p, q, vec2(0., 1.)), side(p, q, vec2(1., 0.))));
  const gi: vec4 = giAt.gi;
  const p0 = p + n * (gi.w * gi.y);
  const in0 = insideOf(p0, giAt.mid0.xyz, gi.y);
  let have = 0.;
  if (in0 > 0.) {
    have = min(reach(0, p0, gi.y, in0) * in0 * 4., 1.);
  }
  const p1 = p + n * (gi.w * gi.z);
  const rest = insideFar(p1, giAt.mid1.xyz, gi.z) * (1. - have);
  if (rest > 0.) {
    reach(1, p1, gi.z, rest);
  }
}

function isNear(block: u32): bool {
  return (atomicLoad(asked[NEAR_AT + (block >> 5)]) & (u32(1) << (block & 31))) != 0;
}
function cellOf(block: u32, li: u32): vec3<i32> {
  return vec3i(vec3u(block & 7, (block >> 3) & 3, (block >> 5) & 7) * 8 + cubePlace(li, 3));
}
// a block has 8 groups
@compute([64, 1, 1])
export function rank(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  const block = wid.x >> 3;
  if (!isNear(block)) {
    return;
  }
  const lv = block >> 8;
  const li = (wid.x & 7) * 64 + lid;
  const at = block * 512 + li;
  const sets = setsOfCell(doneW[at]);
  let r: u32 = 0;
  if ((cells[at] >> 31) != 0) {
    const c = cellOf(block, li);
    let sum = 0.;
    for (let i: u32 = 0; i < 27; i++) {
      const o = vec3<i32>(i32(i % 3), i32((i / 3) % 3), i32(i / 9)) - 1;
      sum = sum + f32(reads[cellAt(lv, c + o)]) * shareOf(vec3f(o));
    }
    r = rankOf(sum / UNITS, sets, lv);
  }
  if (r != 0) {
    atomicAdd(asked[COUNT_AT + r], 1);
  }
  doneW[at] = sets | (r << 8);
}
@compute([1, 1, 1])
export function level(): void {
  let room = min(atomicLoad(asked[ROOM_AT]), ROOM);
  let r: u32 = RANKS - 1;
  let share: u32 = 0;
  let wanted: u32 = 0;
  for (let k: u32 = 1; k < RANKS; k++) {
    wanted = wanted + atomicLoad(asked[COUNT_AT + k]);
  }
  for (; r > 0; r--) {
    const n = atomicLoad(asked[COUNT_AT + r]);
    if (n > room) {
      share = u32(f32(room) / f32(n) * 65536.);
      break;
    }
    room = room - n;
  }
  atomicStore(asked[WANTED], wanted);
  atomicStore(asked[RANK_AT], r);
  atomicStore(asked[SHARE_AT], share);
}
@compute([64, 1, 1])
export function pick(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {
  if (!isNear(wid.x >> 3)) {
    return;
  }
  const at = wid.x * 64 + lid;
  readsR[at] = 0;
  const r = rankOfCell(doneW[at]);
  const lowest = atomicLoad(asked[RANK_AT]);
  // (of the lowest rank a part, spread over the picture)
  if (r == 0 || r < lowest || (r == lowest && randomOf(at) * 65536. >= f32(atomicLoad(asked[SHARE_AT])))) {
    return;
  }
  const to = atomicAdd(asked[LISTED], 1);
  if (to < ROOM) {
    seenW[to] = at;
  }
}
