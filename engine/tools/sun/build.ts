// Builds the proof of the soft shadow into out/report/sun. Then: node tools/sun/run.cjs [folder for the pictures]
// usage (from engine/): bun tools/sun/build.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ENGINE, REPORT, TYPESHADE_SRC } from '../env.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/sun'; mkdirSync(out, { recursive: true });
for (const [name, to] of [['sunproof', 'program'], ['casters', 'casters']] as const) {
  const file = `${ENGINE}/shaders/${name}.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) { console.log(bad.map((d) => d.message).join('\n')); process.exit(1); }
  writeFileSync(`${out}/${to}.json`, JSON.stringify(packModule(r.module)));
}
const plugin = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
const b = await Bun.build({ entrypoints: [`${ENGINE}/tools/sun/entry.ts`], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] }); if (!b.success) { console.log(b.logs); process.exit(1); }
writeFileSync(out + '/index.html', '<!doctype html><meta charset="utf-8"><title>sun</title><script type="module" src="entry.js"></script>');
console.log('built', out);
