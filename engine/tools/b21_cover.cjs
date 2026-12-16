// B2.1 item 8: how much of a view the foliage covers, by distance and tier. Opens a scene in a build (SITE_ROOTS) once per
// tier, then backs the camera away from a pose along its own forward direction (main.ts: forward = (sin yaw, -cos yaw))
// by each distance, waits until settled, and reads the canvas back. Writes <tier>_d<distance>.rgba/.json;
// tools/b21_cover.py counts the pixels.
// usage (from engine/): SITE_ROOTS=<dir>;out/site node tools/b21_cover.cjs <out dir> <scene> <x,y,z,yaw,pitch> <distances ,-separated> <tiers ,-separated> <port> [WxH]
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [outDir, scene, poseS, distS, tierS, port, res = '1280x720'] = process.argv.slice(2);
const [x, y, z, yaw, pitch] = poseS.split(',').map(Number);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  console.log('browser pid', b.process && b.process() ? b.process().pid : null, 'roots', siteRoots().join(';'));
  const [W, H] = res.split('x').map(Number);
  try {
    for (const tier of tierS.split(',')) {
      const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
      const msgs = []; p.on('console', (m) => msgs.push(m.text().slice(0, 200))); p.on('pageerror', (e) => msgs.push('pageerror ' + e.message));
      await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&scene=${scene}&res=${res}&time=7.5&shot=1&tier=${tier}`);
      await p.waitForFunction('window.__app && (window.__app.ready || window.__app.error)', null, { timeout: 180000, polling: 100 });
      const e0 = await p.evaluate(() => window.__app.error); if (e0) throw new Error('page error: ' + e0);
      await p.evaluate(() => { const h = document.getElementById('hud'); if (h) h.style.display = 'none'; });
      for (const d of distS.split(',').map(Number)) {
        const pos = [x - d * Math.sin(yaw), y, z + d * Math.cos(yaw)];
        await p.evaluate((q) => window.__app.setCamera(q), { pos, yaw, pitch });
        await p.waitForTimeout(500);
        await p.waitForFunction('window.__app.settled || window.__app.error', null, { timeout: 180000, polling: 100 });
        await p.waitForTimeout(800);
        const r = await p.evaluate(async () => { const r = await window.__app.read(); return { w: r.w, h: r.h, data: Array.from(r.data) }; });
        fs.writeFileSync(path.join(outDir, `${tier}_d${d}.rgba`), Buffer.from(r.data));
        const st = await p.evaluate(() => { const s = window.__app.stats; return { error: s.error, tier: s.tier, gpuErrors: s.gpuErrors }; });
        fs.writeFileSync(path.join(outDir, `${tier}_d${d}.json`), JSON.stringify({ w: r.w, h: r.h, pos, yaw, pitch, ...st, msgs: msgs.filter((m) => /error|warn/i.test(m)).slice(0, 10) }, null, 1));
        console.log(tier, d, r.w + 'x' + r.h, JSON.stringify(st));
      }
      await p.close();
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
