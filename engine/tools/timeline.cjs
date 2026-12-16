// Timeline of a page load (the fifth verifier's method, out/ver_engine5/settle/tl.cjs): every request's start and end,
// and the engine's numbers every 50 ms until settled; then the first picture, the settle and where the time went.
// usage (from engine/, through gpu_par.sh): node tools/timeline.cjs <engine|live> <view> <port> <out.json> [extra query]
const { PLAYWRIGHT_CORE, STORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const { serve } = require('./serve.cjs');
const fs = require('fs');
const [kind, view, port, out, extra = ''] = process.argv.slice(2);
(async () => {
  const srv = await serve(Number(port), kind === 'live' ? [STORE] : siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  console.log('browser pid', b.process && b.process() ? b.process().pid : null);
  try {
    const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
    const reqs = new Map(); let t0 = 0; const errs = [];
    p.on('pageerror', (e) => errs.push(e.message));
    p.on('request', (r) => reqs.set(r, { url: r.url().replace(/^.*?\d\//, ''), s: Date.now() - t0 }));
    p.on('requestfinished', async (r) => { const e = reqs.get(r); if (e) { e.e = Date.now() - t0; try { e.n = (await r.sizes()).responseBodySize; } catch {} } });
    t0 = Date.now();
    const q = kind === 'live' ? `test=1&view=${view}&res=1920x1080&time=7.5` : `hooks=1&shot=1&view=${view}&res=1920x1080&time=7.5${extra ? '&' + extra : ''}`;
    await p.goto(`http://127.0.0.1:${port}/index.html?${q}`);
    const samples = [];
    for (;;) {
      const s = await p.evaluate(() => { const a = window.__app; if (!a) return null; if (a.engine) { const s = a.stats; return { settled: a.settled, ready: s.ready, net: s.network.requests, gpu: s.gpu.total, owed: s.owed, err: s.error }; } return { settled: a.settled, err: a.error }; });
      samples.push({ t: Date.now() - t0, ...s });
      if (s && (s.settled || s.err)) break;
      if (Date.now() - t0 > 120000) break;
      await p.waitForTimeout(50);
    }
    const fin = await p.evaluate(() => { const a = window.__app; if (a.engine) { const s = a.stats; return { firstMs: s.firstMs, settledAt: s.settledAt, marks: s.marks, manager: s.manager, encoder: s.textures && s.textures.encoder && { images: s.textures.encoder.images, encodeMs: s.textures.encoder.encodeMs.reduce((x, y) => x + y, 0), putMs: s.textures.encoder.putMs.reduce((x, y) => x + y, 0), scratchPeak: s.textures.encoder.scratchPeak }, gpu: s.gpu, gpuErrors: s.gpuErrors, error: s.error }; } return { load: a.load }; });
    const r = [...reqs.values()];
    // network busy time: the union of [start, end] of every request
    const iv = r.filter((x) => x.e !== undefined).map((x) => [x.s, x.e]).sort((a, c) => a[0] - c[0]); let busy = 0, cur = null;
    for (const [s, e] of iv) { if (!cur || s > cur[1]) { if (cur) busy += cur[1] - cur[0]; cur = [s, e]; } else cur[1] = Math.max(cur[1], e); } if (cur) busy += cur[1] - cur[0];
    const sum = { kind, view, extra, firstMs: fin.firstMs ?? null, settledMs: fin.settledAt ? Math.round(fin.settledAt.ms) : (fin.load && fin.load.settledMs) || null, requests: r.length, lastRequestEnd: Math.max(...r.map((x) => x.e || 0)), networkBusyMs: busy, encoder: fin.encoder, gpu: fin.gpu && { total: fin.gpu.total, peak: fin.gpu.peak }, marks: fin.marks, gpuErrors: fin.gpuErrors, pageErrors: errs, error: fin.error };
    fs.writeFileSync(out, JSON.stringify({ sum, reqs: r, samples, fin }, null, 0));
    console.log(JSON.stringify(sum));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
