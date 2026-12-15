// Build the page into out/site_engine (shipped: TEST_BUILD false) and the test page into
// out/engine_report/site_test (TEST_BUILD true; it reads the store from out/site_engine through tools/serve.cjs).
// usage: bun tools/build_site.ts
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// SITE_OUT: build the shipped page into another folder (pages and programs only; serve it before out/site_engine,
// which holds the store: SITE_ROOTS=<dir>;../out/site_engine)
const OUT = process.env.SITE_OUT ?? '../out/site_engine', TEST = process.env.SITE_OUT ? process.env.SITE_OUT + '_test' : '../out/engine_report/site_test';
for (const d of [OUT, TEST]) if (!existsSync(d)) mkdirSync(d, { recursive: true });
// splitting: TypeShade's WebGL2 tier and its fuse executor are dynamic imports (runtime/device/runtimes.ts:49,
// core/fuse-executors.ts:5); split, they become chunks this WebGPU page never fetches (out/engine_report/bytes).
async function bundle(dir: string, test: boolean): Promise<number> {
  for (const f of readdirSync(dir)) if (f.endsWith('.js')) rmSync(dir + '/' + f);
  const r = await Bun.build({ entrypoints: ['src/app/main.ts', 'src/app/orbit.ts'], outdir: dir, minify: true, splitting: true, target: 'browser', format: 'esm', define: { TEST_BUILD: String(test) }, naming: { entry: '[name].js', chunk: 'chunk-[hash].js' } });
  if (!r.success) { console.log(r.logs); process.exit(1); }
  cpSync('src/app/index.html', dir + '/index.html'); cpSync('src/app/orbit.html', dir + '/orbit.html');
  return r.outputs.reduce((s, o) => s + o.size, 0);
}
const shipped = await bundle(OUT, false), test = await bundle(TEST, true);
// programs.json: the manifests without the WebGL2 parts this WebGPU page never reads
const packs = JSON.parse(readFileSync(OUT + '/programs.json', 'utf8')) as Record<string, Record<string, unknown>>;
for (const p of Object.values(packs)) { delete p['glsl']; delete p['gl']; }
writeFileSync(OUT + '/programs.json', JSON.stringify(packs));
if (!process.env.SITE_OUT && !existsSync(OUT + '/assets')) { cpSync('../site/assets', OUT + '/assets', { recursive: true }); cpSync('../site/scenes', OUT + '/scenes', { recursive: true }); }
writeFileSync(OUT + '/_headers', ['/assets/*', '  Access-Control-Allow-Origin: *', '', '/scenes/*', '  Access-Control-Allow-Origin: *', '', '/assets/:asset/*', '  Cache-Control: public, max-age=31556952, immutable', '', '/scenes/:scene/*', '  Cache-Control: public, max-age=31556952, immutable', ''].join('\n'));
const js = readFileSync(OUT + '/main.js'), pj = readFileSync(OUT + '/programs.json');
console.log(`main.js ${js.length} B (gzip -9 ${gzipSync(js, { level: 9 }).length}), all chunks ${shipped} B; test build ${test} B; programs.json ${pj.length} B (gzip -9 ${gzipSync(pj, { level: 9 }).length})`);
