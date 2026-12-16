// The budget walk (stage B2, step 2; after the fourth verifier's runner, out/ver_engine4/run4.cjs): open a view at a
// GPU budget, wait 20 s, walk the replay test's standard walk (3 s still, 6 s at 3.2 m/s, 3 s turning 0.8 rad/s,
// 4 s still; a pose every 250 ms) or fly (`fly`: 16 s straight at `speed` m/s, 20 m above the ground), sampling the
// engine's ledger every 125 ms. The invariant checked: the ledger total <= the ceiling + one upload in flight
// (the largest unit's expected bytes, reported). Writes <out>/<name>.json.
// usage (from engine/, through gpu_par.sh): node tools/budget_walk.cjs <port> <MB> <out dir> <name> [view deep] [walk|fly] [extra query] [WxH 1920x1080]
const { REPORT, PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [port, MB, outDir = REPORT + '/budget', name = 'walk', view = 'deep', mode = 'walk', extra = '', res = '1920x1080'] = process.argv.slice(2);
const LEGS = mode === 'fly' ? [{ seconds: 2 }, { seconds: 16, speed: 12 }, { seconds: 4 }] : [{ seconds: 3 }, { seconds: 6, speed: 3.2 }, { seconds: 3, turn: 0.8 }, { seconds: 4 }];
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  const pid = b.process && b.process() ? b.process().pid : null;
  console.log('browser pid', pid);
  const out = { MB: Number(MB), view, mode, extra, res };
  try {
    const [W, H] = res.split('x').map(Number);
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const msgs = [], reqs = [];
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') msgs.push(m.text().slice(0, 300)); });
    p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
    p.on('requestfinished', async (rq) => { let n = 0; try { n = (await rq.sizes()).responseBodySize; } catch {} reqs.push(rq.url().replace(`http://127.0.0.1:${port}/`, '') + ' ' + n); });
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&shot=1&view=${view}&res=${res}&time=7.5&budget=${MB}${extra ? '&' + extra : ''}`);
    await p.waitForFunction('window.__app && (window.__app.ready || window.__app.error)', null, { timeout: 180000, polling: 100 });
    out.error = await p.evaluate(() => window.__app.error || null);
    if (!out.error) {
      await p.waitForTimeout(20000); out.settledBeforeWalk = await p.evaluate(() => window.__app.settled);
      const start = await p.evaluate((v) => { const a = window.__app, e = a.engine, w = e.views[v]; return { pos: w.pos, yaw: w.yaw, pitch: w.pitch, eye: w.pos[1] - e.groundAt(w.pos[0], w.pos[2]) }; }, view);
      const eye = mode === 'fly' ? 20 : start.eye, pitch = mode === 'fly' ? -0.25 : start.pitch;
      // the flight heads for the terrain's centre, so it stays over the scene (from deep, 192 m at the view's own yaw leaves it)
      let x = start.pos[0], z = start.pos[2], yaw = mode === 'fly' ? Math.atan2(-x, z) : start.yaw; const samples = []; const n0 = reqs.length;
      const sample = async () => samples.push(await p.evaluate(() => { const s = window.__app.engine.stats(); return { t: performance.now(), total: s.gpu.total, high: s.manager.highBytes, ext: s.manager.externalBytes, streamed: s.manager.gpuBytes, budget: s.manager.budgetBytes, draining: s.manager.drainingBytes, refusals: s.gpu.refusals, poolFull: s.manager.poolFull, ev: s.manager.evictions, cat: s.gpu.byCategory }; }));
      for (const leg of LEGS) for (let s = 0; s < leg.seconds * 1000; s += 250) {
        await p.evaluate(([x, z, yaw, pitch, eye]) => { const a = window.__app, e = a.engine; a.setCamera({ pos: [x, e.groundAt(x, z) + eye, z], yaw, pitch }); }, [x, z, yaw, pitch, eye]);
        await p.waitForTimeout(125); await sample(); await p.waitForTimeout(125); await sample();
        const sp = leg.speed ?? 0, tw = leg.turn ?? 0; x += Math.sin(yaw) * sp * 0.25; z -= Math.cos(yaw) * sp * 0.25; yaw += tw * 0.25;
      }
      for (let i = 0; i < 40; i++) { await p.waitForTimeout(125); await sample(); }
      const st = await p.evaluate(() => { const s = window.__app.engine.stats(); return { budget: s.budget, gpu: s.gpu, manager: { evictions: s.manager.evictions, poolFull: s.manager.poolFull, refusals: s.manager.refusals, leaks: s.manager.leaks }, gpuErrors: s.gpuErrors, triangles: s.triangles, network: { requests: s.network.requests, bytes: s.network.bytes } }; });
      const C = Number(MB) * 1e6, upload = await p.evaluate(() => window.__app.engine.stats().manager.loadMs), U = await p.evaluate(() => window.__app.engine.stats().budget.upload);
      const over = samples.filter((s) => s.total > C);
      out.final = st;
      // B3 item 0a: the ledger's own peak (raised at every allocation, so nothing between two samples escapes it) against
      // the bound: ceiling + one upload (the largest streamed unit and its transient scratch)
      out.ledgerPeak = { peak: st.gpu.peak, bound: C + U, over: st.gpu.peak > C + U, excess: st.gpu.peak - (C + U) };
      await p.screenshot({ path: path.join(outDir, `${name}.png`) });
      out.budget = { MB: Number(MB), samples: samples.length, over: over.length, worst: Math.max(...samples.map((s) => s.total)) / C, worstTotal: Math.max(...samples.map((s) => s.total)), worstExcess: Math.max(...samples.map((s) => s.total - C)), minTotal: Math.min(...samples.map((s) => s.total)), upload: U, violations: samples.filter((s) => s.total > C + U).length, poolFull: samples[samples.length - 1].poolFull, last: samples[samples.length - 1], loadMs: upload, requests: reqs.length - n0, bytes: reqs.slice(n0).reduce((a, u) => a + Number(u.split(' ').pop()), 0) };
      out.samples = samples.map((s) => [Math.round(s.t), s.total, s.high, s.ext, s.streamed, s.budget, s.draining, s.ev, s.poolFull]);
    }
    out.msgs = msgs; out.urls = reqs;
  } finally { await b.close(); srv.close(); }
  fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(out, null, 1));
  const { urls, samples, ...brief } = out; console.log(JSON.stringify(brief).slice(0, 3000));
})().catch((e) => { console.error(e); process.exit(1); });
