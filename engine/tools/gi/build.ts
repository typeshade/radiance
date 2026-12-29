// Builds the pages of tools/gi into out/report/gi: proof.html (proof_entry.ts), time.html (time_entry.ts) and
// texels.html (texels_entry.ts). Then tools/gi/run.cjs opens one.
// usage (from engine/): bun tools/gi/build.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ENGINE, REPORT, TYPESHADE_SRC } from '../env.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/gi'; mkdirSync(out, { recursive: true });
const packs = Object.fromEntries(['shaders/giplan', 'shaders/place', 'shaders/gi', 'tools/gi/spread_before'].map((path) => {
  const name = path.slice(path.lastIndexOf('/') + 1), file = `${ENGINE}/${path}.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) { console.log(bad.map((d) => `${name}: ${d.message}`).join('\n')); process.exit(1); } return [name, packModule(r.module)];
}));
writeFileSync(out + '/programs.json', JSON.stringify(packs));
const plugin = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
for (const page of ['proof', 'time', 'texels']) {
  const b = await Bun.build({ entrypoints: [`${ENGINE}/tools/gi/${page}_entry.ts`], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] }); if (!b.success) { console.log(b.logs); process.exit(1); }
  writeFileSync(`${out}/${page}.html`, `<!doctype html><meta charset="utf-8"><title>gi ${page}</title><pre id="out">running</pre><script type="module" src="${page}_entry.js"></script><script type="module">window.result.then((r) => { document.getElementById('out').textContent = r.text ?? JSON.stringify(r, null, 1); });</script>`);
}
console.log('built', out);
