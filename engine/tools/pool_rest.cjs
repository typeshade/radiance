// The page pool at rest: open a scene, wait for the settle (at most `cap` seconds), hold it `hold` seconds and count
// the requests that still go out (the goal: 0), with the settle time, the page fetches, the evictions and the pool's
// error threshold. One line a row, and a picture (raw RGBA and PNG) where `pics` is given.
// usage (from engine/): SITE_ROOTS=<site>;<store parent> node tools/pool_rest.cjs <out dir> <port> <row> [<row> ...]
//   row: name|view|query      e.g. "desktop|deep|scene=scenes/forest.scene.json&geoindex=store_b3b/geo.json&geocards=1&tier=desktop"
//   a view list a+b+c is walked in one page (each settled and held); env CAP, HOLD (seconds), PICS=1
// Run it through the lane's wrapper (gpu_par.sh).
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [out, port, ...rows] = process.argv.slice(2);
const CAP = Number(process.env.CAP || 25) * 1000, HOLD = Number(process.env.HOLD || 8) * 1000, [W, H] = (process.env.RES || '1920x1080').split('x').map(Number);
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const table = [];
  for (const row of rows) {
    const [name, viewList, query = ''] = row.split('|'), views = viewList.split('+');
    const srv = await serve(Number(port), siteRoots());
    const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
    try {
      const p = await b.newPage({ viewport: { width: Math.min(W, 1920), height: Math.min(H, 1080) } }), urls = [], msgs = [];
      p.on('request', (r) => urls.push(r.url())); p.on('pageerror', (e) => msgs.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') msgs.push(m.text().slice(0, 300)); });
      const isPage = (u) => /\/p\d+\.bin/.test(u);
      let t0 = Date.now();
      await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${views[0]}&res=${W}x${H}&time=7.5&shot=1&${query}`);
      for (let i = 0; i < views.length; i++) {
        if (i) { t0 = Date.now(); await p.evaluate((v) => window.__app.setView(v), views[i]); await p.waitForTimeout(400); }
        let settled = null;
        while (Date.now() - t0 < CAP) { if (await p.evaluate(() => !!(window.__app && (window.__app.settled || window.__app.error)))) { settled = Date.now() - t0; break; } await p.waitForTimeout(50); }
        const n0 = urls.length; await p.waitForTimeout(HOLD); const n1 = urls.length;
        const s = await p.evaluate(() => ({ error: window.__app.error, s: window.__app.stats })), c = (s.s && s.s.clusters) || {}, m = (s.s && s.s.manager) || {}, pages = urls.filter(isPage);
        const r = { name, view: views[i], settledMs: settled, restRequests: n1 - n0, requests: urls.length, pageFetches: pages.length, pageFiles: new Set(pages).size, evictions: m.evictions, refetches: m.refetches, poolFull: m.poolFull, slots: c.slots, resident: c.resident, usable: c.usable, wanted: c.wanted, leftOut: c.leftOut, threshold: c.threshold && +c.threshold.toFixed(3), damaged: m.damaged, meshBytes: s.s && s.s.network.byKind.mesh, gpuMB: s.s && +(s.s.gpu.total / 1e6).toFixed(1), error: s.error, gpuErrors: s.s && s.s.gpuErrors, msgs: msgs.filter((x) => !/powerPreference/.test(x)).slice(0, 6) };
        table.push(r); console.log(JSON.stringify(r));
        fs.writeFileSync(path.join(out, `${name}_${views[i]}.json`), JSON.stringify({ ...r, restUrls: urls.slice(n0, n1).map((u) => u.replace(/^.*?\/\/[^/]*\//, '')), manager: m, clusters: c }, null, 1));
        if (process.env.PICS) {
          const im = await p.evaluate(async () => { const x = await window.__app.read(), d = new Uint8Array(x.data.buffer || x.data, x.data.byteOffset || 0, x.data.length); let t = ''; for (let k = 0; k < d.length; k += 32768) t += String.fromCharCode.apply(null, d.subarray(k, k + 32768)); return { w: x.w, h: x.h, b: btoa(t) }; });
          fs.writeFileSync(path.join(out, `${name}_${views[i]}.rgba`), Buffer.from(im.b, 'base64')); await p.screenshot({ path: path.join(out, `${name}_${views[i]}.png`) });
        }
      }
    } finally { await b.close(); srv.close(); }
  }
  fs.writeFileSync(path.join(out, 'table.json'), JSON.stringify(table, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
