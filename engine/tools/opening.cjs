// The opening list of a scene (docs/scene.md "Opening list"): opens each view on the test build, waits until it is at rest and writes
// down the units that it asks for.
// usage: node tools/opening.cjs <folders, first wins, with ;> <scene, relative to the site> <views, with ,> <out file> [more of the query] [more of the query of a phone]
//   a view with @tall after its name: the list for a picture that is higher than wide, as a phone shows it
//   PLAYWRIGHT=<folder of playwright-core> when it is not on the module path
const { writeFileSync } = require('node:fs');
const { serve } = require('./serve.cjs');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');

(async () => {
  const [roots, scene, views, out, more = '', phone = '&tier=phone'] = process.argv.slice(2);
  if (!out) { console.error('usage: node tools/opening.cjs <folders> <scene> <views> <out file> [query]'); process.exit(1); }
  const srv = await serve(8871, roots.split(';'));
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  let early = [];
  const doc = { format: 'engine-opening/1', views: {} };
  try {
    for (const name of views.split(',')) {
      const v = name.replace('@tall', ''), tall = v !== name;
      const p = await (await b.newContext(tall ? { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { viewport: { width: 1920, height: 1080 } })).newPage();
      await p.goto(`http://127.0.0.1:8871/index.html?hooks=1&scene=${scene}&view=${v}${more}${tall ? phone : ''}`);
      await p.waitForFunction(() => /settled|error/.test(document.getElementById('hud').textContent), null, { timeout: 120000, polling: 200 });
      await p.waitForTimeout(3000);   // (the wishes that end after the view has come to rest are gone by then)
      early = await p.evaluate((s) => globalThis.__app.engine.early.map((u) => u.replace(new URL('.', new URL(s, location.href)).href, '')), scene);
      const list = await p.evaluate(() => globalThis.__app.engine.wanted());
      doc.views[name] = { height: await p.evaluate(() => document.getElementById('view').height), units: list.map(([id, s]) => [id, Number(s.toPrecision(3))]).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)) };
      console.log(`${name}: ${list.length} units`);
      await p.close();
    }
  } finally { await b.close(); srv.close(); }
  // a file outside the scene's folder is named from the site's root
  const text = JSON.stringify(doc), root = 'http://127.0.0.1:8871';
  writeFileSync(out, text);
  console.log('for the scene document:\n' + JSON.stringify({ opening: { file: { p: out.replace(/.*[\\/]/, ''), n: Buffer.byteLength(text) }, early: early.map((u) => u.replace(root, '')).filter((u) => u !== out.replace(/.*[\\/]/, '')) } }));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
