// What stands within half a metre of the surfaces in the picture (docs/gi.md; shaders/contact.shade.ts): a small picture of how open each point
// is and which way the open part lies, made from the depth of a frame and read by the draws of the next one. It changes the light of the volumes
// (units/gi.ts) and nothing else.
import type { EngineGpu } from '../gpu/device.ts';
import { PassClock } from '../gpu/clock.ts';
import { BUF, TEX, type Binding, type Buf, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Kernel } from '../gpu/work.ts';

/** its texels at most: a picture of any size costs the same */
export const NEAR = [960, 540] as const;
type Pipes = Record<'first' | 'search' | 'soften', Kernel>;

export class Contact {
  readonly ready: Promise<void>;
  /** strength: 0 none, 1 all of it; reach: metres that are looked at; most: texels at most */
  readonly tune = { strength: 1, reach: 0.5, most: 48 };
  readonly clock: PassClock;
  #pipes: Pipes | null = null; #set: StructData; #buf: Buf; #other: Tex; #views: readonly [View, View];
  #first = new WeakMap<Tex, Binding>(); #rest: readonly [Binding, Binding] | null = null; #size: readonly [number, number] = [0, 0]; #vp: Float32Array | null = null;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number, /** what the draws read (giTextures) */ out: Tex) {
    const shader = new Shader(eg.raster, pack, 'contact'); this.#set = shader.values('near');
    this.#buf = eg.buffer(this.#set.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'gi', 'contact values');
    this.#other = eg.rawTexture({ size: [...NEAR], format: 'rg32float', usage: TEX.READ | TEX.STORAGE, label: 'contact work' }, NEAR[0] * NEAR[1] * 8, 'images', 'gi');
    this.#views = [viewOf(out), viewOf(this.#other)]; this.clock = new PassClock(eg, 1, 'contact');
    const P: Pipes = { first: shader.kernel(samples > 1 ? 'first' : 'firstOne'), search: shader.kernel('search'), soften: shader.kernel('soften') };
    this.ready = made(P.first, P.search, P.soften).then(() => { this.#pipes = P; });
  }
  /** the frame's part of the draws' uniform (lib-common.shade.ts Frame) */
  get values(): { nearProj: number[]; near: number[] } { return { nearProj: Array.from(this.#vp ?? new Float32Array(16)), near: [this.#size[0], this.#size[1], this.tune.strength, this.#vp && this.tune.strength > 0 ? 1 : 0] }; }

  /** from the depth of the picture just drawn. vp: its world -> clip; fov: across its height */
  record(encoder: object, depth: Tex, o: { readonly vp: ArrayLike<number>; readonly size: readonly [number, number]; readonly fov: number; readonly near: number; readonly far: number }): void {
    const P = this.#pipes; if (!P || this.tune.strength <= 0) { this.#vp = null; return; }
    const work = this.eg.work.of(encoder), S = this.#set, w = Math.min(NEAR[0], o.size[0]), h = Math.min(NEAR[1], o.size[1]), t = Math.tan(o.fov / 2);
    S.put('size', [w, h, o.size[0], o.size[1]]); S.put('lens', [t * o.size[0] / o.size[1], t, o.near, o.far]); S.put('look', [this.tune.reach, this.tune.most, 0, 0]);
    S.put('proj', o.vp); this.eg.work.write(this.#buf, 0, S.bytes);
    const near = { buffer: this.#buf }, [a, b] = this.#views;
    let g = this.#first.get(depth); if (!g) this.#first.set(depth, g = P.first.bind({ near, [this.samples > 1 ? 'depthMs' : 'depthOne']: viewOf(depth), dst: a }, 'contact first'));
    this.#rest ??= [P.search.bind({ near, src: a, dst: b }, 'contact search'), P.soften.bind({ near, src: b, dst: a }, 'contact soften')];
    this.clock.begin(); const x = Math.ceil(w / 8), y = Math.ceil(h / 8);
    work.compute('contact', [this.clock, 'contact']).use(P.first).run(g, x, y).use(P.search).run(this.#rest[0], x, y).use(P.soften).run(this.#rest[1], x, y).end(); work.time(this.clock);
    this.#size = [w, h]; this.#vp = Float32Array.from(o.vp);
  }
}
