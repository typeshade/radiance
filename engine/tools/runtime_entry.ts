// The same calls on createRuntime (vendor/typeshade/src/runtime/runtime.ts): no array() and no statistics on a Runtime,
// so the index list is a host GPUBuffer (Geometry.indices takes one, runtime/geometry.ts:34-37).
import { createRuntime, type Pack } from 'typeshade/runtime';
export async function use(gpu: GPUDevice, pack: Pack, ctx: object, indices: GPUBuffer): Promise<unknown> {
  const d = await createRuntime({ device: gpu });
  const pipe = await d.load(pack).render({} as never);
  const t = d.texture({ size: [4, 4], format: 'rgba8unorm' }), s = d.sampler({ filter: 'linear' } as never);
  const f = d.frame();
  f.pass({ color: [ctx], depth: t }, (p) => p.draw(pipe as never, { s } as never, { count: 3, indices } as never));
  return [f.encoder, await f.submit()];
}
