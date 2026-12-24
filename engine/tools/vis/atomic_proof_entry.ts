// The page of tools/vis/atomic_proof.ts: the program atomicproof.shade.ts on this device, by a native pipeline over the
// pack's WGSL (how the engine's raster programs run) and by the compiler's runtime, each against a CPU reference.
import { createDevice, type Pack } from 'typeshade/runtime';

const pcg = (x: number): number => {
  const h = (Math.imul(x, 747796405) + 2891336453) >>> 0, w = Math.imul((h >>> ((h >>> 28) + 4)) ^ h, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
};
const run = async (pack: Pack & { wgsl: string; optionalFeatures?: string[] }): Promise<object> => {
  const N = 1 << 22, CELLS = 4099, FEATURE = 'atomic-vec2u-min-max';
  const adapter = (await navigator.gpu.requestAdapter())!, has = adapter.features.has(FEATURE);
  if (!has) return { feature: false };
  const device = await adapter.requestDevice({ requiredFeatures: [FEATURE as GPUFeatureName] }), errors: string[] = [];
  device.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
  const want = new BigUint64Array(CELLS);
  for (let i = 0; i < N; i++) { const c = pcg(i) % CELLS, v = (BigInt(pcg((Math.imul(i, 3) + 1) >>> 0) & 7) << 32n) | BigInt(pcg((i ^ 0x5bd1e995) >>> 0)); if (v > want[c]!) want[c] = v; }
  const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
  const read = async (b: GPUBuffer): Promise<number> => {
    const r = device.createBuffer({ size: CELLS * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), e = device.createCommandEncoder();
    e.copyBufferToBuffer(b, 0, r, 0, CELLS * 8); device.queue.submit([e.finish()]); await r.mapAsync(GPUMapMode.READ);
    const got = new BigUint64Array(r.getMappedRange()); let bad = 0; for (let i = 0; i < CELLS; i++) if (got[i] !== want[i]) bad++;
    r.unmap(); return bad;
  };
  const a = device.createBuffer({ size: CELLS * 8, usage: S }), b = device.createBuffer({ size: CELLS * 8, usage: S });
  const module = device.createShaderModule({ code: pack.wgsl }), pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'store' } });
  { const e = device.createCommandEncoder(), p = e.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: a } }] })); p.dispatchWorkgroups(1024, 64); p.end(); device.queue.submit([e.finish()]); }
  const native = await read(a);
  let runtime: number | string;
  try {
    const d = await createDevice({ device }), c = await d.load(pack).compute('store' as never), f = d.frame();
    f.dispatch(c as never, { cells: b } as never, [1024, 64, 1]); await f.submit(); runtime = await read(b);
  } catch (e) { runtime = String((e as Error)?.message ?? e); }
  const i = adapter.info;
  return { feature: true, stores: N, cells: CELLS, nativeMismatches: native, runtimeMismatches: runtime, errors, adapter: `${i.vendor} ${i.architecture} ${i.description}`, userAgent: navigator.userAgent, at: new Date().toISOString() };
};
(globalThis as unknown as { proof: Promise<object> }).proof = fetch('proof.json').then((r) => r.json()).then(run);
