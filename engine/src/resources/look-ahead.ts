// The pages that the picture needs next, from the CPU. The cut on the GPU says what the view of a past frame needs, and only one
// level below the pages that are here: each level costs a read-back and a round trip, and a camera that moves gets its pages after
// it needed them. The records of the pages that are here name their children's pages, each with a sphere and an error, so the CPU
// can put the cut's own rule to them for the place where the camera will be when a file asked for now has come.
//
// Its cost follows what is here and what stands near, not the size of the scene: a page's groups are held while the page is, and
// the plants lie in cells of the ground. A group asks when its error, seen from the eye, is over the bound (clusters.shade.ts
// `consider`), so what is asked for with the camera at rest is what the cut asks for, without the wait for its read-back.
// Pure: numbers in, a want per page out (slots.ts takes it with the cut's own).

/** a group of clusters that a page replaces by finer ones: x, y, z, r, e (m, over the bound of its kind); the page of the finer ones */
interface Groups { readonly at: Float32Array; readonly page: Int32Array }
/** a plant or a part instance: its place, size and turn (a quaternion) */
export interface Stand { readonly p: readonly [number, number, number]; readonly s: number; readonly q: readonly [number, number, number, number] }
/** the parts of a model that its own transform draws, and its part instances: the part, the place, size and turn in the model's frame
 *  (8 numbers an instance) */
export interface Shape { readonly parts: readonly number[]; readonly inst?: { readonly part: ArrayLike<number>; readonly at: ArrayLike<number> }; /** the ball round it (x, y, z, r) */ readonly ball: ArrayLike<number> }
export interface Eye { readonly pos: readonly [number, number, number]; readonly yaw: number; readonly pitch: number }
type Quad = readonly number[];
/** a stand with the ball round it (x, y, z, r) */
interface Held extends Stand { readonly b: readonly [number, number, number, number] }

/** words of a cluster record; the flags of a record without triangles of its own children (contract.ts FLAG_INST_KIDS) */
const REC = 16, INST_KIDS = 16, CELL = 32;
/** how far ahead (ms): at least LEAST, and LOADS times as long as a file takes from its ask to the pool; at most MOST */
export const LEAST = 700, LOADS = 1.5, MOST = 2500;
/** the camera's way is read off this many ms; a turn is followed for at most TURN ms (nobody turns for long) */
const PAST = 200, TURN = 400;
/** the shares of the way ahead that are looked at. What is needed later counts less: half after HALF ms */
const STOPS = [0.4, 1], HALF = 800;

export class LookAhead {
  /** per page: the want (pixels over the bound), 0: none */
  readonly want: Float32Array;
  readonly #touched: number[] = [];
  /** by part key: the groups of the pages that are here, by the page that holds them; and those whose finer page is not, the largest
   *  error first. (A page that is here needs no ask: the cut's own word keeps it) */
  readonly #parts = new Map<number, { readonly by: Map<number, Groups>; all: Groups; dirty: boolean }>();
  readonly #here = new Set<number>();
  /** by page: the part keys that name it as the finer page */
  readonly #named = new Map<number, Set<number>>();
  readonly #keysOf = new Map<number, number[]>();
  readonly #shapes: Shape[] = [];
  /** by shape: the part instances of one part together */
  readonly #kids: { readonly key: number; readonly at: number[] }[][] = [];
  /** by shape: its stands by the cell of the ground */
  readonly #cells: Map<number, Held[]>[] = [];
  readonly #runs = new Map<unknown, [shape: number, cell: number, stand: Held][]>();
  /** pages that came because the way ahead needs them: they keep their want until the eye is there */
  readonly #due = new Map<number, { readonly want: number; readonly until: number }>();
  #until = 0;
  readonly #way: { t: number; e: Eye }[] = [];
  /** groups put to the test by the last `look` (tests and the timeline) */
  tested = 0;

  constructor(pages: number) { this.want = new Float32Array(pages); }

  /** a model: its number, for `place` */
  shape(s: Shape): number {
    const by = new Map<number, number[]>();
    if (s.inst) for (let i = 0; i < s.inst.part.length; i++) { const k = s.inst.part[i]!; let l = by.get(k); if (!l) by.set(k, l = []); for (let w = 0; w < 8; w++) l.push(s.inst.at[i * 8 + w]!); }
    this.#kids.push([...by].map(([key, at]) => ({ key, at }))); this.#cells.push(new Map()); return this.#shapes.push(s) - 1;
  }
  /** plants that came together (`run`: any key), each a shape and where it stands */
  place(run: unknown, stands: readonly (readonly [shape: number, stand: Stand])[]): void {
    this.leave(run); const l: [number, number, Held][] = [];
    for (const [k, s0] of stands) { const B = this.#shapes[k]!.ball, o = rotate(s0.q, B[0]! * s0.s, B[1]! * s0.s, B[2]! * s0.s), s: Held = { ...s0, b: [s0.p[0] + o[0], s0.p[1] + o[1], s0.p[2] + o[2], B[3]! * s0.s] }, c = cellOf(s.p[0], s.p[2]), m = this.#cells[k]!; let b = m.get(c); if (!b) m.set(c, b = []); b.push(s); l.push([k, c, s]); }
    this.#runs.set(run, l);
  }
  leave(run: unknown): void {
    for (const [k, c, s] of this.#runs.get(run) ?? []) { const m = this.#cells[k]!, b = m.get(c)!, i = b.indexOf(s); b[i] = b[b.length - 1]!; b.pop(); if (!b.length) m.delete(c); }
    this.#runs.delete(run);
  }
  /** the runs placed now */
  get runs(): IterableIterator<unknown> { return this.#runs.keys(); }

  /** a page came: `rec`: its cluster records; base: the first page of its asset; keyOf: the key of an asset's part. `voxels`: the bound of voxels over that of triangles */
  learn(page: number, base: number, rec: Uint32Array, keyOf: (part: number) => number, voxels = 1): void {
    const f = new Float32Array(rec.buffer, rec.byteOffset, rec.length), got = new Map<number, Map<string, number[]>>();
    for (let r = 0; r + REC <= rec.length; r += REC) {
      const e = f[r + 4]!, w = rec[r + 13]!, flags = w >>> 24; if (!(e > 0) || flags & INST_KIDS) continue;
      const key = keyOf((w >>> 16) & 255), child = base + rec[r + 10]!, id = `${child} ${rec[r]} ${rec[r + 1]} ${rec[r + 2]} ${rec[r + 4]}`; let m = got.get(key); if (!m) got.set(key, m = new Map());
      if (!m.has(id)) m.set(id, [f[r]!, f[r + 1]!, f[r + 2]!, f[r + 3]!, e / (flags & 1 ? voxels : 1), child]);
    }
    this.forget(page); if (this.want[page]! > 0 && this.#until > 0) this.#due.set(page, { want: this.want[page]!, until: this.#until });
    this.#here.add(page); this.#stale(page); this.#keysOf.set(page, [...got.keys()]);
    for (const [key, m] of got) { for (const g of m.values()) { let n = this.#named.get(g[5]!); if (!n) this.#named.set(g[5]!, n = new Set()); n.add(key); } let P = this.#parts.get(key); if (!P) this.#parts.set(key, P = { by: new Map(), all: NONE, dirty: false }); P.by.set(page, groupsOf([...m.values()])); P.dirty = true; }
  }
  /** a page went */
  forget(page: number): void { for (const k of this.#keysOf.get(page) ?? []) { const P = this.#parts.get(k)!; P.by.delete(page); P.dirty = true; } this.#keysOf.delete(page); this.#due.delete(page); if (this.#here.delete(page)) this.#stale(page); }
  #stale(page: number): void { for (const k of this.#named.get(page) ?? []) this.#parts.get(k)!.dirty = true; }
  #of(key: number): Groups {
    const P = this.#parts.get(key); if (!P) return NONE;
    if (P.dirty) {
      P.dirty = false; const from: Groups[] = [], nth: number[] = [], errs: number[] = [];
      for (const g of P.by.values()) for (let i = 0; i < g.page.length; i++) if (!this.#here.has(g.page[i]!)) { from.push(g); nth.push(i); errs.push(g.at[i * 5 + 4]!); }
      const order = errs.map((_, i) => i).sort((a, b) => errs[b]! - errs[a]!), at = new Float32Array(order.length * 5), page = new Int32Array(order.length);
      order.forEach((o, i) => { const g = from[o]!, n = nth[o]! * 5; for (let w = 0; w < 5; w++) at[i * 5 + w] = g.at[n + w]!; page[i] = g.page[nth[o]!]!; });
      P.all = { at, page };
    }
    return P.all;
  }

  /** the wants of an eye that stands there now, and of the places it is on its way to. `pixels`: a metre at one metre, over the bound;
   *  planes: of a view from an eye (a point p is inside when a x + b y + c z + d >= 0); loadMs: how long a file takes (-1: not known) */
  look(eye: Eye, now: number, pixels: number, planes: (e: Eye) => readonly Quad[], loadMs = -1): void {
    for (const g of this.#touched) this.want[g] = 0; this.#touched.length = 0; this.tested = 0; this.#until = now + MOST;
    for (const [g, d] of this.#due) if (d.until < now) this.#due.delete(g); else this.#ask(g, d.want);
    const W = this.#way, last = W[W.length - 1]; if (last && (now - last.t > 1000 || Math.hypot(...eye.pos.map((v, a) => v - last.e.pos[a]!)) > 30 + 0.5 * (now - last.t))) W.length = 0;   // (a pause, or a jump to another view: no way)
    W.push({ t: now, e: { pos: [...eye.pos] as [number, number, number], yaw: eye.yaw, pitch: eye.pitch } }); while (W.length > 2 && W[1]!.t <= now - PAST) W.shift();
    this.#mark(eye.pos, planes(eye), pixels, 1);
    const from = W[0]!, dt = now - from.t; if (!(dt > 0)) return;
    const v = eye.pos.map((x, a) => (x - from.e.pos[a]!) / dt), turn = Math.atan2(Math.sin(eye.yaw - from.e.yaw), Math.cos(eye.yaw - from.e.yaw)) / dt, tilt = (eye.pitch - from.e.pitch) / dt;
    if (Math.hypot(v[0]!, v[1]!, v[2]!) < 1e-4 && Math.abs(turn) + Math.abs(tilt) < 1e-5) return;
    const far = Math.min(MOST, Math.max(LEAST, loadMs * LOADS + 60));
    for (const k of STOPS) { const t = far * k, a = Math.min(t, TURN), e: Eye = { pos: [eye.pos[0] + v[0]! * t, eye.pos[1] + v[1]! * t, eye.pos[2] + v[2]! * t], yaw: eye.yaw + turn * a, pitch: Math.min(1.5, Math.max(-1.5, eye.pitch + tilt * a)) }; this.#mark(e.pos, planes(e), pixels, 2 ** (-t / HALF)); }
  }

  #mark(eye: readonly [number, number, number], planes: readonly Quad[], K: number, share: number): void {
    this.#shapes.forEach((S, k) => {
      const kids = this.#kids[k]!, B = S.ball; let most = 0; for (const p of S.parts) most = Math.max(most, this.#of(p).at[4] ?? 0); let kid = 0; for (const c of kids) kid = Math.max(kid, this.#of(c.key).at[4] ?? 0);
      if (!(most > 0 || kid > 0)) return; const cells = this.#cells[k]!; if (!cells.size) return;
      const try1 = (s: Held): void => {
        const [x, y, z, r] = s.b, d = Math.max(Math.hypot(x - eye[0], y - eye[1], z - eye[2]) - r, 1e-4), near = K * s.s / d;
        if (most * near <= 1 && kid * near * 4 <= 1) return; for (const p of planes) if (p[0]! * x + p[1]! * y + p[2]! * z + p[3]! < -r) return;
        if (most * near > 1) for (const p of S.parts) this.#test(this.#of(p), s.p, s.s, s.q, eye, planes, K, share, d);
        if (kid * near * 4 > 1) for (const c of kids) { const G = this.#of(c.key), e = G.at[4] ?? 0, A = c.at; if (!e) continue;
          for (let i = 0; i < A.length; i += 8) { const o = rotate(s.q, A[i]! * s.s, A[i + 1]! * s.s, A[i + 2]! * s.s), ss = s.s * A[i + 3]!, px = s.p[0] + o[0], py = s.p[1] + o[1], pz = s.p[2] + o[2], near1 = Math.max(Math.hypot(px - eye[0], py - eye[1], pz - eye[2]) - G.at[3]! * ss - Math.hypot(G.at[0]!, G.at[1]!, G.at[2]!) * ss, 1e-4); if (e * ss * K <= near1) continue;
            this.#test(G, [px, py, pz], ss, times(s.q, [A[i + 4]!, A[i + 5]!, A[i + 6]!, A[i + 7]!]), eye, planes, K, share, near1); } }
      };
      // the cells that the largest error reaches; all of them when they are fewer
      const reach = Math.max(most, kid * 4) * K * 2 + B[3]! * 2, lo = [Math.floor((eye[0] - reach) / CELL), Math.floor((eye[2] - reach) / CELL)], n = Math.ceil(2 * reach / CELL) + 1;
      if (n * n < cells.size) { for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (const s of cells.get(key(lo[0]! + i, lo[1]! + j)) ?? NOBODY) try1(s); } else for (const b of cells.values()) for (const s of b) try1(s);
    });
  }
  #test(G: Groups, p: readonly [number, number, number], s: number, q: readonly [number, number, number, number], eye: readonly [number, number, number], planes: readonly Quad[], K: number, share: number, near: number): void {
    const A = G.at, w = this.want;
    for (let i = 0, j = 0; i < G.page.length; i++, j += 5) {
      const e = A[j + 4]! * s; if (e * K <= near) return;   // (the largest first: the rest is finer than the picture shows)
      this.tested++;
      const c = rotate(q, A[j]! * s, A[j + 1]! * s, A[j + 2]! * s), x = p[0] + c[0], y = p[1] + c[1], z = p[2] + c[2], r = A[j + 3]! * s, v = e * K / Math.max(Math.hypot(x - eye[0], y - eye[1], z - eye[2]) - r, 1e-4);
      const g = G.page[i]!; if (v <= 1 || v * share <= w[g]!) continue;
      let out = false; for (const h of planes) if (h[0]! * x + h[1]! * y + h[2]! * z + h[3]! < -r - e) { out = true; break; } if (out) continue;
      this.#ask(g, Math.min(v * share, 1e6));
    }
  }
  #ask(g: number, v: number): void { if (this.want[g] === 0) this.#touched.push(g); if (v > this.want[g]!) this.want[g] = v; }
}
const NONE: Groups = { at: new Float32Array(0), page: new Int32Array(0) }, NOBODY: readonly Held[] = [];
const groupsOf = (l: readonly (readonly number[])[]): Groups => { const at = new Float32Array(l.length * 5), page = new Int32Array(l.length); l.forEach((x, i) => { for (let k = 0; k < 5; k++) at[i * 5 + k] = x[k]!; page[i] = x[5]!; }); return { at, page }; };
const key = (x: number, z: number): number => (x + 32768) * 65536 + z + 32768, cellOf = (x: number, z: number): number => key(Math.floor(x / CELL), Math.floor(z / CELL));
const rotate = (q: readonly [number, number, number, number], x: number, y: number, z: number): [number, number, number] => { const a = 2 * (q[1] * z - q[2] * y), b = 2 * (q[2] * x - q[0] * z), c = 2 * (q[0] * y - q[1] * x); return [x + q[3] * a + q[1] * c - q[2] * b, y + q[3] * b + q[2] * a - q[0] * c, z + q[3] * c + q[0] * b - q[1] * a]; };
const times = (a: readonly [number, number, number, number], b: readonly [number, number, number, number]): [number, number, number, number] => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] + a[1] * b[3] + a[2] * b[0] - a[0] * b[2], a[3] * b[2] + a[2] * b[3] + a[0] * b[1] - a[1] * b[0], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
