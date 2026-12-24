// B2.1 measurement: compile the engine's programs from another folder of shaders (for example the shaders of an older
// commit, written out with git show) into SITE_OUT/programs.json, so a picture before a shader change and one after
// it are taken with the same page. Served first in SITE_ROOTS, that programs.json stands in for the build's own.
// usage (from engine/): SITE_OUT=<dir> bun tools/b21_programs_from.ts <shader folder> [module ...]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { TYPESHADE_SRC, compilerAbsent } from './env.ts';

const why = compilerAbsent();
if (why) { console.log(`programs NOT BUILT: ${why}`); process.exit(1); }
const [from, ...names] = process.argv.slice(2);
if (!from || !process.env.SITE_OUT) { console.log('usage: SITE_OUT=<dir> bun tools/b21_programs_from.ts <shader folder> [module ...]'); process.exit(1); }
const OUTP = resolve(process.env.SITE_OUT), DIR = resolve(from);
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
process.chdir(resolve(DIR, '..'));   // the compiler resolves imports from the working folder
const dir = DIR.replace(/\\/g, '/').split('/').pop()!;   // the folder's own name, from its parent
const mods = names.length ? names : ['sky', 'terrain', 'mesh', 'cull', 'place', 'hzb', 'texprep', 'bcenc'];
const out: Record<string, unknown> = {}; let bad = 0;
for (const name of mods) {
  const file = `${dir}/${name}.shade.ts`;
  const r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p: string) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
  const errs = r.diagnostics.filter((d: { category: string }) => d.category === 'error');
  if (errs.length || !r.wgsl) { bad++; console.log(`FAIL ${name}: ${errs.map((d: { message: string }) => d.message).join('; ')}`); continue; }
  out[name] = packModule(r.module); console.log(`ok ${name}: ${r.wgsl.length} chars WGSL`);
}
mkdirSync(OUTP, { recursive: true });
writeFileSync(OUTP + '/programs.json', JSON.stringify(out));
process.exit(bad ? 1 : 0);
