// The light in the air (docs/air.md; shaders/air.shade.ts, lib-air.shade.ts): haze, and the sun's beams in it. Between the scene's passes and the
// picture chain. It holds no earlier frame: a camera and a sun that stand still give the same picture every time.
import type { EngineGpu } from '../gpu/device.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import type { AirDoc, SceneDoc } from '../store/contract.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, TEX, type Binding, type Blend, type Buf, type Format, type Resource, type Smp, type Tex, type View } from '../gpu/handles.ts';
import { made, Shader, viewOf, type Draw, type Kernel } from '../gpu/work.ts';

/** what fills the air: metres and shares (docs/scene.md sky.air) */
export type Medium = Required<AirDoc>;
export const AIR: Medium = { density: 0.01, falloff: 0.035, base: 0, color: [0.96, 0.93, 0.88], forward: 0.6, uneven: 0.35, size: 4, drift: [0.06, 0.015, 0.04], streaks: 0, around: 1, bodies: [], reach: 64, motes: 0 };
/** The one medium of a scene. `sky.air` says it field by field; what it does not say, and a scene with a plain `sky.fog`, have the fog that the draws
 *  put on the surfaces: a density that thins with the height by 0.035 a metre from the lowest ground up, and no unevenness. */
export function mediumOf(sky: SceneDoc['sky'], heightMin: number): Medium {
  const plain: Medium = { ...AIR, base: heightMin, density: sky.fog, uneven: 0 };
  return sky.air ? { ...AIR, base: heightMin, ...sky.air } : plain;
}

/** the shape of the volumes: rays across and down, slices (a multiple of 3, 63 at most), columns of the coarse volume */
export interface Grid { readonly rays: readonly [number, number]; readonly slices: number; readonly wide: readonly [number, number] }
export const GRID: Grid = { rays: [320, 180], slices: 63, wide: [80, 45] };
/** how much thicker the last slices are than the first ones: the logarithm */
const BEND = 3;
/** where slice k begins, along the view (m): lib-air.shade.ts depthOf */
export const depthOfSlice = (k: number, reach: number, slices: number): number => reach * (Math.exp(BEND * k / slices) - 1) / (Math.exp(BEND) - 1);
/** the slice at the depth z, with its fraction: lib-air.shade.ts sliceOf */
export const sliceAt = (z: number, reach: number, slices: number): number => Math.min(Math.max(Math.log(1 + z * (Math.exp(BEND) - 1) / reach) / BEND * slices, 0), slices);
/** the motes of dust: the most of them, the side of their box round the eye (m), the radius of one (m), how bright they are */
const MOTE = { most: 6000, side: 14, radius: 0.0028, light: 3 } as const;
/** the squares of the picture that a ray looks up its end in */
const TILE = 16;
/** GPU bytes of the volumes */
export const airBytes = (g: Grid, size: readonly [number, number]): number => g.rays[0] * g.rays[1] * (8 + 8 * g.slices / 3) + g.wide[0] * g.wide[1] * g.slices * 8 + Math.ceil(size[0] / TILE) * Math.ceil(size[1] / TILE) * 4;

type Names = 'deepen' | 'fill' | 'march' | 'gather';
type Part = 'one' | 'first' | 'rest';
export interface AirLook { readonly on: boolean; readonly medium: Medium }
/** what the volumes are asked with: the frame's own values and the scene's textures */
export interface AirFrame { readonly values: Readonly<Record<string, unknown>>; readonly size: readonly [number, number]; readonly time: number; readonly depth: Tex; readonly light: Tex }
export interface AirShared { readonly shadow: View; readonly cover: View; readonly height: View; readonly gi: Readonly<Record<string, Resource>>; readonly giSmp: Smp; readonly lin: Smp }

export class Air {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  /** numbers: the light of the air is written as numbers (a test); parts: the places of a slice that the density is asked at; steps: above 0 the reference of so many steps a pixel, in place of the volumes */
  readonly tune = { numbers: 0, steps: 0, parts: 2 };
  on = true;
  medium: Medium;
  bytes = 0;
  #comp: Record<Names, Kernel> | null = null; #draw = new Map<string, Draw>(); #frame: StructData; #set: StructData; #frameBuf: Buf; #setBuf: Buf;
  #motes: Draw | null = null; #grid: Grid = GRID; #size: readonly [number, number] = [0, 0]; #held: Tex[] = []; #views: Record<string, View> = {}; #groups = new Map<string, Binding>(); #ofDepth = new WeakMap<Tex, Map<string, Binding>>();
  readonly #make: (entry: string) => Draw;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number, format: Format, readonly shared: AirShared, medium: Medium) {
    const shader = new Shader(eg.raster, pack, 'air'); this.medium = medium;
    this.#frame = shader.values('frame'); this.#set = shader.values('air');
    const uniform = (s: StructData, label: string) => eg.buffer(s.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'air', label);
    this.#frameBuf = uniform(this.#frame, 'air frame'); this.#setBuf = uniform(this.#set, 'air values'); this.clock = new PassClock(eg, 5, 'air');
    const cc = (entry: string) => shader.kernel(entry, 'air ' + entry);
    // the light of the air, and the light that is there times what the air lets through
    const blend: Blend = { color: { srcFactor: 'one', dstFactor: 'src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } };
    this.#make = (fragment) => shader.draw({ label: 'air ' + fragment, vertex: 'vs', fragment, targets: [{ format, blend }], samples, reads: [fragment] });
    const mote = shader.draw({ label: 'air motes', vertex: this.#moteVs, fragment: 'mote', targets: [{ format, blend }], samples, reads: [this.#moteVs] });
    const comp = { deepen: cc(samples > 1 ? 'deepen' : 'deepenOne'), fill: cc('fill'), march: cc('march'), gather: cc('gather') }, draws = this.#draws.map((e) => [e, this.#make(e)] as const);
    this.ready = made(comp.deepen, comp.fill, comp.march, comp.gather, mote, ...draws.map(([, d]) => d)).then(() => { this.#comp = comp; this.#motes = mote; for (const [e, d] of draws) this.#draw.set(e, d); });
  }
  get #draws(): readonly Part[] { return this.samples > 1 ? ['first', 'rest'] : ['one']; }
  get #moteVs(): 'moteMs' | 'moteOne' { return this.samples > 1 ? 'moteMs' : 'moteOne'; }
  get #walked(): boolean { return this.tune.steps > 0; }
  /** whether a frame is lit by it now: the draws leave their own fog out then */
  get lit(): boolean { return this.on && !!this.#comp && (this.medium.density > 0 || this.medium.bodies.length > 0); }
  /** the shape of the volumes (a test, to measure another) */
  get grid(): Grid { return this.#grid; }
  set grid(g: Grid) { this.#grid = g; this.#size = [0, 0]; }
  /** the reference's pipelines are made when it is asked for */
  async walkable(): Promise<void> { await Promise.all(this.#draws.map(async (e) => { if (this.#draw.has(e + 'Walked')) return; const d = this.#make(e + 'Walked'); await d.ready; this.#draw.set(e + 'Walked', d); })); }

  #shape(size: readonly [number, number]): void {
    if (size[0] === this.#size[0] && size[1] === this.#size[1]) return;
    for (const t of this.#held) this.eg.free(t); this.#groups.clear(); this.#ofDepth = new WeakMap(); this.#size = [size[0], size[1]];
    const g = this.#grid, [x, y] = g.rays, [u, v] = g.wide;
    const tex = (label: string, s: [number, number, number], format: Format, one: number): View => {
      const t = this.eg.rawTexture({ size: s, format, usage: TEX.READ | TEX.STORAGE, label: 'air ' + label }, s[0] * s[1] * s[2] * one, 'targets', 'air'); this.#held.push(t);
      return viewOf(t, { dimension: label === 'wide' || label === 'sun' ? '2d-array' : '2d' });
    };
    this.#held = []; this.#views = { deep: tex('deep', [Math.ceil(size[0] / TILE), Math.ceil(size[1] / TILE), 1], 'r32float', 4), wide: tex('wide', [u, v, g.slices], 'rgba16float', 8), lit: tex('lit', [x, y, 1], 'rg32uint', 8), sun: tex('sun', [x, y, g.slices / 3], 'rgba16float', 8) };
    this.bytes = airBytes(g, size);
  }
  /** the values of the shader's Air */
  #put(size: readonly [number, number], time: number): void {
    const m = this.medium, S = this.#set, g = this.#grid;
    S.put('dust', [m.density, Math.max(m.falloff, 0), m.base, m.uneven]); S.put('glow', [...m.color, m.forward]);
    S.put('drift', [...m.drift.map((v) => -v * time), Math.max(m.size, 0.1)]); S.put('grid', [...g.rays, m.reach, g.slices]);
    S.put('wide', [...g.wide, BEND, 1 / (Math.exp(BEND) - 1)]); S.put('size', [size[0], size[1], 1 / size[0], 1 / size[1]]); S.put('test', [this.tune.numbers, this.tune.steps, 0, 0]); S.put('mote', [MOTE.side, MOTE.radius, MOTE.light, time]); S.put('look', [m.around, m.streaks, m.bodies.length, this.tune.parts]);
    m.bodies.forEach((b, i) => { S.put('bodyAt', [...b.at, b.density], 0, i); S.put('bodySize', [...b.size.map((v) => 1 / Math.max(v, 0.1)), 0], 0, i); });
    this.eg.work.write(this.#setBuf, 0, S.bytes);
  }

  record(encoder: object, f: AirFrame): void {
    const P = this.#comp; if (!P || !this.lit) return;
    const walk = this.#walked && this.#draws.every((e) => this.#draw.has(e + 'Walked')); this.#shape(f.size);
    for (const x of this.#frame.layout.fields) { const v = f.values[x.name] as ArrayLike<number> | undefined; if (v) this.#frame.put(x.name, v); }
    this.eg.work.write(this.#frameBuf, 0, this.#frame.bytes); this.#put(f.size, f.time);
    const work = this.eg.work.of(encoder), V = this.#views, s = this.shared, g = this.#grid;
    const res: Record<string, Resource> = { frame: { buffer: this.#frameBuf }, air: { buffer: this.#setBuf }, shadowMap: s.shadow, coverTex: s.cover, heightTex: s.height, ...s.gi, giSmp: s.giSmp, lin: s.lin, deepW: V['deep']!, deepR: V['deep']!, wideW: V['wide']!, wideR: V['wide']!, litW: V['lit']!, litR: V['lit']!, sunW: V['sun']!, sunR: V['sun']! };
    const depthName = this.samples > 1 ? 'depthMs' : 'depthOne';
    let own = this.#ofDepth.get(f.depth); if (!own) this.#ofDepth.set(f.depth, own = new Map());
    const bound = (entry: string, step: Kernel | Draw, ofDepth: boolean): Binding => {
      const m = ofDepth ? own! : this.#groups; let x = m.get(entry); if (!x) m.set(entry, x = step.bind(ofDepth ? { ...res, [depthName]: viewOf(f.depth) } : res, 'air ' + entry)); return x;
    };
    this.clock.begin();
    if (!walk) for (const [name, entry, x, y] of [['deepen', this.samples > 1 ? 'deepen' : 'deepenOne', f.size[0] / TILE, f.size[1] / TILE], ['fill', 'fill', ...g.wide], ['march', 'march', ...g.rays], ['gather', 'gather', ...g.rays]] as const) {
      work.compute('air ' + name, [this.clock, name]).use(P[name]).run(bound(entry, P[name], name === 'deepen'), Math.ceil(x / 8), Math.ceil(y / 8)).end();
    }
    const rp = work.over('air picture', viewOf(f.light), [this.clock, 'picture']);
    for (const e of this.#draws) { const k = walk ? e + 'Walked' : e, p = this.#draw.get(k)!; rp.use(p).run(bound(k, p, true), 3); }
    const n = this.tune.numbers ? 0 : Math.round(MOTE.most * this.medium.motes); if (n && this.#motes) { rp.use(this.#motes).run(bound(this.#moteVs, this.#motes, true), 6, n); }
    rp.end(); work.time(this.clock);
  }
}
