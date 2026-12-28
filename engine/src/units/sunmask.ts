// The sun on the ground (docs/sunmask.md; shaders/sunmask.shade.ts): each time the near shadow map is drawn, how much of the sun the ground
// under it gets, with the blur that the sun's width gives, in the plane of the map. The draws of the ground read the mask of this map and of the
// one before, by the share that CascadeTurns says, so the shadows move in every frame while the map is drawn in its turns.
import type { EngineGpu } from '../gpu/device.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from '../gpu/raster.ts';
import { ANGLE, BACK, type Blend } from '../frame/cascades.ts';
import { basis } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';
import { PassClock } from './clock.ts';

/** the ground's depth: samples a side of the map */
const FLOOR = 256;
type Names = 'floorOf' | 'casters' | 'spread' | 'ground';
export interface SunMaskShared { readonly shadow: GPUTextureView; readonly height: GPUTextureView; /** metres across the terrain */ readonly size: number }
/** what the draws bind: `ground` the draws of the ground (terrain.shade.ts, sand.shade.ts), `mesh` all others (mesh.shade.ts) */
export interface SunViews { readonly ground: { readonly sunTex: GPUTextureView }; readonly mesh: { readonly softTex: GPUTextureView; readonly floorTex: GPUTextureView; readonly shadowTexels: GPUTextureView } }
export interface SunTextures { readonly side: number; readonly bytes: number; readonly tex: Readonly<Record<'floor' | 'casters' | 'soft' | 'ground', GPUTexture>>; readonly views: SunViews }
/** the masks of two near maps, of `side` texels each, and the steps between. shadow: the map's own texture */
export function sunTextures(eg: EngineGpu<'texprep'>, side: number, shadow: GPUTextureView): SunTextures {
  const half = side / 2, tex = (label: string, s: number, layers: number, format: GPUTextureFormat, one: number) => eg.rawTexture({ size: [s, s, layers], format, usage: 4 | 16 /* TEXTURE_BINDING, RENDER_ATTACHMENT */, label: 'sun mask ' + label }, s * s * layers * one, 'shadow', 'sunmask');
  const t = { floor: tex('floor', FLOOR, 1, 'r32float', 4), casters: tex('casters', half, 1, 'rgba8unorm', 4), soft: tex('soft', half, 2, 'rgba8unorm', 4), ground: tex('ground', side, 2, 'r8unorm', 1) }, all = (x: GPUTexture) => x.createView({ dimension: '2d-array' });
  return { side, bytes: FLOOR * FLOOR * 4 + half * half * 12 + side * side * 2, tex: t, views: { ground: { sunTex: all(t.ground) }, mesh: { softTex: all(t.soft), floorTex: t.floor.createView(), shadowTexels: shadow } } };
}

/** The part of the map (0..1: x0, y0, x1, y1) under the ground that camera `cam` may show up to `reach` metres away, in the picture that the map's casters are chosen for. vp: world -> clip of the map */
export function boxOf(cam: Camera, vp: ArrayLike<number>, reach: number): [number, number, number, number] {
  const b = basis(cam.yaw, cam.pitch), t = Math.tan(cam.fov / 2), w = Math.tan(Math.min(Math.atan(t) + ANGLE, 1.5)), v = Math.tan(Math.min(Math.atan(t * cam.aspect) + ANGLE, 1.5));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const put = (p: readonly number[]) => { const x = vp[0]! * p[0]! + vp[4]! * p[1]! + vp[8]! * p[2]! + vp[12]!, y = vp[1]! * p[0]! + vp[5]! * p[1]! + vp[9]! * p[2]! + vp[13]!; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); };
  put(cam.pos);
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) { const d = [0, 1, 2].map((k) => b.f[k]! + b.r[k]! * v * i / 2 + b.u[k]! * w * j / 2), l = reach / Math.hypot(...d); put(d.map((q, k) => cam.pos[k]! + q * l)); }
  const m = (2 * BACK + 0.02 * reach) * Math.hypot(vp[0]!, vp[4]!, vp[8]!), c = (q: number) => Math.min(Math.max(q, 0), 1);
  return [c((x0 - m) * 0.5 + 0.5), c(0.5 - (y1 + m) * 0.5), c((x1 + m) * 0.5 + 0.5), c(0.5 - (y0 - m) * 0.5)];
}

export class SunMask {
  readonly ready: Promise<void>;
  readonly clock: PassClock;
  on = true;
  /** how wide the sun is (1: as it is), and how far over the ground (m, up the ray) a caster begins */
  readonly tune = { wide: 1, lift: 0.1 };
  #prog: RasterProgram; #pipes: Record<Names, GPURenderPipeline> | null = null; #set: StructData; #buf: GPUBuffer; #to: Record<Names, readonly GPUTextureView[]>; #groups: Record<Names, GPUBindGroup> | null = null;
  #now = 0; #made = false;

  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, readonly out: SunTextures, readonly shared: SunMaskShared) {
    const ops = eg.raster, P = this.#prog = new RasterProgram(ops, pack, 'sunmask'), M = P.module, one = (t: GPUTexture, baseArrayLayer: number) => t.createView({ dimension: '2d', baseArrayLayer, arrayLayerCount: 1 }), both = (t: GPUTexture) => [one(t, 0), one(t, 1)];
    this.#set = new StructData(structOf(pack, 'sun')); this.#buf = eg.buffer(this.#set.layout.size, 64 /* UNIFORM */ | 8 /* COPY_DST */, 'shadow', 'sunmask', 'sun mask values');
    this.#to = { floorOf: [out.views.mesh.floorTex], casters: [out.tex.casters.createView()], spread: both(out.tex.soft), ground: both(out.tex.ground) }; this.clock = new PassClock(eg, 4, 'sun mask');
    const pipe = (entryPoint: Names, format: GPUTextureFormat) => ops.renderAsync({ label: 'sun mask ' + entryPoint, layout: 'auto', vertex: { module: M, entryPoint: 'vs', buffers: [] }, fragment: { module: M, entryPoint, targets: [{ format }] }, primitive: { topology: 'triangle-list' } });
    this.ready = Promise.all([pipe('floorOf', 'r32float'), pipe('casters', 'rgba8unorm'), pipe('spread', 'rgba8unorm'), pipe('ground', 'r8unorm')]).then(([floorOf, casters, spread, ground]) => { this.#pipes = { floorOf, casters, spread, ground }; });
  }

  /** a frame begins: whether the mask is made in it, and the frame's part of the draws' uniform (lib-common.shade.ts Frame) */
  begin(redraw: boolean, b: Blend): { sunWas: number[]; sunMix: number[] } {
    if (!this.on || !this.#pipes) this.#made = false;
    else if (redraw) { this.#now ^= 1; if (!this.#made) b = { ...b, share: 1 }; }
    const live = this.on && !!this.#pipes && (redraw || this.#made);
    return { sunWas: Array.from(b.was), sunMix: [b.share, live ? 1 : 0, this.#now, (globalThis as any).__old ? 1 : 0] };
  }
  /** after the near map is drawn. vp: its world -> clip; ground: the height of the ground under the eye */
  record(encoder: object, o: { readonly cam: Camera; readonly vp: ArrayLike<number>; readonly reach: number; readonly ground: number }): void {
    const P = this.#pipes; if (!P || !this.on) return;
    const m = o.vp, S = this.#set, row = (k: number) => [m[k]!, m[4 + k]!, m[8 + k]!], half = 1 / Math.hypot(...row(0)), deep = 1 / Math.hypot(...row(2)), X = row(0).map((x) => x * half), Y = row(1).map((x) => x * half), D = row(2).map((x) => -x * deep);
    S.put('right', [...X.map((x) => x * half), deep]); S.put('up', [...Y.map((x) => x * half), 2 * half / this.out.side]); S.put('mid', [...X.map((x, i) => -(x * m[12]! + Y[i]! * m[13]!) * half), m[14]! * deep]);
    S.put('dir', [...D, this.shared.size]); S.put('look', [o.ground, this.tune.lift, this.tune.wide, this.#now]); this.eg.raster.queue.writeBuffer(this.#buf, 0, S.bytes);
    const T = this.#to, V = this.out.views, side = this.out.side, res = { sun: { buffer: this.#buf }, shadowMap: this.shared.shadow, heightTex: this.shared.height, floorTex: V.mesh.floorTex, castTex: T.casters[0]!, softTex: V.mesh.softTex, lin: this.eg.nativeSampler('screen') };
    this.#groups ??= Object.fromEntries((Object.keys(P) as Names[]).map((e) => [e, this.#prog.group(P[e], ['vs', e], res, 'sun mask ' + e)])) as Record<Names, GPUBindGroup>;
    const box = boxOf(o.cam, m, o.reach), enc = this.eg.raster.nativeEncoder(encoder); this.clock.begin();
    for (const [e, side1, over] of [['floorOf', FLOOR, 2], ['casters', side / 2, 6], ['spread', side / 2, 1], ['ground', side, 0]] as const) {
      const lo = [0, 1].map((i) => Math.max(Math.floor(box[i]! * side1) - over, 0)), hi = [2, 3].map((i) => Math.min(Math.ceil(box[i]! * side1) + over, side1)); if (hi[0]! <= lo[0]! || hi[1]! <= lo[1]!) continue;
      const rp = enc.beginRenderPass({ label: 'sun mask ' + e, colorAttachments: [{ view: T[e][this.#now % T[e].length]!, loadOp: 'load', storeOp: 'store' }], ...(this.clock.pass(e) as Pick<GPURenderPassDescriptor, 'timestampWrites'>) });
      rp.setPipeline(P[e]); rp.setBindGroup(0, this.#groups[e]); rp.setScissorRect(lo[0]!, lo[1]!, hi[0]! - lo[0]!, hi[1]! - lo[1]!); rp.draw(3); rp.end();
    }
    this.clock.end(enc); this.#made = true;
  }
}
