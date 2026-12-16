// Parity of the engine's shipped page (engine/out/site, hooks=1) and the live page (site/, test=1) on this machine:
// the same server (tools/serve.cjs), the same browser flags, the same views at the same size and clock.
// usage (from engine/): node tools/parity.cjs <engine|live> <out dir> <views comma list | walk> [--bench] [port]
//  without --bench (run it through gpu_par.sh): per view a fresh page; requests and body bytes at settle (from the
//    browser's own network events), requests in the 8 s after (at rest), GPU errors, the page's own numbers, and a
//    screenshot with the HUD hidden (<view>.png) for the picture diff (tools/picdiff.py).
//  walk: from deep (settled), the standard walk of src/units/replay.test.ts (3 s still, 6 s at 3.2 m/s, 3 s turning
//    0.8 rad/s, 4 s still) driven in real time, a pose every 250 ms; then wait to settle; requests and bytes of the walk.
//  --bench (run it through gpu_quiet.sh): settle, then 300 frames each waited for on the GPU: wall ms per frame, and
//    for the engine GPU ms from timestamp-query (cull pass start to the frame's end).
const { STORE, SITE, REPORT, PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const argv = process.argv.slice(2), bench = argv.includes('--bench'), [kind, outDir, viewArg, port = kind === 'live' ? '8972' : '8971'] = argv.filter((a) => a !== '--bench');
const ROOT = path.resolve(kind === 'live' ? STORE : SITE);
const W = 1920, H = 1080;
const q = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? { n: s.length, median: +s[s.length >> 1].toFixed(2), p95: +s[Math.floor(s.length * 0.95)].toFixed(2) } : null; };
const LEGS = [{ seconds: 3 }, { seconds: 6, speed: 3.2 }, { seconds: 3, turn: 0.8 }, { seconds: 4 }];
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), kind === 'live' ? [ROOT] : siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  const results = {};
  try {
    for (const view of viewArg.split(',')) {
      const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
      const msgs = [], reqs = [];
      p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') msgs.push('[' + m.type() + '] ' + m.text().slice(0, 300)); });
      p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
      p.on('requestfinished', async (rq) => { let n = 0; try { n = (await rq.sizes()).responseBodySize; } catch {} reqs.push({ url: rq.url().replace(`http://127.0.0.1:${port}/`, ''), n, t: Date.now() }); });
      p.on('requestfailed', (rq) => msgs.push('[requestfailed] ' + rq.url()));
      const v0 = view === 'walk' ? 'deep' : view;
      const query = kind === 'live' ? `test=1&view=${v0}&res=${W}x${H}&time=7.5` : `hooks=1&shot=1&view=${v0}&res=${W}x${H}&time=7.5${process.env.PARITY_EXTRA ? '&' + process.env.PARITY_EXTRA : ''}`;   // PARITY_EXTRA: engine switches (e.g. bc=0)
      const t0 = Date.now();
      await p.goto(`http://127.0.0.1:${port}/index.html?${query}`);
      await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 300000, polling: 100 });
      const tS = Date.now(), nS = reqs.length, bS = reqs.reduce((s, r) => s + r.n, 0);
      const r = { kind, view, measured: kind === 'live' ? 'site/ (live page, test=1)' : 'engine/out/site shipped build (hooks=1 loads src/app/hooks.ts as its own chunk)', settledMs: tS - t0, requests: nS, bytes: bS };
      if (bench) {
        await p.waitForTimeout(3000);
        if (kind === 'live') {
          const wall = await p.evaluate(async () => { const a = []; for (let i = 0; i < 300; i++) { a.push(await window.__app.bench(1)); await new Promise((r) => setTimeout(r, 0)); } return a; });
          r.frameWall = q(wall); r.frameGpu = null;
        } else {
          const x = await p.evaluate(async () => window.__app.bench(300)); r.frameWall = q(x.wall); r.frameGpu = q(x.gpu);
        }
      } else if (view === 'walk') {
        const start = await p.evaluate(() => { const a = window.__app; if (a.engine) { const v = a.engine.views.deep; return { pos: v.pos, yaw: v.yaw, pitch: v.pitch, eye: v.pos[1] - a.engine.groundAt(v.pos[0], v.pos[2]) }; } return { pos: a.cam.pos.slice(), yaw: a.cam.yaw, pitch: a.cam.pitch }; });
        let x = start.pos[0], z = start.pos[2], yaw = start.yaw; const tw0 = Date.now(), nW = reqs.length;
        for (const leg of LEGS) for (let s = 0; s < leg.seconds * 1000; s += 250) {
          await p.evaluate(([x, z, yaw, pitch, eye]) => { const a = window.__app; if (a.engine) { const e = a.engine; a.setCamera({ pos: [x, e.groundAt(x, z) + eye, z], yaw, pitch }); } else { a.cam.pos[0] = x; a.cam.pos[2] = z; a.cam.yaw = yaw; } }, [x, z, yaw, start.pitch, start.eye]);
          await p.waitForTimeout(250);
          const sp = leg.speed ?? 0, tw = leg.turn ?? 0; x += Math.sin(yaw) * sp * 0.25; z -= Math.cos(yaw) * sp * 0.25; yaw += tw * 0.25;
        }
        const tE = Date.now(), nE = reqs.length;
        await p.waitForFunction('window.__app.settled || window.__app.error', null, { timeout: 300000, polling: 100 });
        r.walk = { ms: tE - tw0, requestsDuring: nE - nW, bytesDuring: reqs.slice(nW, nE).reduce((s, q) => s + q.n, 0), settleAfterMs: Date.now() - tE, requestsToSettle: reqs.length - nW, bytesToSettle: reqs.slice(nW).reduce((s, q) => s + q.n, 0), totalRequests: reqs.length, totalBytes: reqs.reduce((s, q) => s + q.n, 0) };
        await p.waitForTimeout(250);
      } else {
        await p.waitForTimeout(8000);
        r.restRequests = reqs.slice(nS).map((q) => `${q.url} ${q.n}`);
        await p.evaluate(() => { for (const id of ['hud', 'note']) { const el = document.getElementById(id); if (el) el.style.display = 'none'; } });
        await p.waitForTimeout(300);
        await p.screenshot({ path: path.join(outDir, `${kind}_${view}.png`) });
      }
      r.page = await p.evaluate(() => { const a = window.__app; if (a.engine) { const s = a.stats; return { error: s.error, gpuErrors: s.gpuErrors, gpu: s.gpu, triangles: s.triangles, instances: s.instances, draws: s.draws, network: s.network, settledAt: s.settledAt, firstMs: s.firstMs, manager: { evictions: s.manager.evictions, leaks: s.manager.leaks, reclaimed: s.manager.reclaimed } }; }
        const st = a.stats || {}; return { error: a.error, gpuErrors: a.gpuErrors, vram: a.vram, triangles: st.tris, cards: st.cards, plants: st.plants, imps: st.imps, draws: st.draws, load: a.load && { total: a.load.total, requests: a.load.requests, first: a.load.first, ms: a.load.ms } }; });
      r.msgs = msgs; r.urls = reqs.map((q) => `${q.url} ${q.n}`);
      results[view] = r;
      fs.writeFileSync(path.join(outDir, `${kind}_${view}${bench ? '_bench' : ''}.json`), JSON.stringify(r, null, 1));
      const { urls, msgs: m, ...brief } = r; console.log(JSON.stringify(brief)); if (m.length) console.log(m.slice(0, 8).join('\n'));
      await p.close();
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
