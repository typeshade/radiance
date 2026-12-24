// Compile-time proof that binding names are checked (`bun run check`): each @ts-expect-error below must
// meet an error, or tsc fails with "Unused '@ts-expect-error' directive". Never called.
import type { EngineGpu } from './device.ts';

export async function bindingNamesAreChecked(eg: EngineGpu<'sky' | 'texprep'>, view: GPUTextureView, smp: GPUSampler): Promise<void> {
  const sky = await eg.programs.sky.render({ vertex: 'vs', fragment: 'fs' });
  const prep = await eg.programs.texprep.render({ vertex: 'vs', fragment: 'unpack' });
  const f = eg.frame();
  f.pass({}, (p) => {
    p.draw(sky, { frame: {} }, { count: 3 });
    // @ts-expect-error a name the shader does not declare
    p.draw(sky, { frame: {}, frmae: {} }, { count: 3 });
    // @ts-expect-error a binding the entry needs, left out
    p.draw(prep, { prep: {} }, { count: 3 });
    // @ts-expect-error an entry the program does not have
    void eg.programs.sky.render({ vertex: 'vs', fragment: 'fsNone' });
    // binding values are typed by resource kind: a texture view and a struct value pass
    p.draw(prep, { prep: { p: [0, 1, 4096, 0] }, src: view }, { count: 3 });
    // @ts-expect-error a number is no texture
    p.draw(prep, { prep: { p: [0, 1, 4096, 0] }, src: 1 }, { count: 3 });
    // @ts-expect-error a sampler is no texture
    p.draw(prep, { prep: { p: [0, 1, 4096, 0] }, src: smp }, { count: 3 });
    // @ts-expect-error a number is no uniform struct
    p.draw(sky, { frame: 3 }, { count: 3 });
  });
}
