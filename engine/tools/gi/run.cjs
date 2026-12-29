// Opens a page of tools/gi/build.ts and prints its result. It ends with 1 when the proof found a fault, or on an error of the device.
// usage (from engine/): node tools/gi/run.cjs proof|time|texels [query, e.g. part=histories&seed=1&n=4] [port 9124]
// PLAYWRIGHT_CORE: the folder of playwright-core. CHROME: the program of the browser (else the Chrome that is installed). SOFT=1: a GPU made of
// software, for a machine that has none.
const { PLAYWRIGHT_CORE, REPORT } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs');
(async () => {
  const [page = 'proof', query = '', port = '9124'] = process.argv.slice(2), srv = await serve(Number(port), [REPORT + '/gi']);
  const args = process.env.SOFT ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader'] : [];
  // (else Chrome rounds the GPU's clock to 0.1 ms)
  if (page !== 'proof') args.push('--enable-webgpu-developer-features');
  const b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: page === 'proof' || !!process.env.SOFT, args });
  try {
    const p = await b.newPage(); p.on('pageerror', (e) => console.log('page error', e.message)); p.on('console', (m) => { if (m.type() === 'error') console.log(m.text()); });
    await p.goto(`http://127.0.0.1:${port}/${page}.html?${query}`); const r = await p.evaluate(() => window.result);
    console.log(r.text ?? JSON.stringify(r, null, 1)); process.exitCode = r.errors.length || r.fault ? 1 : 0;
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
