// Pictures of the small cave of tools/pool/scene.ts, from the engine itself (docs/pool.md).
// usage (from engine/), after `bun tools/build_programs.ts`, `bun tools/build_site.ts` and `bun tools/pool/scene.ts out/pool`:
//   node tools/pool/run.cjs shot <views> <WxH> <out dir> [query]      a picture of each view (shore,down,mirror)
//   node tools/pool/run.cjs beside <view> <WxH> <out dir> [query]     what the water mirrors alone, with no ripple, beside a drawing of the scene from below the
//                                                                     water: the reference of the mirror. It says how far the two lie apart
//   node tools/pool/run.cjs walk <view> <WxH> <out dir> [query]       a walk of 1 m in 5 s: walk-0000.png and on. STEPS: how many pictures (10). With 120 it is a film
//                                                                     of 24 pictures a second, and the engine draws one frame for each
// SITE_ROOTS: the folders of the page and of the scene, with ; between them (else out/site and out). FRAMES: how many frames a picture waits for once the scene
// is there (40). CHROME, SOFT=1, PLAYWRIGHT, PORT (9231): as in tools/steam/run.cjs.
const { writeFileSync, mkdirSync } = require('node:fs'), { deflateSync, crc32 } = require('node:zlib'), path = require('node:path');
const { PLAYWRIGHT_CORE, SITE, OUT } = require('../env.cjs'), { serve } = require('../serve.cjs');
const { chromium } = (() => { for (const n of [process.env.PLAYWRIGHT, 'playwright', PLAYWRIGHT_CORE]) { try { if (n) return require(n); } catch { /* the next */ } } throw new Error('no playwright: set PLAYWRIGHT'); })();

function png(w, h, rgba) {
  const rows = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) rows[y * (w * 3 + 1) + 1 + x * 3 + c] = rgba[(y * w + x) * 4 + c];
  const part = (name, data) => { const b = Buffer.concat([Buffer.from(name), data]), n = Buffer.alloc(4), e = Buffer.alloc(4); n.writeUInt32BE(data.length); e.writeUInt32BE(crc32(b)); return Buffer.concat([n, b, e]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows, { level: 6 })), part('IEND', Buffer.alloc(0))]);
}
const flipped = (d, w, h) => { const o = Buffer.alloc(d.length); for (let y = 0; y < h; y++) d.copy(o, y * w * 4, (h - 1 - y) * w * 4, (h - y) * w * 4); return o; };

(async () => {
  const [what, views, res, out, query = ''] = process.argv.slice(2); if (!['shot', 'beside', 'walk'].includes(what) || !out) { console.log('usage: node tools/pool/run.cjs shot|beside|walk <views> <WxH> <out dir> [query]'); process.exit(1); }
  const [W, H] = res.split('x').map(Number), roots = process.env.SITE_ROOTS ? process.env.SITE_ROOTS.split(';').map((r) => path.resolve(r)) : [SITE, OUT], port = Number(process.env.PORT ?? 9231), frames = Number(process.env.FRAMES ?? 40);
  mkdirSync(out, { recursive: true });
  const srv = await serve(port, roots), b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args: process.env.SOFT ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-gpu-watchdog'] : ['--enable-unsafe-webgpu'] });
  const end = async () => { await b.close(); srv.close(); }; for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { end().finally(() => process.exit(1)); });
  const said = new Set();
  const open = async (scene) => {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }); p.setDefaultTimeout(0);
    // (the software GPU has no picture that a page can show, so there the canvas gives a texture of its own)
    if (process.env.SOFT) await p.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (kind, ...more) {
        if (kind !== 'webgpu') return get.call(this, kind, ...more);
        const canvas = this; let how = null, held = null;
        return this.stand ??= { canvas, configure(c) { how = c; held = null; }, unconfigure() { how = null; }, getCurrentTexture() { if (!held || held.width !== canvas.width || held.height !== canvas.height) held = how.device.createTexture({ size: [canvas.width, canvas.height], format: how.format, usage: how.usage ?? 16 }); return held; } };
      };
    });
    p.on('pageerror', (e) => said.add('page error: ' + e.message)); p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') said.add(m.text().slice(0, 400)); });
    await p.goto(`http://127.0.0.1:${port}/index.html?scene=pool/${scene}/scene.json${query ? '&' + query : ''}&hooks=1&shot=1&tier=desktop&map=0&res=${res}&time=5`);
    await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { polling: 200 });
    const e = await p.evaluate(() => window.__app.error); if (e) throw new Error(e); return p;
  };
  const rest = (p, n) => p.evaluate((k) => new Promise((ok) => { let i = 0; const f = () => { if (++i >= k) ok(); else requestAnimationFrame(f); }; f(); }), n);
  const read = async (p) => Buffer.from(await p.evaluate(async () => { const d = (await window.__app.read()).data; let s = ''; for (let i = 0; i < d.length; i += 32768) s += String.fromCharCode(...d.subarray(i, i + 32768)); return btoa(s); }), 'base64');
  const save = (name, d) => { writeFileSync(`${out}/${name}.png`, png(W, H, d)); console.log(`${out}/${name}.png`); };
  try {
    const p = await open('pool'), of = (q, v) => q.evaluate((n) => window.__app.engine.views[n], v);
    if (what === 'shot') for (const v of views.split(',')) { await p.evaluate((n) => window.__app.setView(n), v); await rest(p, frames); save(v, await read(p)); }
    else if (what === 'walk') {
      const v = await of(p, views); const n = Number(process.env.STEPS ?? 10); for (let i = 0; i < n; i++) { await p.evaluate(([c, k]) => { window.__app.engine.setTime(5 + k * 5); window.__app.setCamera({ ...c, pos: [c.pos[0] + k, c.pos[1], c.pos[2] - 0.3 * k], yaw: c.yaw - 0.1 * k }); }, [v, i / n]); await rest(p, i ? 1 : frames); save(`walk-${String(i).padStart(4, '0')}`, await read(p)); }
    } else {
      const v = await of(p, views); await p.evaluate(() => window.__app.engine.setPool({ bare: 2, calm: true })); await p.evaluate((n) => window.__app.setView(n), views); await rest(p, frames); const black = await read(p); await p.evaluate(() => window.__app.engine.setPool({ bare: 1 })); await rest(p, frames); const own = await read(p); save(views + '-mirror', own);
      const q = await open('below'); await q.evaluate((c) => window.__app.setCamera({ pos: [c.pos[0], -c.pos[1], c.pos[2]], yaw: c.yaw, pitch: -c.pitch }), v); await rest(q, frames); const ref = flipped(await read(q), W, H); save(views + '-below', ref);
      // (the water is where the first picture is black and the second is not)
      let n = 0, far = 0, sum = 0; for (let i = 0; i < own.length; i += 4) { if (black[i] + black[i + 1] + black[i + 2] > 3 || own[i] + own[i + 1] + own[i + 2] < 6) continue; const d = Math.max(...[0, 1, 2].map((c) => Math.abs(own[i + c] - ref[i + c]))); n++; sum += d; if (d > 24) far++; }
      console.log(`${n} pixels of water: ${(sum / n).toFixed(1)} of 255 apart on the mean, ${(100 * far / n).toFixed(1)} % by more than 24`);
    }
    const s = await p.evaluate(() => { const s = window.__app.stats; return { passes: s.passes, refused: s.refused, gpuErrors: s.gpuErrors, pool: { on: s.pool.on, shown: s.pool.shown }, frame: s.frame.ms, tier: s.tier }; }); console.log(JSON.stringify(s));
  } finally { if (said.size) console.log([...said].slice(0, 12).join('\n')); await end(); }
})().catch((e) => { console.error(e); process.exit(1); });
