// Still water (docs/pool.md, shaders/pool.shade.ts, design record 0115). It is made for a scene with `pools` alone, so another scene has no
// texture, no pass and no pipeline of it. Its members have the names of the contract of design record 0113, section 5.
//   surface   the depth of the picture with the water in it: for whoever draws after it (the air, the temporal filter, the steam);
//   under     the light of the picture before a pass of the water, one sample a pixel.
import type { EngineGpu } from '../../gpu/device.ts';
import type { RasterPack, StructData } from '../../gpu/raster.ts';
import type { PassDecl, TargetDesc } from '../../frame/graph.ts';
import type { PoolDoc } from '../../store/contract.ts';
import { PassClock } from '../../gpu/clock.ts';
import { BUF, type Binding, type Blend, type Buf, type Format, type Resource, type Smp, type Tex, type View } from '../../gpu/handles.ts';
import { made, Shader, texOf, viewOf, type Draw } from '../../gpu/work.ts';
import { phaseAt, wavesOf, type Wave } from './waves.ts';

/** what a scene's pool is when it does not say (docs/scene.md pools). absorb: clear water, as the ocean demo of typeshade/web has it */
export const POOL = { absorb: [0.46543, 0.05746, 0.00885], scatter: [0, 0, 0], height: 0.002, length: 0.4 } as const;
/** the most pools of a scene, and the most waves of one (pool.shade.ts Pools) */
const MOST = 4, WAVES = 6, ALL = 24;
/** by tier: the steps of the mirror's walk over the picture (0: none), and the waves of a pool */
export const LOOKS: Readonly<Record<'desktop' | 'laptop' | 'phone', { readonly steps: number; readonly waves: number }>> = { desktop: { steps: 24, waves: 6 }, laptop: { steps: 16, waves: 4 }, phone: { steps: 0, waves: 3 } };
/** how thick a thing in the picture is held to be, for a ray that goes by behind it (m) */
const THICK = 0.35;

/** GPU bytes of its targets: the depth with the water and the one before it, and the light under it */
export const poolBytes = (pixels: number, samples: number, light: number, filtered: boolean): number => pixels * (4 * samples * (filtered ? 2 : 1) + light);

/** what the passes are asked with */
export interface PoolFrame { readonly frame: { readonly encoder: object }; readonly values: Readonly<Record<string, unknown>>; readonly vp: ArrayLike<number>; readonly size: readonly [number, number] }
type Target = (name: string) => { readonly texture: object };
export interface PoolShared { readonly shadow: View; readonly shadowSmp: Smp; readonly cover: View; readonly lin: Smp; readonly gi: Readonly<Record<string, Resource>> }
export interface PoolHost {
  readonly eg: EngineGpu<'texprep'>; readonly pack: RasterPack; readonly samples: number;
  /** the scene's colour targets: the light, and with the temporal filter the motion */
  readonly formats: readonly Format[];
  readonly tier: keyof typeof LOOKS;
  /** the air of the scene as a fog: its density, how it thins with the height, and where it has that density. The passes of the air know more of it */
  readonly haze: readonly [density: number, falloff: number, base: number];
  readonly shared: PoolShared;
}

/** whether one of `count` flat rectangles may be in the picture of vp. c: their corners (x, y, z), four each */
export function inView(c: ArrayLike<number>, count: number, vp: ArrayLike<number>): boolean {
  for (let i = 0; i < MOST; i++) {
    if (i >= count) return false; let out = 63;
    for (let k = 0; k < 4; k++) {
      const o = (i * 4 + k) * 3, x = c[o]!, y = c[o + 1]!, z = c[o + 2]!, X = vp[0]! * x + vp[4]! * y + vp[8]! * z + vp[12]!, Y = vp[1]! * x + vp[5]! * y + vp[9]! * z + vp[13]!, Z = vp[2]! * x + vp[6]! * y + vp[10]! * z + vp[14]!, W = vp[3]! * x + vp[7]! * y + vp[11]! * z + vp[15]!;
      out &= (X < -W ? 1 : 0) | (X > W ? 2 : 0) | (Y < -W ? 4 : 0) | (Y > W ? 8 : 0) | (Z < 0 ? 16 : 0) | (Z > W ? 32 : 0);
    }
    if (!out) return true;
  }
  return false;
}

/** by the depth and by the copy of the light */
type Bound = WeakMap<Tex, WeakMap<Tex, Binding>>;

export class Pool {
  readonly name = 'pool';
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  /** the graph runs them in the order of what they read and write; `body` stands before the air and `mirror` after it */
  readonly passes: readonly PassDecl<PoolFrame, { readonly texture: object }>[];
  /** false: the browser refused it. The depth `surface` is there all the same, without the water */
  on = true;
  readonly #eg: EngineGpu<'texprep'>; readonly #count: number; readonly #samples: number; readonly #waves: readonly Wave[];
  readonly #frame: StructData; readonly #set: StructData; readonly #frameBuf: Buf; readonly #setBuf: Buf; readonly #things: Record<string, Resource>;
  /** a test. bare: 1 shows the mirrored light alone, 2 a black surface. calm: no ripples */
  readonly tune = { bare: 0, calm: false };
  readonly #body: Draw; readonly #mirror: Draw; readonly #level: Draw | null; readonly #mean: Draw | null;
  #there = false; #shown = false; readonly #moved: boolean; readonly #under: { size: [number, number]; format: string; samples: number }; readonly #targets: { surface: TargetDesc; under: TargetDesc };
  readonly #size = new Float32Array(4); readonly #wave = new Float32Array(4); readonly #haze = new Float32Array(4); readonly #corners: Float32Array;
  readonly #timed: Readonly<Record<'body' | 'mirror', readonly [PassClock, string]>>;
  /** by texture: its view, and what a draw is bound with */
  readonly #views = new WeakMap<Tex, View>(); readonly #levels = new WeakMap<Tex, Binding>(); readonly #means = new WeakMap<Tex, Binding>(); readonly #groups: Bound = new WeakMap(); readonly #mirrors: Bound = new WeakMap();

  constructor(host: PoolHost, docs: readonly PoolDoc[]) {
    const { eg, samples, formats, shared: s } = host, shader = new Shader(eg.raster, host.pack, 'pool'), look = LOOKS[host.tier], many = samples > 1;
    this.#eg = eg; this.#count = Math.min(docs.length, MOST); this.#samples = samples; this.clock = new PassClock(eg, 4, 'pool'); this.#timed = { body: [this.clock, 'body'], mirror: [this.clock, 'mirror'] };
    this.#moved = formats.length > 1; this.#under = { size: [0, 0], format: formats[0]!, samples: 1 }; this.#targets = { surface: this.#under, under: this.#under };
    this.#frame = shader.values('frame'); this.#set = shader.values('pools');
    const uniform = (d: StructData, label: string): Buf => eg.buffer(d.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'pool', label);
    this.#frameBuf = uniform(this.#frame, 'pool frame'); this.#setBuf = uniform(this.#set, 'pool values');
    this.#things = { frame: { buffer: this.#frameBuf }, pools: { buffer: this.#setBuf }, lin: s.lin, shadowMap: s.shadow, shadowSmp: s.shadowSmp, coverTex: s.cover, ...s.gi };
    this.#corners = new Float32Array(this.#count * 12); const waves: Wave[] = []; this.#waves = waves;
    docs.slice(0, MOST).forEach((d, i) => {
      const half = d.size.map((v) => v / 2) as [number, number];
      this.#set.put('at', [...d.at, 0], 0, i); this.#set.put('half', [...half, 0, 0], 0, i); this.#set.put('absorb', [...(d.absorb ?? POOL.absorb), 0], 0, i); this.#set.put('scatter', [...(d.scatter ?? POOL.scatter), 0], 0, i);
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(([x, z], k) => { this.#corners.set([d.at[0] + x! * half[0], d.at[1], d.at[2] + z! * half[1]], (i * 4 + k) * 3); });
      const l = wavesOf(d.ripple?.height ?? POOL.height, d.ripple?.length ?? POOL.length, look.waves, i + 1); for (let k = 0; k < WAVES; k++) waves.push(l[k] ?? { kx: 0, kz: 0, crest: 0, speed: 0, phase: 0 });
    });
    this.#set.put('walk', [look.steps, look.waves, this.#moved ? 1 : 0, THICK]); this.#haze.set(host.haze);
    // the levels go into the depth, and each picture into its target
    this.#body = shader.draw({ label: 'pool body', vertex: 'vs', fragment: many ? 'bodyMs' : this.#moved ? 'bodyMoved' : 'body', targets: formats.map((format) => ({ format })), depth: 'less', samples });
    const mix: Blend = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    this.#mirror = shader.draw({ label: 'pool mirror', vertex: 'vs', fragment: many ? 'mirrorMs' : 'mirror', targets: [{ format: formats[0]!, blend: mix }], depth: 'equal', samples });
    this.#level = many ? shader.draw({ label: 'pool level', vertex: 'vsFull', fragment: 'level', targets: [], depth: 'always', samples }) : null;
    this.#mean = many ? shader.draw({ label: 'pool mean', vertex: 'vsFull', fragment: 'mean', targets: [{ format: formats[0]! }] }) : null;
    this.ready = made(this.#body, this.#mirror, ...[this.#level, this.#mean].filter((d) => d !== null)).then(() => { this.#there = true; });
    const scene = this.#moved ? ['light', 'moved'] : ['light'], lit = ['shadowMap', 'cover', 'gi'];
    this.passes = [
      { name: 'pool body', kind: 'render', reads: ['light', 'depth', ...lit], writes: [...scene, 'surface', 'under'], optional: true, record: (c, t) => { this.record(c, t); } },
      { name: 'pool mirror', kind: 'render', reads: ['light', 'depth', 'surface', ...lit], writes: ['light', 'under'], optional: true, record: (c, t) => { this.recordMirror(c, t); } },
    ];
  }
  /** the transient targets of its passes, for a picture with this depth and this light */
  targets(depth: TargetDesc, light: TargetDesc): { readonly surface: TargetDesc; readonly under: TargetDesc } {
    const u = this.#under; u.size[0] = light.size[0]; u.size[1] = light.size[1]; u.format = light.format; this.#targets.surface = depth; return this.#targets;
  }
  get stats(): { readonly on: boolean; readonly shown: boolean; readonly ms: Readonly<Record<string, number[]>> } { return { on: this.on, shown: this.#shown, ms: this.clock.ms }; }
  dispose(): void { this.#eg.freeOwner('pool'); }

  /** whether a part of a pool can be in the picture: no plane of the view has all four corners of it outside */
  seen(vp: ArrayLike<number>): boolean { return inView(this.#corners, this.#count, vp); }
  #view(t: Tex): View { let v = this.#views.get(t); if (!v) this.#views.set(t, v = viewOf(t)); return v; }
  #with(name: string, t: Tex, d: Draw, label: string): Binding { this.#things[name] = this.#view(t); return d.bind(this.#things, label); }
  /** what the draws of the surface are bound with */
  #bound(of: Bound, d: Draw, depth: Tex, under: Tex): Binding {
    let by = of.get(depth); if (!by) of.set(depth, by = new WeakMap());
    let g = by.get(under); if (!g) { const t = this.#things; t[this.#samples > 1 ? 'depthMs' : 'depthOne'] = this.#view(depth); t['under'] = this.#view(under); by.set(under, g = d.bind(t, 'pool')); }
    return g;
  }
  #values(c: PoolFrame): void {
    const S = this.#set, w = this.#wave, s = this.#size, time = (c.values['eye'] as ArrayLike<number>)[3]!; this.#frame.fill(c.values);
    s[0] = c.size[0]; s[1] = c.size[1]; s[2] = 1 / c.size[0]; s[3] = 1 / c.size[1]; S.put('size', s); this.#haze[3] = this.tune.bare; S.put('haze', this.#haze);
    for (let i = 0; i < ALL; i++) { const v = this.#waves[i]; if (!v) break; w[0] = v.kx; w[1] = v.kz; w[2] = this.tune.calm ? 0 : v.crest; w[3] = phaseAt(v, time); S.put('waves', w, 0, i); }
    this.#eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.#eg.work.write(this.#setBuf, 0, S.bytes);
  }
  /** the light as it is now, one sample a pixel */
  #copy(c: PoolFrame, light: Tex, under: Tex): void {
    const work = this.#eg.work.of(c.frame.encoder), d = this.#mean; if (!d) { work.copyTexture(light, under, c.size); return; }
    let g = this.#means.get(light); if (!g) this.#means.set(light, g = this.#with('lightMs', light, d, 'pool mean'));
    work.fresh('pool mean', this.#view(under)).use(d).run(g, 3).end();
  }

  /** the depth `surface`, and the body of the water where a pool is in view */
  record(c: PoolFrame, target: Target): void {
    const depth = texOf(target('depth')), surface = texOf(target('surface')), work = this.#eg.work.of(c.frame.encoder), d = this.#level; this.clock.begin();
    // (a debug view shows what the draws write, so it has no water over it)
    this.#shown = this.#there && this.on && !((c.values['opts'] as ArrayLike<number>)[1]! > 0.5) && this.seen(c.vp);
    if (!d) work.copyTexture(depth, surface, c.size);
    else if (this.#there) { let g = this.#levels.get(depth); if (!g) this.#levels.set(depth, g = this.#with('depthMs', depth, d, 'pool level')); work.against('pool level', this.#view(surface), null, null).use(d).run(g, 3).end(); }
    if (!this.#shown) return;
    const light = texOf(target('light')), under = texOf(target('under')); this.#values(c); this.#copy(c, light, under);
    work.against('pool body', this.#view(surface), this.#view(light), this.#moved ? this.#view(texOf(target('moved'))) : null, this.#timed.body).use(this.#body).run(this.#bound(this.#groups, this.#body, depth, under), 6, this.#count).end();
  }
  /** what the surface mirrors, over the picture with the air in it */
  recordMirror(c: PoolFrame, target: Target): void {
    if (!this.#shown) return; const depth = texOf(target('depth')), light = texOf(target('light')), under = texOf(target('under')), work = this.#eg.work.of(c.frame.encoder); this.#copy(c, light, under);
    work.against('pool mirror', this.#view(texOf(target('surface'))), this.#view(light), null, this.#timed.mirror).use(this.#mirror).run(this.#bound(this.#mirrors, this.#mirror, depth, under), 6, this.#count).end();
    work.time(this.clock);
  }
}
