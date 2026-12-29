// Steam over warm water (docs/steam.md; design record 0116): the air of a box over the pool, a step at a time (shaders/steamair.shade.ts), and its picture
// (shaders/steam.shade.ts) over the drawn scene and the light in the air. A scene without `steam` makes none of this.
// Its members have the names of the contract of a feature (design record 0113, section 2), so that it can move there as it is.
import type { Texture } from 'typeshade/runtime';
import type { PassDecl } from '../frame/graph.ts';
import { PassClock } from '../gpu/clock.ts';
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, TEX, type Binding, type Blend, type Buf, type Format, type Resource, type Smp, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, texOf, viewOf, type Commands, type Draw, type Kernel, type RenderWork, type Timed } from '../gpu/work.ts';
import { LIMITS, middleOf, reachOf, type SteamDoc } from '../store/contract.ts';
import type { Medium } from './air.ts';
import { coldDraught, freeConvection, saturation, ventInto, windInto, type Cave, type V3, type Vents, type Wind } from './steam-physics.ts';

/** what a scene that names the pool alone has (docs/scene.md steam): an open-air bath on a cold day, with thin steam over the water. The preset `bath` of the trial */
export const STEAM = { water: 42, air: 5, humidity: 0.75, wind: [0.35, 0, -0.2] as V3, outside: { air: 0, humidity: 0.8 }, churn: 0, thin: 0 };
/** a step of the air (s), how long the steam rises before the picture is at rest (s), and the parts that a step is cut in: one is done each time a part of the step has passed */
export const STEP = 1 / 15, RISE = 12, PARTS = 4;
/** the side of a cell (m), how far the box goes past the pool and over it (m), and the most cells by tier: a larger pool has larger cells */
const SIDE = 0.175, PAST = 2.3, TALL = 7, MOST: Readonly<Record<string, number>> = { desktop: 460_800, laptop: 163_840, phone: 65_536 };
const ROUNDS = 6;
/** what no scene says. warmer: the still air with each metre up (K/m), eddies: of the draught (m/s2), relax, rounds: of the pressure, radius: of a droplet (um), uneven, noise (m),
 *  carried (s): the noise inside a cell, many: how much of the light that thick steam turns many times, puffs: how uneven the vents blow, step: along a ray (cells). The trial has the same (tools/steam/settings.ts) */
export const TUNE = { warmer: 0.3, swing: 0.7, eddies: 0.3, relax: 1.6, rounds: ROUNDS, sharp: 1, radius: 11, uneven: 0.85, noise: 1.9, carried: 1.6, step: 1, many: 1, puffs: 0.75 } as const;
/** where a scene has vents. Their steam has mixed with air in the cracks (75 C). Its droplets are larger and lie less evenly, so a billow keeps some shade inside. The preset `jigoku` of the trial */
export const VENTED = { warm: 75, radius: 18, uneven: 1.3 } as const;
/** RAY of steam.shade.ts, and the texels a side of the noise */
const RAY = 3, NOISE = 64, VENTS = LIMITS.steamVents;

export interface Grid { readonly low: V3; readonly cells: V3; readonly side: number }
/** The box over the pool, its vents and its cells. The numbers of cells are whole workgroups. most: cells, side: of a cell (m), where it is asked for */
export function gridOf({ pool, vents = [] }: Pick<SteamDoc, 'pool' | 'vents'>, most: number, asked = 0): Grid {
  const lo = [0, 1].map((k) => Math.min(...pool.outline.map((p) => p[k]!), ...vents.map((v) => v.at[k]! - v.radius))), hi = [0, 1].map((k) => Math.max(...pool.outline.map((p) => p[k]!), ...vents.map((v) => v.at[k]! + v.radius))), wide = [hi[0]! - lo[0]! + 2 * PAST, TALL, hi[1]! - lo[1]! + 2 * PAST];
  for (let side = asked || SIDE; ; side *= 1.02) {
    const cells = wide.map((w) => Math.ceil(w / side / 8 - 1e-6) * 8) as unknown as V3; if (cells[0] * cells[1] * cells[2] > most) continue;
    return { low: [(lo[0]! + hi[0]! - cells[0] * side) / 2, pool.height, (lo[1]! + hi[1]! - cells[2] * side) / 2], cells, side };
  }
}
/** GPU bytes of the air: six volumes of 8 bytes a cell, the light in one of an eighth of the cells, two lists of 4 bytes, and the noise */
export const airBytesOf = (g: Grid): number => g.cells[0] * g.cells[1] * g.cells[2] * 57 + NOISE ** 3 * 4;
/** and of its rays for a picture of this size: two pictures of 8 bytes and one of 4 */
export const rayBytes = (w: number, h: number): number => Math.ceil(w / RAY) * Math.ceil(h / RAY) * 20;

/** whether the box lies past the side of the picture on the way k * s */
function past(g: Grid, eye: ArrayLike<number>, f: ArrayLike<number>, s: ArrayLike<number>, k: number): boolean {
  const n = s[0]! * s[0]! + s[1]! * s[1]! + s[2]! * s[2]!; let d = 0;
  for (let i = 0; i < 3; i++) { const a = f[i]! * n + k * s[i]!, half = g.cells[i]! * g.side / 2; d += a * (g.low[i]! + half - eye[i]!) + Math.abs(a) * half; }
  return d < 0;
}
/** Whether a box is in the picture: not wholly past one of its sides. r, u: the way to its right and to its upper edge at 1 m */
export const boxSeen = (g: Grid, eye: ArrayLike<number>, f: ArrayLike<number>, r: ArrayLike<number>, u: ArrayLike<number>): boolean => !(past(g, eye, f, r, 1) || past(g, eye, f, r, -1) || past(g, eye, f, u, 1) || past(g, eye, f, u, -1));

/** The time of the steam. It first rises, a step a frame. Then it follows the scene's clock, and a step is done in parts while its time passes */
export class Beat {
  /** the whole steps that are done, the parts of the next one, and the seconds since the last whole one */
  steps = 0; parts = 0; rest = 0;
  #was = NaN;
  get risen(): boolean { return this.steps * STEP >= RISE - 1e-6; }
  /** A frame at the scene's time t (s). seen: its box is in the picture. How many parts are to be done now, at most a step. A clock that stands, goes back or jumps holds the steam or moves it by a step at most */
  next(t: number, seen: boolean): number {
    const go = Math.min(Math.max(t - this.#was, 0), STEP) || 0; this.#was = t;
    if (!this.risen) return PARTS;
    if (!seen) return 0;
    this.rest = Math.min(this.rest + go, 2 * STEP);
    return Math.min(Math.floor(this.rest / STEP * PARTS + 1e-4), PARTS) - this.parts;
  }
  /** a part is done. Whether the step is whole now */
  did(): boolean {
    if (++this.parts < PARTS) return false;
    if (this.risen) this.rest = Math.min(Math.max(this.rest - STEP, 0), STEP); this.parts = 0; this.steps++; return true;
  }
}

const SIM = ['noise', 'carry', 'settle', 'split', 'red', 'black', 'project', 'shade'] as const;
type Sim = (typeof SIM)[number];
type V3n = [number, number, number];
/** what a frame gives it */
export interface SteamFrame { readonly frame: { readonly encoder: object }; readonly values: Readonly<Record<string, unknown>>; readonly size: readonly [number, number] }
export interface SteamHost {
  readonly eg: EngineGpu<'texprep'>; readonly packs: { readonly steamair: RasterPack; readonly steam: RasterPack }; readonly samples: number; readonly format: Format; readonly tier: string;
  readonly shadow: View; readonly gi: Readonly<Record<string, Resource>>; readonly giSmp: Smp;
  /** the air between the eye and the steam. plain: the draws put it on the surfaces (`sky.fog`) */
  readonly medium: Medium; readonly plain: () => boolean;
  /** the depth picture where its rays end: `depth`, or one of the same format with more drawn in it, as a water's `surface` */ readonly depth?: string;
  /** metres a cell, in place of its own choice (a test) */ readonly cell?: number;
}

export class Steam {
  /** The pass draws into `light` after all that writes it. It says that it writes `steamed`, which the picture chain reads, so that the graph has no cycle */
  readonly passes: readonly PassDecl<SteamFrame, Texture>[];
  readonly name = 'steam'; readonly ready: Promise<void>; readonly grid: Grid; readonly beat = new Beat(); readonly clock: PassClock;
  on = true; seen = false; bytes: number;
  readonly #eg: EngineGpu<'texprep'>; readonly #cave: Cave; readonly #wind: Wind; readonly #vents: Vents; readonly #level: number; readonly #sim: Record<Sim, Kernel>; readonly #march: Kernel; readonly #resolve: Kernel; readonly #draws: readonly Draw[];
  readonly #step: StructData; readonly #stepBuf: Buf; readonly #now: StructData; readonly #nowBuf: Buf; readonly #frame: StructData; readonly #frameBuf: Buf; readonly #haze: StructData; readonly #hazeBuf: Buf;
  readonly #tex: Record<string, View> = {}; readonly #things: Record<string, Resource>; readonly #timed: Record<string, Timed> = {}; readonly #four = new Float32Array(4); readonly #sunWas = new Float32Array(3);
  /** the bindings of the steps, by which of the two waters is the last one. Null until the pipelines are here */
  #steps: readonly Record<Sim, Binding>[] | null = null;
  /** the pictures of the rays, and the size that they are for. #turn: how often they were made anew */
  #wide = 0; #high = 0; #turn = 0; #resolved: Binding | null = null; readonly #rays: Tex[] = [];
  readonly #flat = (['ray', 'smooth', 'far'] as const).map((n) => ({ n, one: n === 'far' ? 4 : 8, desc: { size: [1, 1], format: (n === 'far' ? 'r32float' : 'rgba16float') as Format, usage: TEX.READ | TEX.STORAGE, label: 'steam ' + n } }));
  /** by the depth picture, what the rays (of each of the two waters) and the draws are bound with, and the #turn that it is of */
  readonly #ofTurn = new WeakMap<Tex, number>(); readonly #marches = [new WeakMap<Tex, Binding>(), new WeakMap<Tex, Binding>()] as const; readonly #shows = [new WeakMap<Tex, Binding>(), new WeakMap<Tex, Binding>()] as const;
  readonly #from: V3n = [0, 0, 0]; readonly #to: V3n = [0, 0, 0]; readonly #vent = [0, 0, 0, 0];

  constructor(readonly doc: SteamDoc, readonly host: SteamHost) {
    const eg = this.#eg = host.eg, g = this.grid = gridOf(doc, MOST[host.tier] ?? MOST['desktop']!, host.cell), [x, y, z] = g.cells, air = new Shader(eg.raster, host.packs.steamair, 'steam air'), pic = new Shader(eg.raster, host.packs.steam, 'steam');
    const out = { ...STEAM.outside, ...doc.outside }, m = middleOf(doc.pool.outline).at, h = out.hole, level = this.#level = doc.pool.height;
    // (with no hole the light from above comes from right overhead)
    this.#cave = { cave: doc.air ?? STEAM.air, humidity: doc.humidity ?? STEAM.humidity, water: doc.water ?? STEAM.water, outside: out.air, outsideHumidity: out.humidity, hole: h ? [h.at[0], h.at[1] - level, h.at[2], ...h.size] : [m[0], 1000, m[1], 1, 1] };
    this.#wind = { wind: doc.wind ?? STEAM.wind, swing: TUNE.swing, gust: -1, gustLong: 1, gustBy: [0, 0, 0] };
    this.#vents = { vents: (doc.vents ?? []).flatMap((v) => [...v.at, v.radius, v.speed]), puffs: TUNE.puffs };
    this.#sim = Object.fromEntries(SIM.map((n) => [n, air.kernel(n, 'steam ' + n)])) as Record<Sim, Kernel>;
    this.#march = pic.kernel(host.samples > 1 ? 'march' : 'marchOne', 'steam march'); this.#resolve = pic.kernel('resolve', 'steam resolve');
    // the light of the steam, and the light that is there times what it lets through
    const blend: Blend = { color: { srcFactor: 'one', dstFactor: 'src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    this.#draws = (host.samples > 1 ? ['first', 'rest'] : ['one']).map((fragment) => pic.draw({ label: 'steam ' + fragment, vertex: 'vs', fragment, targets: [{ format: host.format, blend }], samples: host.samples, reads: [fragment] }));

    const uniform = (s: StructData, label: string): Buf => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'steam', 'steam ' + label);
    this.#step = air.values('st'); this.#stepBuf = uniform(this.#step, 'step'); this.#now = pic.values('st'); this.#nowBuf = uniform(this.#now, 'values'); this.#frame = pic.values('frame'); this.#frameBuf = uniform(this.#frame, 'frame'); this.#haze = pic.values('haze'); this.#hazeBuf = uniform(this.#haze, 'haze');
    const volume = (label: string, size: V3, format: Format, one: number): void => { this.#tex[label] = viewOf(eg.rawTexture({ size: [...size], dimension: '3d', format, usage: TEX.READ | TEX.STORAGE, label: 'steam ' + label }, size[0] * size[1] * size[2] * one, 'targets', 'steam')); };
    for (const n of ['air0', 'air1', 'air2', 'wet0', 'wet1', 'wet2']) volume(n, g.cells, 'rgba16float', 8);
    volume('shade', [x / 2, y / 2, z / 2], 'rgba16float', 8); volume('noise', [NOISE, NOISE, NOISE], 'rgba8unorm', 4);
    const list = (label: string) => ({ buffer: eg.buffer(x * y * z * 4, BUF.STORAGE, 'targets', 'steam', 'steam ' + label) }), T = this.#tex;
    this.bytes = airBytesOf(g); this.clock = new PassClock(eg, 10, 'steam'); for (const n of ['noise', 'carry', 'settle', 'split', 'pressure', 'project', 'shade', 'march', 'resolve', 'picture']) this.#timed[n] = [this.clock, n];
    this.#things = { frame: { buffer: this.#frameBuf }, haze: { buffer: this.#hazeBuf }, st: { buffer: this.#nowBuf }, lin: eg.nativeSampler('screen'), around: eg.nativeSampler('volume'), shadowMap: host.shadow, ...host.gi, giSmp: host.giSmp, gap: list('gap'), press: list('pressure'), airR: T['air0']!, noiseR: T['noise']!, noiseW: T['noise']!, shadeR: T['shade']!, shadeW: T['shade']! };
    const depth = host.depth ?? 'depth'; this.passes = [{ name: this.name, kind: 'render', reads: ['light', depth, 'shadowMap', 'gi'], writes: ['steamed'], optional: true, record: (c, t) => { this.record(c, texOf(t(depth)), texOf(t('light'))); } }];
    this.#still(this.#step); this.#still(this.#now);
    const H = this.#haze, dust = host.medium; H.put('glow', [...dust.color.map((v) => v * dust.around), 0]);
    this.ready = made(...Object.values(this.#sim), this.#march, this.#resolve, ...this.#draws).then(() => {
      const st = { st: { buffer: this.#stepBuf } }, bind = (n: Sim, more: Record<string, Resource>, own = true): Binding => this.#sim[n].bind({ ...this.#things, ...(own ? st : {}), ...more }, 'steam ' + n);
      this.#steps = [['wet0', 'wet2'], ['wet2', 'wet0']].map(([was, next]) => ({
        noise: bind('noise', {}), carry: bind('carry', { wetR: T[was!]!, airW: T['air1']!, wetW: T['wet1']! }), settle: bind('settle', { wetR: T[was!]!, airOne: T['air1']!, wetOne: T['wet1']!, airW: T['air2']!, wetW: T[next!]! }),
        split: bind('split', { airR: T['air2']! }), red: bind('red', {}), black: bind('black', {}), project: bind('project', { airR: T['air2']!, airW: T['air0']! }), shade: bind('shade', { wetR: T[was!]! }, false),
      }));
    });
  }
  /** what stays as it is, in the values of a step and of the picture */
  #still(P: StructData): void {
    const g = this.grid, s = this.#cave, out = this.doc.pool.outline, m = middleOf(out).at, vapour = saturation(s.cave) * s.humidity, cold = this.doc.outside?.hole ? coldDraught(s) : { cool: 0, dry: 0, speed: 0 };
    const vented = this.#vents.vents.length > 0, shore = Array.from({ length: 24 }, (_, i) => reachOf(out, m, Math.cos(i * Math.PI / 12), Math.sin(i * Math.PI / 12)));
    P.put('box', [...g.low, g.side]); P.put('cells', [...g.cells, STEP]); P.put('air', [s.cave, vapour, s.water, saturation(s.water)]); P.put('pool', [...m, TUNE.warmer, freeConvection(s).mean]); for (let i = 0; i < 6; i++) P.put('shore', shore.slice(i * 4, i * 4 + 4), 0, i);
    P.put('cold', [-cold.cool, -cold.dry, cold.speed, 0.1]); P.put('hole', [s.hole[0], s.hole[1] + this.#level, s.hole[2], s.hole[3]]); P.put('tune', [TUNE.relax, TUNE.sharp, s.hole[4], 0]); P.put('drop', [vented ? VENTED.radius : TUNE.radius, vented ? VENTED.uneven : TUNE.uneven, TUNE.noise, TUNE.carried]); P.put('eye', [0, 0, 0, TUNE.step]);
    P.put('vent', [VENTED.warm - s.cave, saturation(VENTED.warm) - vapour, TUNE.many, this.doc.churn ?? STEAM.churn]); P.put('above', [this.doc.thin ?? STEAM.thin, 0, 0, 0]);
  }
  #put(P: StructData, name: string, x: number, y: number, z: number, w: number): void { const v = this.#four; v[0] = x; v[1] = y; v[2] = z; v[3] = w; P.put(name, v); }

  /** whether it owes the picture nothing: the steam has risen */
  get atRest(): boolean { return !this.on || this.beat.risen; }
  /** the frame is submitted */
  after(): void { this.clock.read(); }
  stats(): { readonly on: boolean; readonly seen: boolean; readonly bytes: number; readonly steps: number; readonly cells: V3; readonly side: number; readonly ms: Readonly<Record<string, number[]>> } { return { on: this.on, seen: this.seen, bytes: this.bytes, steps: this.beat.steps, cells: this.grid.cells, side: this.grid.side, ms: this.clock.ms }; }
  dispose(): void { this.on = false; this.#eg.freeOwner('steam'); }

  record(c: SteamFrame, depth: Tex, light: Tex): void {
    if (!this.on || !this.#steps) return;
    const V = c.values as Readonly<Record<string, ArrayLike<number>>>, eye = V['eye']!, sun = V['sun']!, beat = this.beat; this.seen = boxSeen(this.grid, eye, V['camFwd']!, V['camRight']!, V['camUp']!);
    const parts = beat.next(eye[3]!, this.seen); if (!parts && !this.seen) return;
    const work = this.#eg.work.of(c.frame.encoder); this.clock.begin();
    let whole = false; for (let i = 0; i < PARTS; i++) if (i < parts) whole = this.#part(work) || whole;
    this.#look(V, c.size);
    // (the light in the steam is of the last whole step, and of the sun as it stands)
    const w = this.#sunWas, moved = w[0] !== sun[0] || w[1] !== sun[1] || w[2] !== sun[2];
    if (whole || moved) { w[0] = sun[0]!; w[1] = sun[1]!; w[2] = sun[2]!; this.#run(work, 'shade', 'shade', 2); }
    if (this.seen) this.#draw(work, depth, light, c.size);
    work.time(this.clock);
  }
  /** a kernel over the cells, or over each `per` of them each way */
  #run(work: Commands, n: Sim, timed: string, per = 1): void {
    const [x, y, z] = this.grid.cells, k = 4 * per; work.compute('steam ' + n, this.#timed[timed]).use(this.#sim[n]).run(this.#steps![this.beat.steps & 1]![n], Math.ceil(x / k), Math.ceil(y / k), Math.ceil(z / k)).end();
  }
  /** the next part of the step. Whether the step is whole now */
  #part(work: Commands): boolean {
    const part = this.beat.parts;
    if (part === 0) {
      const S = this.#step, t = this.beat.steps * STEP, was = this.#from, then = this.#to, k = 1 / STEP, all = this.beat.steps ? 1 : 0;
      windInto(was, this.#wind, t); windInto(then, this.#wind, t + STEP);
      // (at first the air stands still: the first step gives it the wind)
      this.#put(S, 'wind', was[0], was[1], was[2], t); this.#put(S, 'push', (then[0] - was[0] * all) * k, (then[1] - was[1] * all) * k, (then[2] - was[2] * all) * k, TUNE.eddies);
      if (this.#vents.vents.length) for (let i = 0; i < VENTS; i++) { ventInto(this.#vent, this.#vents, i, t); S.put('vents', this.#vent, 0, i); }
      this.#eg.work.write(this.#stepBuf, 0, S.bytes);
      if (!all) work.compute('steam noise', this.#timed['noise']).use(this.#sim.noise).run(this.#steps![0]!.noise, NOISE / 4, NOISE / 4, NOISE / 4).end();
      this.#run(work, 'carry', 'carry');
    } else if (part === 1) this.#run(work, 'settle', 'settle');
    else if (part === 2) {
      this.#run(work, 'split', 'split');
      const [x, y, z] = this.grid.cells, b = this.#steps![0]!, p = work.compute('steam pressure', this.#timed['pressure']);
      for (let i = 0; i < ROUNDS; i++) p.use(this.#sim.red).run(b.red, x / 8, y / 4, z / 4).use(this.#sim.black).run(b.black, x / 8, y / 4, z / 4);
      p.end();
    } else this.#run(work, 'project', 'project');
    return this.beat.did();
  }
  /** the values of the picture */
  #look(V: Readonly<Record<string, ArrayLike<number>>>, size: readonly [number, number]): void {
    const P = this.#now, F = this.#frame, H = this.#haze, w = this.beat, sun = V['sun']!, m = this.host.medium, W = this.#eg.work;
    this.#put(P, 'wind', 0, 0, 0, w.steps * STEP + w.rest); this.#put(P, 'tune', TUNE.relax, TUNE.sharp, this.#cave.hole[4], w.rest); this.#put(P, 'sun', sun[0]!, sun[1]!, sun[2]!, 1); this.#put(P, 'right', 0, 0, 0, size[0]); this.#put(P, 'up', 0, 0, 0, size[1]); W.write(this.#nowBuf, 0, P.bytes);
    F.fill(V); W.write(this.#frameBuf, 0, F.bytes);
    this.#put(H, 'dust', m.density, Math.max(m.falloff, 0), m.base, this.host.plain() ? 1 : 0); W.write(this.#hazeBuf, 0, H.bytes);
  }
  #draw(work: Commands, depth: Tex, light: Tex, size: readonly [number, number]): void {
    if (size[0] !== this.#wide || size[1] !== this.#high) this.#shape(size[0], size[1]);
    const x = Math.ceil(Math.ceil(size[0] / RAY) / 8), y = Math.ceil(Math.ceil(size[1] / RAY) / 8), marches = this.#marches[this.beat.steps & 1]!;
    if (this.#ofTurn.get(depth) !== this.#turn) { this.#ofTurn.set(depth, this.#turn); this.#marches[0].delete(depth); this.#marches[1].delete(depth); this.#shows[0].delete(depth); this.#shows[1].delete(depth); }
    let march = marches.get(depth); if (!march) marches.set(depth, march = this.#bound(this.#march, depth, 'ray', 'steam march'));
    work.compute('steam march', this.#timed['march']).use(this.#march).run(march, x, y).end();
    this.#resolved ??= this.#bound(this.#resolve, depth, 'smooth', 'steam resolve');
    work.compute('steam resolve', this.#timed['resolve']).use(this.#resolve).run(this.#resolved, x, y).end();
    const rp = work.over('steam picture', viewOf(light), this.#timed['picture']); this.#show(rp, 0, depth); if (this.#draws.length > 1) this.#show(rp, 1, depth); rp.end();
  }
  #show(rp: RenderWork, i: 0 | 1, depth: Tex): void { const d = this.#draws[i]!, l = this.#shows[i]; let b = l.get(depth); if (!b) l.set(depth, b = this.#bound(d, depth, null, 'steam picture')); rp.use(d).run(b, 3); }
  /** into: the picture that it writes. Null: it reads the last one */
  #bound(p: { bind(things: Readonly<Record<string, Resource>>, label: string): Binding }, depth: Tex, into: 'ray' | 'smooth' | null, label: string): Binding {
    const T = this.#things; T['depthMs'] = T['depthOne'] = viewOf(depth); T['wetR'] = this.#tex[this.beat.steps & 1 ? 'wet2' : 'wet0']!; T['steamR'] = this.#tex[into ? 'ray' : 'smooth']!; if (into) T['steamW'] = this.#tex[into]!;
    return p.bind(T, label);
  }
  /** the pictures of the rays, for a picture of this size */
  #shape(wide: number, high: number): void {
    const w = Math.ceil(wide / RAY), h = Math.ceil(high / RAY); this.#wide = wide; this.#high = high; this.#turn++; this.#resolved = null; this.bytes = airBytesOf(this.grid) + rayBytes(wide, high);
    for (let i = 0; i < 3; i++) { const f = this.#flat[i]!, s = f.desc.size, was = this.#rays[i]; if (was) this.#eg.free(was); s[0] = w; s[1] = h; this.#tex[f.n] = viewOf(this.#rays[i] = this.#eg.rawTexture(f.desc, w * h * f.one, 'targets', 'steam')); }
    this.#things['farW'] = this.#things['farR'] = this.#tex['far']!;
  }
}
