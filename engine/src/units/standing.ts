// What stands in the blocks of the indirect light's volumes (units/gi.ts), on the CPU: the plants of the runs of instances that are here, stood as the
// placement kernel stands them (place.shade.ts), and a cut of each model's clusters for each volume. It names the clusters of a block, and says
// which blocks hold something else than what stands there now.
// A scene has a hundred thousand plants, so nothing here is done for all of them at once. Every job is a generator that gives way when the frame's
// time is used up (Budget), and goes on in the next frame. The loops over plants lie in functions of their own: the browser makes those fast after a
// few calls, and a generator late. A plant is stood when a block first asks for it. No job makes objects by the plant.
import { groundInto } from '../store/plants.ts';
import type { Scene } from '../store/types.ts';
import type { InstanceRun } from './meshes.ts';

/** what it reads of the clusters (units/clusters.ts ClusterRaster) */
export interface Clusters {
  readonly assets: readonly { readonly pages: readonly unknown[] }[]; readonly base: readonly number[]; readonly usable: Uint32Array; readonly pagesVersion: readonly number[];
  readonly kept: readonly ({ readonly rec: Uint32Array; readonly box: Float32Array } | null)[];
  readonly models: readonly { readonly mi: number; readonly asset: number; readonly parts: readonly number[]; readonly drawBase: number; readonly asm: { readonly first: number; readonly count: number } | null }[];
  readonly partInst: { readonly data: Float32Array }; readonly o: { readonly mode?: string };
}
/** what it reads of the meshes (units/meshes.ts MeshRaster) */
export interface Placed { readonly placedRuns: ReadonlySet<Pick<InstanceRun, 'first' | 'words'>>; readonly placedVersion: number; readonly info: readonly { readonly sphere: ArrayLike<number> }[] }
/** where it says what changed: the box (metres) in volume v. anew: plants came or went there, so nothing is known of it; else what is there is only coarser than it could be */
export type Mark = (v: 0 | 1, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, anew: boolean) => void;

type V3 = [number, number, number]; type Run = Pick<InstanceRun, 'first' | 'words'>; type Numbers = Float32Array | Float64Array;
/** the matrix (row by row) of a turn */
export const turn = (x: number, y: number, z: number, w: number): Float64Array => { const m = new Float64Array(9); turnInto(x, y, z, w, m, 0); return m; };
function turnInto(x: number, y: number, z: number, w: number, m: Numbers, o: number): void {
  m[o] = 1 - 2 * (y * y + z * z); m[o + 1] = 2 * (x * y - z * w); m[o + 2] = 2 * (x * z + y * w); m[o + 3] = 2 * (x * y + z * w); m[o + 4] = 1 - 2 * (x * x + z * z); m[o + 5] = 2 * (y * z - x * w); m[o + 6] = 2 * (x * z - y * w); m[o + 7] = 2 * (y * z + x * w); m[o + 8] = 1 - 2 * (x * x + y * y);
}
/** where a part instance (its place, size and turn in the plant's frame, 8 numbers) of the plant at p with the size s and the turn q stands */
export function stood(p: V3, s: number, q: readonly [number, number, number, number], at: ArrayLike<number>): { p: V3; s: number; m: Float64Array } {
  const o = new Float64Array(PLANT), t = new Float64Array(13); o.set(p, 0); o[3] = s; turnInto(...q, o, 4); partInto(o, 0, Float64Array.from(at), 0, turnsOf(at), 0, t);
  return { p: [t[0]!, t[1]!, t[2]!], s: t[3]!, m: t.slice(4) };
}
/** the matrices of part instances, 8 numbers each */
function turnsOf(at: ArrayLike<number>): Float64Array { const n = at.length / 8, m = new Float64Array(n * 9); for (let i = 0; i < n; i++) turnInto(at[8 * i + 4]!, at[8 * i + 5]!, at[8 * i + 6]!, at[8 * i + 7]!, m, i * 9); return m; }
/** the move (place 3, size, matrix 9) of a part instance under the plant at P[o] */
function partInto(P: Numbers, o: number, at: Float64Array, i: number, turns: Float64Array, j: number, t: Float64Array): void {
  const s = P[o + 3]!, x = at[i]!, y = at[i + 1]!, z = at[i + 2]!; t[3] = s * at[i + 3]!;
  for (let r = 0; r < 3; r++) {
    const a = P[o + 4 + 3 * r]!, b = P[o + 5 + 3 * r]!, c = P[o + 6 + 3 * r]!; t[r] = P[o + r]! + s * (a * x + b * y + c * z);
    for (let k = 0; k < 3; k++) t[4 + 3 * r + k] = a * turns[j + k]! + b * turns[j + 3 + k]! + c * turns[j + 6 + k]!;
  }
}

/** The time of a frame. Work is counted in units of about 10 ns, and the clock is asked once in LOOK of them. */
const LOOK = 500;
export class Budget {
  #left = 0; #end = 0;
  constructor(readonly now: () => number = () => performance.now()) {}
  start(ms: number): void { this.#end = this.now() + ms; this.#left = LOOK; }
  /** n units are done. True: the time is used up */
  spent(n: number): boolean { this.#left -= n; if (this.#left > 0) return false; if (this.now() >= this.#end) return true; this.#left = LOOK; return false; }
}

/** the clusters that stand for a shape in a volume */
export interface Cut { /** page << 8 | cluster, whatever slot the page has; they rise */ readonly ids: Uint32Array; readonly draw: Uint32Array; /** the middle and the half sides of each, in the model's frame */ readonly box: Float32Array; /** how much coarser than wanted it is; without end: nothing of it is here yet */ readonly lack: number }
interface Making { readonly ids: number[]; readonly draw: number[]; readonly box: number[]; lack: number }
const NOTHING: Cut = { ids: new Uint32Array(0), draw: new Uint32Array(0), box: new Float32Array(0), lack: Infinity };
/** the boxes of the clusters that are in one of two cuts and not in the other */
export function between(a: Cut, b: Cut): Float32Array {
  const l: number[] = [], put = (C: Cut, i: number): void => { for (let k = 0; k < 6; k++) l.push(C.box[6 * i + k]!); }; let i = 0, j = 0;
  while (i < a.ids.length || j < b.ids.length) { const x = i < a.ids.length ? a.ids[i]! : Infinity, y = j < b.ids.length ? b.ids[j]! : Infinity; if (x === y) { i++; j++; } else if (x < y) put(a, i++); else put(b, j++); }
  return new Float32Array(l);
}

/** metres a cell of the runs' tables and of the ground's; plants of a piece of a run's store; numbers of a plant: place 3, size, matrix 9, ball 4 */
const CELL = 4, PIECE = 1024, PLANT = 17;
/** plants are kept by how far they reach (metres): a block looks no farther for a tuft of grass than it has to */
const REACH = [1.5, 5, Infinity] as const;
/** plants that a run's sorting looks at between two looks at the time */
const SOME = 512;
/** a run: its plants (`words`) lie by class and cell, row by row, so that what stands close together lies close together. from: by class and cell the first
 *  of them; items: which plant of the run each is; mitems: the plants of each model */
interface Row {
  readonly run: Run; gone: boolean; /** `ahead` stands its plants, or did */ stood: Generator<void, void> | null; readonly x0: number; readonly z0: number; readonly nx: number; readonly nz: number;
  readonly from: readonly Int32Array[]; readonly words: Uint32Array; readonly items: Int32Array; readonly mfrom: Int32Array; readonly mitems: Int32Array; readonly store: (Float32Array | undefined)[];
}
const NONE: Row = { run: { first: 0, words: new Uint32Array(0) }, gone: false, stood: null, x0: 0, z0: 0, nx: 0, nz: 0, from: [], words: new Uint32Array(0), items: new Int32Array(0), mfrom: new Int32Array(0), mitems: new Int32Array(0), store: [] };
/** the part instances of a model that no aggregate stands for (their cell has no error) */
interface Loose { readonly n: number; readonly tag: Int32Array; readonly of: Int32Array; readonly at: Float64Array; readonly turns: Float64Array; /** the ball round each in the plant's frame, as of `ver` */ readonly ball: Float32Array; ver: number }
/** a block whose clusters are found: its jobs lie in `jobs` from `from` on */
export interface Block { readonly v: 0 | 1; readonly at: number; from: number; n: number; /** a model in it has no page here */ lacks: boolean }
/** the most clusters of a block */
export const JOBS = 32768;
/** the most clusters of all blocks that are found ahead */
export const LIST = 4 * JOBS;

export class Standing {
  readonly stats = { /** plants stood */ stood: 0, /** cuts made */ cuts: 0, /** blocks with more clusters than there is room for */ over: 0 };
  /** the jobs of the blocks that are found, 4 words each: page << 8 | cluster, instance, draw, tag << 8 (tag: the part instance + 1, or 0) */
  readonly jobs = new Uint32Array(LIST * 4); top = 0;
  /** rises when instances went: jobs from before may name other plants */
  epoch = 0;
  /** what a cut is made of: parts of a model (its own first, by model), or one library part that an assembly stands up */
  readonly #shapes: { readonly j: number; readonly parts: readonly number[]; readonly own: boolean }[]; readonly #loose: readonly (Loose | null)[];
  /** by asset: its shapes, by part the shapes that have it, and whether none of its pages is here */
  readonly #of: number[][]; readonly #by: number[][][]; readonly #none: Uint8Array;
  /** by asset: the version of its pages that its cuts are of, the tick when they were last made, and whether they are being made */
  readonly #ver: Int32Array; readonly #when: Int32Array; readonly #making: Uint8Array;
  /** by shape and volume: its cut now, the coarsest one that a block was filled with, and whether a block missed a page that had gone */
  readonly #cuts: Cut[]; readonly #held: (Cut | null)[]; readonly #dead: Uint8Array;
  /** by shape: the ball round it (4 numbers; the last below 0: not known), and a count of their changes */
  readonly #balls: Float32Array; #ballVer = 1;
  /** by model of the scene: its place among the clustered models. By that: its class, how far it reaches; and by class the farthest */
  readonly #jOf = new Int16Array(1024).fill(-1); readonly #cls: Uint8Array; readonly #reach: Float32Array; readonly #far = [0, 0, 0];
  /** a block was asked for */ #begun = false;
  #rows: Row[] = []; readonly #known = new Map<Run, Row | null>(); #placed = -1; #tick = 0;
  readonly #tasks: Generator<void, void>[] = []; /** by cell of the ground, `nc` a side: the lowest and the highest height (NaN: not asked for yet) */ readonly #land: Float32Array; readonly #nc: number;
  readonly #sin = new Float64Array(256); readonly #cos = new Float64Array(256); readonly #g = new Float64Array(3); readonly #t = new Float64Array(13);

  /** vs: metres a voxel of each volume; side: voxels a side of a block; boxOf: the box of a volume in metres (lowest 3, highest 3) */
  constructor(readonly C: Clusters | null, readonly mesh: Placed, readonly scene: Scene, readonly heights: Uint16Array, readonly vs: readonly [number, number], readonly side: number, readonly budget: Budget, readonly mark: Mark, readonly boxOf: (v: 0 | 1) => ArrayLike<number>) {
    const models = C?.models ?? [];
    this.#shapes = models.map((M, j) => ({ j, parts: M.parts, own: true }));
    this.#loose = models.map((M, j) => {
      const D = C!.partInst.data, by = new Map<number, number>(), tag: number[] = [], of: number[] = [], at: number[] = [];
      for (let i = M.asm?.first ?? 0, e = i + (M.asm?.count ?? 0); i < e; i++) {
        if (D[16 * i + 12]! >= 0) continue; const part = D[16 * i + 13]!; let k = by.get(part); if (k === undefined) by.set(part, k = this.#shapes.push({ j, parts: [part], own: false }) - 1);
        tag.push(i + 1); of.push(k); for (let a = 0; a < 8; a++) at.push(D[16 * i + a]!);
      }
      return tag.length ? { n: tag.length, tag: new Int32Array(tag), of: new Int32Array(of), at: new Float64Array(at), turns: turnsOf(at), ball: new Float32Array(tag.length * 4), ver: 0 } : null;
    });
    const NA = C?.assets.length ?? 0, NS = this.#shapes.length; this.#of = Array.from({ length: NA }, () => []); this.#by = Array.from({ length: NA }, () => []);
    this.#shapes.forEach((s, k) => { const a = models[s.j]!.asset; this.#of[a]!.push(k); for (const p of s.parts) (this.#by[a]![p] ??= []).push(k); });
    this.#none = new Uint8Array(NA).fill(1); this.#ver = new Int32Array(NA); this.#when = new Int32Array(NA).fill(-1000); this.#making = new Uint8Array(NA);
    this.#cuts = new Array<Cut>(NS * 2).fill(NOTHING); this.#held = new Array<Cut | null>(NS * 2).fill(null); this.#dead = new Uint8Array(NS * 2); this.#balls = new Float32Array(NS * 4).fill(-1);
    this.#cls = new Uint8Array(models.length); this.#reach = new Float32Array(models.length);
    models.forEach((M, j) => {
      this.#jOf[M.mi] = j; const b = mesh.info[M.mi]!.sphere, P = scene.modelParams[M.mi]!, L = this.#loose[j]; let r = Math.hypot(b[0]!, b[1]!, b[2]!) + b[3]!;
      // (the ball of a library part is not known yet: no part instance reaches farther off its own place than the whole plant is wide)
      if (L) for (let i = 0; i < L.n; i++) r = Math.max(r, Math.hypot(L.at[8 * i]!, L.at[8 * i + 1]!, L.at[8 * i + 2]!) + b[3]!);
      this.#reach[j] = (r + Math.abs(P.sink)) * P.smax + 0.2; const k = REACH.findIndex((x) => this.#reach[j]! <= x); this.#cls[j] = k; this.#far[k] = Math.max(this.#far[k]!, this.#reach[j]!);
    });
    for (let i = 0; i < 256; i++) { const y = i / 256 * 2 * Math.PI; this.#sin[i] = Math.sin(y / 2); this.#cos[i] = Math.cos(y / 2); }
    this.#nc = Math.ceil(scene.size / CELL); this.#land = new Float32Array(this.#nc * this.#nc * 2).fill(NaN);
  }

  /** runs of plants are not sorted yet, or the first pages of a model are not looked at: the blocks that they come into would be filled for nothing */
  get arriving(): boolean {
    for (const R of this.#known.values()) if (!R) return true;
    const C = this.C; if (C) for (let a = 0; a < this.#ver.length; a++) if (this.#none[a] && (this.#making[a] || this.#ver[a] !== C.pagesVersion[a])) return true; return false;
  }
  /** jobs that wait: what the blocks hold may still change */
  get busy(): number {
    const C = this.C; if (!C) return 0; let n = this.#tasks.length + (this.#placed === this.mesh.placedVersion ? 0 : 1);
    for (let a = 0; a < this.#ver.length; a++) if (this.#ver[a] !== C.pagesVersion[a]) n++; return n;
  }

  /** once a frame, before anything else: what came and went since the last */
  look(): void {
    this.#tick++; const C = this.C; if (!C) return;
    this.#runs();
    for (let a = 0; a < this.#ver.length; a++) if (this.#ver[a] !== C.pagesVersion[a] && !this.#making[a] && (this.#none[a] || this.#tick - this.#when[a]! >= 12)) { this.#making[a] = 1; this.#when[a] = this.#tick; this.#tasks.push(this.#make(a)); }
  }
  #runs(): void {
    if (this.#placed === this.mesh.placedVersion) return; this.#placed = this.mesh.placedVersion; const here = this.mesh.placedRuns;
    for (const [run, R] of this.#known) if (!here.has(run)) { this.#known.delete(run); this.epoch++; if (R && R !== NONE) { R.gone = true; this.#rows = this.#rows.filter((x) => x !== R); this.#tasks.push(this.#changed(R)); } }
    for (const run of here) if (!this.#known.has(run)) { this.#known.set(run, null); this.#tasks.push(this.#arrive(run)); }
  }
  /** before the first frame, while its pipelines are made: sorts the plants that are here and stands those of the coarse volume. (Which pages are
   *  usable is not known yet, so no cut is made.) True: nothing is left */
  ahead(): boolean {
    if (!this.C) return true; this.#runs(); if (!this.work()) return false;
    for (const R of this.#rows) if (!(R.stood ??= this.#stands(R)).next().done) return false; return true;
  }
  *#stands(R: Row): Generator<void, void> {
    const b = this.boxOf(1), half = this.scene.size / 2;
    for (let k = 0; k < REACH.length; k++) {
      const f = this.#far[k]!, F = R.from[k]!, x0 = Math.max(Math.floor((b[0]! - f + half) / CELL) - R.x0, 0), x1 = Math.min(Math.floor((b[3]! + f + half) / CELL) - R.x0, R.nx - 1), z0 = Math.max(Math.floor((b[2]! - f + half) / CELL) - R.z0, 0), z1 = Math.min(Math.floor((b[5]! + f + half) / CELL) - R.z0, R.nz - 1); if (x1 < x0) continue;
      for (let z = z0; z <= z1; z++) for (let e = F[z * R.nx + x0]!, end = F[z * R.nx + x1 + 1]!; e < end; e++) { this.#stand(R, e); if (this.budget.spent(60)) yield; }
    }
  }
  /** goes on with the jobs that wait, until the time is used up. True: none is left */
  work(): boolean {
    const T = this.#tasks; let i = 0; while (i < T.length && T[i]!.next().done) i++;
    if (i) T.splice(0, i); return !T.length;
  }

  // ---- the plants
  *#arrive(run: Run): Generator<void, void> {
    const n = run.words.length / 2, NM = this.#cls.length, B = this.budget, box = new Int32Array([1e9, 1e9, -1, -1]), mfrom = new Int32Array(NM + 1);
    for (let i = 0; i < n; i += SOME) { this.#extent(run.words, i, Math.min(i + SOME, n), box, mfrom); if (B.spent(SOME)) yield; }
    if (box[2]! < 0) { this.#known.set(run, NONE); return; }
    const x0 = box[0]!, z0 = box[1]!, nx = box[2]! - x0 + 1, nz = box[3]! - z0 + 1, from = REACH.map(() => new Int32Array(nx * nz + 1)), org = x0 + z0 * nx;
    for (let i = 0; i < n; i += SOME) { this.#tally(run.words, i, Math.min(i + SOME, n), nx, org, from); if (B.spent(SOME)) yield; }
    let all = 0; for (const f of from) { f[0] = all; for (let i = 1; i < f.length; i++) f[i]! += f[i - 1]!; all = f[f.length - 1]!; if (B.spent(f.length >> 2)) yield; }
    for (let j = 0; j < NM; j++) mfrom[j + 1]! += mfrom[j]!;
    const items = new Int32Array(all), words = new Uint32Array(all * 2), mitems = new Int32Array(all), to = from.map((f) => f.slice()), mto = mfrom.slice();
    for (let i = 0; i < n; i += SOME) { this.#sort(run.words, i, Math.min(i + SOME, n), nx, org, to, items, words, mto, mitems); if (B.spent(SOME)) yield; }
    if (!this.#known.has(run)) return;   // (it went while it was sorted)
    const R: Row = { run, gone: false, stood: null, x0, z0, nx, nz, from, words, items, mfrom, mitems, store: new Array<Float32Array | undefined>(Math.ceil(all / PIECE)) };
    this.#known.set(run, R); this.#rows = [...this.#rows, R]; yield* this.#changed(R);
  }
  /** plants i to e of a run: the cells they stand in (lowest and highest), and how many there are of each model */
  #extent(W: Uint32Array, i: number, e: number, box: Int32Array, mfrom: Int32Array): void {
    const q = this.scene.size / 16383 / CELL, J = this.#jOf; let x0 = box[0]!, z0 = box[1]!, x1 = box[2]!, z1 = box[3]!;
    for (; i < e; i++) { const a = W[2 * i]!, j = J[W[2 * i + 1]! & 1023]!; if (j < 0) continue; const x = ((a & 16383) * q) | 0, z = (((a >>> 14) & 16383) * q) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (z < z0) z0 = z; if (z > z1) z1 = z; mfrom[j + 1]!++; }
    box[0] = x0; box[1] = z0; box[2] = x1; box[3] = z1;
  }
  #tally(W: Uint32Array, i: number, e: number, nx: number, org: number, from: readonly Int32Array[]): void {
    const q = this.scene.size / 16383 / CELL, J = this.#jOf, C = this.#cls; for (; i < e; i++) { const a = W[2 * i]!, j = J[W[2 * i + 1]! & 1023]!; if (j >= 0) from[C[j]!]![(((a & 16383) * q) | 0) + (((a >>> 14) & 16383) * q | 0) * nx - org + 1]!++; }
  }
  #sort(W: Uint32Array, i: number, e: number, nx: number, org: number, to: readonly Int32Array[], items: Int32Array, words: Uint32Array, mto: Int32Array, mitems: Int32Array): void {
    const q = this.scene.size / 16383 / CELL, J = this.#jOf, C = this.#cls; for (; i < e; i++) { const a = W[2 * i]!, j = J[W[2 * i + 1]! & 1023]!; if (j < 0) continue; const p = to[C[j]!]![(((a & 16383) * q) | 0) + (((a >>> 14) & 16383) * q | 0) * nx - org]!++; items[p] = i; words[2 * p] = a; words[2 * p + 1] = W[2 * i + 1]!; mitems[mto[j]!++] = p; }
  }
  /** plants of the run came or went: the blocks round its cells hold something else */
  *#changed(R: Row): Generator<void, void> {
    if (!this.#begun) return;   // (at the opening all blocks wait still)
    const half = this.scene.size / 2, L = this.#land;
    for (const v of [1, 0] as const) for (let k = 0; k < REACH.length; k++) {
      const f = this.#far[k]!, b = this.boxOf(v), F = R.from[k]!, x0 = Math.max(Math.floor((b[0]! - f + half) / CELL), R.x0), x1 = Math.min(Math.floor((b[3]! + f + half) / CELL), R.x0 + R.nx - 1), z0 = Math.max(Math.floor((b[2]! - f + half) / CELL), R.z0), z1 = Math.min(Math.floor((b[5]! + f + half) / CELL), R.z0 + R.nz - 1);
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
        const c = x - R.x0 + (z - R.z0) * R.nx; if (F[c] === F[c + 1]) continue;
        // (the plants that reach far are few, and each has its own ball: a cell of them would name every block up to the tops of the highest)
        if (k === REACH.length - 1) { for (let e = F[c]!; e < F[c + 1]!; e++) { this.#roundOf(v, R, e); if (this.budget.spent(60)) yield; } continue; }
        const g = this.#ground(x, z), X = x * CELL - half, Z = z * CELL - half;
        this.mark(v, X - f, L[g]! - f, Z - f, X + CELL + f, L[g + 1]! + f, Z + CELL + f, true); if (this.budget.spent(60)) yield;
      }
    }
  }
  #roundOf(v: 0 | 1, R: Row, i: number): void {
    const D = this.#stand(R, i), o = (i % PIECE) * PLANT, j = this.#jOf[R.words[2 * i + 1]! & 1023]!, r = this.#loose[j] ? this.#reach[j]! : D[o + 16]!, a = this.#loose[j] ? o : o + 13; this.mark(v, D[a]! - r, D[a + 1]! - r, D[a + 2]! - r, D[a]! + r, D[a + 1]! + r, D[a + 2]! + r, true);
  }
  /** the plant i of a row, stood: the piece of the store that holds its numbers (from (i % PIECE) * PLANT on) */
  #stand(R: Row, i: number): Float32Array {
    const k = Math.floor(i / PIECE), o = (i - k * PIECE) * PLANT, D = R.store[k] ??= new Float32Array(PIECE * PLANT); if (D[o + 3] !== 0) return D;
    const S = this.scene, a = R.words[2 * i]!, b = R.words[2 * i + 1]!, P = S.modelParams[b & 1023]!, ball = this.mesh.info[b & 1023]!.sphere, G = this.#g, x = ((a & 16383) / 16383 - 0.5) * S.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * S.size, s = P.smin + (P.smax - P.smin) * ((b >>> 18) & 127) / 127;
    // the way up between the vertical and the ground's normal, and the turn that leads there
    groundInto(this.heights, S, x, z, G); const h = G[0]!, gx = G[1]!, gz = G[2]!, L = Math.sqrt(gx * gx + 1 + gz * gz), nx = -gx / L * P.lean, nz = -gz / L * P.lean, ny = 1 + (1 / L - 1) * P.lean, l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const ux = nx / l, uy = ny / l, uz = nz / l, w = 1 / Math.sqrt(uz * uz + ux * ux + (1 + uy) * (1 + uy)), ax = uz * w, az = -ux * w, aw = (1 + uy) * w, sy = this.#sin[(b >>> 10) & 255]!, cy = this.#cos[(b >>> 10) & 255]!;
    D[o] = x; D[o + 1] = h - P.sink * s; D[o + 2] = z; D[o + 3] = s; turnInto(cy * ax - az * sy, aw * sy, cy * az + ax * sy, aw * cy, D, o + 4);
    for (let r = 0; r < 3; r++) D[o + 13 + r] = D[o + r]! + s * (D[o + 4 + 3 * r]! * ball[0]! + D[o + 5 + 3 * r]! * ball[1]! + D[o + 6 + 3 * r]! * ball[2]!);
    D[o + 16] = ball[3]! * s + 0.1; this.stats.stood++; return D;
  }

  // ---- the ground
  /** where the lowest and the highest height of the ground's cell lie in `land` */
  #ground(x: number, z: number): number {
    const N = this.#nc, L = this.#land, k = (Math.min(Math.max(x, 0), N - 1) + Math.min(Math.max(z, 0), N - 1) * N) * 2; if (L[k] === L[k]) return k;
    const S = this.scene, HN = S.height.n, m = HN - 1, q = m * CELL / S.size, i0 = Math.max(Math.floor(x * q) - 1, 0), i1 = Math.min(Math.ceil((x + 1) * q) + 1, m), j0 = Math.max(Math.floor(z * q) - 1, 0), j1 = Math.min(Math.ceil((z + 1) * q) + 1, m); let lo = 65535, hi = 0;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const h = this.heights[i + j * HN]!; if (h < lo) lo = h; if (h > hi) hi = h; }
    const d = (S.height.max - S.height.min) / 65535; L[k] = lo * d + S.height.min; L[k + 1] = hi * d + S.height.min; return k;
  }
  /** whether the ground may run through the block (x, y, z) of volume v: it says yes a little too often, never no too often */
  landIn(v: 0 | 1, x: number, y: number, z: number): boolean {
    const size = this.vs[v] * this.side, half = this.scene.size / 2, N = this.#nc, step = size / 8, x0 = Math.max(Math.floor((x * size + half) / CELL), 0), x1 = Math.min(Math.ceil(((x + 1) * size + half) / CELL), N) - 1, z0 = Math.max(Math.floor((z * size + half) / CELL), 0), z1 = Math.min(Math.ceil(((z + 1) * size + half) / CELL), N) - 1; let lo = Infinity, hi = -Infinity;
    for (let j = z0; j <= z1; j++) for (let i = x0; i <= x1; i++) { const k = this.#ground(i, j); lo = Math.min(lo, this.#land[k]!); hi = Math.max(hi, this.#land[k + 1]!); }
    return hi + step >= y * size && lo - step <= (y + 1) * size;
  }

  // ---- the cuts
  /** the cuts of an asset's shapes from the pages that are here. An aggregate's first level stands for the part instances under it */
  *#make(a: number): Generator<void, void> {
    const C = this.C!, b0 = C.base[a]!, shapes = this.#of[a]!, by = this.#by[a]!, n = C.assets[a]!.pages.length, mesh = C.o.mode === 'mesh', T = [this.vs[0] * 0.5, this.vs[1] * 0.5] as const; let none = 1, whole = true; this.#ver[a] = C.pagesVersion[a]!;
    const made = new Map<number, Making[]>(shapes.map((s) => [s, [0, 1].map(() => ({ ids: [], draw: [], box: [], lack: 0 }))]));
    for (let k = 0; k < n; k++) {
      const g = b0 + k, pg = C.kept[g]; if (!pg || C.usable[g] !== 1) { whole = false; continue; } none = 0;
      const m = pg.rec.length / 16; this.#page(pg.rec, pg.box, g, b0, T, mesh, by, made);
      if (this.budget.spent(m * 8)) yield;
    }
    this.#none[a] = none;
    for (const [s, two] of made) for (const v of [0, 1] as const) {
      const o = two[v]!, key = s * 2 + v, cut: Cut = { ids: new Uint32Array(o.ids), draw: new Uint32Array(o.draw), box: new Float32Array(o.box), lack: o.ids.length || whole ? o.lack : Infinity }, held = this.#held[key]; this.#cuts[key] = cut; this.stats.cuts++;
      if (v === 1 && cut.ids.length) this.#round(s, cut);
      // the blocks that hold a coarser cut are filled again where the two differ
      if (held && (this.#dead[key] || cut.lack < held.lack * 0.98)) { this.#held[key] = null; this.#dead[key] = 0; this.#tasks.push(this.#better(s, v, between(held, cut))); }
      if (this.budget.spent(200 + cut.ids.length * 8)) yield;
    }
    this.#making[a] = 0;
  }
  /** the clusters of a page that stand for their shapes, by volume */
  #page(I: Uint32Array, B6: Float32Array, g: number, b0: number, T: readonly number[], mesh: boolean, by: readonly number[][], made: ReadonlyMap<number, readonly Making[]>): void {
    const C = this.C!, F = new Float32Array(I.buffer, I.byteOffset, I.length), m = I.length / 16;
    for (let c = 0; c < m; c++) {
      const r = c * 16, w13 = I[r + 13]!, part = (w13 >>> 16) & 255, l = by[part]; if (!l) continue; const err = F[r + 4]!, up = F[r + 9]!, flags = w13 >>> 24, last = (flags & 16) !== 0, finer = C.usable[b0 + I[r + 10]!] === 1;
      for (let v = 0; v < 2; v++) {
        const t = T[v]!; if (up <= t && !(mesh && flags & 2)) continue; if ((err > t || (mesh && flags & 1)) && !last && finer) continue;
        const h = c * 8, x = B6[h + 4]!, y = B6[h + 5]!, z = B6[h + 6]!;
        for (const s of l) { const o = made.get(s)![v]!; o.ids.push(g * 256 + c); o.draw.push(C.models[this.#shapes[s]!.j]!.drawBase + part); o.box.push(B6[h]!, B6[h + 1]!, B6[h + 2]!, x, y, z); if (err > t && !last) o.lack += (err / t - 1) * Math.max(x * y, y * z, z * x); }
      }
    }
  }
  /** the ball round a shape, from the clusters that are here (finer ones may stand out by the error of these) */
  #round(s: number, cut: Cut): void {
    const b = cut.box, O = this.#balls; let q = 0;
    for (let a = 0; a < 3; a++) { let lo = Infinity, hi = -Infinity; for (let k = a; k < b.length; k += 6) { lo = Math.min(lo, b[k]! - b[k + 3]!); hi = Math.max(hi, b[k]! + b[k + 3]!); } const h = (hi - lo) / 2; O[4 * s + a] = lo + h; q += h * h; }
    O[4 * s + 3] = Math.sqrt(q) * 1.05 + 0.1; this.#ballVer++;
  }
  /** a cut got better where the boxes say: the blocks that they touch, for every plant of the shape that stands in the volume */
  *#better(s: number, v: 0 | 1, box: Float32Array): Generator<void, void> {
    const j = this.#shapes[s]!.j; if (!box.length) return;
    for (const R of this.#rows) for (let q = R.mfrom[j]!; q < R.mfrom[j + 1]! && !R.gone;) { q = this.#betterSome(s, v, box, R, q, R.mfrom[j + 1]!); if (this.budget.spent(1)) yield; }
  }
  /** as #better, for the plants q to e of a row's model; the first one that is left when the time is used up */
  #betterSome(s: number, v: 0 | 1, box: Float32Array, R: Row, q: number, e: number): number {
    const n = box.length / 6, { j, own } = this.#shapes[s]!, L = own ? null : this.#loose[j]!, reach = this.#reach[j]!, S = this.scene, k = S.size / 16383, half = S.size / 2, t = this.#t, b = this.boxOf(v);
    for (; q < e; q++) {
      const i = R.mitems[q]!, a = R.words[2 * i]!, x = (a & 16383) * k - half, z = ((a >>> 14) & 16383) * k - half; let u = 2;
      if (x + reach >= b[0]! && x - reach <= b[3]! && z + reach >= b[2]! && z - reach <= b[5]!) {
        const D = this.#stand(R, i), o = (i % PIECE) * PLANT; u = 50 + n * 15;
        if (!L) this.#boxes(v, D, o, box); else for (let l = 0; l < L.n; l++) if (L.of[l] === s) { partInto(D, o, L.at, l * 8, L.turns, l * 9, t); this.#boxes(v, t, 0, box); u += 20 + n * 15; }
      }
      if (this.budget.spent(u)) return q + 1;
    }
    return e;
  }
  #boxes(v: 0 | 1, M: Numbers, o: number, b: Float32Array): void {
    const s = M[o + 3]!, m0 = M[o + 4]!, m1 = M[o + 5]!, m2 = M[o + 6]!, m3 = M[o + 7]!, m4 = M[o + 8]!, m5 = M[o + 9]!, m6 = M[o + 10]!, m7 = M[o + 11]!, m8 = M[o + 12]!;
    for (let k = 0; k < b.length; k += 6) {
      const x = b[k]!, y = b[k + 1]!, z = b[k + 2]!, X = b[k + 3]!, Y = b[k + 4]!, Z = b[k + 5]!;
      const cx = M[o]! + s * (m0 * x + m1 * y + m2 * z), cy = M[o + 1]! + s * (m3 * x + m4 * y + m5 * z), cz = M[o + 2]! + s * (m6 * x + m7 * y + m8 * z), hx = s * (Math.abs(m0) * X + Math.abs(m1) * Y + Math.abs(m2) * Z), hy = s * (Math.abs(m3) * X + Math.abs(m4) * Y + Math.abs(m5) * Z), hz = s * (Math.abs(m6) * X + Math.abs(m7) * Y + Math.abs(m8) * Z);
      this.mark(v, cx - hx, cy - hy, cz - hz, cx + hx, cy + hy, cz + hz, false);
    }
  }

  // ---- a block
  /** the clusters of the block (x, y, z) of volume v, into `jobs` from `top` on (room for JOBS is free there) */
  *block(to: Block, x: number, y: number, z: number): Generator<void, void> {
    const v = to.v, size = this.vs[v] * this.side, h = size / 2, mx = x * size + h, my = y * size + h, mz = z * size + h, half = this.scene.size / 2; this.#part = 0; this.#begun = true; to.from = this.top; to.n = 0; to.lacks = false;
    for (const R of this.#rows) for (let k = 0; k < REACH.length; k++) {
      const f = this.#far[k]! + h; if (f === h) continue;
      const F = R.from[k]!, x0 = Math.max(Math.floor((mx - f + half) / CELL) - R.x0, 0), x1 = Math.min(Math.floor((mx + f + half) / CELL) - R.x0, R.nx - 1), z0 = Math.max(Math.floor((mz - f + half) / CELL) - R.z0, 0), z1 = Math.min(Math.floor((mz + f + half) / CELL) - R.z0, R.nz - 1); if (x1 < x0) continue;
      // (cells whose ground is too low or too high for the block are left out; those beside each other lie one after another in the list)
      for (let row = z0; row <= z1; row++) for (let x = x0; x <= x1; x++) {
        const c = row * R.nx + x; if (F[c] === F[c + 1] || !this.#meets(R, x, row, my - f, my + f)) continue; while (x < x1 && this.#meets(R, x + 1, row, my - f, my + f)) x++;
        for (let e = F[c]!, end = F[row * R.nx + x + 1]!; e < end;) { e = this.#some(to, R, e, end, mx, my, mz, h); if (to.n >= JOBS) { this.stats.over++; return; } if (this.budget.spent(1)) yield; }
      }
    }
  }
  /** whether the ground of a row's cell comes between two heights (between its posts it may rise a little above them) */
  #meets(R: Row, x: number, z: number, lo: number, hi: number): boolean { const g = this.#ground(R.x0 + x, R.z0 + z), a = this.#land[g]!, b = this.#land[g + 1]!, over = (b - a) * 0.3; return b + over >= lo && a - over <= hi; }
  /** the plants e to end of a class of a row, for `block`; the first one that is left when the time is used up (of its part instances, `part` are done) */
  #part = 0;
  #some(to: Block, R: Row, e: number, end: number, mx: number, my: number, mz: number, h: number): number {
    const W = R.words, J = this.#jOf, B = this.budget, half = this.scene.size / 2, q = this.scene.size / 16383;
    for (; e < end; e++) {
      const a = W[2 * e]!, j = J[W[2 * e + 1]! & 1023]!, r = this.#reach[j]! + h; let u = 15;
      if (Math.abs((a & 16383) * q - half - mx) > r || Math.abs(((a >>> 14) & 16383) * q - half - mz) > r) { if (B.spent(2)) return e + 1; continue; }
      const D = this.#stand(R, e), o = (e % PIECE) * PLANT, L = this.#loose[j], slot = R.run.first + R.items[e]!; if (Math.abs(D[o + 1]! - my) > r) { if (B.spent(4)) return e + 1; continue; }
      if (!this.#part && touches(D[o + 13]!, D[o + 14]!, D[o + 15]!, D[o + 16]!, mx, my, mz, h)) u += 3 * this.#clusters(to, j, D, o, D[o + 13]!, D[o + 14]!, D[o + 15]!, D[o + 16]!, slot, 0, mx, my, mz, h);
      if (L) {
        if (L.ver !== this.#ballVer) { L.ver = this.#ballVer; for (let l = 0; l < L.n; l++) this.#ballOf(L, l); u += L.n * 6; }
        const b = L.ball, s = D[o + 3]!, t = this.#t;
        for (let l = this.#part; l < L.n; l++) {
          if (b[4 * l + 3]! < 0) { this.#held[L.of[l]! * 2 + to.v] = NOTHING; continue; }
          const X = b[4 * l]!, Y = b[4 * l + 1]!, Z = b[4 * l + 2]!, cx = D[o]! + s * (D[o + 4]! * X + D[o + 5]! * Y + D[o + 6]! * Z), cy = D[o + 1]! + s * (D[o + 7]! * X + D[o + 8]! * Y + D[o + 9]! * Z), cz = D[o + 2]! + s * (D[o + 10]! * X + D[o + 11]! * Y + D[o + 12]! * Z), rl = b[4 * l + 3]! * s + 0.1;
          let m = 3; if (touches(cx, cy, cz, rl, mx, my, mz, h)) { partInto(D, o, L.at, l * 8, L.turns, l * 9, t); m = 15 + 3 * this.#clusters(to, L.of[l]!, t, 0, cx, cy, cz, rl, slot, L.tag[l]!, mx, my, mz, h); }
          if (B.spent(m) && l + 1 < L.n) { this.#part = l + 1; return e; }
        }
        this.#part = 0;
      }
      if (B.spent(u)) return e + 1;
    }
    return end;
  }
  #ballOf(L: Loose, l: number): void {
    const s = L.of[l]!, b = this.#balls, x = b[4 * s]!, y = b[4 * s + 1]!, z = b[4 * s + 2]!, r = b[4 * s + 3]!, k = L.at[8 * l + 3]!, m = L.turns, o = 9 * l; L.ball[4 * l + 3] = r < 0 ? -1 : r * k; if (r < 0) return;
    for (let a = 0; a < 3; a++) L.ball[4 * l + a] = L.at[8 * l + a]! + k * (m[o + 3 * a]! * x + m[o + 3 * a + 1]! * y + m[o + 3 * a + 2]! * z);
  }
  /** the clusters of a shape that stands by M (place 3, size, matrix 9, from o on) and touch the block; how many were looked at. The ball (bx, by, bz, br) holds them all */
  #clusters(to: Block, s: number, M: Numbers, o: number, bx: number, by: number, bz: number, br: number, slot: number, tag: number, mx: number, my: number, mz: number, h: number): number {
    const key = s * 2 + to.v, C = this.C!, cut = this.#cuts[key]!, held = this.#held[key], n = cut.ids.length, sh = this.#shapes[s]!; if (!held || cut.lack > held.lack) this.#held[key] = cut; if (sh.own && this.#none[C.models[sh.j]!.asset]) to.lacks = true; if (!n) return 0;
    const all = Math.abs(bx - mx) + br <= h && Math.abs(by - my) + br <= h && Math.abs(bz - mz) + br <= h, b = cut.box, W = this.jobs, S = M[o + 3]!, m0 = M[o + 4]!, m1 = M[o + 5]!, m2 = M[o + 6]!, m3 = M[o + 7]!, m4 = M[o + 8]!, m5 = M[o + 9]!, m6 = M[o + 10]!, m7 = M[o + 11]!, m8 = M[o + 12]!, px = M[o]! - mx, py = M[o + 1]! - my, pz = M[o + 2]! - mz;
    let top = this.top; const end = Math.min(to.from + JOBS, top + n);
    for (let c = 0; c < n && top < end; c++) {
      const id = cut.ids[c]!; if (C.usable[id >>> 8] !== 1) { this.#dead[key] = 1; continue; }
      if (!all) {
        const k = 6 * c, x = b[k]!, y = b[k + 1]!, z = b[k + 2]!, X = b[k + 3]!, Y = b[k + 4]!, Z = b[k + 5]!;
        if (Math.abs(px + S * (m0 * x + m1 * y + m2 * z)) > h + S * (Math.abs(m0) * X + Math.abs(m1) * Y + Math.abs(m2) * Z) || Math.abs(py + S * (m3 * x + m4 * y + m5 * z)) > h + S * (Math.abs(m3) * X + Math.abs(m4) * Y + Math.abs(m5) * Z) || Math.abs(pz + S * (m6 * x + m7 * y + m8 * z)) > h + S * (Math.abs(m6) * X + Math.abs(m7) * Y + Math.abs(m8) * Z)) continue;
      }
      const w = 4 * top++; W[w] = id; W[w + 1] = slot; W[w + 2] = cut.draw[c]!; W[w + 3] = tag << 8;
    }
    this.top = top; to.n = top - to.from; return n;
  }
}
const touches = (x: number, y: number, z: number, r: number, mx: number, my: number, mz: number, h: number): boolean => { const a = Math.max(Math.abs(x - mx) - h, 0), b = Math.max(Math.abs(y - my) - h, 0), c = Math.max(Math.abs(z - mz) - h, 0); return a * a + b * b + c * c <= r * r; };
