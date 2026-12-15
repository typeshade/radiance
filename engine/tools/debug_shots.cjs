// Screenshots of the terrain debug views (shaders/terrain.shade.ts, debug=1..8) of one view of the shipped build.
// usage (from engine/): node tools/debug_shots.cjs <out dir> <view> <debug list, e.g. 0,4,5,6,7,8> [port 8974]
const { chromium } = require('D:/poc/vtex/node_modules/playwright-core');
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [outDir, view, list, port = '8974'] = process.argv.slice(2);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), (process.env.SITE_ROOTS ? process.env.SITE_ROOTS.split(';').map((r) => path.resolve(r)) : [path.resolve('../out/site_engine')]));
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    for (const d of list.split(',')) {
      const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
      await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&scene=${process.env.SCENE || "scenes/forest.scene.json"}&view=${view}&res=1920x1080&time=7.5&debug=${d}`);
      await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
      await p.evaluate(() => { document.getElementById('hud').style.display = 'none'; });
      await p.waitForTimeout(500);
      await p.screenshot({ path: path.join(outDir, `${view}_debug${d}.png`) });
      console.log(view, d, await p.evaluate(() => window.__app.error));
      await p.close();
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
