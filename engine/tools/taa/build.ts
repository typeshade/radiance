// Builds the page of tools/taa into out/report/taa: page.html (page_entry.ts). Then tools/taa/run.cjs opens it.
// The page holds the filter of this tree and, as `base`, the one of another commit, so both run on the same frames.
// usage (from engine/): bun tools/taa/build.ts [commit, default b80c0a5]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ENGINE, REPORT, TYPESHADE_SRC } from '../env.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/taa', from = process.argv[2] ?? 'b80c0a5'; mkdirSync(out, { recursive: true });
const old = (path: string): string => { const r = Bun.spawnSync(['git', 'show', `${from}:engine/${path}`], { cwd: ENGINE }); if (r.exitCode) { console.log(`no ${path} in ${from}`); process.exit(1); } return r.stdout.toString(); };
const read = (p: string): string | undefined => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } };
const pack = (file: string, text: string): unknown => {
  const r = compile(text, { fileName: file, readDocument: read }), bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) { console.log(bad.map((d) => `${file}: ${d.message}`).join('\n')); process.exit(1); } return packModule(r.module);
};
const post = `${ENGINE}/shaders/post.shade.ts`, world = `${ENGINE}/tools/taa/world.shade.ts`;
writeFileSync(out + '/programs.json', JSON.stringify({ world: pack(world, read(world)!), post: pack(post, read(post)!), base: pack(post, old('shaders/post.shade.ts')) }));
writeFileSync(out + '/base_post.ts', old('src/units/post.ts').replaceAll("'../", `'${ENGINE}/src/`));
const plugin = { name: 'names', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); b.onResolve({ filter: /^base-post$/ }, () => ({ path: out + '/base_post.ts' })); } };
const b = await Bun.build({ entrypoints: [`${ENGINE}/tools/taa/page_entry.ts`], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] }); if (!b.success) { console.log(b.logs); process.exit(1); }
writeFileSync(`${out}/page.html`, '<!doctype html><meta charset="utf-8"><title>taa</title><script type="module" src="page_entry.js"></script>');
console.log('built', out);
