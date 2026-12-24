// What a moving camera asks of a cluster store: requests, repeats, bytes and evictions over a path, then at rest.
// usage (from engine/, SITE_ROOTS as tools/run_view.cjs): node tools/b3/move.cjs <port> "<query>" <walk|run|sway> ...
//   walk 3.2 m/s and run 16 m/s for 30 s on a circle of radius 60 m from the deep view, with a slow turn of the head;
//   sway: 0.57 degrees and 5 cm at the deep view for 20 s; cut: from glade to deep, the bytes and time until the view settles
// Prints one line of JSON a move. A file asked for twice is a repeat; the page may leave and come back from the kept file.
const { PLAYWRIGHT_CORE } = require('../env.cjs'); const { chromium } = require(PLAYWRIGHT_CORE); const path = require('path'); const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), VIEW = JSON.parse(require('fs').readFileSync(E + '/out/site/scenes/forest.scene.json', 'utf8')).views.deep, [port, query, ...moves] = process.argv.slice(2);
(async () => {
  const srv = await serve(Number(port), [E + '/out/site', E + '/out']);
  try {
    for (const move of moves) {
      const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
      try {
        const p = await b.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 }), reqs = []; p.on('pageerror', (e) => console.log('ERR', e.message));
        p.on('requestfinished', async (r) => { const s = await r.sizes().catch(() => null); reqs.push({ u: r.url(), n: s ? s.responseBodySize : 0 }); });
        await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${move === 'cut' ? 'glade' : 'deep'}&res=1920x1080&${query}`);
        const settled = () => p.waitForFunction('window.__app && window.__app.setView && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
        await settled(); await p.waitForTimeout(1500);
        const stats = () => p.evaluate(() => { const s = window.__app.stats, m = s.manager, c = s.clusters; return { evictions: m.evictions, refetches: m.refetches, bytes: s.network.bytes, rise: c && c.rise, dropped: c && c.dropped, resident: c && c.resident, slots: c && c.slots, errors: s.gpuErrors.length }; });
        const s0 = await stats(), n0 = reqs.length, t0 = Date.now();
        if (move === 'cut') { await p.evaluate(() => window.__app.setView('deep')); await p.waitForTimeout(100); await settled(); }
        else await p.evaluate(async ([kind, secs, speed, c]) => {
          const A = window.__app, G = A.engine, R = 60, cx = -70, cz = -130, start = performance.now();
          const at = (t) => { if (kind === 'sway') { return { pos: [c.pos[0] + 0.05 * Math.sin(t * 1.3), c.pos[1], c.pos[2]], yaw: c.yaw + 0.01 * Math.sin(t), pitch: c.pitch }; }
            const a = Math.PI + t * speed / R, x = cx + Math.cos(a) * R, z = cz + Math.sin(a) * R; return { pos: [x, G.groundAt(x, z) + 1.7, z], yaw: a + Math.PI + 0.7 * Math.sin(t * 0.8), pitch: 0.05 }; };
          await new Promise((res) => { const f = () => { const t = (performance.now() - start) / 1000; A.setCamera(at(t)); G.setCamera(at(t)); if (t < secs) requestAnimationFrame(f); else res(); }; f(); });
        }, [move, move === 'sway' ? 20 : 30, move === 'run' ? 16 : 3.2, VIEW]);
        const moved = Date.now() - t0, n1 = reqs.length; await settled(); const rest0 = Date.now() - t0 - moved; await p.waitForTimeout(6000); const n2 = reqs.length, s1 = await stats();
        const count = {}; for (const r of reqs) count[r.u] = (count[r.u] ?? 0) + 1;
        console.log(JSON.stringify({ move, start: n0, moving: n1 - n0, after: n2 - n1, repeats: Object.values(count).filter((x) => x > 1).length, mostRepeat: Math.max(...Object.values(count)), MB: +((s1.bytes - s0.bytes) / 1e6).toFixed(2), startMB: +(s0.bytes / 1e6).toFixed(2), ms: moved, settle_ms: rest0, evictions: s1.evictions - s0.evictions, refetches: s1.refetches - s0.refetches, rise: s1.rise, dropped: s1.dropped, resident: s1.resident, slots: s1.slots, errors: s1.errors }));
      } finally { await b.close(); }
    }
  } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
