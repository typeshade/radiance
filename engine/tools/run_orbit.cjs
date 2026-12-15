// The second host (orbit.html, shipped build, no hooks module): open it on a scene, wait until the engine says
// settled (or 60 s), then write the engine's numbers, the requests and a screenshot.
// usage (from engine/): node tools/run_orbit.cjs <out dir> [scene scenes/patch.scene.json] [port 8973]
const { chromium } = require('D:/poc/vtex/node_modules/playwright-core');
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [outDir, scene = 'scenes/patch.scene.json', port = '8973'] = process.argv.slice(2);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), (process.env.SITE_ROOTS ? process.env.SITE_ROOTS.split(';').map((r) => path.resolve(r)) : [path.resolve('../out/site_engine')]));
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: 1280, height: 720 } }), msgs = [], reqs = [];
    p.on('console', (m) => { if (m.type() !== 'log') msgs.push('[' + m.type() + '] ' + m.text().slice(0, 300)); });
    p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
    p.on('requestfinished', async (rq) => { let n = 0; try { n = (await rq.sizes()).responseBodySize; } catch {} reqs.push(`${rq.url().replace(`http://127.0.0.1:${port}/`, '')} ${n}`); });
    await p.goto(`http://127.0.0.1:${port}/orbit.html?scene=${scene}`);
    await p.waitForFunction('window.__orbit && (window.__orbit.stats().settled || window.__orbit.stats().error)', null, { timeout: 60000, polling: 200 }).catch((e) => msgs.push('[timeout] ' + e.message.slice(0, 120)));
    await p.waitForTimeout(2000);
    const s = await p.evaluate(() => { if (!window.__orbit) return { line: document.getElementById('hud').textContent }; const s = window.__orbit.stats(); return { name: window.__orbit.name, settled: s.settled, error: s.error, gpuErrors: s.gpuErrors, network: s.network, gpu: s.gpu.total, triangles: s.triangles, instances: s.instances, draws: s.draws, owed: s.owed, manager: { inFlight: s.manager.inFlight, requests: s.manager.requests } }; });
    await p.screenshot({ path: path.join(outDir, 'orbit_patch.png') });
    const out = { ...s, requests: reqs, msgs };
    fs.writeFileSync(path.join(outDir, 'orbit_patch.json'), JSON.stringify(out, null, 1));
    console.log(JSON.stringify({ ...s, requestsSeen: reqs.length }), '\n' + msgs.join('\n'));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
