// The engine's GPU layer: the ONE allocator. Every texture, buffer, sampler and read-back buffer the
// engine makes is made here and entered in the ledger with its category and owner, and leaves it when
// freed; the Device's own pools and the canvas are entered as external amounts (`sync`, each frame).
// The native GPUDevice is not reachable from this interface (ext.ts keeps it), so no layer above can
// allocate past the account. An allocation the device refuses (out of memory) lowers the ledger's
// limit and calls the refusal handlers (the resource manager trims), and `check` throws OutOfMemory.
import { createDevice, type Device, type Texture, type Program, type Frame, type Sampler, type SamplerOptions, type Buffer, type Pack } from 'typeshade/runtime';
import { Ledger, textureBytes, type Category } from './ledger.ts';
import { Allocator } from './allocator.ts';
export { Allocator, OutOfMemory } from './allocator.ts';
import { allocScoped, anisoSampler, screenSampler, shadowSampler, tileSampler, volumeSampler, fieldSampler, canvasSize, layeredTexture, nativeDevice, rasterOps, rawBuffer, rawTexture, readbackBuffer, type Gpu, type Layered, type RasterOps, closeGpu } from './ext.ts';
import type { ProgramBindings } from './program-types.ts';
import { Work } from './work.ts';

export type { Layered } from './ext.ts';

export interface EngineGpu<N extends keyof ProgramBindings = keyof ProgramBindings> {
  readonly gpu: Gpu;
  readonly ledger: Ledger;
  readonly alloc: Allocator;
  readonly programs: { readonly [K in N]: Program<ProgramBindings[K]> };
  readonly statistics: Device['statistics'];
  texture(o: { size: readonly [number, number] | readonly [number, number, number]; format: string; mipLevelCount?: number; sampleCount?: number }, category: Category, owner: string, label?: string): Texture;
  layered(o: { size: readonly [number, number, number]; format: GPUTextureFormat; mipLevelCount: number }, category: Category, owner: string, label?: string): Layered;
  array(values: readonly number[], category: Category, owner: string, label?: string): Buffer<number>;
  sampler(o?: SamplerOptions): Sampler;
  aniso(maxAnisotropy: number): GPUSampler;
  /** native samplers for the plant raster (G12): the detail tiles', the shadow map's and the picture chain's */
  nativeSampler(kind: 'tile' | 'shadow' | 'screen' | 'volume' | 'field'): GPUSampler;
  /** a buffer the canvas is copied into for reading (a picture test) */
  readback(size: number, owner: string): GPUBuffer;
  frame(): Frame;
  /** gap G12: the plant raster's native commands (pipelines, bind groups, encoders); it allocates nothing */
  readonly raster: RasterOps;
  /** the same commands for a unit that holds handles only (gpu/work.ts) */
  readonly work: Work;
  /** a native buffer of the plant raster, entered in the ledger (`counted`: the bytes entered; a pool enters 0 and its ranges) */
  buffer(size: number, usage: number, category: Category, owner: string, label?: string, counted?: number): GPUBuffer;
  /** a native texture of the plant raster, entered in the ledger with its bytes */
  rawTexture(d: GPUTextureDescriptor, bytes: number, category: Category, owner: string): GPUTexture;
  /** a sub-allocation of a pool buffer: its bytes are entered under the unit that holds it; `onFree` returns the range to its pool */
  range(bytes: number, category: Category, owner: string, label?: string, onFree?: () => void): object;
  free(h: object): void;
  freeOwner(owner: string): number;
  /** set the external amounts: the Device's pools, the canvas (the swap chain holds `canvasImages` images) */
  sync(canvasImages?: number): void;
  /** wait for the allocations made so far to be checked; throws OutOfMemory if one was refused */
  check(): Promise<void>;
  /** the end: free every allocation, dispose the Device (its pooled arrays), clear the external amounts and
   *  destroy the WebGPU device; the ledger is then 0 */
  dispose(): Promise<void>;
}

export async function openEngineGpu<N extends keyof ProgramBindings>(gpu: Gpu, packs: { readonly [K in N]: Pack<ProgramBindings[K]> }, limit = Infinity): Promise<EngineGpu<N>> {
  const device = await createDevice({ device: nativeDevice(gpu) });
  const alloc = new Allocator(new Ledger(limit)), ledger = alloc.ledger;
  // Device.load<E>(Pack<E>): Program<E> (typeshade runtime/device/types.ts:182) keeps each program's binding types
  const loadOf = <K extends N>(k: K): Program<ProgramBindings[K]> => device.load(packs[k]);
  const programs: { [K in N]?: Program<ProgramBindings[K]> } = {};
  for (const k of Object.keys(packs) as N[]) programs[k] = loadOf(k);   // Object.keys gives string[] (TypeScript lib.es5.d.ts), the keys are N
  let samplers = 0;
  // every allocation is made inside an out-of-memory scope; the scopes are checked in `check`
  const pending: Promise<void>[] = [];
  const scoped = <T extends object>(make: () => T): T => {
    let made: T | undefined;
    const p = allocScoped(gpu, () => (made = make())).then((r) => { if (r.oom) alloc.refuse(r.value, r.oom); });
    pending.push(p);
    return made!;
  };
  const destroyOf = (h: object) => { (h as { destroy(): void }).destroy(); };
  return {
    gpu, ledger, alloc, statistics: device.statistics,
    // every key of `packs` was loaded above: the partial record is full (TypeScript cannot type a record filled key by key over a generic key set)
    get programs() { return programs as EngineGpu<N>['programs']; },
    texture(o, category, owner, label = '') {
      const levels = o.mipLevelCount ?? 1, samples = o.sampleCount ?? 1;
      const t = scoped(() => device.texture({ size: o.size, format: o.format, ...(levels > 1 ? { mipLevelCount: levels } : {}), ...(samples > 1 ? { sampleCount: samples } : {}) }));
      return alloc.add(t, textureBytes(o.size[0], o.size[1], o.size[2] ?? 1, o.format, levels, samples), category, owner, label, destroyOf);
    },
    layered(o, category, owner, label = '') {
      const t = scoped(() => layeredTexture(gpu, { ...o, label }));
      return alloc.add(t, textureBytes(o.size[0], o.size[1], o.size[2], o.format, o.mipLevelCount, 1), category, owner, label, destroyOf);
    },
    array(values, category, owner, label = '') {
      const b = scoped(() => device.array([...values]) as Buffer<number>);
      return alloc.add(b, values.length * 4, category, owner, label, (h) => device.release(h as Buffer<number>));
    },
    sampler(o) { samplers++; return device.sampler(o); },
    aniso(n) { samplers++; return anisoSampler(gpu, n); },
    nativeSampler(kind) { samplers++; return kind === 'tile' ? tileSampler(gpu) : kind === 'volume' ? volumeSampler(gpu) : kind === 'field' ? fieldSampler(gpu) : kind === 'screen' ? screenSampler(gpu) : shadowSampler(gpu); },
    readback(size, owner) { const b = scoped(() => readbackBuffer(gpu, size)); return alloc.add(b, size, 'readback', owner, 'read-back', destroyOf); },
    frame: () => device.frame(),
    raster: rasterOps(gpu), work: new Work(rasterOps(gpu)),
    buffer(size, usage, category, owner, label = '', counted = Math.max(Math.ceil(size / 4) * 4, 16)) { const b = scoped(() => rawBuffer(gpu, size, usage, label)); return alloc.add(b, counted, category, owner, label, destroyOf); },
    rawTexture(d, bytes, category, owner) { const x = scoped(() => rawTexture(gpu, d)); return alloc.add(x, bytes, category, owner, String(d.label ?? ''), destroyOf); },
    range(bytes, category, owner, label = '', onFree = () => {}) { return alloc.add({ range: label }, bytes, category, owner, label, onFree); },
    free: (h) => alloc.free(h),
    freeOwner: (o) => alloc.freeOwner(o),
    sync(canvasImages = 3) {
      const s = device.statistics, [w, h] = canvasSize(gpu);
      ledger.setExternal('device pools', 'pools', s.liveBytes + s.pooledBytes);
      ledger.setExternal('canvas', 'canvas', w * h * 4 * canvasImages);
      ledger.setExternal('samplers', 'other', 0 * samplers);
    },
    async check() { const p = pending.splice(0); await Promise.all(p); alloc.takeRefusal(); },
    async dispose() {
      await Promise.all(pending.splice(0)).catch(() => {});
      alloc.freeAll();
      await device.dispose();
      ledger.clearExternal();
      closeGpu(gpu);
    },
  };
}
