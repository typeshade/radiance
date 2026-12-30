// The flicker and the GPU time of the near shadow in a scene of the shipped build, with each way to read it (EDGES=narrow,soft,history,rays), in one page.
// The wind goes on by 1/60 s from picture to picture and the camera stands still, so each change of a pixel is the wind's. The leaves move in the
// picture too, so choose a view of the ground (floor), or a part of the picture that only shows ground.
// usage (from engine/, after bun run build): node tools/sun/flicker.cjs [view floor] [WxH 1920x1080] [out folder] [x0,y0,x1,y1: the part, in shares 0 to 1] [query] [port 9127]
// level: the mean of the part's pixels (green, 0 to 255). gpu: ms of the whole frame. historyGpu: ms of the pass that makes the
// history, which gpu holds too. So the gpu of one way less that of another is the cost of all its work for the sun.
// AA=taa: the pictures of the temporal filter. TURN={} (or {"from":{"pos":[x,z],"yaw":0,"pitch":0},"ways":["walk of 6 m/s"]}): quick turns, a quick walk, and orbits as on a map (15 m from their
// middle, 45 degrees down) instead, each picture against that of a camera that stands there. SPEED=4: the wind goes on four times as fast (quick casters). The pictures 4 to 10 move. The picture's number, the share of its pixels that differ by 8, 16 and 32 of 255 or more (%), and the largest difference.
// PLAYWRIGHT_CORE, CHROME: as in tools/gi/run.cjs. It prints JSON and writes the first picture of each filter as raw RGBA.
const fs = require('fs'), { PLAYWRIGHT_CORE, REPORT, siteRoots } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE), { serve } = require('../serve.cjs');
(async () => {
  const [view = 'floor', res = '1920x1080', out = REPORT + '/sun/flicker', part = '0,0.5,1,1', query = '', port = '9127'] = process.argv.slice(2), srv = await serve(Number(port), siteRoots());
  const args = ['--enable-unsafe-webgpu', '--enable-webgpu-developer-features', ...(process.env.SOFT ? ['--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--use-vulkan=swiftshader', '--disable-dawn-features=tiered_adapter_limits'] : [])], [W, H] = res.split('x').map(Number);
  const b = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' }), headless: true, args });
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 }); p.on('console', (m) => { if (m.type() === 'error') console.error(m.text().slice(0, 900)); }); p.on('pageerror', (e) => console.log('page error', e.message));
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${view}&res=${res}&shot=1&time=10&aa=${process.env.AA || 'msaa'}&expo=1${query ? '&' + query : ''}`);
    await p.waitForFunction(() => window.__app && (window.__app.settled || window.__app.error), null, { timeout: 180000 });
    const r = await p.evaluate(async ({ part, frames, bench, turn, edges, speed }) => {
      const e = window.__app.engine, seen = {}, W = window.__app; if (W.error) return { error: String(W.error) };
      const median = (a) => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null, b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768)); return btoa(s); };
      const kept = (edge) => edge === 'history' || edge === 'rays';   // (both keep the shadow of the frames before)
      const inside = (s) => part.map((v, i) => Math.round(v * (i & 1 ? s.h : s.w))), green = (s) => { const g = new Uint8Array(s.w * s.h); for (let i = 0; i < g.length; i++) g[i] = s.data[i * 4 + 1]; return g; };
      // one picture a step: the loop of the page waits, and each read draws a frame
      const raf = window.requestAnimationFrame, held = []; const alone = async (f) => { window.requestAnimationFrame = (g) => { held.push(g); return 0; }; await new Promise((ok) => setTimeout(ok, 300)); try { return await f(); } finally { window.requestAnimationFrame = raf; for (const g of held.splice(0)) raf(g); } };
      if (turn) return await alone(async () => {
        // from rest, a quick turn (rad/s at 60 frames a second) or walk (m/s), and rest again. Each picture against that of a camera that stood there
        const v = turn.from ? { ...turn.from, pos: [turn.from.pos[0], e.groundAt(turn.from.pos[0], turn.from.pos[1]) + 1.7, turn.from.pos[1]] } : { pos: [...e.views[W.view].pos], yaw: e.views[W.view].yaw, pitch: e.views[W.view].pitch }, ways = { 'turn of 3 rad/s': [3, 0], 'turn of 6 rad/s': [6, 0], 'walk of 6 m/s': [0, 6], 'walk of 8 m/s': [0, 8], 'orbit of 1 rad/s': [1, 0, 15], 'orbit of 3 rad/s': [3, 0, 15] };
        for (const [name, [spin, walk, orbit]] of Object.entries(ways).filter(([n]) => !turn.ways || turn.ways.includes(n))) for (const edge of edges) {
          const N = 14, pose = (k) => { const t = Math.min(Math.max(k - 3, 0), 7) / 60, a = v.yaw + spin * t, c = Math.SQRT1_2; if (orbit) return { pos: [v.pos[0] + Math.sin(a) * orbit * c, v.pos[1] - 1.7 + orbit * c, v.pos[2] + Math.cos(a) * orbit * c], yaw: -a, pitch: -Math.PI / 4 }; const x = v.pos[0] + Math.sin(v.yaw) * walk * t, z = v.pos[2] - Math.cos(v.yaw) * walk * t; return { pos: [x, v.pos[1] + e.groundAt(x, z) - e.groundAt(v.pos[0], v.pos[2]), z], yaw: v.yaw + spin * t, pitch: v.pitch }; };
          e.setShadowEdge(edge); e.setTime(10); e.setCamera(pose(0)); for (let k = 0; k < 8; k++) await e.read();
          const moving = []; for (let k = 0; k < N; k++) { e.setCamera(pose(k)); moving.push(green(await e.read())); }
          const rows = []; for (const k of [4, 7, 10, 11, 12, 13]) { let s; e.setCamera(pose(k)); for (let j = 0; j < (kept(edge) ? 12 : 8); j++) s = await e.read(); const g = green(s), [x0, y0, x1, y1] = inside(s), over = [0, 0, 0]; let n = 0, most = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const d = Math.abs(g[y * s.w + x] - moving[k][y * s.w + x]); n++; if (d > most) most = d; if (d >= 8) { over[0]++; if (d >= 16) over[1]++; if (d >= 32) over[2]++; } } rows.push([k, +(100 * over[0] / n).toFixed(3), +(100 * over[1] / n).toFixed(3), +(100 * over[2] / n).toFixed(3), most].join(' ')); }
          (seen[name] ??= {})[edge] = rows;
        }
        return seen;
      });
      for (const edge of edges) {
        e.setShadowEdge(edge); let last = null, was = null, n = 0, level = 0, places = 0, sum = 0, most = 0, back = 0; const over = [0, 0, 0], S = seen[edge] = { gpu: [], wall: [], historyGpu: null };
        await alone(async () => { for (let f = -4; f < frames; f++) {
          e.setTime(10 + f * speed / 60); const s = await e.read(), [x0, y0, x1, y1] = inside(s), g = green(s); if (f < 0) continue; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { level += g[y * s.w + x]; places++; } if (!f) { S.size = [s.w, s.h]; S.picture = b64(s.data); }
          const step = new Int16Array(g.length); if (last) for (let y = y0; y < y1; y++) for (let i = y * s.w + x0, to = y * s.w + x1; i < to; i++) { const d = step[i] = g[i] - last[i], m = Math.abs(d); sum += m; n++; if (m > most) most = m; if (m >= 8) { over[0]++; if (m >= 16) over[1]++; if (m >= 32) over[2]++; if (was && Math.abs(was[i]) >= 8 && was[i] * d < 0) back++; } }
          if (last) was = step; last = g;
        } });
        const share = (v) => +(100 * v / n).toFixed(4); Object.assign(S, { over8Pct: share(over[0]), over16Pct: share(over[1]), over32Pct: share(over[2]), changeMean: +(sum / n).toFixed(4), changeMost: most, level: +(level / places).toFixed(3), backPct: share(back) });
      }
      // in turns, so that a GPU that gets warm slows both
      if (bench) { e.setTime(10); for (let k = 0; k < 4; k++) for (const edge of k & 1 ? [...edges].reverse() : edges) { e.setShadowEdge(edge); await e.bench(Math.min(bench, 20)); const t = await e.bench(bench); seen[edge].gpu.push(...t.gpu); seen[edge].wall.push(...t.wall); if (kept(edge)) seen[edge].historyGpu = median(e.stats().sunHistory ?? []); } }
      for (const S of Object.values(seen)) { S.frames = S.gpu.length; S.gpu = median(S.gpu); S.wall = median(S.wall); } return seen;
    }, { part: part.split(',').map(Number), frames: Number(process.env.FRAMES || 60), bench: Number(process.env.BENCH ?? 150), turn: process.env.TURN ? JSON.parse(process.env.TURN) : null, edges: (process.env.EDGES || 'narrow,soft,history,rays').split(','), speed: Number(process.env.SPEED || 1) });
    fs.mkdirSync(out, { recursive: true }); for (const [k, s] of Object.entries(r)) if (s.picture) { fs.writeFileSync(`${out}/${k}_${s.size.join('x')}.rgba`, Buffer.from(s.picture, 'base64')); delete s.picture; }
    console.log(JSON.stringify({ view, res, part, ...r }, null, 1)); process.exitCode = r.error ? 1 : 0;
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
