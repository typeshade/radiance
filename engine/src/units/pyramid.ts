// Stage vis: the depth pyramid of the camera's picture (shaders/hzb.shade.ts), for the occlusion culling of the clusters
// (clusters.ts). Level 0 has a power of two texels a side, fewer than the picture has pixels; each texel of each level holds
// the farthest depth of every sample under it. It keeps the camera it was made with: the next frame's first phase asks it
// what lay in sight then.
import type { EngineGpu } from '../gpu/device.ts';
import { TEX, type Binding, type Tex, type View } from '../gpu/handles.ts';
import type { RasterPack } from '../gpu/raster.ts';
import { made, Shader, viewOf, type Commands, type Kernel } from '../gpu/work.ts';

/** the texels of level 0 for a picture: the largest power of two not over its pixels, a side */
export const pyramidSize = (w: number, h: number): [number, number] => [2 ** Math.floor(Math.log2(Math.max(w, 1))), 2 ** Math.floor(Math.log2(Math.max(h, 1)))];
/** the bytes of its levels */
export const pyramidBytes = (w: number, h: number, shifted = false): number => { let [x, y] = pyramidSize(w, h), n = shifted ? x * y * 4 : 0; for (;;) { n += x * y * 4; if (x === 1 && y === 1) return n; x = Math.max(x >> 1, 1); y = Math.max(y >> 1, 1); } };

export class DepthPyramid {
  readonly ready: Promise<void>;
  /** the world -> clip of the picture it holds; null: none yet (a first frame, a new size) */
  vp: Float32Array | null = null;
  size: readonly [number, number] = [0, 0];
  view: View | null = null;
  #pipes: { first: Kernel; next: Kernel; keep: Kernel | null } | null = null;
  #tex: Tex | null = null; #levels: View[] = []; #next: Binding[] = []; #first = new WeakMap<Tex, Binding>();

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly samples: number, /** the picture is shifted from frame to frame (keep) */ readonly shifted = false) {
    const shader = new Shader(eg.raster, pack, 'hzb');
    const P = { first: shader.kernel(samples > 1 ? 'first' : 'firstOne'), next: shader.kernel('next'), keep: shifted ? shader.kernel('keep') : null };
    this.ready = made(P.first, P.next, ...(P.keep ? [P.keep] : [])).then(() => { this.#pipes = P; });
  }
  get live(): boolean { return !!this.#pipes; }
  /** make it for a picture of this size; true: its views are new (bind them again) */
  fit(picture: readonly [number, number]): boolean {
    const [w, h] = pyramidSize(picture[0], picture[1]); if (this.#tex && this.size[0] === w && this.size[1] === h) return false;
    if (this.#tex) this.eg.free(this.#tex);
    const n = Math.log2(Math.max(w, h)) + 1;
    this.#tex = this.eg.rawTexture({ size: [w, h], format: 'r32float', mipLevelCount: n, usage: TEX.READ | TEX.STORAGE | (this.shifted ? TEX.COPY_SRC : 0), label: 'depth pyramid' }, pyramidBytes(w, h), 'targets', 'vis');
    if (this.#held) this.eg.free(this.#held);
    this.#held = this.shifted ? this.eg.rawTexture({ size: [w, h], format: 'r32float', usage: TEX.READ | TEX.COPY_DST, label: 'depth held' }, w * h * 4, 'targets', 'vis') : null; this.#keep = new WeakMap();
    this.size = [w, h]; this.vp = null; this.view = viewOf(this.#tex); this.#first = new WeakMap();
    this.#levels = Array.from({ length: n }, (_, l) => viewOf(this.#tex!, { level: l }));
    this.#next = this.#levels.slice(1).map((dst, l) => this.#pipes!.next.bind({ src: this.#levels[l]!, dst }, 'pyramid level ' + (l + 1)));
    return true;
  }
  #held: Tex | null = null; #keep = new WeakMap<Tex, Binding>();
  /** for the next frame's first phase, from the whole depth of this frame's picture and the last ones' (hzb.shade.ts keep); `cut`: from this one's alone */
  keep(encoder: object, depth: Tex, vp: ArrayLike<number>, cut: boolean): void {
    const P = this.#pipes!, work = this.eg.work.of(encoder);
    if (cut || !P.keep) { this.build(encoder, depth, vp); } else {
      let g = this.#keep.get(depth); if (!g) this.#keep.set(depth, g = P.keep.bind({ depthOne: viewOf(depth), held: viewOf(this.#held!), dst: this.#levels[0]! }, 'pyramid keep'));
      this.#run(work, P.keep, g, 'depth held'); this.vp = Float32Array.from(vp);
    }
    if (this.#held) work.copyTexture(this.#tex!, this.#held, this.size);
  }
  /** from the depth of the picture made with `vp` */
  build(encoder: object, depth: Tex, vp: ArrayLike<number>): void {
    const P = this.#pipes!;
    let g = this.#first.get(depth);
    if (!g) { g = P.first.bind({ [this.samples > 1 ? 'depthMs' : 'depthOne']: viewOf(depth), dst: this.#levels[0]! }, 'pyramid level 0'); this.#first.set(depth, g); }
    this.#run(this.eg.work.of(encoder), P.first, g, 'depth pyramid');
    this.vp = Float32Array.from(vp);
  }
  #run(work: Commands, first: Kernel, g: Binding, label: string): void {
    const P = this.#pipes!, cp = work.compute(label);
    let [w, h] = this.size;
    cp.use(first).run(g, Math.ceil(w / 8), Math.ceil(h / 8));
    cp.use(P.next);
    for (const n of this.#next) { w = Math.max(w >> 1, 1); h = Math.max(h >> 1, 1); cp.run(n, Math.ceil(w / 8), Math.ceil(h / 8)); }
    cp.end();
  }
}
