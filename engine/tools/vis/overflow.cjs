// The cut with more clusters than its lists hold: nothing may be missing, from the first frame after a camera cut on.
// usage (from engine/, through the GPU lane): node tools/vis/overflow.cjs <site dir> <port> <WxH> <query> <view> <view> ...
// Settles each view and keeps its picture. Then cuts from view to view and reads the first, second and fifth frame after each
// cut: pixels that differ from the settled picture by more than 40 of 255, and the change of the mean. Missing plants show
// the sky or the ground, so both figures jump. Then 60 frames of each still view: the counters of the cut before and after.
const { PLAYWRIGHT_CORE } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const path = require('path');
const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), [site, port, res, query, ...views] = process.argv.slice(2);
(async () => {
  const [W, H] = res.split('x').map(Number), srv = await serve(Number(port), [path.resolve(site), E + '/out/site', E + '/out']);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    p.on('console', (m) => { if (m.type() === 'error' || /cluster cut/.test(m.text())) console.log(m.text().slice(0, 400)); });
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${views[0]}&res=${res}&time=7.5&shot=1&${query}`);
    const settled = () => p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
    const cut = () => p.evaluate(() => { const c = window.__app.stats.clusters; return { rise: c.rise.map((x) => +x.toFixed(3)), redone: c.redone, asked: c.overAsked, dropped: c.dropped, found: c.found }; });
    await settled();
    await p.evaluate(() => { window.__kept = {}; });
    for (const v of [...views, ...views]) {
      await p.evaluate((n) => window.__app.setView(n), v); await p.waitForTimeout(1500); await settled(); await p.waitForTimeout(300);
      await p.evaluate(async (n) => { window.__kept[n] = (await window.__app.read()).data.slice(); }, v);
    }
    for (const v of views) {
      const r = await p.evaluate(async (n) => {
        const A = window.__app, eng = A.engine, w = eng.views[n], c = { pos: [...w.pos], yaw: w.yaw, pitch: w.pitch }, ref = window.__kept[n], out = [];
        A.setCamera(c); eng.setCamera(c);
        for (let k = 1; k <= 5; k++) { const d = (await A.read()).data; let n40 = 0, m = 0; for (let i = 0; i < d.length; i += 4) { const x = Math.max(Math.abs(d[i] - ref[i]), Math.abs(d[i + 1] - ref[i + 1]), Math.abs(d[i + 2] - ref[i + 2])); if (x > 40) n40++; m += d[i + 1] - ref[i + 1]; } if (k !== 3 && k !== 4) out.push([k, +(100 * n40 / (d.length / 4)).toFixed(2), +(m / (d.length / 4)).toFixed(2)]); }
        return out;
      }, v);
      await p.waitForTimeout(1500); await settled();
      const a = await cut(); await p.evaluate(() => window.__app.bench(60)); await p.waitForTimeout(200); const z = await cut();
      console.log(`cut to ${v}: ${r.map(([k, s, m]) => `frame ${k} ${s} % over 40, mean ${m}`).join(', ')} | at rest ${JSON.stringify(a)} | after 60 frames ${JSON.stringify(a) === JSON.stringify(z) ? 'the same' : JSON.stringify(z)}`);
    }
    console.log('errors', JSON.stringify(await p.evaluate(() => window.__app.stats.gpuErrors)));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
