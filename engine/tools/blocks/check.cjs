// The block encoders of shaders/bcenc and etcenc on real tiles: ms, error, and ETC2 as the adapter reads it (tools/blocks/check.ts).
// usage (from engine/, through gpu_par.sh; frame times through gpu_quiet.sh): node tools/blocks/check.cjs <hw|sw> <dispatches a time> <tile store> [programs.json]
// hw: the machine's GPU. sw: Chrome's software adapter, which has ETC2 textures where a desktop GPU has none.
const { PLAYWRIGHT_CORE, SITE } = require('../env.cjs'), { chromium } = require(PLAYWRIGHT_CORE);
const http = require('http'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const [kind, times, store, programs = SITE + '/programs.json'] = process.argv.slice(2);
const idx = JSON.parse(fs.readFileSync(store + '/tex.json')), list = [];
// of each piece a tile of the finest level and one of the next: the one whose file is larger than three quarters of the level's
for (const [n, a] of Object.entries(idx.assets)) for (const l of [0, 1]) { const N = (a.size / idx.tile) >> l, row = a.bytes[l]; if (N < 2) continue; const i = [...row.keys()].sort((p, q) => row[q] - row[p])[Math.floor(row.length / 4)]; list.push([n, l, Math.floor(i / N), i % N]); }
(async () => {
  const page = execFileSync(process.env.BUN || 'bun', ['build', path.join(__dirname, 'check.ts'), '--target', 'browser'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const srv = http.createServer((q, r) => {
    const u = q.url.split('?')[0], js = (t) => { r.setHeader('content-type', 'text/javascript'); r.end(t); };
    if (u === '/') { r.setHeader('content-type', 'text/html'); r.end('<script src=decode.js></script><script type=module src=page.js></script>'); }
    else if (u === '/page.js') js(page); else if (u === '/decode.js') js(fs.readFileSync(path.join(__dirname, 'decode.js'))); else if (u === '/programs.json') r.end(fs.readFileSync(programs));
    else { const f = path.join(store, u.replace('/tiles/', '')); if (f.startsWith(path.normalize(store)) && fs.existsSync(f)) r.end(fs.readFileSync(f)); else { r.statusCode = 404; r.end(); } }
  }); await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', ...(kind === 'sw' ? ['--use-webgpu-adapter=swiftshader'] : [])] });
  try {
    const p = await b.newPage(); p.setDefaultTimeout(250000); await p.goto(`http://127.0.0.1:${srv.address().port}/`); await p.waitForFunction('window.run');
    const r = await p.evaluate(([l, t]) => window.run(l, t), [list, +times]), m = {}; console.log(`ETC2 textures: ${r.hw}, pipelines ms ${JSON.stringify(r.make)}, errors ${r.errs.length}`, ...r.errs);
    for (const o of r.res) { console.log(JSON.stringify(o)); for (const k in o) for (const [i, v] of [].concat(o[k]).entries()) if (typeof v === 'number' && k !== 'l') (m[Array.isArray(o[k]) ? k + i : k] ??= []).push(v); }
    console.log(`mean of ${r.res.length}`, JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, a]) => [k, +(a.reduce((x, y) => x + y) / a.length).toFixed(3)]))));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(String(e).slice(0, 800)); process.exit(1); });
