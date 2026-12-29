// Opens the page of tools/taa/build.ts and prints its table. With shots=1 in the query it writes the pictures to out/report/taa.
// usage (from engine/): node tools/taa/run.cjs [query, e.g. "move=turn&v=msaa;base;new;new b:box=2"] [port 9131]
// The query is described in tools/taa/page_entry.ts. PLAYWRIGHT_CORE, CHROME and SOFT are those of tools/gi/run.cjs.
const { PLAYWRIGHT_CORE, REPORT } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs'), { writeFileSync } = require('fs');
(async () => {
  const [query = '', port = '9131'] = process.argv.slice(2), srv = await serve(Number(port), [REPORT + '/taa']);
  const args = process.env.SOFT ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader'] : [];
  const b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args });
  try {
    const p = await b.newPage(); p.on('pageerror', (e) => console.log('page error', e.message)); p.on('console', (m) => { if (m.type() === 'error') console.log(m.text()); });
    await p.goto(`http://127.0.0.1:${port}/page.html?${query}`); const r = await p.evaluate(() => window.result);
    for (const [name, url] of Object.entries(r.shots)) writeFileSync(`${REPORT}/taa/${name}.png`, Buffer.from(url.split(',')[1], 'base64'));
    console.log(r.text); process.exitCode = r.errors.length ? 1 : 0; if (r.errors.length) console.log(r.errors.join('\n'));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
