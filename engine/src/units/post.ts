// The picture chain after the scene's passes (shaders/post.shade.ts): the draws write light into `formats[0]`; then the temporal
// filter gathers one sample a pixel over the frames (or, without it, the samples of a pixel are put together), and one pass
// puts the result through the tone curve to the canvas. It also gives each frame its shift of a part of a pixel (begin).
import type { EngineGpu } from '../gpu/device.ts';
import type { Shift } from '../frame/uniforms.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';

/** how the edges of the picture are smoothed: `taa` one sample a pixel and the temporal filter, `msaa` four samples a pixel, `none` one sample */
export type Smooth = 'taa' | 'msaa' | 'none';
export const SMOOTH: readonly Smooth[] = ['taa', 'msaa', 'none'];
/** the scene's light: 4 bytes a sample where the device draws into it, else 8. With four samples 8: alpha to coverage (the leaf cards of the LOD files) needs a target with an alpha channel */
export const lightFormat = (smooth: Smooth, caps: { readonly rg11b10: boolean }): GPUTextureFormat => (caps.rg11b10 && smooth !== 'msaa' ? 'rg11b10ufloat' : 'rgba16float');
/** the colour targets of the scene's passes: the light and, for the filter, the wind's part of the motion */
export const sceneFormats = (smooth: Smooth, caps: { readonly rg11b10: boolean }): readonly GPUTextureFormat[] => (smooth === 'taa' ? [lightFormat(smooth, caps), 'rg16float'] : [lightFormat(smooth, caps)]);
const PICTURE: GPUTextureFormat = 'rgb10a2unorm';
/** the bytes that the chain holds between frames for a picture on the screen: the last result and this one */
export const postBytes = (w: number, h: number, smooth: Smooth): number => w * h * 4 * (smooth === 'taa' ? 2 : 1);

/** the n-th number (from 1) of Halton's sequence with this base */
export const halton = (n: number, base: number): number => { let f = 1, r = 0; for (let i = n; i > 0; i = Math.floor(i / base)) { f /= base; r += f * (i % base); } return r; };
/** the shift of frame n of the drawn picture, in its pixels (right, down), within half a pixel; `per`: the screen's pixels over the
 *  drawn ones (a picture that is enlarged needs more places) */
export const shiftOf = (n: number, per = 1): [number, number] => { const k = (n % Math.max(Math.ceil(8 * per), 8)) + 1; return [halton(k, 2) - 0.5, halton(k, 3) - 0.5]; };

type M4 = ArrayLike<number>;
/** a camera's world -> clip in doubles (column-major): its products and its inverse go from one frame to the next */
export const clipOf = (r: readonly number[], u: readonly number[], f: readonly number[], eye: readonly number[], fov: number, aspect: number, near = 0.15, far = 3000): number[] => {
  const k = 1 / Math.tan(fov / 2), z = far / (near - far), d = (a: readonly number[]) => a[0]! * eye[0]! + a[1]! * eye[1]! + a[2]! * eye[2]!, o: number[] = [];
  const rows = [r, u, f], at = [-d(r), -d(u), d(f)];
  for (let c = 0; c < 4; c++) { const x = c < 3 ? rows[0]![c]! : at[0]!, y = c < 3 ? rows[1]![c]! : at[1]!, w = c < 3 ? -rows[2]![c]! : at[2]!; o.push(x * k / aspect, y * k, w * z + (c === 3 ? near * far / (near - far) : 0), -w); }
  return o;
};
export const mul4 = (a: M4, b: M4): number[] => { const o = new Array<number>(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!; return o; };
export const invert4 = (m: M4): number[] => {
  const a = Array.from({ length: 4 }, (_, r) => Array.from({ length: 8 }, (_x, c) => (c < 4 ? m[c * 4 + r]! : c - 4 === r ? 1 : 0)));
  for (let i = 0; i < 4; i++) {
    let p = i; for (let r = i + 1; r < 4; r++) if (Math.abs(a[r]![i]!) > Math.abs(a[p]![i]!)) p = r;
    [a[i], a[p]] = [a[p]!, a[i]!]; const d = a[i]![i]!; for (let c = 0; c < 8; c++) a[i]![c]! /= d;
    for (let r = 0; r < 4; r++) if (r !== i) { const k = a[r]![i]!; if (k) for (let c = 0; c < 8; c++) a[r]![c]! -= k * a[i]![c]!; }
  }
  return Array.from({ length: 16 }, (_, i) => a[i % 4]![4 + (i >> 2)]!);
};

/** what a frame is drawn from, for the filter: the camera's clip (clipOf), its place and direction, the wind's time, the way to the sun */
export interface Shot { readonly clip: readonly number[]; readonly eye: readonly number[]; readonly dir: readonly number[]; readonly fov: number; readonly time: number; readonly sun: readonly number[] }
const angle = (a: readonly number[], b: readonly number[]) => Math.acos(Math.min(1, a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!));
/** whether a frame shows another place, time or light than the one before, so that nothing of that one is of use: a jump of more
 *  than 3 m or 30 degrees, another field of view, the wind's clock set, or the sun set to another place */
export const isCut = (a: Shot, b: Shot): boolean => Math.hypot(a.eye[0]! - b.eye[0]!, a.eye[1]! - b.eye[1]!, a.eye[2]! - b.eye[2]!) > 3 || angle(a.dir, b.dir) > 0.52 || Math.abs(a.fov - b.fov) > 0.02
  || Math.abs(a.time - b.time) > 0.5 || angle(a.sun, b.sun) > 0.02;

/** nothing moved from one frame to the next */
const same = (a: Shot, b: Shot): boolean => a.time === b.time && a.clip.every((x, i) => x === b.clip[i]) && a.sun.every((x, i) => x === b.sun[i]);

export class PostChain {
  readonly ready: Promise<void>;
  readonly formats: readonly GPUTextureFormat[];
  /** the least weight of a frame in the filter's result, how far (sigmas) a colour of the history may lie from the mean round its pixel, how sharp the current frame is read */
  tune = { weight: 0.1, box: 1.25, kernel: 2.29, sharp: 0.35, cubic: 0.8, off: 0.4, hide: 0.2, split: 0.5, wide: 1.5, texture: 1, turn: 1, motion: 1 };
  /** a test: `alone` shows each frame's own samples (their mean over many frames is the picture to compare with), `still` leaves out the shift too */
  test: '' | 'alone' | 'still' = '';
  #prog: RasterProgram; #pipes: Record<'join' | 'fs' | 'plain', GPURenderPipeline> | null = null; #set: StructData; #buf: GPUBuffer; #lin: GPUSampler;
  #tex: GPUTexture[] = []; #views: GPUTextureView[] = []; #size: readonly [number, number] = [0, 0]; #src: readonly [number, number] = [0, 0];
  #n = 0; #at = 0; #still = 0; #last: Shot | null = null; #cut = true; #shot: Shot | null = null; #exposure = 1; #join = new WeakMap<GPUTexture, ({ group: GPUBindGroup; was: GPUTexture | null } | null)[]>(); #plain = new WeakMap<GPUTexture, GPUBindGroup>(); #show: (GPUBindGroup | null)[] = [null, null];

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly o: { smooth: Smooth; canvas: GPUTextureFormat }) {
    const ops = eg.raster, P = this.#prog = new RasterProgram(ops, pack, 'post'), M = P.module, e = this.#entry;
    this.formats = sceneFormats(o.smooth, eg.gpu.caps);
    this.#set = new StructData(structOf(pack, 'post'));
    this.#buf = eg.buffer(this.#set.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'targets', 'post', 'post set');
    this.#lin = eg.nativeSampler('screen');
    const pipe = (entryPoint: string, format: GPUTextureFormat) => ops.renderAsync({ label: 'post ' + entryPoint, layout: 'auto', vertex: { module: M, entryPoint: 'vs', buffers: [] }, fragment: { module: M, entryPoint, targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
    this.ready = Promise.all([pipe(e, PICTURE), pipe('fs', o.canvas), pipe(this.#plainEntry, o.canvas)]).then(([join, fs, plain]) => { this.#pipes = { join, fs, plain }; });
  }
  /** this frame shows nothing of the one before (isCut) */
  get cut(): boolean { return this.#cut; }
  get #entry(): 'blend' | 'gather' | 'copy' { return this.o.smooth === 'taa' ? 'blend' : this.o.smooth === 'msaa' ? 'gather' : 'copy'; }
  get #plainEntry(): 'fsPlainMs' | 'fsPlain' { return this.o.smooth === 'msaa' ? 'fsPlainMs' : 'fsPlain'; }

  /** a frame begins: its shift. `src`: the picture that is drawn, `size`: the picture on the screen */
  begin(src: readonly [number, number], size: readonly [number, number], shot: Shot): Shift {
    if (this.#size[0] !== size[0] || this.#size[1] !== size[1]) {
      for (const t of this.#tex) this.eg.free(t);
      this.#tex = Array.from({ length: this.o.smooth === 'taa' ? 2 : 1 }, (_, k) => this.eg.rawTexture({ size: [...size], format: PICTURE, usage: 16 /* RENDER_ATTACHMENT */ | 4 /* TEXTURE_BINDING */, label: 'picture ' + k }, size[0] * size[1] * 4, 'targets', 'post'));
      this.#views = this.#tex.map((t) => t.createView()); this.#size = [size[0], size[1]]; this.#last = null; this.#join = new WeakMap(); this.#show = [null, null];
    }
    const taa = this.o.smooth === 'taa', per = size[0] * size[1] / (src[0] * src[1]);
    if (this.#src[0] !== src[0] || this.#src[1] !== src[1]) this.#last = null;
    this.#src = [src[0], src[1]]; this.#cut = !taa || !this.#last || isCut(this.#last, shot); this.#shot = shot;
    this.#n++; this.#at = taa ? this.#at ^ 1 : 0;
    // a picture in which nothing moves gathers more and more frames and comes to rest
    this.#still = !this.#cut && same(this.#last!, shot) ? Math.min(this.#still + 1, 40) : 0;
    const rest = Math.max(this.#still - 8, 0);
    const j = taa && this.test !== 'still' ? shiftOf(this.#n, this.test ? 32 : per) : [0, 0] as const, was = this.#cut ? shot : this.#last!;
    const S = this.#set, T = this.tune;
    S.put('back', this.#cut ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] : mul4(was.clip, invert4(shot.clip)));
    S.put('size', [size[0], size[1], 1 / size[0], 1 / size[1]]); S.put('src', [src[0], src[1], 1 / src[0], 1 / src[1]]);
    S.put('jit', [j[0], j[1], this.#cut ? 1 : 0, (this.#n * 0.61803398875) % 1]);
    S.put('hide', [T.hide, T.split, T.wide, 0]);
    S.put('taa', [Math.min(T.weight, 1 / (this.#still + 1)), T.box * (1 + rest / 8), T.kernel, this.test ? 1 : 0]);
    return { ndc: [2 * j[0] / src[0], -2 * j[1] / src[1]], turn: taa && this.test !== 'still' && T.turn ? (this.#n * 0.61803398875) % 1 : 0, texture: taa ? T.texture * Math.sqrt(1 / per) : 1, motion: taa && T.motion > 0, time: was.time, prev: was.clip };
  }
  /** the scene's targets are drawn: put the picture together and show it. `debug`: the draws wrote the screen's colours */
  end(enc: GPUCommandEncoder, t: { light: GPUTexture; depth: GPUTexture | null; depthWas: GPUTexture | null; moved: GPUTexture | null }, canvas: GPUTextureView, look: { exposure: number; toe: number; debug: boolean }): void {
    const P = this.#pipes; if (!P) { enc.beginRenderPass({ label: 'resolve', colorAttachments: [{ view: canvas, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }).end(); return; }
    const S = this.#set, k = this.#at, g = this.#prog;
    S.put('look', [look.exposure, this.#cut ? 1 : look.exposure / this.#exposure, look.toe, look.debug ? 1 : 0]);
    const small = this.#src[0] < this.#size[0];
    S.put('fine', [this.o.smooth === 'taa' && !this.test ? this.tune.sharp : 0, small ? 1 : 1e3, this.tune.cubic, this.tune.off]);
    this.eg.raster.queue.writeBuffer(this.#buf, 0, S.bytes);
    const draw = (label: string, view: GPUTextureView, pipe: GPURenderPipeline, group: GPUBindGroup) => { const p = enc.beginRenderPass({ label, colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }); p.setPipeline(pipe); p.setBindGroup(0, group); p.draw(3); p.end(); };
    const res: Record<string, GPUBindingResource> = { post: { buffer: this.#buf }, lin: this.#lin };
    if (look.debug) {
      let b = this.#plain.get(t.light); if (!b) this.#plain.set(t.light, b = g.group(P.plain, ['vs', this.#plainEntry], { ...res, [this.o.smooth === 'msaa' ? 'hdrMs' : 'hdr']: t.light.createView() }, 'post plain'));
      draw('resolve', canvas, P.plain, b); this.#last = null; return;
    }
    const key = t.depth ?? t.light; let j = this.#join.get(key); if (!j) this.#join.set(key, j = [null, null]);
    if (!j[k] || j[k]!.was !== t.depthWas) j[k] = { was: t.depthWas, group: g.group(P.join, ['vs', this.#entry], { ...res, [this.o.smooth === 'msaa' ? 'hdrMs' : 'hdr']: t.light.createView(), ...(t.depth && t.moved && t.depthWas ? { depthOne: t.depth.createView(), depthWas: t.depthWas.createView(), moved: t.moved.createView(), history: this.#views[k ^ 1]! } : {}) }, 'post ' + this.#entry) };
    draw('filter', this.#views[k]!, P.join, j[k]!.group);
    this.#show[k] ??= g.group(P.fs, ['vs', 'fs'], { ...res, picture: this.#views[k]! }, 'post show');
    draw('resolve', canvas, P.fs, this.#show[k]!);
    this.#last = this.#shot; this.#exposure = look.exposure;
  }
}
