// The picture chain after the scene's passes (shaders/post.shade.ts): the draws write light into `formats[0]`; then the temporal
// filter gathers one sample a pixel over the frames (or, without it, the samples of a pixel are put together), and one pass
// puts the result through the tone curve to the canvas. It also gives each frame its shift of a part of a pixel (begin).
import type { EngineGpu } from '../gpu/device.ts';
import type { Shift } from '../frame/uniforms.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';

/** how the edges of the picture are smoothed: `taa` one sample a pixel and the temporal filter, `msaa` four samples a pixel, `none` one sample */
export type Smooth = 'taa' | 'msaa' | 'none';
export const SMOOTH: readonly Smooth[] = ['taa', 'msaa', 'none'];
/** the scene's light: 4 bytes a sample where the device draws into it, else 8 */
export const lightFormat = (caps: { readonly rg11b10: boolean }): GPUTextureFormat => (caps.rg11b10 ? 'rg11b10ufloat' : 'rgba16float');
/** the colour targets of the scene's passes: the light and, for the filter, the wind's part of the motion */
export const sceneFormats = (smooth: Smooth, caps: { readonly rg11b10: boolean }): readonly GPUTextureFormat[] => (smooth === 'taa' ? [lightFormat(caps), 'rg16float'] : [lightFormat(caps)]);
const PICTURE: GPUTextureFormat = 'rgb10a2unorm';
/** the bytes that the chain holds between frames for a picture on the screen: the last result and this one */
export const postBytes = (w: number, h: number, smooth: Smooth): number => w * h * 4 * (smooth === 'taa' ? 2 : 1) + glowSizes(w, h).reduce((a, [x, y]) => a + x * y * 4, 0);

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

/** How bright the picture is shown. `fixed`: this exposure (1: the light as it is). Else the engine measures the light of the
 *  picture: `min`, `max`: the least and the most exposure, `stops`: brighter or darker than it would be. */
export interface Exposure { readonly fixed?: number; readonly min?: number; readonly max?: number; readonly stops?: number; readonly local?: Partial<typeof LOCAL> }
/** the measured exposure, in stops: for a picture whose mean luminance is 1, the share of a change of the light it takes up, the
 *  difference it leaves alone, and the seconds it takes toward a brighter and a darker picture */
export const EYE = { min: 0.65, max: 16, key: -1, share: 0.55, band: 0.12, up: 1.2, down: 0.5 };
/** the local exposure: the contrast of a picture of normal range, how much of its depth a deep shade and a light far over the middle lose (0..1), the
 *  strength of the detail (1: as it is) */
export const LOCAL = { contrast: 0.4, shade: 0.85, light: 0.6, detail: 1.15 };
/** its coarse light: places across and down, and layers of a stop */
export const CELLS = [32, 18, 16] as const;
/** the levels of the bloom under a quarter of the picture's side */
const GLOW = 5;
export const glowSizes = (w: number, h: number): [number, number][] => Array.from({ length: GLOW }, (_, k) => [Math.max(w >> (k + 2), 1), Math.max(h >> (k + 2), 1)]);

/** what a frame is drawn from, for the filter: the camera's clip (clipOf), its place and direction, the wind's time, the way to the sun */
export interface Shot { readonly clip: readonly number[]; readonly eye: readonly number[]; readonly dir: readonly number[]; readonly fov: number; readonly time: number; readonly sun: readonly number[]; /** nothing is on its way that would change the picture: no file, no other cut, no switch */ readonly still?: boolean }
const angle = (a: readonly number[], b: readonly number[]) => Math.acos(Math.min(1, a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!));
/** whether a frame shows another place, time or light than the one before, so that nothing of that one is of use: a jump of more
 *  than 3 m or 30 degrees, another field of view, the wind's clock set, or the sun set to another place */
export const isCut = (a: Shot, b: Shot): boolean => Math.hypot(a.eye[0]! - b.eye[0]!, a.eye[1]! - b.eye[1]!, a.eye[2]! - b.eye[2]!) > 3 || angle(a.dir, b.dir) > 0.52 || Math.abs(a.fov - b.fov) > 0.02
  || Math.abs(a.time - b.time) > 0.5 || angle(a.sun, b.sun) > 0.02;

/** nothing moved from one frame to the next */
const same = (a: Shot, b: Shot): boolean => b.still !== false && a.time === b.time && a.clip.every((x, i) => x === b.clip[i]) && a.sun.every((x, i) => x === b.sun[i]);

export class PostChain {
  readonly ready: Promise<void>;
  readonly formats: readonly GPUTextureFormat[];
  /** the least weight of a frame in the filter's result, how far (sigmas) a colour of the history may lie from the mean round its pixel (`beside`: the same next to where a nearer thing was), how sharp the current frame is read */
  tune = { weight: 0.07, box: 3, kernel: 3, sharp: 0.25, cubic: 0.6, off: 0.3, hide: 0.1, split: 0.5, wide: 1.5, rest: 1, calm: 0.25, slow: 1, beside: 1, young: 0.5, texture: 1, turn: 1, motion: 1, bloom: 0.05, color: 1.2, old: 0, expo: 0, coded: 0, mid: -2.7, under: 2.4, over: 1.5, local: 1, ...LOCAL, ...EYE };
  /** a test: `alone` shows each frame's own samples (their mean over many frames is the picture to compare with), `still` leaves out the shift too */
  test: '' | 'alone' | 'still' = '';
  #prog: RasterProgram; #pipes: Record<'join' | 'fs' | 'plain' | 'first' | 'shrink' | 'widen', GPURenderPipeline> | null = null; #set: StructData; #buf: GPUBuffer; #lin: GPUSampler;
  #meter: { count: GPUComputePipeline; adapt: GPUComputePipeline; cells: GPUComputePipeline; soften: GPUComputePipeline } | null = null; #bins: GPUBuffer; #eye: GPUBuffer; #count = new WeakMap<GPUTexture, GPUBindGroup>(); #adapt: GPUBindGroup | null = null; #at0 = 0;
  #cells: readonly GPUTextureView[]; #near: readonly GPUBindGroup[] = [];
  #glow: GPUTexture[] = []; #glowViews: GPUTextureView[] = []; #first: (GPUBindGroup | null)[] = [null, null]; #down: GPUBindGroup[] = []; #up: GPUBindGroup[] = [];
  #tex: GPUTexture[] = []; #views: GPUTextureView[] = []; #size: readonly [number, number] = [0, 0]; #src: readonly [number, number] = [0, 0];
  #n = 0; #at = 0; #still = 0; #last: Shot | null = null; #cut = true; #shot: Shot | null = null; #join = new WeakMap<GPUTexture, ({ group: GPUBindGroup; was: GPUTexture | null } | null)[]>(); #plain = new WeakMap<GPUTexture, GPUBindGroup>(); #show: (GPUBindGroup | null)[] = [null, null];

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly o: { smooth: Smooth; canvas: GPUTextureFormat; exposure?: Exposure; bloom?: number }) {
    const ops = eg.raster, P = this.#prog = new RasterProgram(ops, pack, 'post'), M = P.module, e = this.#entry;
    this.formats = sceneFormats(o.smooth, eg.gpu.caps);
    this.#set = new StructData(structOf(pack, 'post'));
    this.#buf = eg.buffer(this.#set.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'targets', 'post', 'post set');
    this.#lin = eg.nativeSampler('screen');
    this.#bins = eg.buffer(256, 128 /* STORAGE */, 'targets', 'post', 'light histogram');
    this.#eye = eg.buffer(16, 128 /* STORAGE */ | 4 /* COPY_SRC */, 'targets', 'post', 'exposure');
    this.#cells = ['work', 'light'].map((n) => eg.rawTexture({ size: [CELLS[0], CELLS[1] * CELLS[2]], format: 'rgba16float', usage: 4 | 8 /* TEXTURE_BINDING, STORAGE_BINDING */, label: 'local exposure ' + n }, CELLS[0] * CELLS[1] * CELLS[2] * 8, 'targets', 'post').createView());
    const x = o.exposure ?? {}; Object.assign(this.tune, { expo: x.fixed ?? 0, min: x.min ?? EYE.min, max: x.max ?? EYE.max, key: EYE.key + (x.stops ?? 0), ...(o.bloom !== undefined ? { bloom: o.bloom } : {}), ...x.local });
    const glow = lightFormat(eg.gpu.caps), mix: GPUBlendState = { color: { srcFactor: 'constant', dstFactor: 'one-minus-constant' }, alpha: { srcFactor: 'one', dstFactor: 'zero' } };
    const cc = (entryPoint: string) => ops.computeAsync({ label: 'post ' + entryPoint, layout: 'auto', compute: { module: M, entryPoint } });
    const pipe = (entryPoint: string, format: GPUTextureFormat, blend?: GPUBlendState) => ops.renderAsync({ label: 'post ' + entryPoint, layout: 'auto', vertex: { module: M, entryPoint: 'vs', buffers: [] }, fragment: { module: M, entryPoint, targets: [{ format, ...(blend ? { blend } : {}) }] }, primitive: { topology: 'triangle-list' } });
    this.ready = Promise.all([pipe(e, PICTURE), pipe('fs', o.canvas), pipe(this.#plainEntry, o.canvas), pipe('shrinkFirst', glow), pipe('shrink', glow), pipe('widen', glow, mix), cc(this.#meterEntry), cc('adapt'), cc('cells'), cc('soften')]).then(([join, fs, plain, first, shrink, widen, count, adapt, cells, soften]) => { this.#pipes = { join, fs, plain, first, shrink, widen }; this.#meter = { count, adapt, cells, soften }; });
  }
  /** this frame shows nothing of the one before (isCut) */
  get cut(): boolean { return this.#cut; }
  get #entry(): 'blend' | 'gather' | 'copy' { return this.o.smooth === 'taa' ? 'blend' : this.o.smooth === 'msaa' ? 'gather' : 'copy'; }
  get #plainEntry(): 'fsPlainMs' | 'fsPlain' { return this.o.smooth === 'msaa' ? 'fsPlainMs' : 'fsPlain'; }

  get #meterEntry(): 'meterMs' | 'meter' { return this.o.smooth === 'msaa' ? 'meterMs' : 'meter'; }
  /** the buffer of the exposure: now, over the last frame's, the mean log2 luminance, log2 of now (a test reads it) */
  get eye(): GPUBuffer { return this.#eye; }

  /** a frame begins: its shift. `src`: the picture that is drawn, `size`: the picture on the screen */
  begin(src: readonly [number, number], size: readonly [number, number], shot: Shot): Shift {
    if (this.#size[0] !== size[0] || this.#size[1] !== size[1]) {
      for (const t of [...this.#tex, ...this.#glow]) this.eg.free(t);
      this.#tex = Array.from({ length: this.o.smooth === 'taa' ? 2 : 1 }, (_, k) => this.eg.rawTexture({ size: [...size], format: PICTURE, usage: 16 /* RENDER_ATTACHMENT */ | 4 /* TEXTURE_BINDING */, label: 'picture ' + k }, size[0] * size[1] * 4, 'targets', 'post'));
      this.#views = this.#tex.map((t) => t.createView()); this.#size = [size[0], size[1]]; this.#last = null; this.#join = new WeakMap(); this.#show = [null, null]; this.#first = [null, null]; this.#down = []; this.#up = []; this.#near = [];
      this.#glow = glowSizes(size[0], size[1]).map(([w, h], k) => this.eg.rawTexture({ size: [w, h], format: lightFormat(this.eg.gpu.caps), usage: 16 | 4, label: 'bloom ' + k }, w * h * (this.eg.gpu.caps.rg11b10 ? 4 : 8), 'targets', 'post'));
      this.#glowViews = this.#glow.map((t) => t.createView());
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
    S.put('hide', [T.hide, T.split, T.wide, T.rest * Math.min(rest / 8, 1)]); // (a camera that turns and stays where it is uncovers nothing: only a walk ends the calm)
    const walk = Math.hypot(...[0, 1, 2].map((i) => shot.eye[i]! - was.eye[i]!)); S.put('calm', [T.calm, T.slow / Math.max(Math.min(walk / 0.01, 1), 0.01), T.young * Math.min(angle(was.dir, shot.dir) / shot.fov * size[1] / 4, 1), Math.min(T.beside, T.box)]); // (a turn brings a band of new places in at one side of the picture)
    S.put('taa', [Math.min(T.weight, 1 / (this.#still + 1)), T.box * (1 + rest / 8), T.kernel, this.test ? 1 : 0]);
    return { ndc: [2 * j[0] / src[0], -2 * j[1] / src[1]], turn: taa && this.test !== 'still' && T.turn ? ((T.turn > 1 ? this.#n % T.turn : this.#n) * 0.61803398875) % 1 : 0, texture: taa ? T.texture * Math.sqrt(1 / per) : 1, motion: taa && T.motion > 0, time: was.time, prev: was.clip };
  }
  /** the scene's targets are drawn: put the picture together and show it. `debug`: the draws wrote the screen's colours */
  end(enc: GPUCommandEncoder, t: { light: GPUTexture; depth: GPUTexture | null; depthWas: GPUTexture | null; moved: GPUTexture | null }, canvas: GPUTextureView, look: { exposure: number; toe: number; debug: boolean; now: number }): void {
    const P = this.#pipes; if (!P) { enc.beginRenderPass({ label: 'resolve', colorAttachments: [{ view: canvas, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }).end(); return; }
    const S = this.#set, k = this.#at, g = this.#prog;
    // the exposure: the scene's or the host's own number, with the old tone curve the one of the old rule, or the metered one
    const T = this.tune, fixed = T.old ? look.exposure : T.expo, dt = Math.min(Math.max((look.now - this.#at0) / 1000, 0), 0.25), go = (s: number) => 1 - Math.exp(-dt / s); this.#at0 = look.now;
    S.put('look', [T.bloom, T.old ? 0 : T.color, look.toe, T.coded]);
    S.put('eye', fixed > 0 ? [Math.log2(fixed), Math.log2(fixed), 1, 1] : [Math.log2(T.min), Math.log2(T.max), go(T.up), go(T.down)]);
    S.put('key', [T.key, T.share, fixed > 0 ? 0 : T.band, this.#shot && this.#last && !isCut(this.#last, this.#shot) ? 0 : 1]);
    const near = T.local > 0 && !T.old && !T.coded; S.put('near', [T.contrast, T.shade, T.light, T.detail]); S.put('zone', [T.mid, T.under, T.over, near ? 1 : 0]);
    const small = this.#src[0] < this.#size[0];
    S.put('fine', [this.o.smooth === 'taa' && !this.test ? this.tune.sharp : 0, small ? 1 : 1e3, this.tune.cubic, this.tune.off]);
    this.eg.raster.queue.writeBuffer(this.#buf, 0, S.bytes);
    const draw = (label: string, view: GPUTextureView, pipe: GPURenderPipeline, group: GPUBindGroup) => { const p = enc.beginRenderPass({ label, colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }); p.setPipeline(pipe); p.setBindGroup(0, group); p.draw(3); p.end(); };
    const over = (label: string, view: GPUTextureView, pipe: GPURenderPipeline, group: GPUBindGroup) => { const p = enc.beginRenderPass({ label, colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }] }); p.setPipeline(pipe); p.setBlendConstant([0.6, 0.6, 0.6, 0]); p.setBindGroup(0, group); p.draw(3); p.end(); };
    const res: Record<string, GPUBindingResource> = { post: { buffer: this.#buf }, lin: this.#lin };
    if (look.debug) {
      let b = this.#plain.get(t.light); if (!b) this.#plain.set(t.light, b = g.group(P.plain, ['vs', this.#plainEntry], { ...res, [this.o.smooth === 'msaa' ? 'hdrMs' : 'hdr']: t.light.createView() }, 'post plain'));
      draw('resolve', canvas, P.plain, b); this.#last = null; return;
    }
    this.#measure(enc, t.light, res);
    const key = t.depth ?? t.light; let j = this.#join.get(key); if (!j) this.#join.set(key, j = [null, null]);
    if (!j[k] || j[k]!.was !== t.depthWas) j[k] = { was: t.depthWas, group: g.group(P.join, ['vs', this.#entry], { ...res, eyeR: { buffer: this.#eye }, [this.o.smooth === 'msaa' ? 'hdrMs' : 'hdr']: t.light.createView(), ...(t.depth && t.moved && t.depthWas ? { depthOne: t.depth.createView(), depthWas: t.depthWas.createView(), moved: t.moved.createView(), history: this.#views[k ^ 1]! } : {}) }, 'post ' + this.#entry) };
    draw('filter', this.#views[k]!, P.join, j[k]!.group);
    const V = this.#glowViews;
    if (T.bloom > 0 || near) {
      this.#first[k] ??= g.group(P.first, ['vs', 'shrinkFirst'], { ...res, picture: this.#views[k]! }, 'bloom first');
      if (!this.#down.length) { this.#down = V.slice(1).map((_, i) => g.group(P.shrink, ['vs', 'shrink'], { ...res, src: V[i]! }, 'bloom down')); this.#up = V.slice(1).map((v) => g.group(P.widen, ['vs', 'widen'], { ...res, src: v }, 'bloom up')); }
      const n = T.bloom > 0 ? V.length : 2;
      draw('bloom', V[0]!, P.first, this.#first[k]!);
      for (let i = 1; i < n; i++) draw('bloom', V[i]!, P.shrink, this.#down[i - 1]!);
      if (near) this.#surround(enc, V[1]!, res);
      if (T.bloom > 0) for (let i = n - 2; i >= 0; i--) over('bloom', V[i]!, P.widen, this.#up[i]!);
    }
    this.#show[k] ??= g.group(P.fs, ['vs', 'fs'], { ...res, picture: this.#views[k]!, glow: this.#glowViews[0]!, eyeR: { buffer: this.#eye }, cellsR: this.#cells[1]! }, 'post show');
    draw('resolve', canvas, P.fs, this.#show[k]!);
    this.#last = this.#shot;
  }
  /** the coarse light for the local exposure and what it changes, from the picture at an eighth of its side */
  #surround(enc: GPUCommandEncoder, small: GPUTextureView, res: Record<string, GPUBindingResource>): void {
    const P = this.#meter!, [work, light] = this.#cells;
    if (!this.#near.length) this.#near = [this.#prog.group(P.cells, ['cells'], { ...res, src: small, cellsW: work! }, 'local exposure cells'), this.#prog.group(P.soften, ['soften'], { ...res, eyeR: { buffer: this.#eye }, cellsR: work!, cellsW: light! }, 'local exposure soften')];
    const p = enc.beginComputePass({ label: 'local' }); p.setPipeline(P.cells); p.setBindGroup(0, this.#near[0]!); p.dispatchWorkgroups(CELLS[0] / 8, CELLS[1] / 2); p.setPipeline(P.soften); p.setBindGroup(0, this.#near[1]!); p.dispatchWorkgroups(CELLS[0] / 8, CELLS[1] / 2); p.end();
  }
  /** the exposure of this frame, from its own light, before it is gathered: the first frame of another place is exposed right */
  #measure(enc: GPUCommandEncoder, light: GPUTexture, res: Record<string, GPUBindingResource>): void {
    const P = this.#meter!, g = this.#prog, e = this.#meterEntry;
    let c = this.#count.get(light); if (!c) this.#count.set(light, c = g.group(P.count, [e], { ...res, bins: { buffer: this.#bins }, [e === 'meterMs' ? 'hdrMs' : 'hdr']: light.createView() }, 'post meter'));
    this.#adapt ??= g.group(P.adapt, ['adapt'], { ...res, bins: { buffer: this.#bins }, eyeW: { buffer: this.#eye } }, 'post adapt');
    const p = enc.beginComputePass({ label: 'exposure' }); p.setPipeline(P.count); p.setBindGroup(0, c); p.dispatchWorkgroups(20, 12); p.setPipeline(P.adapt); p.setBindGroup(0, this.#adapt); p.dispatchWorkgroups(1); p.end();
  }
}
