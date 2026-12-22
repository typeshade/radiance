// Hero tree, part 6: several views of one scene in one page, each settled and written as a PNG (no HUD), for the picture
// comparisons (requests and bytes come from run.sh, which loads the page afresh).
// usage (from engine/, through the GPU lane): node tools/hero/shots.cjs <tag> <scene> <port> <WxH> <view[@zoom] ...> [-- query]
// view@zoom draws the middle of the view `zoom` times larger (same camera, narrower field of view).
// HERO_STORE=<folder of out/> names the store of another tree or build (default store_hero).
// BENCH=<frames> in the environment benches each view (GPU and wall ms). Writes
// out/report/hero/shots/<tag>/<view[@zoom]>.png and <tag>/stats.json (per shot: triangles, clusters, plants, pages).
const { PLAYWRIGHT_CORE } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), a = process.argv.slice(2), cut = a.indexOf('--');
const [tag, scene, port, res, ...views] = cut < 0 ? a : a.slice(0, cut), query = cut < 0 ? '' : a.slice(cut + 1).join('&');
const OUT = path.join(E, 'out/report/hero/shots', tag);
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = await serve(Number(port), [E + '/out/site', E + '/out']), [W, H] = res.split('x').map(Number);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  console.log('node pid', process.pid);
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }), msgs = [];
    p.on('console', (m) => { if (m.type() === 'error') msgs.push(m.text().slice(0, 300)); }); p.on('pageerror', (e) => msgs.push(e.message));
    const name = (v) => v.split('@')[0], zoom = (v) => Number(v.split('@')[1] || 1);
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${name(views[0])}&res=${res}&time=7.5&shot=1&scene=${process.env.HERO_STORE || 'store_hero'}/${scene}.scene.json&geocards=1${query ? '&' + query : ''}`);
    const settled = () => p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
    await settled(); await p.addStyleTag({ content: 'body > *:not(canvas) { visibility: hidden !important }' });
    const stats = {};
    for (const v of views) {
      await p.evaluate(([n, z]) => { window.__app.setView(n); window.__app.setFov(2 * Math.atan(Math.tan(Math.PI / 6) / z)); }, [name(v), zoom(v)]);
      await p.waitForTimeout(1500); await settled(); await p.waitForTimeout(700);
      const s = await p.evaluate(() => ({ error: window.__app.error, stats: window.__app.stats }));
      if (s.error) throw new Error(s.error);
      await p.screenshot({ path: path.join(OUT, v + '.png') });
      const q = (x) => { const o = x.slice().sort((m, n) => m - n); return o.length ? { median: +o[o.length >> 1].toFixed(2), p95: +o[Math.floor(o.length * 0.95)].toFixed(2), n: o.length } : null; };
      const bench = process.env.BENCH ? await p.evaluate((n) => window.__app.bench(n), Number(process.env.BENCH)) : null;
      if (bench) console.log(tag, v, 'gpu', JSON.stringify(q(bench.gpu)), 'wall', JSON.stringify(q(bench.wall)));
      stats[v] = { ...(bench ? { gpuMs: q(bench.gpu), wallMs: q(bench.wall) } : {}), triangles: s.stats.triangles, clusters: s.stats.clusters, gpu: s.stats.gpu.total, frame: s.stats.frame };
    }
    fs.writeFileSync(path.join(OUT, 'stats.json'), JSON.stringify({ tag, scene, res, query, msgs, views: stats }, null, 1));
    console.log(tag, 'done', views.length, msgs.slice(0, 5).join(' | '));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
