// Builds the pages of tools/gi into out/report/gi: proof.html (proof_entry.ts) and time.html (time_entry.ts). Then tools/gi/run.cjs opens one.
// usage (from engine/): bun tools/gi/build.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ENGINE, REPORT, TYPESHADE_SRC } from '../env.ts';
import { COUNT } from './count.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/gi'; mkdirSync(out, { recursive: true });
const packs = Object.fromEntries(['giplan', 'place', 'count'].map((name) => {
  const file = `${ENGINE}/${name === 'count' ? 'tools/gi' : 'shaders'}/${name}.shade.ts`, r = compile(name === 'count' ? COUNT : readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) { console.log(bad.map((d) => `${name}: ${d.message}`).join('\n')); process.exit(1); } return [name, packModule(r.module)];
}));
writeFileSync(out + '/programs.json', JSON.stringify(packs));
const plugin = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
for (const page of ['proof', 'time']) {
  const b = await Bun.build({ entrypoints: [`${ENGINE}/tools/gi/${page}_entry.ts`], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] }); if (!b.success) { console.log(b.logs); process.exit(1); }
  writeFileSync(`${out}/${page}.html`, `<!doctype html><meta charset="utf-8"><title>gi ${page}</title><pre id="out">running</pre><script type="module" src="${page}_entry.js"></script><script type="module">window.result.then((r) => { document.getElementById('out').textContent = r.text ?? JSON.stringify(r, null, 1); });</script>`);
}
console.log('built', out);
