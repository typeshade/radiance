// The view harness: serve the SHIPPED build (out/site_engine, with its store) and open a view in headless
// Chrome on the real GPU with `hooks=1`: the page then imports its test hooks module (src/app/hooks.ts, a chunk
// a visitor never fetches; its request is listed and left out of the page's numbers). Wait until settled, hold
// 8 s (no request may go out at rest), then bench 300 frames (each waited for on the GPU: wall ms; GPU ms from
// timestamp-query when the adapter has it), and write the numbers, the requests, the GPU errors, a screenshot
// and the canvas read back (raw RGBA in <view>.rgba for the picture diff).
// usage (from engine/): node tools/run_view.cjs <view> <WxH> <out dir> [port 8970] [extra query] [page index.html]
// Run GPU jobs through the lane's wrapper (gpu_par.sh). Needs playwright-core (D:/poc/vtex/node_modules).
const { chromium } = require('D:/poc/vtex/node_modules/playwright-core');
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [view = 'deep', res = '1920x1080', outDir = '../out/engine_report/run', port = '8970', extra = '', page = 'index.html'] = process.argv.slice(2);
const ROOTS = (process.env.SITE_ROOTS ? process.env.SITE_ROOTS.split(';').map((r) => path.resolve(r)) : [path.resolve('../out/site_engine')]);
const q = (a) => { const s = a.slice().sort((x, y) => x - y); return { n: s.length, median: s[s.length >> 1], p95: s[Math.floor(s.length * 0.95)] }; };
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), ROOTS);
  const [W, H] = res.split('x').map(Number);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  const pid = b.process && b.process() ? b.process().pid : null;
  console.log('browser pid', pid, 'measured: shipped build out/site_engine');
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const msgs = [], reqs = [];
    p.on('console', (m) => msgs.push('[' + m.type() + '] ' + m.text().slice(0, 300)));
    p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
    p.on('requestfinished', async (rq) => { let n = 0; try { const s = await rq.sizes(); n = s.responseBodySize; } catch {} reqs.push({ url: rq.url().replace(`http://127.0.0.1:${port}/`, ''), n }); });
    const t0 = Date.now();
    await p.goto(`http://127.0.0.1:${port}/${page}?hooks=1&view=${view}&res=${res}&time=7.5&shot=1${extra ? '&' + extra : ''}`);
    await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 240000, polling: 100 });
    const tS = Date.now(), nS = reqs.length;
    await p.waitForTimeout(8000);
    const st = await p.evaluate(() => ({ error: window.__app.error, stats: window.__app.stats }));
    await p.screenshot({ path: path.join(outDir, `${view}.png`) });
    const pix = await p.evaluate(async () => { const r = await window.__app.read(); let s = [0, 0, 0]; const d = r.data, n = r.w * r.h; for (let i = 0; i < d.length; i += 4) { s[0] += d[i]; s[1] += d[i + 1]; s[2] += d[i + 2]; } window.__rgba = r; return { w: r.w, h: r.h, mean: s.map((v) => +(v / n).toFixed(1)) }; });
    const rgba = await p.evaluate(() => Array.from(window.__rgba.data));
    fs.writeFileSync(path.join(outDir, `${view}.rgba`), Buffer.from(rgba));
    const bench = await p.evaluate(async () => window.__app.bench(300));
    const hooksReq = reqs.filter((r) => /hooks/.test(r.url));
    const out = { view, res, measured: 'shipped build out/site_engine (hooks=1)', settledMs: tS - t0, requestsAtSettle: nS, requestsAfter8s: reqs.length, restRequests: reqs.slice(nS), totalBodyBytes: reqs.reduce((s, r) => s + r.n, 0), pixels: pix, frameWall: q(bench.wall), frameGpu: bench.gpu.length ? q(bench.gpu) : null, ...st, msgs, urls: reqs.map((r) => `${r.url} ${r.n}`), hooksRequests: hooksReq };
    fs.writeFileSync(path.join(outDir, `${view}.json`), JSON.stringify(out, null, 1));
    const s = st.stats || {};
    console.log(JSON.stringify({ settledMs: out.settledMs, requestsAtSettle: nS, after8s: reqs.length, rest: out.restRequests.length, network: s.network && { requests: s.network.requests, bytes: s.network.bytes, firstRequests: s.network.firstRequests, firstBytes: s.network.firstBytes }, gpu: s.gpu, triangles: s.triangles, instances: s.instances, draws: s.draws, tier: s.tier, gpuErrors: s.gpuErrors, error: st.error, frameWall: out.frameWall, frameGpu: out.frameGpu, pixels: pix, evictions: s.manager && s.manager.evictions, leaks: s.manager && s.manager.leaks }, null, 1));
    console.log(msgs.slice(0, 30).join('\n'));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
