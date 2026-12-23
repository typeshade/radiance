// The time from one frame to the next in the page's own loop, with its parts: a GPU timer alone does not show the time the GPU waits.
// usage (from engine/, alone on the GPU): node tools/vis/pace.cjs <site dir> <port> <WxH> <query> <seconds> <view> ...
// The clock runs and nothing is read from the picture. A frame is counted once, at its render pass "resolve". (Do not count
// getCurrentTexture: the engine calls it twice a frame, so the interval comes out at half its length.)
// Prints for each view, in ms a frame: the interval, its median and 95th percentile, submit to done, the GPU timer (first to last
// timestamp) and the time the GPU stands still between two frames (last timestamp to the next frame's first, the GPU's clock).
const { PLAYWRIGHT_CORE } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const path = require('path');
const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), [site, port, res, query, secs, ...views] = process.argv.slice(2);
const probe = () => {
  const F = window.__pace = { on: false, t: [], sub: [], done: [], gpu: [] };
  const begin = GPUCommandEncoder.prototype.beginRenderPass, submit = GPUQueue.prototype.submit, range = GPUBuffer.prototype.getMappedRange;
  GPUCommandEncoder.prototype.beginRenderPass = function (d) { if (F.on && d.label === 'resolve') F.t.push(performance.now()); return begin.call(this, d); };
  GPUQueue.prototype.submit = function (x) {
    submit.call(this, x);
    const i = F.t.length - 1; if (!F.on || F.sub.length > i) return;
    F.sub.push(performance.now()); this.onSubmittedWorkDone().then(() => { F.done[i] = performance.now(); });
  };
  GPUBuffer.prototype.getMappedRange = function (...a) { const r = range.apply(this, a); if (F.on && /^timestamps back/.test(this.label)) { const v = new BigUint64Array(r, 0, 2); F.gpu.push([Number(v[0]) / 1e6, Number(v[1]) / 1e6]); } return r; };
};
(async () => {
  const [W, H] = res.split('x').map(Number), srv = await serve(Number(port), [path.resolve(site), E + '/out/site', E + '/out']);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }); await p.addInitScript(probe);
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${views[0]}&res=${res}&${query}`);
    for (const v of views) {
      await p.waitForFunction('window.__app && (window.__app.engine || window.__app.error)', null, { timeout: 120000 });
      await p.evaluate((n) => window.__app.setView(n), v); await p.waitForTimeout(1500);
      await p.waitForFunction('window.__app.settled || window.__app.error', null, { timeout: 120000, polling: 100 });
      const f = await p.evaluate(async (s) => { const F = window.__pace, wait = (ms) => new Promise((r) => setTimeout(r, ms)); F.t = []; F.sub = []; F.done = []; F.gpu = []; F.on = true; await wait(s * 1000); F.on = false; await wait(200); const s2 = window.__app.stats; return { ...F, error: s2.error, gpuErrors: s2.gpuErrors.length }; }, Number(secs));
      const mean = (x) => (x.reduce((a, c) => a + c, 0) / x.length).toFixed(2), gaps = f.t.slice(1).map((x, i) => x - f.t[i]), by = [...gaps].sort((x, y) => x - y);
      console.log(v, 'frames', f.t.length, 'interval', mean(gaps), 'median', by[by.length >> 1].toFixed(1), 'p95', by[Math.floor(by.length * 0.95)].toFixed(1), '| submit to done', mean(f.sub.map((x, i) => f.done[i] - x).filter((x) => x > 0)),
        '| GPU timer', mean(f.gpu.map((x) => x[1] - x[0])), 'GPU idle', mean(f.gpu.slice(1).map((x, i) => x[0] - f.gpu[i][1])), '| errors', f.error, f.gpuErrors);
    }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
