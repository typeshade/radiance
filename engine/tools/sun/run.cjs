// Opens the page of tools/sun/build.ts and prints what it measured. It ends with 1 on an error of the device, or where the soft filter shades a surface that
// nothing shades and the older ones do not.
// usage (from engine/): node tools/sun/run.cjs [folder for the pictures, as PGM] [query, e.g. frames=60, squares=1 for the crowns alone, or like=1&frames=40 to hold the page against a real forest] [port 9126]
// PLAYWRIGHT_CORE, CHROME, SOFT=1: as in tools/gi/run.cjs.
const fs = require('fs'), { PLAYWRIGHT_CORE, REPORT } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs');
(async () => {
  const [out = '', query = '', port = '9126'] = process.argv.slice(2), srv = await serve(Number(port), [REPORT + '/sun']);
  const args = process.env.SOFT ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-dawn-features=tiered_adapter_limits'] : [];
  const b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args });
  try {
    const p = await b.newPage(); p.on('pageerror', (e) => console.log('page error', e.message)); p.on('console', (m) => { if (m.type() === 'error') console.log(m.text()); });
    await p.goto(`http://127.0.0.1:${port}/index.html?${query}`); await p.waitForFunction(() => !!window.result, null, { timeout: 600000 }); const r = await p.evaluate(async () => { const { pics, ...rest } = await window.result; return { ...rest, names: Object.keys(pics) }; });
    console.log(r.text); process.exitCode = r.errors.length || r.fault ? 1 : 0;
    if (out) { fs.mkdirSync(out, { recursive: true }); for (const k of r.names) fs.writeFileSync(`${out}/${k.replaceAll(' ', '_')}.pgm`, Buffer.concat([Buffer.from(`P5 ${r.n} ${r.n} 255\n`), Buffer.from(await p.evaluate(async (k) => (await window.result).pics[k], k))])); fs.writeFileSync(`${out}/lines.json`, JSON.stringify(r.line)); }
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
