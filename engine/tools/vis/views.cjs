// Views of one scene and one query in one page, for A/B runs of two builds or two switches: each view settles, then its
// canvas is read back and (BENCH) its frames are timed.
// usage (from engine/, through the GPU lane): node tools/vis/views.cjs <out dir> <site dir> <port> <WxH> <query> <view[@zoom]> ...
// The site dir is served before out/site (the store) and out (the cluster stores). view@zoom: a narrower field of view.
// BENCH=<frames>: GPU and wall ms, and the GPU's temperature and clock right after them. AB=1: also the picture (and the frames) of the hardware raster in the same page (<view>.hw.png), so the same
// pages in the same slots. STILL=1: also the next frame of the still camera (<view>.still.png). NOPIX=1: no pictures.
// Writes <out dir>/<view>.png and <out dir>/stats.json.
const { PLAYWRIGHT_CORE } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const { execFileSync } = require('child_process');
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), [out, site, port, res, query, ...views] = process.argv.slice(2);
const OUT = path.resolve(out), [W, H] = res.split('x').map(Number);
const T = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = T[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), l = Buffer.alloc(4), e = Buffer.alloc(4); l.writeUInt32BE(d.length); e.writeUInt32BE(crc(b)); return Buffer.concat([l, b, e]); };
function png(w, h, bgra) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; raw[o++] = bgra[i + 2]; raw[o++] = bgra[i + 1]; raw[o++] = bgra[i]; } }
  const hd = Buffer.alloc(13); hd.writeUInt32BE(w, 0); hd.writeUInt32BE(h, 4); hd[8] = 8; hd[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', hd), chunk('IDAT', zlib.deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))]);
}
// the GPU's temperature (C) and core clock (MHz): a hot GPU lowers its clock, and frame times compare at one temperature only
const heat = () => { try { return execFileSync('nvidia-smi', ['--query-gpu=temperature.gpu,clocks.gr', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).trim().split(/,\s*/).map(Number); } catch { return null; } };
const q = (x) => { const o = x.slice().sort((m, n) => m - n); return o.length ? { median: +o[o.length >> 1].toFixed(2), p95: +o[Math.floor(o.length * 0.95)].toFixed(2), n: o.length } : null; };
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = await serve(Number(port), [path.resolve(site), E + '/out/site', E + '/out']);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  console.log('node pid', process.pid, 'chrome', b.version());
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }), msgs = [];
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') msgs.push(m.text().slice(0, 1500)); }); p.on('pageerror', (e) => msgs.push(e.message));
    const name = (v) => v.split('@')[0], zoom = (v) => Number(v.split('@')[1] || 1);
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${name(views[0])}&res=${res}&time=7.5&shot=1${query ? '&' + query : ''}`);
    const settled = () => p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
    const shot = async (f) => { const s = await p.evaluate(async () => { const r = await window.__app.read(); let t = ''; for (let i = 0; i < r.data.length; i += 32768) t += String.fromCharCode.apply(null, r.data.subarray(i, i + 32768)); return btoa(t); }); fs.writeFileSync(path.join(OUT, f), png(W, H, Buffer.from(s, 'base64'))); };
    await settled();
    const stats = {};
    for (const v of views) {
      await p.evaluate(([n, z]) => { window.__app.setView(n); window.__app.setFov(2 * Math.atan(Math.tan(Math.PI / 6) / z)); }, [name(v), zoom(v)]);
      await p.waitForTimeout(1500); await settled(); await p.waitForTimeout(500);
      const s = await p.evaluate(() => ({ error: window.__app.error, stats: window.__app.stats }));
      if (s.error) throw new Error(s.error);
      if (!process.env.NOPIX) { await shot(v + '.png'); if (process.env.STILL) await shot(v + '.still.png'); }
      const time = () => (process.env.BENCH ? p.evaluate((n) => window.__app.bench(n), Number(process.env.BENCH)) : null);
      const bench = await time(), warm = process.env.BENCH ? heat() : null, c = s.stats.clusters; let hw = null;
      if (process.env.AB) { await p.evaluate(() => window.__app.setRaster('hw')); if (!process.env.NOPIX) { await shot(v + '.hw.png'); if (process.env.STILL) await shot(v + '.hw.still.png'); } hw = await time(); await p.evaluate(() => window.__app.setRaster('compute')); }
      stats[v] = { ...(hw ? { hwGpuMs: q(hw.gpu) } : {}), ...(bench ? { gpuMs: q(bench.gpu), wallMs: q(bench.wall), heat: warm } : {}), gpuTotal: s.stats.gpu.total, byCategory: s.stats.gpu.byCategory, bytes: s.stats.network.bytes, requests: s.stats.network.requests, triangles: s.stats.triangles, gpuErrors: s.stats.gpuErrors, clusters: c && { ...c, timeline: undefined } };
      console.log(path.basename(OUT), v, c ? c.raster : 'lod', hw ? `hw ${q(hw.gpu).median}` : '', bench ? `gpu ${JSON.stringify(q(bench.gpu))} wall ${q(bench.wall).median} at ${warm ? warm[0] + ' C ' + warm[1] + ' MHz' : '?'}` : '', c ? `drawn ${c.drawn} listed ${c.listed} found ${c.found} waited and drawn late ${c.occluded}${c.rise ? ` rise ${c.rise.map((x) => +x.toFixed(2))} redone ${c.redone} asked ${c.overAsked} dropped ${c.dropped}` : ''}` : '', `mem ${(s.stats.gpu.total / 1e6).toFixed(1)} MB errors ${s.stats.gpuErrors.length}${s.stats.gpuErrors.length ? ' ' + s.stats.gpuErrors[0].slice(0, 1500) : ''}`);
    }
    fs.writeFileSync(path.join(OUT, 'stats.json'), JSON.stringify({ site, query, res, chrome: b.version(), msgs, views: stats }, null, 1));
    if (msgs.length) console.log(msgs.slice(0, 5).join('\n'));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
