// Open and close the engine N times in one page (stage B2, step 6): the ledger after each close must be 0.
// usage (from engine/, through gpu_par.sh): node tools/open_close.cjs <port> <n> <out dir> [WxH 1280x720]
const { REPORT, PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [port, n = '20', outDir = REPORT + '/close', res = '1280x720'] = process.argv.slice(2);
(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const srv = await serve(Number(port), siteRoots());
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11', ...(process.env.OC_GC ? ['--js-flags=--expose-gc'] : [])] });
  console.log('browser pid', b.process && b.process() ? b.process().pid : null);
  const out = { n: Number(n), res };
  try {
    const [W, H] = res.split('x').map(Number);
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const msgs = [];
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') msgs.push(m.text().slice(0, 300)); });
    p.on('pageerror', (e) => msgs.push('[pageerror] ' + e.message));
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&res=${res}&cycle=${n}${process.env.OC_PAUSE ? '&pause=' + process.env.OC_PAUSE : ''}`);
    // a cycle that hangs is reported with the step it stopped at (window.__app.cycleAt), not as a bare timeout
    const t0 = Date.now(); let st = null;
    while (Date.now() - t0 < 120000 * Number(n)) {
      st = await p.evaluate(() => ({ done: !!(window.__app && window.__app.cycleDone), error: window.__app && window.__app.error, at: window.__app && window.__app.cycleAt, cycles: window.__app && window.__app.cycles }));
      if (st.done || st.error) break;
      await p.waitForTimeout(500);
    }
    Object.assign(out, { error: st.error || (st.done ? null : `hung at cycle step "${st.at}"`), cycles: st.cycles });
    out.msgs = msgs;
  } finally { await b.close(); srv.close(); }
  fs.writeFileSync(path.join(outDir, 'open_close.json'), JSON.stringify(out, null, 1));
  const c = out.cycles || [];
  console.log(JSON.stringify({ error: out.error, cycles: c.length, afterClose: c.map((r) => r.afterClose), openMB: c.map((r) => +(r.open / 1e6).toFixed(1)), msgs: out.msgs.slice(0, 10) }));
})().catch((e) => { console.error(e); process.exit(1); });
