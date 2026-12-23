// The occlusion culling's picture against the picture with no culling, frame by frame: a cut from one view to another (the
// first frame after it) and a camera that moves and turns. Nothing may be missing from any frame.
// usage (from engine/, through the GPU lane): node tools/vis/occlusion.cjs <out dir> <site dir> <port> <WxH> <query> <view> ...
// Each view is settled first. Then per pair of views (a cut) and per step of a walk of 24 frames from each view (0.35 m and
// 2 degrees a frame): the frame with the culling is read, then the same camera without it, then with it again.
// Both shadow maps are drawn in every frame (setShadowTurns): in turn, two frames of one pose would differ by their maps' age.
// Prints pixels that differ by more than 8 and by more than 40 of 255, culled against not culled, and the same for two frames
// without the culling (equal depths draw in any order). Writes the pair of the worst frame as PNG files.
const { PLAYWRIGHT_CORE } = require('../env.cjs');
const { chromium } = require(PLAYWRIGHT_CORE);
const fs = require('fs'), path = require('path');
const { serve } = require('../serve.cjs');
const E = path.resolve(__dirname, '../..'), [out, site, port, res, query, ...views] = process.argv.slice(2), OUT = path.resolve(out);
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const [W, H] = res.split('x').map(Number), srv = await serve(Number(port), [path.resolve(site), E + '/out/site', E + '/out']);
  const b = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] });
  try {
    const p = await b.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await p.goto(`http://127.0.0.1:${port}/index.html?hooks=1&view=${views[0]}&res=${res}&time=7.5&shot=1&${query}`);
    const settled = () => p.waitForFunction('window.__app && (window.__app.settled || window.__app.error)', null, { timeout: 120000, polling: 100 });
    await settled();
    for (const v of [...views, views[0]]) { await p.evaluate((n) => window.__app.setView(n), v); await p.waitForTimeout(1200); await settled(); }
    const rows = await p.evaluate(async (names) => {
      const A = window.__app, eng = A.engine; A.setShadowTurns(false); const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // the camera and the read in one task: the read's frame is the first the new camera gets
      const at = (c) => { A.setCamera(c); eng.setCamera(c); };
      const cmp = (a, b) => { let n8 = 0, n40 = 0, m = 0; for (let i = 0; i < a.data.length; i += 4) { const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2])); if (d > 8) n8++; if (d > 40) n40++; if (d > m) m = d; } return [n8, n40, m]; };
      const b64 = (r) => { let t = ''; for (let i = 0; i < r.data.length; i += 32768) t += String.fromCharCode.apply(null, r.data.subarray(i, i + 32768)); return btoa(t); };
      const pose = (n) => { const v = eng.views[n]; return { pos: [...v.pos], yaw: v.yaw, pitch: v.pitch }; };
      const out = []; let worst = null;
      const pair = async (label, c) => {
        A.setOcclusion(true); at(c); const on = await A.read(), occ = [...eng.stats().clusters.occluded];
        A.setOcclusion(false); const off = await A.read(), off2 = await A.read();
        const d = cmp(on, off), row = { label, culled: d, noise: cmp(off, off2) };
        out.push(row); if (!worst || d[1] > worst.d[1] || (d[1] === worst.d[1] && d[0] > worst.d[0])) worst = { label, d, on: b64(on), off: b64(off) };
        A.setOcclusion(true); return occ;
      };
      for (let i = 0; i < names.length; i++) for (let j = 0; j < names.length; j++) if (i !== j) { A.setOcclusion(true); at(pose(names[i])); await wait(400); await A.read(); await A.read(); await pair(`cut ${names[i]} to ${names[j]}`, pose(names[j])); }
      for (const n of names) {
        const c = pose(n); at(c); await wait(400); await A.read(); await A.read();
        for (let k = 1; k <= 24; k++) { const y = c.yaw + k * 0.035, d = k * 0.35, x = c.pos[0] + Math.cos(c.yaw) * d, z = c.pos[2] + Math.sin(c.yaw) * d; await pair(`walk ${n} ${k}`, { pos: [x, Math.max(c.pos[1], eng.groundAt(x, z) + 1.6), z], yaw: y, pitch: c.pitch }); }
      }
      const s = eng.stats();
      return { out, worst, error: s.error, gpuErrors: s.gpuErrors };
    }, views);
    let sum = { frames: 0, over8: 0, over40: 0, noise8: 0, noise40: 0 };
    for (const r of rows.out) { sum.frames++; sum.over8 += r.culled[0]; sum.over40 += r.culled[1]; sum.noise8 += r.noise[0]; sum.noise40 += r.noise[1]; if (r.label.startsWith('cut') || r.culled[1] > r.noise[1] + 3) console.log(r.label, 'culled against not', r.culled.join(' '), 'two frames not culled', r.noise.join(' ')); }
    console.log(JSON.stringify(sum), 'worst', rows.worst.label, rows.worst.d.join(' '), 'errors', rows.error, rows.gpuErrors.length, rows.gpuErrors[0] ?? '');
    for (const k of ['on', 'off']) fs.writeFileSync(path.join(OUT, `worst.${k}.bgra`), Buffer.from(rows.worst[k], 'base64'));
    fs.writeFileSync(path.join(OUT, 'occlusion.json'), JSON.stringify({ site, query, res, chrome: b.version(), sum, rows: rows.out }));
  } finally { await b.close(); srv.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
