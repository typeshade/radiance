// Pictures and films of the steam scene (tools/steam_scene.ts) by the engine's own page, with a held clock that goes on by 1/fps a picture.
// usage (from engine/): node tools/run_steam.cjs <site folder> <out.png or out.mp4> [WxH 640x360] [query] [seconds:fps]
//   the site: SITE_OUT=<dir> bun tools/build_programs.ts, SITE_OUT=<dir> bun tools/build_site.ts, bun tools/steam_scene.ts <dir>_test/steam. It is served as <dir>_test;<dir>
//   %v in the name of a picture: one of each view of the scene. A film needs ffmpeg. seconds:fps with a .png writes one picture for each frame (%d in the name). CHROME: the browser. SOFT=1: a GPU made of software. PORT: 9127
const { spawn } = require('node:child_process'), fs = require('node:fs'), { deflateSync, crc32 } = require('node:zlib'), path = require('node:path');
const { serve } = require('./serve.cjs'), { PLAYWRIGHT_CORE } = require('./env.cjs');
const { chromium } = (() => { for (const n of [process.env.PLAYWRIGHT, 'playwright-core', PLAYWRIGHT_CORE]) { try { if (n) return require(n); } catch { /* the next */ } } throw new Error('no playwright: set PLAYWRIGHT'); })();
function png(w, h, rgba) {
  const rows = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) rows[y * (w * 3 + 1) + 1 + x * 3 + c] = rgba[(y * w + x) * 4 + c];
  const part = (name, data) => { const b = Buffer.concat([Buffer.from(name), data]), n = Buffer.alloc(4), e = Buffer.alloc(4); n.writeUInt32BE(data.length); e.writeUInt32BE(crc32(b)); return Buffer.concat([n, b, e]); }, head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8); return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}
(async () => {
  const [site, out, res = '640x360', query = '', film = ''] = process.argv.slice(2), soft = !!process.env.SOFT, port = Number(process.env.PORT ?? 9127), t0 = Date.now(), said = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1) + ' s', ...a);
  const srv = await serve(port, [site + '_test', site].map((d) => path.resolve(d))), b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args: soft ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--use-gl=angle', '--use-angle=swiftshader', '--disable-dawn-features=tiered_adapter_limits', '--disable-gpu-watchdog'] : ['--enable-unsafe-webgpu'] });
  const end = async () => { await b.close(); srv.close(); }; for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { end().finally(() => process.exit(1)); });
  try {
    const p = await b.newPage(); p.setDefaultTimeout(0); let bad = 0; p.on('pageerror', (e) => { bad++; said('page error', e.message); }); p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') said(m.text().slice(0, 600)); });
    const START = 7.5; await p.goto(`http://127.0.0.1:${port}/index.html?${query}&hooks=1&scene=steam/steam.scene.json&view=shore&res=${res}&time=${START}&shot=1&tier=desktop`);
    if (process.env.DEBUG_GPU) p.on('console', (m) => said(m.text().slice(0, 300)));
    const every = setInterval(() => p.evaluate(() => { const s = window.__app.stats; return s && JSON.stringify({ steps: s.steam?.steps, pending: s.pending, ms: s.frame?.ms }); }).then((s) => said(s), () => {}), 15000);
    // (while the steam rises nobody looks: without the light in the air a software GPU takes half the time)
    if (soft) { await p.waitForFunction('window.__app && (window.__app.ready || window.__app.error)', null, { polling: 100 }); await p.evaluate(() => window.__app.engine?.setAir(false)); }
    await p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { polling: 100 }); clearInterval(every);
    const st = await p.evaluate(() => { const s = window.__app.stats; return { error: window.__app.error, steam: s && s.steam && { ...s.steam, ms: undefined }, gpu: s && s.gpu.total, refused: s && s.clusters?.failed }; }); said(JSON.stringify(st)); if (st.error) throw new Error(st.error);
    if (soft) { await p.evaluate(() => window.__app.engine.setAir(true)); await p.waitForTimeout(8000); }
    said('starts');
    // from here a frame is drawn only where a picture is read: one for each time, as on a screen of that rate
    await p.evaluate(() => { window.requestAnimationFrame = () => 0; }); await p.waitForTimeout(200);
    const take = () => p.evaluate(async () => { const r = await window.__app.read(), d = r.data; let s = ''; for (let i = 0; i < d.length; i += 32768) s += String.fromCharCode(...d.subarray(i, i + 32768)); return [r.w, r.h, btoa(s)]; }).then(([w, h, s]) => ({ w, h, d: Buffer.from(s, 'base64') }));
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    if (!film) for (const v of out.includes('%v') ? await p.evaluate(() => Object.keys(window.__app.engine.views)) : ['']) {
      if (v) await p.evaluate((n) => { const w = window.__app.engine.views[n]; window.__app.engine.setCamera({ pos: [...w.pos], yaw: w.yaw, pitch: w.pitch, fov: w.fov }); }, v);
      const r = await take(), f = out.replace('%v', v); fs.writeFileSync(f, png(r.w, r.h, r.d)); said(f, JSON.stringify(await p.evaluate(() => window.__app.engine.stats().steam)).slice(0, 700));
    }
    else {
      const [seconds, fps] = film.split(':').map(Number), [w, h] = res.split('x').map(Number), mp4 = out.endsWith('.mp4');
      const f = mp4 && spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', '-', '-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] }), ended = f && new Promise((ok) => f.on('close', ok));
      // (a picture that is read has drawn a frame of its own: one frame for each time)
      for (let i = 0; i < Math.round(seconds * fps); i++) { await p.evaluate((t) => window.__app.engine.setTime(t), START + (i + 1) / fps); const r = await take(); if (!f) fs.writeFileSync(out.replace('%d', String(i).padStart(3, '0')), png(r.w, r.h, r.d)); else if (!f.stdin.write(r.d)) await new Promise((ok) => f.stdin.once('drain', ok)); }
      if (f) { f.stdin.end(); await ended; } said('frames drawn');
      said(JSON.stringify(await p.evaluate(() => ({ ...window.__app.engine.stats().steam, ms: undefined }))));
    }
    said(out); process.exitCode = bad ? 1 : 0;
  } finally { await end(); }
})().catch((e) => { console.error(e); process.exit(1); });
