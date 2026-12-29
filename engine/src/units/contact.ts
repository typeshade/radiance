// What stands within half a metre of the surfaces in the picture (docs/gi.md; shaders/contact.shade.ts): a small picture of how open each point
// is, made from the depth of a frame and read by the draws of the next one. It darkens the light of the volumes (units/gi.ts) and nothing else.
// With shadow=history the same texture also holds, below that picture, the near shadow of the sun over time (docs/sun-shadow.md).
import type { EngineGpu } from '../gpu/device.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, TEX, type Binding, type Buf, type Resource, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Commands, type Kernel } from '../gpu/work.ts';

/** its texels at most: a picture of any size costs the same */
export const NEAR = [960, 540] as const;
/** the texels of the sun's history, below those rows in the same texture (shaders/lib-sun.shade.ts KEPT, KEPT_ROW) */
export const KEPT = [1280, 720] as const;
/** the texture that the draws read, with the room for both */
export const nearAndSun = (eg: EngineGpu<'texprep'>): Tex => eg.rawTexture({ size: [KEPT[0], NEAR[1] + KEPT[1]], format: 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'contact and sun' }, KEPT[0] * (NEAR[1] + KEPT[1]) * 4, 'images', 'shadow');
/** what the sun's history reads: the uniform of the draws, the shadow maps and their sampler */
export interface SunMaps { readonly frame: { readonly buffer: Buf }; readonly shadowMap: View; readonly shadowSmp: Resource }
type Pipes = Record<'first' | 'search' | 'soften', Kernel>;

export class Contact {
  readonly ready: Promise<void>;
  /** strength: 0 none, 1 all of it; reach: metres that are looked at; most: texels at most; keep: the part of the last picture in the sun's history */
  readonly tune = { strength: 1, reach: 0.5, most: 48, keep: 0.5 };
  readonly clock: PassClock; readonly #timed: readonly [PassClock, string];
  #pipes: Pipes | null = null; #set: StructData; #buf: Buf; #other: Tex; #views: readonly [View, View];
  #first = new WeakMap<Tex, Binding>(); #rest: readonly [Binding, Binding] | null = null; #size: readonly [number, number] = [0, 0]; #vp: Float32Array | null = null;
  /** the kernel, and its bindings for a depth: it writes one of two textures of its own and reads the other, in turn */
  #sun: { pipe: Kernel; bind: (depth: Tex) => readonly Binding[] } | null = null; readonly #sunOf = new WeakMap<Tex, readonly Binding[]>(); #turn = 0; #sunny = false;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number, /** what the draws read (giTextures, or nearAndSun) */ out: Tex, /** the sun's history too */ maps?: SunMaps) {
    const shader = new Shader(eg.raster, pack, 'contact'); this.#set = shader.values('near');
    this.#buf = eg.buffer(this.#set.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'gi', 'contact values');
    this.#other = eg.rawTexture({ size: [...NEAR], format: 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'contact work' }, NEAR[0] * NEAR[1] * 4, 'images', 'gi');
    this.#views = [viewOf(out), viewOf(this.#other)]; this.clock = new PassClock(eg, maps ? 2 : 1, 'contact'); this.#timed = [this.clock, 'sun'];
    const P: Pipes = { first: shader.kernel(samples > 1 ? 'first' : 'firstOne'), search: shader.kernel('search'), soften: shader.kernel('soften') }, sun = maps ? shader.kernel(samples > 1 ? 'sun' : 'sunOne') : null;
    if (maps && sun) {
      const own = [0, 1].map((k) => viewOf(eg.rawTexture({ size: [...KEPT], format: 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'sun history ' + k }, KEPT[0] * KEPT[1] * 4, 'images', 'shadow')));
      this.#sun = { pipe: sun, bind: (depth) => [0, 1].map((k) => sun.bind({ near: { buffer: this.#buf }, ...maps, [samples > 1 ? 'depthMs' : 'depthOne']: viewOf(depth), src: own[1 - k]!, again: own[k]!, dst: this.#views[0] }, 'sun history ' + k)) };
    }
    this.ready = made(P.first, P.search, P.soften, ...(sun ? [sun] : [])).then(() => { this.#pipes = P; });
  }
  /** the texture holds the sun's history of the last frame */
  get sunny(): boolean { return this.#sunny; }
  /** the frame's part of the draws' uniform (lib-common.shade.ts Frame) */
  get values(): { nearProj: number[]; near: number[] } { return { nearProj: Array.from(this.#vp ?? new Float32Array(16)), near: [this.#size[0], this.#size[1], this.tune.strength, this.#sunny ? 2 : this.#vp && this.tune.strength > 0 ? 1 : 0] }; }

  /** From the depth of the picture just drawn. vp: its world -> clip; fov: across its height. open: how open each point is. sun: the sun's history */
  record(encoder: object, depth: Tex, o: { readonly vp: ArrayLike<number>; readonly size: readonly [number, number]; readonly fov: number; readonly near: number; readonly far: number }, open = true, sun = false): void {
    const P = this.#pipes, near = open && this.tune.strength > 0, own = sun ? this.#sun : null; this.#sunny = false; if (!P || (!near && !own)) { this.#vp = null; return; }
    const work = this.eg.work.of(encoder), S = this.#set, w = Math.min(NEAR[0], o.size[0]), h = Math.min(NEAR[1], o.size[1]), t = Math.tan(o.fov / 2);
    S.put('size', [w, h, o.size[0], o.size[1]]); S.put('lens', [t * o.size[0] / o.size[1], t, o.near, o.far]); S.put('look', [this.tune.reach, this.tune.most, own ? this.tune.keep : 0, 0]);
    this.eg.work.write(this.#buf, 0, S.bytes); this.clock.begin();
    if (near) this.#open(work, depth, Math.ceil(w / 8), Math.ceil(h / 8));
    if (own) {
      let g = this.#sunOf.get(depth); if (!g) this.#sunOf.set(depth, g = own.bind(depth));
      work.compute('sun', this.#timed).use(own.pipe).run(g[this.#turn ^= 1]!, KEPT[0] / 8, KEPT[1] / 8).end(); this.#sunny = true;
    }
    work.time(this.clock); this.#size = [w, h]; this.#vp = Float32Array.from(o.vp);
  }
  #open(work: Commands, depth: Tex, x: number, y: number): void {
    const P = this.#pipes!, near = { buffer: this.#buf }, [a, b] = this.#views;
    let g = this.#first.get(depth); if (!g) this.#first.set(depth, g = P.first.bind({ near, [this.samples > 1 ? 'depthMs' : 'depthOne']: viewOf(depth), dst: a }, 'contact first'));
    this.#rest ??= [P.search.bind({ near, src: a, dst: b }, 'contact search'), P.soften.bind({ near, src: b, dst: a }, 'contact soften')];
    work.compute('contact', [this.clock, 'contact']).use(P.first).run(g, x, y).use(P.search).run(this.#rest[0], x, y).use(P.soften).run(this.#rest[1], x, y).end();
  }
}
