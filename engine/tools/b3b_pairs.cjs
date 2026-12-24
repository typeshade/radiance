// B3b part 2: the same camera drawn by the cluster path in two modes (geo=mesh and geo=voxel, or any list of extra
// queries), one page load each, held until settled; writes <out>/<view>__<tag>.rgba (raw RGBA) and .json (stats).
// usage (from engine/): SITE_ROOTS=out/site;out node tools/b3b_pairs.cjs <out dir> <port> <WxH> <scene> <views ,-sep> <tag=query>...
// Run GPU jobs through the lane's wrapper (gpu_par.sh). Needs playwright-core (D:/poc/vtex/node_modules).
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [outDir, port, res, scene, views, ...modes] = process.argv.slice(2);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  console.log('node pid', process.pid);
  const srv = await serve(Number(port), siteRoots());
  const [W, H] = res.split('x').map(Number);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    for (const view of views.split(',')) for (const m of modes) {
      const [tag, q] = [m.slice(0, m.indexOf('=')), m.slice(m.indexOf('=') + 1)];
      const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
      const msgs = []; p.on('console', (x) => msgs.push(x.text().slice(0, 200))); p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
      const t0 = Date.now();
      await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&scene=${scene}&view=${view}&res=${res}&time=7.5&shot=1&${q}`);
      await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 180000, polling: 100 });
      await p.waitForTimeout(1500);
      const st = await p.evaluate(() => ({ error: window.__app.error, stats: window.__app.stats }));
      if (st.error) { console.log(view, tag, 'error', String(st.error).slice(0, 400), msgs.slice(-5).join(' | ')); await p.close(); continue; }
      const rgba = await p.evaluate(async () => { const r = await window.__app.read(); return Array.from(r.data); });
      fs.writeFileSync(path.join(outDir, `${view}__${tag}.rgba`), Buffer.from(rgba));
      const s = st.stats || {};
      fs.writeFileSync(path.join(outDir, `${view}__${tag}.json`), JSON.stringify({ view, tag, q, W, H, ms: Date.now() - t0, error: st.error, msgs, clusters: s.clusters && { ...s.clusters, timeline: undefined }, network: s.network, gpu: s.gpu && s.gpu.total, gpuErrors: s.gpuErrors }, null, 1));
      console.log(view, tag, Date.now() - t0, 'ms', st.error || '', s.clusters ? JSON.stringify(s.clusters.found) : '', (s.gpuErrors || []).length, msgs.filter((x) => /error|fail/i.test(x)).slice(0, 3).join(' | '));
      await p.close();
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
