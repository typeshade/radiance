// The flicker and the GPU time of the near shadow in a scene of the shipped build, with the narrow filters and with the soft one, in one page.
// The wind goes on by 1/60 s from picture to picture and the camera stands still, so each change of a pixel is the wind's. The leaves move in the
// picture too, so choose a view of the ground (floor), or a part of the picture that only shows ground.
// usage (from engine/, after bun run build): node tools/sun/flicker.cjs [view floor] [WxH 1920x1080] [out folder] [x0,y0,x1,y1: the part, in shares 0 to 1] [query] [port 9127]
// PLAYWRIGHT_CORE, CHROME: as in tools/gi/run.cjs. It prints JSON and writes the first picture of each filter as raw RGBA.
const fs = require('fs'), { PLAYWRIGHT_CORE, REPORT, siteRoots } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs');
(async () => {
  const [view = 'floor', res = '1920x1080', out = REPORT + '/sun/flicker', part = '0,0.5,1,1', query = '', port = '9127'] = process.argv.slice(2), srv = await serve(Number(port), siteRoots());
  const args = ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', ...(process.env.SOFT ? ['--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-dawn-features=tiered_adapter_limits'] : [])], [W, H] = res.split('x').map(Number);
  const b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args });
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }); p.on('pageerror', (e) => console.log('page error', e.message));
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${view}&res=${res}&shot=1&time=10&aa=msaa&expo=1${query ? '&' + query : ''}`);
    await p.waitForFunction(() => window.__app && (window.__app.settled || window.__app.error), null, { timeout: 180000 });
    const r = await p.evaluate(async ({ part, frames, bench }) => {
      const e = window.__app.engine, seen = {}; if (window.__app.error) return { error: String(window.__app.error) };
      const median = (a) => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null, b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
      for (const edge of ['narrow', 'soft']) {
        e.setShadowEdge(edge); let last = null, sum = 0, n = 0, most = 0, big = 0; const S = seen[edge] = { gpu: [], wall: [] };
        for (let f = 0; f < frames; f++) {
          e.setTime(10 + f / 60); const s = await e.read(), [x0, y0, x1, y1] = part.map((v, i) => Math.round(v * (i & 1 ? s.h : s.w))); if (!f) { S.size = [s.w, s.h]; S.picture = b64(s.data); }
          if (last) for (let y = y0; y < y1; y++) for (let i = (y * s.w + x0) * 4, to = (y * s.w + x1) * 4; i < to; i += 4) { const d = Math.abs(s.data[i + 1] - last[i + 1]); sum += d * d; n++; if (d > most) most = d; if (d > 16) big++; }
          last = s.data.slice();
        }
        Object.assign(S, { changeRms: Math.sqrt(sum / n), changeMost: most, over16: big / n });
      }
      // in turns, so that a GPU that gets warm slows both
      e.setTime(10); for (let k = 0; k < 4; k++) for (const edge of k & 1 ? ['soft', 'narrow'] : ['narrow', 'soft']) { e.setShadowEdge(edge); await e.bench(Math.min(bench, 20)); const t = await e.bench(bench); seen[edge].gpu.push(...t.gpu); seen[edge].wall.push(...t.wall); }
      for (const S of Object.values(seen)) { S.frames = S.gpu.length; S.gpu = median(S.gpu); S.wall = median(S.wall); } return seen;
    }, { part: part.split(',').map(Number), frames: Number(process.env.FRAMES || 60), bench: Number(process.env.BENCH || 150) });
    fs.mkdirSync(out, { recursive: true }); for (const [k, s] of Object.entries(r)) if (s.picture) { fs.writeFileSync(`${out}/${k}_${s.size.join('x')}.rgba`, Buffer.from(s.picture, 'base64')); delete s.picture; }
    console.log(JSON.stringify({ view, res, part, ...r }, null, 1)); process.exitCode = r.error ? 1 : 0;
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
