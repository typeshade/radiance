// B2.1 item 7: open a scene in a build (SITE_ROOTS), take a picture of each view (debug 0) and read back the drawn ground's
// position (debug 13 x, 14 z, 15 y; shaders/terrain.shade.ts), raw RGBA per view and debug. A view is a scene view's name
// or a pose x,y,z,yaw,pitch (set with the hooks' setCamera; named pose<k> in the output). The step 4 probe
// (out/report/b2_step4/probe.cjs) with poses, a tier (TIER, default desktop) and the debug views to take (DEBUGS).
// usage (from engine/): SITE_ROOTS=<dir>;out/site node tools/b21_ground_probe.cjs <out dir> <scene> <views|poses ;-separated> <port> [WxH] [extra query]
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [outDir, scene, views, port, res = '1280x720', extra = ''] = process.argv.slice(2);
const DEBUGS = (process.env.DEBUGS || '0,13,14,15').split(',').map(Number);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  console.log('browser pid', b.process && b.process() ? b.process().pid : null, 'roots', siteRoots().join(';'));
  const [W, H] = res.split('x').map(Number);
  try {
    let k = 0;
    for (const v of views.split(';')) {
      const pose = v.includes(',') ? v.split(',').map(Number) : null, name = pose ? `pose${k++}` : v;
      for (const d of DEBUGS) {
        const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
        const msgs = []; p.on('console', (m) => msgs.push(m.text().slice(0, 200))); p.on('pageerror', (e) => msgs.push('pageerror ' + e.message));
        await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&scene=${scene}${pose ? '' : '&view=' + v}&res=${res}&time=7.5&shot=1&tier=${process.env.TIER || 'desktop'}&debug=${d}${extra ? '&' + extra : ''}`);
        await p.waitForFunction('window.__app && (window.__app.ready || window.__app.error)', null, { timeout: 180000, polling: 100 });
        const e0 = await p.evaluate(() => window.__app.error); if (e0) throw new Error('page error: ' + e0 + ' ' + msgs.join(' / '));
        if (pose) await p.evaluate((q) => window.__app.setCamera({ pos: [q[0], q[1], q[2]], yaw: q[3], pitch: q[4] }), pose);
        await p.waitForTimeout(300);
        await p.waitForFunction('window.__app.settled || window.__app.error', null, { timeout: 180000, polling: 100 });
        await p.evaluate(() => { const h = document.getElementById('hud'); if (h) h.style.display = 'none'; });
        await p.waitForTimeout(800);
        const err = await p.evaluate(() => window.__app.error);
        if (d === 0 || d === 1 || d === 7) await p.screenshot({ path: path.join(outDir, d ? `${name}_d${d}.png` : `${name}.png`) });
        const r = await p.evaluate(async () => { const r = await window.__app.read(); return { w: r.w, h: r.h, data: Array.from(r.data) }; });
        fs.writeFileSync(path.join(outDir, `${name}_d${d}.rgba`), Buffer.from(r.data));
        fs.writeFileSync(path.join(outDir, `${name}_d${d}.json`), JSON.stringify({ w: r.w, h: r.h, error: err, pose, stats: await p.evaluate(() => { const s = window.__app.stats; return { tier: s.tier, gpuErrors: s.gpuErrors, triangles: s.triangles }; }), msgs: msgs.slice(0, 20) }, null, 1));
        console.log(name, d, r.w + 'x' + r.h, err, msgs.filter((m) => /error|warn/i.test(m)).slice(0, 3).join(' | '));
        await p.close();
      }
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
