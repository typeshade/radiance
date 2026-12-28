// Stage vis: the camera's visibility buffer (shaders/vis.shade.ts). The cut's voxels and bricks of about a pixel are
// rasterised by a compute pass into one 64-bit key a sample (atomicStoreMax: depth in the high word, the cluster and its voxel
// in the low word); the resolve (mesh.shade.ts fsResolve) shades each sample's nearest one, once, in the main pass. It needs the
// device feature `atomic-vec2u-min-max` (gpu/ext.ts caps.atomicVec2u): the shader's module does not compile without it.
// The voxels of the shadow cascades take the same way, before the camera's: their map is a part of the same buffer, a word a
// texel, and one full triangle copies it into the cascade's depth (sun, drawSun).
import type { EngineGpu } from '../gpu/device.ts';
import type { GiViews } from './gi.ts';
import { BUF, type Binding, type Buf, type Format, type OldBuf, type Resource, type Smp, type View } from '../gpu/handles.ts';
import type { RasterPack, StructData } from '../gpu/raster.ts';
import { made, Shader, type Draw, type Kernel } from '../gpu/work.ts';

/** the camera's near and far planes (frame/uniforms.ts), for the depth of a key */
const NEAR = 0.15, FAR = 3000;
/** the side of the picture's tiles (lib-plant.shade.ts VIS_TILE) */
const TILE = 16;
/** the depth at w metres: [0] + [1] / w */
export const depthOf = (): readonly [number, number] => [FAR / (FAR - NEAR), -NEAR * FAR / (FAR - NEAR)];
/** the bytes of the visibility buffer of a picture; `sun`: at least what the map of a shadow cascade of this side takes (canSun) */
export const visBytes = (w: number, h: number, samples: number, sun = 0): number => Math.max(w * h * samples * 8, sun ** 2 * 4);

/** the bytes of a phase's tiles of a picture (a word each) */
export const visTileBytes = (w: number, h: number): number => Math.ceil(w / TILE) * Math.ceil(h / TILE) * 4 + 4;

/** the buffers of the camera's cut (clusters.ts) and of the plants (meshes.ts) the programs read */
export interface VisInputs { readonly frame: Buf; readonly insts: Buf; readonly pinst: Buf; readonly pages: Buf; readonly found: Buf; readonly list: Buf; readonly work: Buf; readonly dstart: Buf; readonly dargs: Buf; readonly disp: Buf; readonly cbox: Buf; readonly hzb: View }
/** the depth pyramid that hides bricks: its picture's world -> clip and its size (null: none, no brick is tested) */
export interface VisOcc { readonly vp: ArrayLike<number>; readonly size: readonly [number, number] | null }
export interface VisLight extends GiViews { readonly smpTile: Smp; readonly shadowMap: View; readonly shadowSmp: Smp; readonly coverTex: View; }

/** the cut of a shadow cascade, and its frame uniform */
export type SunInputs = Omit<VisInputs, 'cbox' | 'hzb'>;
type SunGroups = { args: Binding; setup: Binding; voxels: Binding; draw: Binding };
type Groups = { args: Binding; setup: Binding; voxels: Binding; bricks: Binding; resolve: Binding };

export class VisRaster {
  readonly ready: Promise<void>;
  #pipes: { args: Kernel; setup: Kernel; voxels: Kernel; bricks: Kernel; resolve: Draw; setupSun: Kernel; voxelsSun: Kernel; sun: Draw } | null = null;
  #set: StructData; #setBuf: Buf[]; #occ: StructData; #occBuf: Buf[]; /** the cut's part values */ readonly parts: OldBuf; #vargs: Buf[]; #xf: Buf;
  /** per phase: the picture's tiles that its clusters reach (a word each) */
  #tiles: Buf[] = [];
  #vis: Buf | null = null; #bytes = 0; #size: readonly [number, number] = [0, 0];
  #in: readonly (VisInputs | null)[] = []; #light: VisLight | null = null;
  #bg: (Groups | null)[] | null = null;
  #wrote = [false, false];
  #sunSet: Buf[]; #sunArgs: Buf[]; #sunIn: readonly SunInputs[] = []; #sunBg: (SunGroups | null)[] = [null, null];
  /** false: the hardware draws the voxels of a pixel (an A/B in one page: a picture test) */
  on = true;
  /** it rasterises the frames from now on: the cut's list then holds runs of bricks, which the hardware draws cannot read */
  get can(): boolean { return this.on && !!this.#pipes; }

  /** `parts`: the cut's part values, one after another with no padding; `cap`: the entries `found` holds */
  constructor(readonly eg: EngineGpu<'texprep'>, pack: RasterPack, mesh: Shader, parts: ArrayBuffer, readonly draws: number, cap: number, readonly o: { formats: readonly Format[]; samples: number; /** the texels of a shadow cascade, a side */ sun: number; room?: boolean }) {
    const shader = new Shader(eg.raster, pack, 'vis');
    this.#set = shader.values('vset');
    this.#setBuf = [0, 1].map((k) => eg.buffer(this.#set.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'culling', 'vis', 'vis set ' + k));
    this.#sunSet = [1, 2].map((k) => eg.buffer(this.#set.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'culling', 'vis', 'vis sun set ' + k));
    this.#set.put('size', [o.sun, o.sun, 1, draws]); this.#set.put('depth', [0, 0, 0, 0]); for (const b of this.#sunSet) eg.work.write(b, 0, this.#set.bytes);
    this.#sunArgs = [1, 2].map((k) => eg.buffer(96, BUF.STORAGE | BUF.INDIRECT, 'culling', 'vis', 'vis sun dispatch ' + k));
    this.#occ = shader.values('occ');
    this.#occBuf = [0, 1, 2].map((k) => eg.buffer(this.#occ.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'culling', 'vis', 'vis pyramid ' + k));
    this.parts = eg.buffer(parts.byteLength, BUF.STORAGE | BUF.COPY_DST, 'culling', 'vis', 'vis parts'); eg.work.write(this.parts, 0, parts);
    this.#vargs = [0, 1].map((k) => eg.buffer(96, BUF.STORAGE | BUF.INDIRECT | BUF.COPY_SRC | BUF.COPY_DST, 'culling', 'vis', 'vis dispatch ' + k));
    this.#xf = eg.buffer(cap * 64, BUF.STORAGE, 'culling', 'vis', 'vis transforms');
    const P = { args: shader.kernel('args'), setup: shader.kernel('setup'), voxels: shader.kernel('voxels'), bricks: shader.kernel('bricks'), setupSun: shader.kernel('setupSun'), voxelsSun: shader.kernel('voxelsSun'),
      sun: shader.draw({ vertex: 'vsSun', fragment: 'fsSun', targets: [], depth: 'always' }),
      resolve: mesh.draw({ vertex: 'vsResolve', fragment: 'fsResolve', targets: o.formats.map((format) => ({ format })), cull: 'none', depth: 'less', samples: o.samples }) };
    this.ready = made(...Object.values(P)).then(() => { this.#pipes = P; });
  }
  /** the cut's buffers changed (clusters.ts binds again): one set of them a phase of the occlusion culling */
  bind(i: readonly (VisInputs | null)[], light: VisLight, sun: readonly SunInputs[]): void { this.#in = i; this.#light = light; this.#bg = null; this.#sunIn = sun; this.#sunBg = [null, null]; }

  /** a frame begins: nothing is in the buffer */
  begin(size: readonly [number, number]): void {
    this.#wrote.fill(false);
    const [w, h] = size, S = this.o.samples;
    if (this.#vis && this.#size[0] === w && this.#size[1] === h) return;
    if (this.#vis) for (const b of [this.#vis, ...this.#tiles]) this.eg.free(b);
    this.#tiles = [0, 1].map((k) => this.eg.buffer(visTileBytes(w, h), BUF.STORAGE | BUF.COPY_DST | BUF.COPY_SRC, 'targets', 'vis', 'visibility tiles ' + k));
    this.#bytes = visBytes(w, h, S, this.o.room ? this.o.sun : 0); this.#vis = this.eg.buffer(this.#bytes, BUF.STORAGE | BUF.COPY_DST, 'targets', 'vis', 'visibility buffer'); this.#size = [w, h]; this.#bg = null; this.#sunBg = [null, null];
  }
  /** whether the shadow cascades' voxels go through the compute raster: the picture's buffer holds a cascade's map (a small
   *  picture's does not: the hardware draws them) */
  get canSun(): boolean { return this.can && !!this.#vis && this.#bytes >= this.o.sun ** 2 * 4; }
  /** rasterise the voxels of cascade c into the buffer, before the camera's (which clears it) and before the cascade's pass */
  sun(encoder: object, c: 0 | 1): void {
    const P = this.#pipes!, I = this.#sunIn[c]!, va = this.#sunArgs[c]!, bg = (this.#sunBg[c] ??= this.#sunGroups(c));
    const work = this.eg.work.of(encoder); work.clear(this.#vis!, this.o.sun ** 2 * 4);
    work.compute('sun ' + c).use(P.args).run(bg.args, 1).use(P.setupSun).runBy(bg.setup, I.disp, 12).use(P.voxelsSun).runBy(bg.voxels, va, 0).end();
  }
  /** its map into the cascade's depth: the pass's first draw */
  drawSun(pass: object, c: 0 | 1): void { this.eg.work.within(pass).use(this.#pipes!.sun).run(this.#sunBg[c]!.draw, 3); }
  #sunGroups(c: 0 | 1): SunGroups {
    const P = this.#pipes!, I = this.#sunIn[c]!, b = (buffer: Buf) => ({ buffer }), va = b(this.#sunArgs[c]!), vis = b(this.#vis!);
    const r: Record<string, Resource> = { frame: b(I.frame), vset: b(this.#sunSet[c]!), occ: b(this.#occBuf[2]!), parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), found: b(I.found), list: b(I.list), work: b(I.work), dstart: b(I.dstart), dargs: b(I.dargs),
      vargsOut: va, vargs: va, xfOut: b(this.#xf), xf: b(this.#xf), sunMap: vis, sunDepth: vis };
    return { args: P.args.bind(r), setup: P.setupSun.bind(r), voxels: P.voxelsSun.bind(r), draw: P.sun.bind(r) };
  }
  /** rasterise the camera's cut, after it, into the frame's encoder (phase 1: what the second phase added, on top). `occ`: the
   *  pyramid that hides bricks: the last frame's, then this frame's, which the bricks that waited are tested against */
  record(encoder: object, pixelsAtOne: number, phase: 0 | 1, occ: VisOcc): void {
    const P = this.#pipes, I = this.#in[phase], vis = this.#vis; if (!this.on || !P || !I || !this.#light || !vis) return;
    if (phase && !this.#wrote[0]) return;
    this.#set.put('size', [...this.#size, this.o.samples, this.draws]);
    this.#set.put('depth', [...depthOf(), pixelsAtOne, phase]);
    this.eg.work.write(this.#setBuf[phase]!, 0, this.#set.bytes);
    this.#occ.put('vp', occ.vp); this.#occ.put('pyr', [...(occ.size ?? [1, 1]), occ.size ? 1 : 0, 0]);
    this.eg.work.write(this.#occBuf[phase]!, 0, this.#occ.bytes);
    this.#bg ??= this.#in.map((i, k) => i && this.#groups(i, k, vis));
    const bg = this.#bg[phase]!, va = this.#vargs[phase]!;
    const work = this.eg.work.of(encoder); if (!phase) work.clear(vis);
    work.clear(this.#tiles[phase]!);
    if (phase) { work.copy(this.#vargs[0]!, 24, va, 64, 20); work.copy(this.#tiles[0]!, Math.max(visTileBytes(...this.#size), 16) - 4, va, 84, 4); }   // phase 1's runs to look at again
    work.compute('vis ' + phase).use(P.args).run(bg.args, 1).use(P.setup).runBy(bg.setup, I.disp, 12).use(P.voxels).runBy(bg.voxels, va, 0).use(P.bricks).runBy(bg.bricks, va, 12).end();
    this.#wrote[phase] = true;
  }
  #groups(I: VisInputs, k: number, vis: Buf): Groups {
    const P = this.#pipes!, b = (buffer: Buf) => ({ buffer }), L = this.#light!, va = b(this.#vargs[k]!), set = b(this.#setBuf[k]!);
    const r: Record<string, Resource> = { frame: b(I.frame), vset: set, parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), found: b(I.found), list: b(I.list), lists: b(I.list), occ: b(this.#occBuf[k]!), hzb: I.hzb, work: b(I.work), dstart: b(I.dstart), dargs: b(I.dargs),
      vargsOut: va, vargs: va, xfOut: b(this.#xf), xf: b(this.#xf), vis: b(vis), cbox: b(I.cbox), tile: b(this.#tiles[k]!) };
    return { args: P.args.bind(r), setup: P.setup.bind(r), voxels: P.voxels.bind(r), bricks: P.bricks.bind(r),
      resolve: P.resolve.bind({ frame: b(I.frame), vset: set, visb: b(vis), tileb: b(this.#tiles[k]!), parts: b(this.parts), insts: b(I.insts), pinst: b(I.pinst), pages: b(I.pages), cfound: b(I.found), ...L }, 'vis resolve') };
  }
  /** whether this frame's voxels are in the buffer (else the hardware draws them) */
  get live(): boolean { return this.#wrote[0]!; }
  /** shade the buffer's samples into the main pass, and write their depth: the pass's first draw (phase 1: the samples that
   *  the second phase wrote) */
  resolve(pass: object, phase: 0 | 1): void {
    if (!this.#wrote[phase]) return;
    this.eg.work.within(pass).use(this.#pipes!.resolve).runBy(this.#bg![phase]!.resolve, this.#vargs[phase]!, 48);
  }
}
