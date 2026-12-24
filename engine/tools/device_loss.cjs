// The loss of the GPU device while the engine draws: stats().error and stats().gpuErrors name it, the frame loop and the
// fetches stop, read() refuses, and close() still ends. Two losses: 'destroy' (the page destroys the engine's own device)
// and 'crash' (the browser's GPU process ends, as after a driver fault).
// usage (from engine/, through gpu_par.sh): node tools/device_loss.cjs <port> [query view=deep]   exit 1 when a check fails
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const { serve } = require('./serve.cjs');
const [port = '8971', query = 'view=deep'] = process.argv.slice(2);
const run = async (kind) => {
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 });
    await p.addInitScript(() => {
      const ask = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = async function (d) { return (window.__device = await ask.call(this, d)); };
      const submit = GPUQueue.prototype.submit; window.__submits = 0;
      GPUQueue.prototype.submit = function (l) { window.__submits++; return submit.call(this, l); };
    });
    let asked = 0; p.on('request', () => { asked++; });
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&res=960x540&${query}`);
    await p.waitForFunction('window.__app && ((window.__app.engine && window.__app.stats.ready) || window.__app.error)', null, { timeout: 120000 });
    const look = () => p.evaluate(() => { const s = window.__app.stats; return { error: s.error, gpuErrors: [...s.gpuErrors], submits: window.__submits }; });
    const before = { ...(await look()), asked };
    if (kind === 'destroy') await p.evaluate(() => window.__device.destroy());
    else await (await b.newBrowserCDPSession()).send('Browser.crashGpuProcess').catch(() => {});
    await p.waitForTimeout(1500);
    const a = { ...(await look()), asked }; await p.waitForTimeout(1500); const z = { ...(await look()), asked };
    const read = await p.evaluate(async () => { try { await window.__app.engine.read(); return 'a picture'; } catch (e) { return e.message; } });
    const closed = await p.evaluate(() => Promise.race([window.__app.engine.close().then(() => 'closed', (e) => 'failed: ' + e.message), new Promise((ok) => setTimeout(() => ok('hangs'), 10000))]));
    const lost = /^the GPU device is lost/;
    const checks = { 'no error before': before.error === null && !before.gpuErrors.length, 'the error names the loss': lost.test(z.error ?? ''), 'one GPU error names it': z.gpuErrors.filter((e) => lost.test(e)).length === 1, 'no frame after it': a.submits === z.submits, 'no request after it': a.asked === z.asked, 'read() refuses': lost.test(read), 'close() ends': closed === 'closed' };
    console.log(kind, JSON.stringify({ error: z.error, gpuErrors: z.gpuErrors, submits: [before.submits, a.submits, z.submits], read, closed }));
    for (const [k, ok] of Object.entries(checks)) console.log(`  ${ok ? 'pass' : 'FAIL'}  ${k}`);
    return Object.values(checks).every(Boolean);
  } finally { await b.close(); }
};
(async () => {
  const srv = await serve(Number(port), siteRoots());
  try { const r = []; for (const k of ['destroy', 'crash']) r.push(await run(k)); process.exitCode = r.every(Boolean) ? 0 : 1; } finally { srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
