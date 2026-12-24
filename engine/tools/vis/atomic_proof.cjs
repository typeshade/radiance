// Runs the page of atomic_proof.ts in Chrome on the GPU and prints its result. usage: node tools/vis/atomic_proof.cjs [port 9122]
const { PLAYWRIGHT_CORE, REPORT } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs');
(async () => {
  const port = Number(process.argv[2] || 9122), srv = await serve(port, [REPORT + '/vis/proof']);
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const p = await b.newPage(); p.on('pageerror', (e) => console.log(e.message));
    await p.goto(`http://127.0.0.1:${port}/index.html`); const r = await p.evaluate(() => window.proof);
    console.log(JSON.stringify({ chrome: b.version(), ...r }, null, 1));
    process.exitCode = r.nativeMismatches === 0 && r.runtimeMismatches === 0 && r.errors.length === 0 ? 0 : 1;
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
