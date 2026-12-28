// Build the page into engine/out/site (shipped: TEST_BUILD false) and the test page into engine/out/site_test
// (TEST_BUILD true; it reads the store from out/site through tools/serve.cjs). `typeshade/runtime` is bundled
// from TYPESHADE_SRC (tools/env.ts); the store (ENGINE_STORE) is copied into out/site once, and the scene
// documents are written there (tools/make_scenes.ts).
// usage: bun tools/build_site.ts
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { SITE, SITE_TEST, TYPESHADE_SRC, compilerAbsent, siteScenes } from './env.ts';

// SITE_OUT: build the shipped page into another folder (pages and programs only; serve it before out/site_engine,
// which holds the store: SITE_ROOTS=<dir>;out/site)
const why = compilerAbsent();
if (why) { console.log(`site NOT BUILT: ${why}`); process.exit(1); }
const OUT = process.env.SITE_OUT ?? SITE, TEST = process.env.SITE_OUT ? process.env.SITE_OUT + '_test' : SITE_TEST;
// the compiler's runtime from TYPESHADE_SRC, the engine's pin in engine/node_modules (README, "In this repository")
const typeshadeRuntime = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
for (const d of [OUT, TEST]) if (!existsSync(d)) mkdirSync(d, { recursive: true });
// splitting: TypeShade's WebGL2 tier and its fuse executor are dynamic imports (runtime/device/runtimes.ts:49,
// core/fuse-executors.ts:5); split, they become chunks this WebGPU page never fetches (out/engine_report/bytes).
async function bundle(dir: string, test: boolean): Promise<number> {
  for (const f of readdirSync(dir)) if (f.endsWith('.js')) rmSync(dir + '/' + f);
  const r = await Bun.build({ entrypoints: ['src/app/main.ts', 'src/app/orbit.ts'], outdir: dir, minify: true, splitting: true, target: 'browser', format: 'esm', plugins: [typeshadeRuntime], define: { TEST_BUILD: String(test) }, naming: { entry: '[name].js', chunk: 'chunk-[hash].js' } });
  if (!r.success) { console.log(r.logs); process.exit(1); }
  // (what main.js imports and the programs, asked for with the page: else each is found only when the one before it has come)
  const parts = [...readFileSync(dir + '/main.js', 'utf8').matchAll(/(?:from|import)"\.\/(chunk-[a-z0-9]+\.js)"/g)].map((m) => m[1]!);
  const size = (f: string) => statSync(dir + '/' + f).size;
  writeFileSync(dir + '/index.html', readFileSync('src/app/index.html', 'utf8').replace('</head>', [...new Set(parts)].map((p) => `<link rel="modulepreload" href="./${p}" data-n="${size(p)}">\n`).join('') + '<link rel="preload" href="./programs.json" as="fetch" crossorigin>\n</head>').replace('src="./main.js"', `src="./main.js" data-n="${size('main.js')}"`)); cpSync('src/app/orbit.html', dir + '/orbit.html');
  return r.outputs.reduce((s, o) => s + o.size, 0);
}
const shipped = await bundle(OUT, false), test = await bundle(TEST, true);
// programs.json: the manifests without the WebGL2 parts this WebGPU page never reads
const packs = JSON.parse(readFileSync(OUT + '/programs.json', 'utf8')) as Record<string, Record<string, unknown>>;
for (const p of Object.values(packs)) { delete p['glsl']; delete p['gl']; }
writeFileSync(OUT + '/programs.json', JSON.stringify(packs));
if (!process.env.SITE_OUT) { const s = siteScenes(); if ('absent' in s) { console.log(`site has no store: ${s.absent}`); process.exit(1); } }
writeFileSync(OUT + '/_headers', ['/assets/*', '  Access-Control-Allow-Origin: *', '', '/scenes/*', '  Access-Control-Allow-Origin: *', '', '/assets/:asset/*', '  Cache-Control: public, max-age=31556952, immutable', '', '/scenes/:scene/*', '  Cache-Control: public, max-age=31556952, immutable', ''].join('\n'));
const js = readFileSync(OUT + '/main.js'), pj = readFileSync(OUT + '/programs.json');
console.log(`main.js ${js.length} B (gzip -9 ${gzipSync(js, { level: 9 }).length}), all chunks ${shipped} B; test build ${test} B; programs.json ${pj.length} B (gzip -9 ${gzipSync(pj, { level: 9 }).length})`);
