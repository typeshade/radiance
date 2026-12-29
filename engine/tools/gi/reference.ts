// The reference of the plan of the indirect light (shaders/giplan.shade.ts): what each block must hold, found from the scene alone and with 64 bits a
// number. It keeps nothing from frame to frame, so it cannot say in what order the blocks are filled. rules.ts holds that.
import { groundAt } from '../../src/store/plants.ts';
import type { Held } from './did.ts';
import { HEIGHTS, recordOf, sceneOf, type Run, type World } from './world.ts';

export type V3 = [number, number, number];
export type V4 = [number, number, number, number];
export const VOXEL = [0.25, 1] as const, SIDE = 16, SPAN = [8, 4, 8] as const, axes = [0, 1, 2] as const;

/** the place of the block (x, y, z) in its volume's storage */
export const placeOf = (x: number, y: number, z: number): number => (x & 7) + (y & 3) * 8 + (z & 7) * 32;
/** the block at that place of the volume whose lowest block is `org` */
export const blockAt = (org: readonly number[], at: number): V3 => [at & 7, (at >> 3) & 3, at >> 5].map((p, a) => org[a]! + ((p - org[a]!) & (SPAN[a]! - 1))) as V3;
/** the matrix (row by row) of a turn */
export const turn = (x: number, y: number, z: number, w: number): Float64Array => new Float64Array([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]);
/** something that stands in the world: its place, size and turn (a matrix) */
export interface Stood { readonly p: V3; readonly s: number; readonly m: Float64Array }
/** where a point of its own frame lies */
export const pointOf = (o: Stood, v: ArrayLike<number>, at = 0): V3 => axes.map((r) => o.p[r] + o.s * (o.m[3 * r]! * v[at]! + o.m[3 * r + 1]! * v[at + 1]! + o.m[3 * r + 2]! * v[at + 2]!)) as V3;
/** where a part instance (its place, size and turn in the plant's frame, 8 numbers) of the plant at p with the size s and the turn q stands */
export function stood(p: V3, s: number, q: Readonly<V4>, at: ArrayLike<number>): Stood {
  const [x, y, z, w] = q, X = at[4]!, Y = at[5]!, Z = at[6]!, W = at[7]!;
  return { p: pointOf({ p, s, m: turn(...q) }, at), s: s * at[3]!, m: turn(w * X + W * x + y * Z - z * Y, w * Y + W * y + z * X - x * Z, w * Z + W * z + x * Y - y * X, w * W - x * X - y * Y - z * Z) };
}
interface Plant { readonly mi: number; readonly q: V4; readonly on: Stood }
const plants = new WeakMap<Run, Plant[]>();
/** plant i of a run by its record: the scene model, and where it stands. (A run never changes, so its plants are found once) */
function plantOf(w: World, run: Run, i: number, rec?: Float32Array): Plant {
  if (!rec) { let l = plants.get(run); if (!l) plants.set(run, l = Array.from({ length: run.count }, (_, k) => standing(w, run, k))); return l[i]!; }
  return standing(w, run, i, rec);
}
function standing(w: World, run: Run, i: number, rec?: Float32Array): Plant {
  const slot = run.first + i, r = rec?.subarray(slot * 12, slot * 12 + 8) ?? recordOf(w, run, i), q = [r[4]!, r[5]!, r[6]!, r[7]!] as V4;
  return { mi: run.words[2 * i + 1]! & 1023, q, on: { p: [r[0]!, r[1]!, r[2]!], s: r[3]!, m: turn(...q) } };
}
const partAt = (w: World, i: number): Float32Array => w.spec.inst.subarray(16 * i, 16 * i + 8);
/** the middle and the half sides of the box round box c of a page, in the world */
function boxOf(o: Stood, box: Float32Array, c: number): { mid: V3; half: V3 } {
  const half = axes.map((r) => o.s * (Math.abs(o.m[3 * r]!) * box[c * 8 + 4]! + Math.abs(o.m[3 * r + 1]!) * box[c * 8 + 5]! + Math.abs(o.m[3 * r + 2]!) * box[c * 8 + 6]!)) as V3;
  return { mid: pointOf(o, box, c * 8), half };
}
const isOff = (lo: V3, size: number, c: V3): number => Math.hypot(...axes.map((a) => Math.max(lo[a] - c[a], c[a] - lo[a] - size, 0)));

/** the ball round a library part, by what stands for it in the coarse volume (giplan.shade.ts enclose) */
function roundOf(w: World, asset: number, part: number): V4 {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]; for (const [g, c] of cutOf(w, asset, [part], VOXEL[1] / 2).its) for (const a of axes) { const b = w.spec.pages[g]!.box, m = b[c * 8 + a]!, h = b[c * 8 + 4 + a]!; lo[a] = Math.min(lo[a]!, m - h); hi[a] = Math.max(hi[a]!, m + h); }
  return [...axes.map((a) => (lo[a]! + hi[a]!) / 2), Math.hypot(...axes.map((a) => hi[a]! - lo[a]!)) / 2 * 1.05 + 0.1] as V4;
}
interface Cut { readonly its: readonly (readonly [page: number, cluster: number, part: number])[]; /** nothing of it is farther from the middle */ readonly reach: number }
const cuts = new WeakMap<World, { moves: number; by: Map<string, Cut> }>();
/** the clusters that stand for some parts of a model at the error t, from the usable pages. (It is the same until a page comes or goes) */
function cutOf(w: World, asset: number, parts: readonly number[], t: number): Cut {
  let c = cuts.get(w); if (c?.moves !== w.clusters.moves) cuts.set(w, c = { moves: w.clusters.moves, by: new Map() }); const key = `${asset} ${parts} ${t}`, was = c!.by.get(key); if (was) return was;
  const l = findCut(w, asset, new Set(parts), t); c!.by.set(key, l); return l;
}
function findCut(w: World, asset: number, parts: ReadonlySet<number>, t: number): Cut {
  const { base, pages, mesh } = w.spec, on = w.clusters.usable, out: [number, number, number][] = [];
  for (let g = base[asset]!; g < (base[asset + 1] ?? pages.length); g++) if (on[g]) {
    const U = pages[g]!.rec, F = new Float32Array(U.buffer, U.byteOffset, U.length);
    for (let c = 0, r = 0; r < U.length; c++, r += 16) {
      const w13 = U[r + 13]!, flags = w13 >>> 24, part = (w13 >>> 16) & 255, last = (flags & 16) !== 0; if (!parts.has(part)) continue;
      if (F[r + 9]! <= t && !(mesh && flags & 2)) continue;                                                    // (its parent is good enough)
      if ((F[r + 4]! > t || (mesh && flags & 1)) && !last && on[base[asset]! + U[r + 10]!]) continue;          // (its children take its place)
      out.push([g, c, part]);
    }
  }
  return { its: out, reach: Math.max(0, ...out.map(([g, c]) => { const b = pages[g]!.box; return Math.hypot(...axes.map((a) => Math.abs(b[c * 8 + a]!) + b[c * 8 + 4 + a]!)); })) };
}
/** whether the ground runs through a block */
function landIn(w: World, c: V3, size: number): boolean {
  const S = sceneOf(w), h: number[] = [], step = size / 8;
  for (let k = 0; k < 81; k++) { const x = c[0] * size + Math.floor(k / 9) * step, z = c[2] * size + (k % 9) * step; if (Math.max(Math.abs(x), Math.abs(z)) <= S.size / 2) h.push(groundAt(HEIGHTS, S, x, z)); }
  return Math.max(...h) + step >= c[1] * size && Math.min(...h) - step <= (c[1] + 1) * size;
}
/** what each block of the volumes holds that lie at `org`. only: these blocks */
export function contents(w: World, org: readonly (readonly number[])[], only?: ReadonlySet<number>): Held {
  const out: Held = new Map();
  for (let i = 0; i < 512; i++) if (!only || only.has(i)) { const v = i >> 8, c = blockAt(org[v]!, i & 255); if (landIn(w, c, VOXEL[v]! * SIDE)) out.set(i, { at: c.map((x) => x * SIDE).join(), jobs: [] }); }
  for (const v of [0, 1]) {
    const size = VOXEL[v]! * SIDE, o = org[v]!, its = only ? [...only].filter((i) => i >> 8 === v).map((i) => blockAt(o, i & 255)) : [o, axes.map((a) => o[a]! + SPAN[a]! - 1)]; if (!its.length) continue;
    const low = axes.map((a) => Math.min(...its.map((c) => c[a]!)) * size), high = axes.map((a) => (Math.max(...its.map((c) => c[a]!)) + 1) * size);
    const put = (j: number, part: number, on: Stood, slot: number, tag: number, ball?: { c: V3; r: number }): void => {
      const M = w.spec.models[j]!, cut = cutOf(w, M.asset, part < 0 ? M.parts : [part], VOXEL[v]! / 2), far = cut.reach * on.s + 1e-6; if (axes.some((a) => on.p[a] + far < low[a]! || on.p[a] - far > high[a]!)) return;
      for (const [g, c, p] of cut.its) {
        const { mid, half } = boxOf(on, w.spec.pages[g]!.box, c), lo = axes.map((a) => Math.max(Math.ceil((mid[a] - half[a]) / size) - 1, o[a]!)), hi = axes.map((a) => Math.min(Math.floor((mid[a] + half[a]) / size), o[a]! + SPAN[a]! - 1));
        for (let z = lo[2]!; z <= hi[2]!; z++) for (let y = lo[1]!; y <= hi[1]!; y++) for (let x = lo[0]!; x <= hi[0]!; x++) {
          const k = v * 256 + placeOf(x, y, z); if ((only && !only.has(k)) || (ball && isOff([x * size, y * size, z * size], size, ball.c) > ball.r)) continue;
          let b = out.get(k); if (!b) out.set(k, b = { at: [x, y, z].map((n) => n * SIDE).join(), jobs: [] }); b.jobs.push([g * 256 + c, slot, M.drawBase + p, tag].join());
        }
      }
    };
    for (const run of w.mesh.runs) for (let i = 0; i < run.count; i++) {
      const { mi, q, on } = plantOf(w, run, i), j = w.spec.models.findIndex((M) => M.mi === mi), M = w.spec.models[j]; if (!M) continue; const ball = w.spec.balls[mi]!, slot = run.first + i;
      put(j, -1, on, slot, 0, { c: pointOf(on, ball), r: ball[3]! * on.s + 0.1 });
      for (let k = M.asm?.first ?? 0, e = k + (M.asm?.count ?? 0); k < e; k++) if (w.spec.inst[16 * k + 12]! < 0) put(j, w.spec.inst[16 * k + 13]!, stood(on.p, on.s, q, partAt(w, k)), slot, k + 1);
    }
  }
  for (const b of out.values()) b.jobs.sort();
  return out;
}

/** How far, in metres, a cluster in a block is from being out of it (above 0: it is in), by its box and by the ball round its plant. rec: the records
 *  of the plants as the device made them */
function margins(w: World, block: number, at: string, job: string, rec?: Float32Array): { box: number; ball: number } {
  const [id, slot, , tag] = job.split(',').map(Number) as V4, vs = VOXEL[block >> 8]!, size = vs * SIDE, lo = at.split(',').map((x) => Number(x) * vs) as V3;
  const run = [...w.mesh.runs].find((r) => slot >= r.first && slot < r.first + r.count)!, { mi, q, on } = plantOf(w, run, slot - run.first, rec), o = tag ? stood(on.p, on.s, q, partAt(w, tag - 1)) : on, { mid, half } = boxOf(o, w.spec.pages[id >> 8]!.box, id & 255);
  const box = Math.min(...axes.map((r) => Math.min(mid[r] + half[r] - lo[r], lo[r] + size - (mid[r] - half[r]))));
  const P = tag ? roundOf(w, w.spec.models.find((M) => M.mi === mi)!.asset, w.spec.inst[16 * (tag - 1) + 13]!) : w.spec.balls[mi]!; return { box, ball: P[3]! * o.s + 0.1 - isOff(lo, size, pointOf(o, P)) };
}
/** - face: a cluster that one of them has in a block and the other has not, whose box ends less than 1 mm from a side of the block. ball: the same for the
 *    ball round the plant. (The kernels count with 32 bits a number, the reference with 64.)
 *  - place (with `rec` alone): the record that the placement kernel made of the plant lies a little off, and by it the kernels are right.
 *  - loose: a finer cluster of a library part reaches out of the ball round what stands for the part in the coarse volume. The kernels look no farther than
 *    that ball, or than a larger one that they saw before
 *  - full: a block with more clusters than a list holds. fault: every other difference */
export interface Differences { blocks: number; jobs: number; face: number; ball: number; place: number; loose: number; full: number; faults: string[] }
export const none = (): Differences => ({ blocks: 0, jobs: 0, face: 0, ball: 0, place: 0, loose: 0, full: 0, faults: [] });
/** what the kernels have put into the blocks, against the reference. Onto `d` */
export function compare(w: World, has: Held, must: Held, d: Differences, rec?: Float32Array): Differences {
  for (const k of new Set([...has.keys(), ...must.keys()])) {
    const x = has.get(k), y = must.get(k), at = (x ?? y)!.at; d.blocks++; d.jobs += y?.jobs.length ?? 0;
    if (x && y && x.at !== y.at) { d.faults.push(`block ${k} is ${x.at}, not ${y.at}`); continue; } if (x?.over) { d.full++; continue; }
    const X = new Set(x?.jobs), Y = new Set(y?.jobs), sum = (): number => d.face + d.ball + d.place + d.loose + d.faults.length, before = sum(); if (X.size !== (x?.jobs.length ?? 0)) d.faults.push(`block ${k} has a cluster twice`);
    for (const [mine, other, who] of [[X, Y, 'the kernels'], [Y, X, 'the reference']] as const) for (const j of mine) if (!other.has(j)) {
      const m = margins(w, k, at, j); if (Math.abs(m.box) < 1e-3) { d.face++; continue; } if (Math.abs(m.ball) < 1e-3) { d.ball++; continue; }
      if (mine === Y && m.ball < 0 && Number(j.split(',')[3])) { d.loose++; continue; }
      const own = rec ? margins(w, k, at, j, rec) : null, by = own ? Math.min(own.box, own.ball) : 0; if (own && (Math.abs(by) < 1e-3 || by > 0 === (mine === X))) { d.place++; continue; }
      d.faults.push(`block ${k} at ${at}: ${who} alone ${who === 'the kernels' ? 'have' : 'has'} ${j}, box ${m.box.toFixed(4)} ball ${m.ball.toFixed(4)}`);
    }
    if ((!x || !y) && before === sum()) d.faults.push(`${x ? 'the kernels alone hold' : 'the reference alone holds'} block ${k} at ${at}`);
  }
  return d;
}
