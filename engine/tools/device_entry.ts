// What the engine calls on TypeShade's Device (src/gpu/device.ts, src/app/main.ts), so the bundle keeps what a page needs.
import { createDevice, type Pack } from 'typeshade/runtime';
export async function use(gpu: GPUDevice, pack: Pack, ctx: object): Promise<unknown> {
  const d = await createDevice({ device: gpu });
  const pipe = await d.load(pack).render({} as never);
  const t = d.texture({ size: [4, 4], format: 'rgba8unorm' }), s = d.sampler({ filter: 'linear' } as never);
  const f = d.frame();
  f.pass({ color: [ctx], depth: t }, (p) => p.draw(pipe as never, { s } as never, { count: 3, indices: d.array([0, 1, 2]) } as never));
  return [f.encoder, await f.submit(), d.statistics];
}
