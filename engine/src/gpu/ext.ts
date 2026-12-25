// The ONE adapter module that calls WebGPU directly. Everything else in the engine calls TypeShade's
// Device (typeshade/runtime, createDevice) through the allocator (gpu/device.ts) and the functions
// here. Each function below covers a gap of the Device, found at the vendored commit 49404d93 (the pin now: engine/package.json); engine/README.md
// lists each gap with the place in the runtime where it would belong and the open issue that names it.
//
// The native GPUDevice is not a field of `Gpu`: it is kept in a module-private map, so no layer above
// gpu/ can allocate past the ledger (the type has no way to it).
import { Backlog } from './backlog.ts';
import type { TextureView } from 'typeshade/runtime';
import { formatInfo, levelLayout } from './ledger.ts';

/** The optional features the engine asks for when the adapter has them, as typed flags. */
export interface Caps {
  /** `atomic-vec2u-min-max` (`enable atomic_vec2u_min_max;`, atomicStoreMax on atomic<vec2u>): the visibility-buffer raster */
  readonly atomicVec2u: boolean;
  readonly bc: boolean;
  readonly astc: boolean;
  readonly etc2: boolean;
  readonly timestamp: boolean;
  readonly f16: boolean;
  readonly float32Filterable: boolean;
  readonly subgroups: boolean;
  /** a pass draws into rg11b10ufloat: the scene's light in 4 bytes (units/post.ts) */
  readonly rg11b10: boolean;
}
const FEATURES: Readonly<Record<keyof Caps, string>> = {
  atomicVec2u: 'atomic-vec2u-min-max', bc: 'texture-compression-bc', astc: 'texture-compression-astc', etc2: 'texture-compression-etc2',
  timestamp: 'timestamp-query', f16: 'shader-f16', float32Filterable: 'float32-filterable', subgroups: 'subgroups', rg11b10: 'rg11b10ufloat-renderable',
};
/** The limits the engine asks for up to the adapter's (the default 256 MiB buffer is too small for the pools of stage B). */
export const WANTED_LIMITS = ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxTextureDimension2D', 'maxTextureArrayLayers', 'maxStorageBuffersPerShaderStage',
  'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupsPerDimension', 'maxColorAttachmentBytesPerSample', 'maxSampledTexturesPerShaderStage', 'maxBindGroups'] as const;
export type LimitName = (typeof WANTED_LIMITS)[number];

/** Pure: the features and the limits to request, from what the adapter offers. `without`: caps not to ask for (a test of the paths of a device that lacks them). */
export function deviceRequest(adapterFeatures: ReadonlySet<string>, adapterLimits: Readonly<Record<string, number>>, without: readonly string[] = []): { features: string[]; limits: Record<string, number>; caps: Caps } {
  const caps = {} as Record<keyof Caps, boolean>, features: string[] = [];
  for (const [k, f] of Object.entries(FEATURES) as [keyof Caps, string][]) { caps[k] = adapterFeatures.has(f) && !without.includes(k); if (caps[k]) features.push(f); }
  const limits: Record<string, number> = {};
  for (const n of WANTED_LIMITS) { const v = adapterLimits[n]; if (typeof v === 'number') limits[n] = v; }
  return { features, limits, caps };
}

export interface Gpu {
  readonly format: GPUTextureFormat;
  readonly caps: Caps;
  /** the limits the device was given (the adapter's, for the names in WANTED_LIMITS) */
  readonly limits: Readonly<Record<LimitName, number>>;
  readonly info: { readonly vendor: string; readonly architecture: string; readonly description: string; readonly fallback: boolean };
  /** uncaptured errors (first 40), and the device's loss */
  readonly errors: string[];
  readonly lost: Promise<string>;
}
const native = new WeakMap<Gpu, { device: GPUDevice; context: GPUCanvasContext }>();
/** thrown by every call that needs the device after `closeGpu` (a call after the engine's close is a defect of the
 *  caller: close() waits for every load, frame, read and bench before it closes the device) */
export class GpuClosed extends Error {}
const nativeOf = (g: Gpu): { device: GPUDevice; context: GPUCanvasContext } => { const n = native.get(g); if (!n) throw new GpuClosed('the GPU device is closed'); return n; };
/** the native device: for gpu/device.ts (the allocator) only */
export const nativeDevice = (g: Gpu): GPUDevice => nativeOf(g).device;

export class NoGpu extends Error {}

/** gap G1, G2: adapter choice, features and limits up to the adapter's, adapter info, uncaptured errors and loss as a typed value (#639); canvas configuration (#1263) */
/** the end of the engine: destroy the WebGPU device openGpu requested (everything on it goes with it) */
/** and let go of the canvas: a configured context holds the device's swap images until it is unconfigured */
export function closeGpu(g: Gpu): void { const n = native.get(g); if (!n) return; n.context.unconfigure(); n.device.destroy(); native.delete(g); }

export async function openGpu(canvas: HTMLCanvasElement, o: { copySrc?: boolean; without?: readonly string[] } = {}): Promise<Gpu> {
  if (!navigator.gpu) throw new NoGpu('WebGPU is not available in this browser');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new NoGpu('no WebGPU adapter');
  const al: Record<string, number> = {}; for (const n of WANTED_LIMITS) al[n] = (adapter.limits as unknown as Record<string, number>)[n]!;
  const req = deviceRequest(new Set([...adapter.features].map(String)), al, o.without);
  const device = await adapter.requestDevice({ requiredFeatures: req.features as GPUFeatureName[], requiredLimits: req.limits });
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => { if (errors.length < 40) errors.push((e as GPUUncapturedErrorEvent).error.message); });
  const context = canvas.getContext('webgpu'); if (!context) throw new NoGpu('no WebGPU canvas context');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | (o.copySrc ? GPUTextureUsage.COPY_SRC : 0) });
  const i = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
  const limits = {} as Record<LimitName, number>; for (const n of WANTED_LIMITS) limits[n] = (device.limits as unknown as Record<string, number>)[n]!;
  const g: Gpu = { format, caps: req.caps, limits, info: { vendor: i.vendor, architecture: i.architecture, description: i.description, fallback: !!i.isFallbackAdapter }, errors, lost: device.lost.then((l) => `${l.reason}: ${l.message}`) };
  native.set(g, { device, context });
  return g;
}

/** gap G3 (partial): the Device takes a canvas context as a pass target (runtime.ts:119), but the last pass of
 *  the picture chain is recorded on the frame's encoder and needs a view of this frame's canvas texture. */
export const canvasView = (g: Gpu): GPUTextureView => nativeOf(g).context.getCurrentTexture().createView();
/** the canvas texture's size now (for the ledger's canvas entry) */
export const canvasSize = (g: Gpu): [number, number] => { const t = nativeOf(g).context.getCurrentTexture(); return [t.width, t.height]; };

/** gap G5: a view of one layer and one level, of a given dimension (a 2D layer of an array as a target, an array as '2d-array') */
export function layerView(texture: object, o: { layer?: number; level?: number; dimension?: GPUTextureViewDimension; layers?: number } = {}): GPUTextureView {
  const t = texture as GPUTexture;
  return t.createView({ dimension: o.dimension ?? '2d', baseArrayLayer: o.layer ?? 0, arrayLayerCount: o.dimension === '2d-array' ? (o.layers ?? t.depthOrArrayLayers) : 1, baseMipLevel: o.level ?? 0, mipLevelCount: 1 });
}
export function arrayView(texture: object): GPUTextureView { return (texture as GPUTexture).createView({ dimension: '2d-array' }); }

/** gap G7 (partial: the Device's SamplerOptions has filters and one address mode, runtime/sampler-options.ts): anisotropy and compare */
export function anisoSampler(g: Gpu, maxAnisotropy: number): GPUSampler {
  return nativeDevice(g).createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy });
}
/** the detail tiles' sampler (trilinear, repeat) as a native sampler for the plant raster (G12) */
export function tileSampler(g: Gpu): GPUSampler { return nativeDevice(g).createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }); }
/** the sampler of the volumes of the indirect light: trilinear, wrapping in all three */
export function volumeSampler(g: Gpu): GPUSampler { return nativeDevice(g).createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat', magFilter: 'linear', minFilter: 'linear' }); }
/** the sampler of a volume of noise that is read at many sizes: as the volumes', and smooth between its levels */
export function fieldSampler(g: Gpu): GPUSampler { return nativeDevice(g).createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' }); }
/** the picture chain's sampler: bilinear, held at the edge of the picture */
export function screenSampler(g: Gpu): GPUSampler { return nativeDevice(g).createSampler({ magFilter: 'linear', minFilter: 'linear' }); }
/** a comparison sampler for the shadow maps */
export function shadowSampler(g: Gpu): GPUSampler { return nativeDevice(g).createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' }); }

/** gap G8: an out-of-memory and validation scope around an allocation: an out-of-memory error is returned, not thrown */
export async function allocScoped<T>(g: Gpu, work: () => T): Promise<{ value: T; oom: string | null; invalid: string | null }> {
  const d = nativeDevice(g); d.pushErrorScope('validation'); d.pushErrorScope('out-of-memory');
  let value: T;
  try { value = work(); } catch (e) { await d.popErrorScope(); await d.popErrorScope(); throw e; }
  const oom = await d.popErrorScope(), val = await d.popErrorScope();
  return { value, oom: oom ? oom.message : null, invalid: val ? val.message : null };
}

/** gap G9 (partial): when the GPU has done what was submitted. Timestamps are requested when present (caps.timestamp), not read yet. */
export const done = (g: Gpu): Promise<void> => nativeDevice(g).queue.onSubmittedWorkDone();

/** every submit of the device counted, by the label of its encoders (backlog.ts) */
export function watch(g: Gpu): Backlog {
  const d = nativeDevice(g), q = d.queue, b = new Backlog(() => performance.now(), () => pipelinesOf(g)), names = new WeakMap<object, string>(), make = d.createCommandEncoder.bind(d), submit = q.submit.bind(q);
  d.createCommandEncoder = (o) => { const e = make(o), finish = e.finish.bind(e); e.finish = (x) => { const c = finish(x); names.set(c, o?.label || 'frame'); return c; }; return e; };
  q.submit = (list) => { const l = [...list]; submit(l); const end = b.add(l.map((c) => names.get(c) ?? '').join('+')); q.onSubmittedWorkDone().then(end, () => undefined); };
  return b;
}

/** gap G10: copy this frame's canvas into a read-back buffer the allocator made (`buffer`, `row` bytes a row) and read it */
export async function readCanvasInto(g: Gpu, buffer: GPUBuffer, row: number, encoderOf: (copy: (e: object) => void) => Promise<void>): Promise<{ w: number; h: number; data: Uint8Array }> {
  const t = nativeOf(g).context.getCurrentTexture(), w = t.width, h = t.height;
  await encoderOf((e) => (e as GPUCommandEncoder).copyTextureToBuffer({ texture: t }, { buffer, bytesPerRow: row }, [w, h]));
  await buffer.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buffer.getMappedRange()), out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w * 4), y * w * 4);
  buffer.unmap();
  return { w, h, data: out };
}
/** a buffer the GPU copies into and the page maps for reading (made by the allocator only) */
export const readbackBuffer = (g: Gpu, size: number): GPUBuffer => nativeDevice(g).createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

/** A texture array with mips, block-compressed or not (gap G11: the Device refuses arrays with mips, texture-mips.ts:23). */
export interface Layered { readonly texture: GPUTexture; readonly format: string; write(data: Uint8Array, at?: { layer?: number; mipLevel?: number }): void; putBitmap(bitmap: ImageBitmap, layer?: number): void; destroy(): void }

/** gap G11: a texture array with more than one mip level. Usage covers sampling and copies in; a format a
 *  pass can draw into also takes render passes into one layer and level (the mip passes). A
 *  block-compressed level is written in whole blocks (levelLayout). Made by the allocator only. */
export function layeredTexture(g: Gpu, o: { size: readonly [number, number, number]; format: GPUTextureFormat; mipLevelCount: number; label?: string }): Layered {
  const d = nativeDevice(g), fi = formatInfo(o.format);
  const texture = d.createTexture({ size: [...o.size], format: o.format, mipLevelCount: o.mipLevelCount, label: o.label ?? '',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (fi.renderable ? GPUTextureUsage.RENDER_ATTACHMENT : 0) });
  const write = (data: Uint8Array, at: { layer?: number; mipLevel?: number } = {}): void => {
    const l = at.mipLevel ?? 0, lay = levelLayout(o.format, o.size[0], o.size[1], l);
    d.queue.writeTexture({ texture, mipLevel: l, origin: [0, 0, at.layer ?? 0] }, data as Uint8Array<ArrayBuffer>, { bytesPerRow: lay.bytesPerRow, rowsPerImage: lay.rows }, [lay.copy[0], lay.copy[1], 1]);
  };
  /** gap G6: an image the browser decoded, into a layer (copyExternalImageToTexture; uncompressed formats only) */
  const putBitmap = (bitmap: ImageBitmap, layer = 0): void => {
    if (!fi.renderable) throw new Error(`putBitmap into ${o.format}: a compressed format takes write() only`);
    d.queue.copyExternalImageToTexture({ source: bitmap }, { texture, origin: [0, 0, layer], premultipliedAlpha: false }, [bitmap.width, bitmap.height]);
  };
  return { texture, format: o.format, write, putBitmap, destroy: () => texture.destroy() };
}

/** gap G5 for depth: one layer of a depth array as a pass's depth target. The Device's DepthAttachment
 *  takes only its own Texture or TextureView (typeshade runtime/runtime.ts:140), not a host view, though
 *  a colour target does (runtime.ts:122) and the runtime passes the host view through at run time; the
 *  Device's TextureView has no layer (resources.ts:64 `view` takes mip levels only). This is the one
 *  type cast of a binding or target in the engine. */
export function depthLayer(texture: object, layer: number): TextureView {
  return layerView(texture, { layer }) as unknown as TextureView;
}

// ---- gap G12: the plant raster (stage B1). The Device has no alpha-to-coverage (typeshade #632) and no render
// bundles; the leaf and card pipelines need alpha-to-coverage, and their draws share bind groups and buffers
// with the culling and placement kernels, so the plant path (place, cull, finish, depth pyramid, plant draws
// in the main and shadow passes) records native commands through this narrow interface. It allocates nothing:
// every buffer and texture of it is made by `rawBuffer` / `rawTexture` below, called by the allocator only.
export interface RasterOps {
  readonly queue: GPUQueue;
  module(code: string, label: string): GPUShaderModule;
  render(d: GPURenderPipelineDescriptor): GPURenderPipeline;
  /** a render pipeline compiled off the GPU process's command stream (the plant pipelines: compiled while the first units come) */
  renderAsync(d: GPURenderPipelineDescriptor): Promise<GPURenderPipeline>;
  compute(d: GPUComputePipelineDescriptor): GPUComputePipeline;
  /** a compute pipeline compiled off the page's thread (the block encoder's: compiled while the first files come) */
  computeAsync(d: GPUComputePipelineDescriptor): Promise<GPUComputePipeline>;
  group(d: GPUBindGroupDescriptor): GPUBindGroup;
  encoder(label: string): GPUCommandEncoder;
  /** draws recorded once and run in many passes (GPURenderPassEncoder.executeBundles) */
  bundle(d: GPURenderBundleEncoderDescriptor): GPURenderBundleEncoder;
  /** the frame's encoder (Frame.encoder, an `object` in the Device's types) as a native encoder */
  nativeEncoder(e: object): GPUCommandEncoder;
  /** a Device render pass's native encoder (RenderPass.raw) */
  nativePass(p: object): GPURenderPassEncoder;
  /** the Device's texture as a native texture (Texture.texture is `object`, resources.ts:52) */
  nativeTexture(t: object): GPUTexture;
  /** a query set for `count` timestamps of one's own, when the adapter has timestamp-query */
  querySet(count: number): GPUQuerySet | null;
  /** the timestamp query set of the frame (two writes), when the adapter has timestamp-query */
  readonly timestamps: GPUQuerySet | null;
  /** a validation scope around work: the error message, or null */
  scoped(work: () => void): Promise<string | null>;
}
/** the pipelines asked for off the page's thread, and those of them that are made */
const pipes = new WeakMap<Gpu, { made: number; asked: number }>();
export const pipelinesOf = (g: Gpu): readonly [made: number, asked: number] => { const p = pipes.get(g); return [p?.made ?? 0, p?.asked ?? 0]; };
/** p counted with them */
export function counted<T>(g: Gpu, p: Promise<T>): Promise<T> {
  let n = pipes.get(g); if (!n) pipes.set(g, n = { made: 0, asked: 0 });
  const at = n; at.asked++; p.then(() => { at.made++; }, () => undefined); return p;
}
const rasterOf = new WeakMap<Gpu, RasterOps>();
export function rasterOps(g: Gpu): RasterOps {
  const have = rasterOf.get(g); if (have) return have;
  const d = nativeDevice(g);
  const r: RasterOps = {
    queue: d.queue,
    module: (code, label) => d.createShaderModule({ code, label }),
    render: (x) => d.createRenderPipeline(x),
    renderAsync: (x) => counted(g, d.createRenderPipelineAsync(x)),
    compute: (x) => d.createComputePipeline(x),
    computeAsync: (x) => counted(g, d.createComputePipelineAsync(x)),
    group: (x) => d.createBindGroup(x),
    encoder: (label) => d.createCommandEncoder({ label }),
    bundle: (x) => d.createRenderBundleEncoder(x),
    nativeEncoder: (e) => e as GPUCommandEncoder,
    nativePass: (p) => p as GPURenderPassEncoder,
    nativeTexture: (t) => t as GPUTexture,
    querySet: (count) => (g.caps.timestamp ? d.createQuerySet({ type: 'timestamp', count }) : null),
    timestamps: g.caps.timestamp ? d.createQuerySet({ type: 'timestamp', count: 2 }) : null,
    scoped: async (work) => { d.pushErrorScope('validation'); try { work(); } finally { /* popped below */ } const e = await d.popErrorScope(); return e ? e.message : null; },
  };
  rasterOf.set(g, r); return r;
}
/** a native buffer (gap G12), made by the allocator only */
export const rawBuffer = (g: Gpu, size: number, usage: number, label: string): GPUBuffer => nativeDevice(g).createBuffer({ size: Math.max(Math.ceil(size / 4) * 4, 16), usage, label });
/** a native texture with usages the Device does not offer (a storage texture with mips: the depth pyramid), made by the allocator only */
export const rawTexture = (g: Gpu, d: GPUTextureDescriptor): GPUTexture => nativeDevice(g).createTexture(d);
