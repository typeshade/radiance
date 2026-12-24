// Damage the files of a cluster store on their way to the page, and say what the engine does: a page damaged once (the
// second fetch, past the caches, is sound), a page damaged always (the coarser parent stays, and the page is reported), a
// damaged root, a damaged instance file and a damaged index (the open stops, with the file and the figures).
// usage (from engine/): SITE_ROOTS=<site>;<store parent> node tools/damage_check.cjs <out dir> <port> <store> <asset> [page]
//   the store holds hero.scene.json and a geo.json with checksums; a picture of each case that draws goes to <out dir>
const { PLAYWRIGHT_CORE, siteRoots } = require('./env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('./serve.cjs');
const [out, port, store, asset, page = '1'] = process.argv.slice(2);
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const srv = await serve(Number(port), siteRoots()), pageOf = (k) => new RegExp(`/${asset}/p${k}\\.bin`);
  const cases = [['none', null, 0], ['page once', pageOf(page), 1], ['page always', pageOf(page), 99], ['root always', pageOf(0), 99], ['instances always', new RegExp(`/${asset}/[^/]*\\.inst`), 99], ['index once', /\/geo\.json/, 1], ['index always', /\/geo\.json/, 99]];
  let bad = 0;
  try {
    for (const [name, at, times] of cases) {
      const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
      try {
        const p = await b.newPage({ viewport: { width: 1280, height: 720 } }), msgs = [], fetches = new Map();
        p.on('console', (m) => { if (/damaged/.test(m.text())) msgs.push(m.text().slice(0, 300)); });
        if (at) await p.route(at, async (r) => { const u = r.request().url(), n = (fetches.get(u) || 0) + 1; fetches.set(u, n); const a = await r.fetch(), body = Buffer.from(await a.body()); if (n <= times) body[body.length >> 1] ^= 4; await r.fulfill({ response: a, body }); });
        await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=tip2&res=1280x720&time=7.5&shot=1&tier=desktop&scene=${store}/hero.scene.json`);
        await p.waitForFunction(() => window.__app && (window.__app.settled || window.__app.error), null, { timeout: 25000 }).catch(() => undefined);
        await p.waitForTimeout(3000);
        const s = await p.evaluate(() => ({ error: window.__app.error, settled: window.__app.settled, c: window.__app.stats && window.__app.stats.clusters, m: window.__app.stats && window.__app.stats.manager }));
        const r = { case: name, settled: s.settled, error: s.error, damaged: s.m && s.m.damaged, warned: msgs, usable: s.c && s.c.usable, fetches: Math.max(0, ...fetches.values()) };
        console.log(JSON.stringify(r));
        const stop = /^(root|instances|index) always/.test(name), want = name === 'page always' ? !s.error && s.m.damaged.length === 1 && msgs.length === 1 : stop ? /checksum is [0-9a-f]{8}/.test(s.error || '') : !s.error && s.settled && !s.m.damaged.length;
        if (!want || r.fetches > 2) { bad++; console.log(`  not as it should be`); }
        if (!stop) await p.screenshot({ path: path.join(out, name.replace(/ /g, '_') + '.png') });
      } finally { await b.close(); }
    }
  } finally { srv.close(); }
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
