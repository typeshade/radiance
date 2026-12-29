// The work a unit gives the GPU: compute passes, render passes, writes and copies, in the words of a unit and with the handles of handles.ts.
// Each method makes the one call of WebGPU that it names, in the order it is asked for. The names of the bindings are those of the shader.
import type { RasterOps } from './ext.ts';
import type { Binding, Blend, Buf, Format, Resource, Smp, Tex, View } from './handles.ts';
import type { PassClock, PassTimes } from './clock.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from './raster.ts';

/** which part of a texture a view shows: all of it when nothing is said */
export interface Part { readonly dimension?: '2d' | '2d-array' | '3d'; readonly layer?: number; readonly level?: number }
/** the texture of the Device's own Texture, and of a Layered (ext.ts) */
export const texOf = (t: { readonly texture: object }): Tex => t.texture as GPUTexture;
const ALL: GPUTextureViewDescriptor = {};
export const viewOf = (t: Tex, p?: Part): View => !p ? (t as GPUTexture).createView(ALL) :
  (t as GPUTexture).createView({ ...(p.dimension ? { dimension: p.dimension } : {}), ...(p.layer === undefined ? {} : { baseArrayLayer: p.layer, arrayLayerCount: 1 }), ...(p.level === undefined ? {} : { baseMipLevel: p.level, mipLevelCount: 1 }) });

/** views and samplers by name, for a draw of TypeShade's Device, which takes the browser's own objects */
type Own<T> = { readonly [K in keyof T]: T[K] extends View ? GPUTextureView : GPUSampler };
export const deviceOwn = <T extends { readonly [K in keyof T]: View | Smp }>(v: T): Own<T> => v as unknown as Own<T>;
export const deviceBuffer = (b: Buf): GPUBuffer => b as GPUBuffer;

/** a pipeline and the entries of its shader: it knows which names it reads. The browser makes it off the page's thread, and it is of use after `ready` */
abstract class Step<P extends GPUComputePipeline | GPURenderPipeline> {
  #pipe: P | null = null;
  constructor(private readonly program: RasterProgram, readonly entries: readonly string[], readonly ready: Promise<unknown>, now?: P) {
    if (now) { this.#pipe = now; return; }
    // (one who waits for `ready` came after this, and finds the pipeline here. A failure is told to them)
    (ready as Promise<P>).then((p) => { this.#pipe = p; }, () => undefined);
  }
  /** the things it reads and writes, by name. A name that it does not reach is left out */
  bind(things: Readonly<Record<string, Resource>>, label = ''): Binding { return this.program.group(this.pipe, this.entries, things, label); }
  /** for the passes of this file */
  get pipe(): P { if (!this.#pipe) throw new Error(`${this.entries.join()} is not made yet`); return this.#pipe; }
}
export class Kernel extends Step<GPUComputePipeline> {}
export class Draw extends Step<GPURenderPipeline> {}
/** when all of them are made */
export const made = (...steps: readonly (Kernel | Draw)[]): Promise<unknown> => Promise.all(steps.map((s) => s.ready));

/** how a buffer of vertices is read */
export type Points = GPUVertexBufferLayout;
/** what a draw is made of */
export interface DrawDesc {
  readonly label?: string; readonly vertex: string;
  /** the buffers of its vertices: absent when its shader makes them */
  readonly points?: readonly Points[];
  /** absent: it writes the depth alone */
  readonly fragment?: string;
  /** `writeMask` 0: the picture stays as it is */
  readonly targets: readonly { readonly format: Format; readonly blend?: Blend; readonly writeMask?: number }[];
  /** the entries whose names it is bound with, when not those of both stages */
  readonly reads?: readonly string[];
  /** said for a surface that has two sides */
  readonly cull?: 'none' | 'back'; readonly front?: 'ccw';
  /** where it passes: nearer than what is there, or always, and then it writes its depth. Or `equal`: at the depth that is there, which stays */
  readonly depth?: 'less' | 'always' | 'equal';
  /** how much farther its depth lies than it is: so many steps, and so many times its slope */
  readonly bias?: readonly [steps: number, slope: number];
  readonly samples?: number;
}

/** the shader of a unit, and what it is made into */
export class Shader {
  readonly #program: RasterProgram;
  constructor(readonly ops: RasterOps, readonly pack: RasterPack, label: string) { this.#program = new RasterProgram(ops, pack, label); }
  kernel(entry: string, label?: string): Kernel {
    return new Kernel(this.#program, [entry], this.ops.computeAsync({ ...(label === undefined ? {} : { label }), layout: 'auto', compute: { module: this.#program.module, entryPoint: entry } }));
  }
  /** a kernel that is there at once: the page waits for the browser to make it */
  kernelNow(entry: string): Kernel { return new Kernel(this.#program, [entry], Promise.resolve(), this.#program.compute(entry)); }
  draw(d: DrawDesc): Draw {
    const module = this.#program.module;
    return new Draw(this.#program, d.reads ?? [d.vertex, ...(d.fragment ? [d.fragment] : [])], this.ops.renderAsync({ ...(d.label === undefined ? {} : { label: d.label }), layout: 'auto', vertex: { module, entryPoint: d.vertex, buffers: [...(d.points ?? [])] },
      ...(d.fragment ? { fragment: { module, entryPoint: d.fragment, targets: [...d.targets] } } : {}), primitive: { topology: 'triangle-list', ...(d.cull ? { cullMode: d.cull } : {}), ...(d.front ? { frontFace: d.front } : {}) },
      ...(d.depth ? { depthStencil: { format: 'depth32float' as const, depthWriteEnabled: d.depth !== 'equal', depthCompare: d.depth, ...(d.bias ? { depthBias: d.bias[0], depthBiasSlopeScale: d.bias[1] } : {}) } } : {}), ...(d.samples === undefined ? {} : { multisample: { count: d.samples } }) }));
  }
  /** the values of a struct of the shader, and the buffer they go to */
  values(name: string): StructData { return new StructData(structOf(this.pack, name)); }
}

export class ComputeWork {
  constructor(private pass: GPUComputePassEncoder) {}
  /** for this file: the same object, for another pass */
  on(pass: GPUComputePassEncoder): this { this.pass = pass; return this; }
  use(k: Kernel): this { this.pass.setPipeline(k.pipe); return this; }
  /** what the next kernels read, and a run of them over so many groups */
  bind(b: Binding): this { this.pass.setBindGroup(0, b as GPUBindGroup); return this; }
  over(groups: number): this { this.pass.dispatchWorkgroups(groups); return this; }
  /** the kernel in use, over so many groups */
  run(b: Binding, x: number, y?: number, z?: number): this {
    const p = this.pass; p.setBindGroup(0, b as GPUBindGroup);
    if (z !== undefined) p.dispatchWorkgroups(x, y, z); else if (y !== undefined) p.dispatchWorkgroups(x, y); else p.dispatchWorkgroups(x);
    return this;
  }
  /** the kernel in use, over as many groups as the GPU wrote at `at` of a buffer */
  runBy(b: Binding, groups: Buf, at: number): this { this.pass.setBindGroup(0, b as GPUBindGroup); this.pass.dispatchWorkgroupsIndirect(groups as GPUBuffer, at); return this; }
  end(): void { this.pass.end(); }
}

/** draws that were recorded once, for many passes */
export type Recorded = GPURenderBundle;
/** draws, into a pass or into a record of them */
export class DrawWork<P extends GPURenderPassEncoder | GPURenderBundleEncoder = GPURenderPassEncoder | GPURenderBundleEncoder> {
  constructor(protected pass: P) {}
  /** for this file: the same object, for another pass */
  on(pass: P): this { this.pass = pass; return this; }
  use(d: Draw): this { this.pass.setPipeline(d.pipe); return this; }
  /** the draw in use: so many vertices, so many times */
  run(b: Binding, vertices: number, times?: number): this {
    const p = this.pass; p.setBindGroup(0, b as GPUBindGroup);
    if (times === undefined) p.draw(vertices); else p.draw(vertices, times);
    return this;
  }
  /** the draw in use, with the counts that the GPU wrote at `at` of a buffer */
  runBy(b: Binding, counts: Buf, at: number): this { this.pass.setBindGroup(0, b as GPUBindGroup); this.pass.drawIndirect(counts as GPUBuffer, at); return this; }
  bind(b: Binding): this { this.pass.setBindGroup(0, b as GPUBindGroup); return this; }
  /** with what is bound: `count` places of a list of 16-bit numbers, `times` times, the first of them number `first` */
  indexed(list: Buf, count: number, times: number, first: number): this { this.pass.setIndexBuffer(list as GPUBuffer, 'uint16'); this.pass.drawIndexed(count, times, 0, 0, first); return this; }
  /** the vertices, and the list of 32-bit places in them, of the next `runListBy` */
  points(b: Buf): this { this.pass.setVertexBuffer(0, b as GPUBuffer); return this; }
  list(b: Buf): this { this.pass.setIndexBuffer(b as GPUBuffer, 'uint32'); return this; }
  runListBy(b: Binding, counts: Buf, at: number): this { this.pass.setBindGroup(0, b as GPUBindGroup); this.pass.drawIndexedIndirect(counts as GPUBuffer, at); return this; }
}
export class RenderWork extends DrawWork<GPURenderPassEncoder> {
  readonly #record: Recorded[] = [];
  /** the number that a blend of kind `constant` takes */
  mix(c: readonly [number, number, number, number]): this { this.pass.setBlendConstant(c); return this; }
  replay(r: Recorded): this { this.#record[0] = r; this.pass.executeBundles(this.#record); return this; }
  end(): void { this.pass.end(); }
}

/** a pass that a clock times: the clock and the kind of the work */
export type Timed = readonly [clock: PassClock, kind: string];

/** what a list of work says to the browser of its passes. Made once, and filled in for each pass: the browser reads it at the call (design record 0113, section 11, rule 4) */
class Said {
  readonly #compute = new Map<string | undefined, GPUComputePassDescriptor>(); readonly #timed = new Map<string | undefined, GPUComputePassDescriptor>();
  readonly #over: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
  readonly #fresh: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] };
  readonly #draws = { load: { label: '', colorAttachments: [this.#over] } as GPURenderPassDescriptor, timed: { label: '', colorAttachments: [this.#over] } as GPURenderPassDescriptor, clear: { label: '', colorAttachments: [this.#fresh] } as GPURenderPassDescriptor };
  readonly #second: GPURenderPassColorAttachment = { view: undefined as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' };
  readonly #deep: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthLoadOp: 'load', depthStoreOp: 'store' };
  readonly #fill: GPURenderPassDepthStencilAttachment = { view: undefined as unknown as GPUTextureView, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' };
  readonly #against = [[], [this.#over], [this.#over, this.#second]].map((colorAttachments, i) => [0, 1].map(() => ({ label: '', colorAttachments, depthStencilAttachment: i ? this.#deep : this.#fill } as GPURenderPassDescriptor)));
  readonly first: GPUComputePassDescriptor; readonly last: GPUComputePassDescriptor | null;
  constructor(q: GPUQuerySet | null) {
    this.first = q ? { timestampWrites: { querySet: q, beginningOfPassWriteIndex: 0 } } : {}; this.last = q ? { timestampWrites: { querySet: q, endOfPassWriteIndex: 1 } } : null;
  }
  compute(label: string | undefined, times: PassTimes | null): GPUComputePassDescriptor {
    const by = times ? this.#timed : this.#compute; let d = by.get(label);
    if (!d) by.set(label, d = label === undefined ? {} : { label });
    if (times) d.timestampWrites = times;
    return d;
  }
  over(label: string, picture: GPUTextureView, times: PassTimes | null): GPURenderPassDescriptor {
    const d = times ? this.#draws.timed : this.#draws.load; d.label = label; this.#over.view = picture; if (times) d.timestampWrites = times;
    return d;
  }
  against(label: string, depth: GPUTextureView, picture: GPUTextureView | null, second: GPUTextureView | null, times: PassTimes | null): GPURenderPassDescriptor {
    const d = this.#against[picture ? second ? 2 : 1 : 0]![times ? 1 : 0]!; d.label = label; if (picture) this.#over.view = picture; if (second) this.#second.view = second; if (times) d.timestampWrites = times;
    (picture ? this.#deep : this.#fill).view = depth; return d;
  }
  fresh(label: string, picture: GPUTextureView): GPURenderPassDescriptor { const d = this.#draws.clear; d.label = label; this.#fresh.view = picture; return d; }
}
const timesOf = (t: Timed | undefined): PassTimes | null => t ? t[0].pass(t[1]) : null;

/** A list of work in the order the GPU does it. One pass of it is open at a time, so what it gives for a pass is the object of the last one */
export class Commands {
  readonly #compute: ComputeWork; readonly #draws: RenderWork;
  constructor(private encoder: GPUCommandEncoder, private readonly ops: RasterOps, private readonly said: Said) {
    this.#compute = new ComputeWork(undefined as unknown as GPUComputePassEncoder); this.#draws = new RenderWork(undefined as unknown as GPURenderPassEncoder);
  }
  /** for this file: the same object, for another list */
  on(encoder: GPUCommandEncoder): this { this.encoder = encoder; return this; }
  compute(label?: string, timed?: Timed): ComputeWork { return this.#compute.on(this.encoder.beginComputePass(this.said.compute(label, timesOf(timed)))); }
  /** the first compute pass of a frame, which notes when it begins, where the adapter has a clock */
  first(): ComputeWork { return this.#compute.on(this.encoder.beginComputePass(this.said.first)); }
  /** the end of the frame's work, for the clock: a pass of nothing */
  last(): void { this.encoder.beginComputePass(this.said.last!).end(); }
  /** both times (nanoseconds, 8 bytes each) into `raw`, and from there into `back` */
  times(raw: Buf, back: Buf): void { this.encoder.resolveQuerySet(this.ops.timestamps!, 0, 2, raw as GPUBuffer, 0); this.copy(raw, 0, back, 0, 16); }
  /** draws over a picture that is there */
  over(label: string, picture: View, timed?: Timed): RenderWork { return this.#draws.on(this.encoder.beginRenderPass(this.said.over(label, picture as GPUTextureView, timesOf(timed)))); }
  /** Draws over one or two pictures that are there, with the depth that is there. It is kept with what they write. No picture: a depth that starts at the far plane */
  against(label: string, depth: View, picture: View | null, second: View | null, timed?: Timed): RenderWork {
    return this.#draws.on(this.encoder.beginRenderPass(this.said.against(label, depth as GPUTextureView, picture as GPUTextureView | null, second as GPUTextureView | null, timesOf(timed))));
  }
  /** draws into a picture that starts black */
  fresh(label: string, picture: View): RenderWork { return this.#draws.on(this.encoder.beginRenderPass(this.said.fresh(label, picture as GPUTextureView))); }
  /** zeros into a buffer from `at`: into `size` bytes, or to its end */
  clear(b: Buf, size?: number, at = 0): void {
    const e = this.encoder, to = b as GPUBuffer; if (size !== undefined) e.clearBuffer(to, at, size); else if (at) e.clearBuffer(to, at); else e.clearBuffer(to);
  }
  copy(from: Buf, at: number, to: Buf, toAt: number, size: number): void { this.encoder.copyBufferToBuffer(from as GPUBuffer, at, to as GPUBuffer, toAt, size); }
  /** a level of a texture into the same level of a layer of another */
  copyLevel(from: Tex, level: number, to: Tex, layer: number, size: readonly [number, number, number]): void {
    this.encoder.copyTextureToTexture({ texture: from as GPUTexture, mipLevel: level }, { texture: to as GPUTexture, mipLevel: level, origin: [0, 0, layer] }, [...size]);
  }
  copyTexture(from: Tex, to: Tex, size: readonly [number, number]): void { this.encoder.copyTextureToTexture({ texture: from as GPUTexture }, { texture: to as GPUTexture }, [...size]); }
  /** rows of `bytesPerRow` bytes from `offset` of a buffer into a level of a texture (undefined: its first) */
  fill(from: { readonly buffer: Buf; readonly offset: number; readonly bytesPerRow: number; readonly rowsPerImage: number }, to: Tex, level: number | undefined, size: readonly [number, number, number], layer?: number): void {
    this.encoder.copyBufferToTexture({ ...from, buffer: from.buffer as GPUBuffer }, { texture: to as GPUTexture, ...(level === undefined ? {} : { mipLevel: level }), ...(layer === undefined ? {} : { origin: [0, 0, layer] }) }, [...size]);
  }
  /** the clock's times of the passes since it began */
  time(clock: PassClock, work = 0): void { clock.end(this.encoder, work); }
}

export class Work {
  readonly #said: Said; #list: Commands | null = null; #open: RenderWork | null = null;
  constructor(private readonly ops: RasterOps) { this.#said = new Said(ops.timestamps); }
  /** The frame's list (Frame.encoder): one object for all frames, so nobody keeps it past its frame */
  of(encoder: object): Commands { const e = this.ops.nativeEncoder(encoder); return this.#list ? this.#list.on(e) : (this.#list = new Commands(e, this.ops, this.#said)); }
  /** whether the adapter has a clock (Commands.first) */
  get clocked(): boolean { return !!this.ops.timestamps; }
  /** a list of its own, given to the GPU at once */
  now(label: string, record: (c: Commands) => void): void { const e = this.ops.encoder(label); record(new Commands(e, this.ops, this.#said)); this.ops.queue.submit([e.finish()]); }
  /** a render pass of the Device that is open (RenderPass.raw) */
  within(pass: object): RenderWork { const p = this.ops.nativePass(pass); return this.#open ? this.#open.on(p) : (this.#open = new RenderWork(p)); }
  /** draws recorded for passes with these targets */
  record(label: string, o: { readonly formats: readonly Format[]; readonly samples: number }, draw: (w: DrawWork) => void): Recorded {
    const e = this.ops.bundle({ label, colorFormats: [...o.formats], depthStencilFormat: 'depth32float', sampleCount: o.samples }); draw(new DrawWork(e)); return e.finish();
  }
  /** when the GPU has done what it was given */
  done(): Promise<unknown> { return this.ops.queue.onSubmittedWorkDone(); }
  /** the bytes of a read-back buffer, once the GPU has written them. They are there while `take` runs */
  read(from: Buf, take: (bytes: ArrayBuffer) => void): Promise<void> { const b = from as GPUBuffer; return b.mapAsync(1 /* READ */).then(() => { take(b.getMappedRange()); b.unmap(); }); }
  write(to: Buf, at: number, data: ArrayBuffer | ArrayBufferView, count?: number): void { if (count === undefined) this.ops.queue.writeBuffer(to as GPUBuffer, at, data); else this.ops.queue.writeBuffer(to as GPUBuffer, at, data, 0, count); }
  /** an image that the browser decoded, into the first level of a texture. write's `count`: so many of its numbers, from the first */
  image(from: ImageBitmap, to: Tex): void { this.ops.queue.copyExternalImageToTexture({ source: from }, { texture: to as GPUTexture, premultipliedAlpha: false }, [from.width, from.height]); }
}
