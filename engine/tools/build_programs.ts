// Compile the engine's copy of the live page's TypeShade shaders (engine/shaders, copied from out/lane_mob/src/shaders) into the runtime's
// manifests (packModule: WGSL, bindings, layouts, entries) that the Device loads, written to
// engine/out/site/programs.json (the compiler: TYPESHADE_SRC, tools/env.ts). The live page's tools/build_shaders.ts writes its own reflection
// format (shaders.json), which the engine does not read.
// usage: bun tools/build_programs.ts [module ...]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { SITE, TYPESHADE_SRC, compilerAbsent } from './env.ts';

const why = compilerAbsent();
if (why) { console.log(`programs NOT BUILT: ${why}`); process.exit(1); }
// resolved before the compiler loads: the compiler's module changes the working folder
const OUTP = resolve(process.env.SITE_OUT ?? SITE);
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
process.chdir('..');   // the compiler resolves imports from the working folder
const dir = 'engine/shaders', mods = process.argv.slice(2).length ? process.argv.slice(2) : ['sky', 'terrain', 'mesh', 'cull', 'place', 'hzb', 'texprep', 'bcenc', 'etcenc', 'clusters', 'vis', 'post', 'gi', 'giplan', 'contact', 'tiles', 'air', 'sand', 'weather', 'pool', 'steamair', 'steam'];
const out: Record<string, unknown> = {}; let bad = 0;
for (const name of mods) {
  const file = `${dir}/${name}.shade.ts`;
  const r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
  const errs = r.diagnostics.filter((d: { category: string }) => d.category === 'error');
  if (errs.length || !r.wgsl) { bad++; console.log(`FAIL ${name}: ${errs.map((d: { message: string }) => d.message).join('; ')}`); continue; }
  try { out[name] = packModule(r.module); console.log(`ok ${name}: ${r.wgsl.length} chars WGSL`); }
  catch (e) { bad++; console.log(`FAIL pack ${name}: ${(e as Error).message}`); }
}
try { mkdirSync(OUTP, { recursive: true }); } catch { /* there */ }
writeFileSync(OUTP + '/programs.json', JSON.stringify(out));
process.exit(bad ? 1 : 0);
