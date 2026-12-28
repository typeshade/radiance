// The work a unit gives the GPU: compute passes, render passes, writes and copies, in the words of a unit and with the handles of handles.ts.
// Each method makes the one call of WebGPU that it names, in the order it is asked for. The names of the bindings are those of the shader.
import type { RasterOps } from './ext.ts';
import type { Binding, Blend, Buf, Format, Resource, Tex, View } from './handles.ts';
import type { PassClock } from './clock.ts';
import { RasterProgram, StructData, structOf, type RasterPack } from './raster.ts';

/** which part of a texture a view shows: all of it when nothing is said */
export interface Part { readonly dimension?: '2d' | '2d-array' | '3d'; readonly layer?: number; readonly level?: number }
export const viewOf = (t: Tex, p: Part = {}): View =>
  (t as GPUTexture).createView({ ...(p.dimension ? { dimension: p.dimension } : {}), ...(p.layer === undefined ? {} : { baseArrayLayer: p.layer, arrayLayerCount: 1 }), ...(p.level === undefined ? {} : { baseMipLevel: p.level, mipLevelCount: 1 }) });

/** a pipeline and the entries of its shader: it knows which names it reads. The browser makes it off the page's thread, and it is of use after `ready` */
abstract class Step<P extends GPUComputePipeline | GPURenderPipeline> {
  #pipe: P | null = null;
  constructor(private readonly program: RasterProgram, readonly entries: readonly string[], readonly ready: Promise<unknown>) {
    // (one who waits for `ready` came after this, and finds the pipeline here. A failure is told to them)
    (ready as Promise<P>).then((p) => { this.#pipe = p; }, () => undefined);
  }
  /** the things it reads and writes, by name. A name that it does not reach is left out */
  bind(things: Readonly<Record<string, Resource>>, label: string): Binding { return this.program.group(this.pipe, this.entries, things, label); }
  /** for the passes of this file */
  get pipe(): P { if (!this.#pipe) throw new Error(`${this.entries.join()} is not made yet`); return this.#pipe; }
}
export class Kernel extends Step<GPUComputePipeline> {}
export class Draw extends Step<GPURenderPipeline> {}
/** when all of them are made */
export const made = (...steps: readonly (Kernel | Draw)[]): Promise<unknown> => Promise.all(steps.map((s) => s.ready));

/** what a draw without vertex buffers is made of */
export interface DrawDesc { readonly label: string; readonly vertex: string; readonly fragment: string; readonly format: Format; readonly blend: Blend; readonly samples: number }

/** the shader of a unit, and what it is made into */
export class Shader {
  readonly #program: RasterProgram;
  constructor(readonly ops: RasterOps, readonly pack: RasterPack, label: string) { this.#program = new RasterProgram(ops, pack, label); }
  kernel(entry: string, label?: string): Kernel {
    return new Kernel(this.#program, [entry], this.ops.computeAsync({ ...(label === undefined ? {} : { label }), layout: 'auto', compute: { module: this.#program.module, entryPoint: entry } }));
  }
  /** a draw over a picture. reads: the entries whose names it is bound with, when not those of both stages */
  draw(d: DrawDesc, reads: readonly string[] = [d.vertex, d.fragment]): Draw {
    const module = this.#program.module;
    return new Draw(this.#program, reads, this.ops.renderAsync({ label: d.label, layout: 'auto', vertex: { module, entryPoint: d.vertex, buffers: [] },
      fragment: { module, entryPoint: d.fragment, targets: [{ format: d.format, blend: d.blend }] }, primitive: { topology: 'triangle-list' }, multisample: { count: d.samples } }));
  }
  /** the values of a struct of the shader, and the buffer they go to */
  values(name: string): StructData { return new StructData(structOf(this.pack, name)); }
}

export class ComputeWork {
  constructor(private readonly pass: GPUComputePassEncoder) {}
  use(k: Kernel): this { this.pass.setPipeline(k.pipe); return this; }
  /** the kernel in use, over so many groups */
  run(b: Binding, x: number, y?: number, z?: number): this {
    const p = this.pass; p.setBindGroup(0, b as GPUBindGroup);
    if (z !== undefined) p.dispatchWorkgroups(x, y, z); else if (y !== undefined) p.dispatchWorkgroups(x, y); else p.dispatchWorkgroups(x);
    return this;
  }
  end(): void { this.pass.end(); }
}

export class RenderWork {
  constructor(private readonly pass: GPURenderPassEncoder) {}
  use(d: Draw): this { this.pass.setPipeline(d.pipe); return this; }
  /** the draw in use: so many vertices, so many times */
  run(b: Binding, vertices: number, times?: number): this {
    const p = this.pass; p.setBindGroup(0, b as GPUBindGroup);
    if (times === undefined) p.draw(vertices); else p.draw(vertices, times);
    return this;
  }
  end(): void { this.pass.end(); }
}

/** a pass that a clock times: the clock and the kind of the work */
export type Timed = readonly [clock: PassClock, kind: string];

/** a list of work in the order the GPU does it */
export class Commands {
  constructor(private readonly encoder: GPUCommandEncoder) {}
  compute(label: string, timed?: Timed): ComputeWork { return new ComputeWork(this.encoder.beginComputePass({ label, ...timed?.[0].pass(timed[1]) })); }
  /** draws over a picture that is there */
  over(label: string, picture: View, timed?: Timed): RenderWork {
    return new RenderWork(this.encoder.beginRenderPass({ label, colorAttachments: [{ view: picture as GPUTextureView, loadOp: 'load', storeOp: 'store' }], ...timed?.[0].pass(timed[1]) }));
  }
  copyTexture(from: Tex, to: Tex, size: readonly [number, number]): void { this.encoder.copyTextureToTexture({ texture: from as GPUTexture }, { texture: to as GPUTexture }, [...size]); }
  /** rows of `bytesPerRow` bytes from `offset` of a buffer into a level of a texture */
  fill(from: { readonly buffer: Buf; readonly offset: number; readonly bytesPerRow: number; readonly rowsPerImage: number }, to: Tex, level: number, size: readonly [number, number, number]): void {
    this.encoder.copyBufferToTexture({ ...from, buffer: from.buffer as GPUBuffer }, { texture: to as GPUTexture, mipLevel: level }, [...size]);
  }
  /** the clock's times of the passes since it began */
  time(clock: PassClock, work = 0): void { clock.end(this.encoder, work); }
}

export class Work {
  constructor(private readonly ops: RasterOps) {}
  /** the frame's list (Frame.encoder) */
  of(encoder: object): Commands { return new Commands(this.ops.nativeEncoder(encoder)); }
  /** a list of its own, given to the GPU at once */
  now(label: string, record: (c: Commands) => void): void { const e = this.ops.encoder(label); record(new Commands(e)); this.ops.queue.submit([e.finish()]); }
  write(to: Buf, at: number, data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void { this.ops.queue.writeBuffer(to as GPUBuffer, at, data); }
  /** an image that the browser decoded, into the first level of a texture */
  image(from: ImageBitmap, to: Tex): void { this.ops.queue.copyExternalImageToTexture({ source: from }, { texture: to as GPUTexture, premultipliedAlpha: false }, [from.width, from.height]); }
}
