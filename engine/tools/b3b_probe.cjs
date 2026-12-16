// B3b: open a view for a fixed time and write the engine's stats (the cluster streaming timeline, the manager's
// figures) without waiting for the settle. usage (from engine/): SITE_ROOTS=out/site;out node tools/b3b_probe.cjs <out.json> <port> <view> <seconds> <query>
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs');
const { serve } = require('./serve.cjs');
const [out, port, view, secs, q = ''] = process.argv.slice(2);
(async () => {
  console.log('node pid', process.pid);
  const srv = await serve(Number(port), siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: 1920, height: 1080 } });
    const msgs = []; p.on('console', (x) => msgs.push(x.text().slice(0, 300))); p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${view}&res=1920x1080&time=7.5&shot=1&${q}`);
    await p.waitForTimeout(Number(secs) * 1000);
    const st = await p.evaluate(() => ({ error: window.__app.error, settled: window.__app.settled, stats: window.__app.stats }));
    fs.writeFileSync(out, JSON.stringify({ ...st, msgs }, null, 1));
    const s = st.stats || {}, c = s.clusters || {};
    console.log(JSON.stringify({ settled: st.settled, error: st.error, req: s.network && s.network.requests, gpu: s.gpu && s.gpu.total, manager: s.manager, cl: { ...c, timeline: undefined } }).slice(0, 2500));
    console.log((c.timeline || []).filter((_, i) => i % 6 === 0).map((r) => r.join(',')).join(' | ').slice(0, 2500));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
