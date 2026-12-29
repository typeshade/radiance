// Builds the page of the steam trial into out/report/steam. Then tools/steam/run.cjs opens it.
// usage (from engine/): bun tools/steam/build.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ENGINE, REPORT, TYPESHADE_SRC } from '../env.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/steam', here = ENGINE + '/tools/steam'; mkdirSync(out, { recursive: true });
const packs = Object.fromEntries(['sim', 'draw', 'scene'].map((name) => {
  const file = name === 'sim' ? ENGINE + '/shaders/steamair.shade.ts' : `${here}/${name}.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) { console.log(bad.map((d) => `${name}: ${d.message}`).join('\n')); process.exit(1); } return [name, packModule(r.module)];
}));
writeFileSync(out + '/programs.json', JSON.stringify(packs));
const plugin = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
const b = await Bun.build({ entrypoints: [here + '/steam_entry.ts'], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] }); if (!b.success) { console.log(b.logs); process.exit(1); }
writeFileSync(`${out}/steam.html`, '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>steam</title><style>body{margin:0;background:#000;color:#aaa}canvas{display:block;max-width:100vw}</style><canvas></canvas><pre id="out"></pre><script type="module" src="steam_entry.js"></script><script type="module">window.result.then((r) => { if (r.text !== "live") document.getElementById("out").textContent = r.text; }, (e) => { document.getElementById("out").textContent = e.message; });</script>');
console.log('built', out);
