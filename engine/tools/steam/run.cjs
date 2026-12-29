// Opens the page that tools/steam/build.ts made.
// usage (from engine/):
//   node tools/steam/run.cjs time [query]                              the GPU's time of each pass (a window; about half a minute)
//   node tools/steam/run.cjs live [query]                              a window, until it is closed
//   node tools/steam/run.cjs shot [query] <time> <views> <out.png>     a picture of each view (passage,spring,ledge) after so many seconds; %v in the name is the view, %t the time.
//                                                                      <time> may be a list: 12,12.5,13
//   node tools/steam/run.cjs film [query] <from>:<seconds>:<fps> <view> <out.mp4>   needs ffmpeg on the PATH, or FFMPEG: its program
//   node tools/steam/run.cjs flow [query] <from>:<seconds>             how the air moves: the energy by the width of the eddies, how fast the steam rises, how long it stays over a place
//   node tools/steam/run.cjs whirl [query] <widths>                    how much the scheme takes from standing whirls so wide (m): 0.5,1,2
//   node tools/steam/run.cjs gaps [query] <times>                      how well the pressure keeps the air together (1/s)
// query: any number of settings.ts, e.g. "cell=0.5&w=640&h=360&gust=12". PLAYWRIGHT: the folder of playwright (else the installed one). CHROME: the program of the
// browser (else the Chrome that is installed). SOFT=1: a GPU made of software. PORT: 9126. PAGE: the folder of another build.
const { spawn } = require('node:child_process'), { writeFileSync, mkdirSync } = require('node:fs'), { deflateSync, crc32 } = require('node:zlib'), path = require('node:path');
const { PLAYWRIGHT_CORE, REPORT } = require('../env.cjs'), { serve } = require('../serve.cjs');
const { chromium } = (() => { for (const n of [process.env.PLAYWRIGHT, 'playwright', PLAYWRIGHT_CORE]) { try { if (n) return require(n); } catch { /* the next */ } } throw new Error('no playwright: set PLAYWRIGHT'); })();

function png(w, h, rgba) {
  const rows = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) rows[y * (w * 3 + 1) + 1 + x * 3 + c] = rgba[(y * w + x) * 4 + c];
  const part = (name, data) => { const b = Buffer.concat([Buffer.from(name), data]), n = Buffer.alloc(4), e = Buffer.alloc(4); n.writeUInt32BE(data.length); e.writeUInt32BE(crc32(b)); return Buffer.concat([n, b, e]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows, { level: 6 })), part('IEND', Buffer.alloc(0))]);
}

(async () => {
  const [what = 'live', ...rest] = process.argv.slice(2), query = rest[0]?.includes('=') || rest[0] === '' ? rest.shift() : '', soft = !!process.env.SOFT, headless = soft || !['live', 'time'].includes(what);
  const args = soft ? ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-gpu-watchdog'] : [];
  if (what === 'time') args.push('--enable-webgpu-developer-features');   // (else Chrome rounds the GPU's clock to 0.1 ms)
  const port = Number(process.env.PORT ?? 9126), srv = await serve(port, [process.env.PAGE ?? REPORT + '/steam']), b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless, args });
  const end = async () => { await b.close(); srv.close(); }; for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { end().finally(() => process.exit(1)); });
  try {
    const p = await b.newPage(what === 'live' ? { viewport: null } : {}); p.setDefaultTimeout(0); p.on('pageerror', (e) => console.log('page error', e.message)); p.on('console', (m) => { if (m.type() === 'error') console.log(m.text()); });
    const mode = what === 'time' || what === 'live' ? what : 'held'; await p.goto(`http://127.0.0.1:${port}/steam.html?mode=${mode}&${query}`); const r = await p.evaluate(() => window.result);
    const go = (t) => p.evaluate((x) => window.steam.go(x), t), take = async (view) => Buffer.from(await p.evaluate((v) => window.steam.take(v), view), 'base64');
    if (mode !== 'held') { console.log(r.text); if (what === 'live') await new Promise((ok) => { p.on('close', ok); }); }
    else {
      const [w, h] = await p.evaluate(() => window.steam.size);
      if (what === 'shot') {
        const [times, views, out] = rest; mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
        for (const t of times.split(',')) { await go(Number(t)); for (const v of views.split(',')) { const f = out.replaceAll('%v', v).replaceAll('%t', t); writeFileSync(f, png(w, h, await take(v))); console.log(f, 'optical depth', JSON.stringify(await p.evaluate((x) => window.steam.depths(x), v))); } }
      } else if (what === 'film') {
        const [span, view, out] = rest, [from, seconds, fps] = span.split(':').map(Number);
        const f = spawn(process.env.FFMPEG ?? 'ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', '-', '-c:v', 'libx264', '-crf', '17', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] }), ended = new Promise((ok) => f.on('close', ok));
        for (let i = 0; i < Math.round(seconds * fps); i++) { await go(from + i / fps); if (!f.stdin.write(await take(view))) await new Promise((ok) => f.stdin.once('drain', ok)); }
        f.stdin.end(); await ended; console.log(out);
      } else if (what === 'flow') { const [from, seconds] = rest[0].split(':').map(Number); console.log(JSON.stringify(await p.evaluate(([a, b]) => window.steam.flow(a, b), [from, seconds]))); }
      else if (what === 'whirl') for (const x of rest[0].split(',')) console.log(x, JSON.stringify(await p.evaluate((n) => window.steam.whirl(n), Number(x))));
      else for (const t of (rest[0] ?? '10').split(',')) { await go(Number(t)); console.log(t, JSON.stringify(await p.evaluate(() => window.steam.gaps()))); }
    }
    const errors = await p.evaluate(() => window.result.then((x) => x.errors)).catch(() => []); if (errors.length) console.log('device:', errors.join('\n')); process.exitCode = errors.length ? 1 : 0;
  } finally { await end(); }
})().catch((e) => { console.error(e); process.exit(1); });
