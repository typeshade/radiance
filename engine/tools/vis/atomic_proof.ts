// The compiler's native `atomic<vec2u>` output on this machine's device: 4,194,304 stores of 64-bit keys into 4,099 cells
// against a CPU reference (atomic_proof_entry.ts). Builds the page into out/report/vis/proof.
// usage (from engine/): bun tools/vis/atomic_proof.ts, then through the GPU lane: node tools/vis/atomic_proof.cjs [port 9122]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { REPORT, TYPESHADE_SRC, ENGINE } from '../env.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const out = REPORT + '/vis/proof', file = ENGINE + '/shaders/atomicproof.shade.ts';
mkdirSync(out, { recursive: true });
const r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error');
if (bad.length) { console.log(bad.map((d) => d.message).join('\n')); process.exit(1); }
writeFileSync(out + '/proof.json', JSON.stringify(packModule(r.module)));
writeFileSync(out + '/index.html', '<!doctype html><script type="module" src="atomic_proof_entry.js"></script>');
const plugin = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
const b = await Bun.build({ entrypoints: [ENGINE + '/tools/vis/atomic_proof_entry.ts'], outdir: out, target: 'browser', format: 'esm', plugins: [plugin] });
if (!b.success) { console.log(b.logs); process.exit(1); }
console.log('built', out);
