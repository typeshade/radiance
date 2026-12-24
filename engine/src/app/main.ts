// The forest page as a thin host of the engine (src/engine/open.ts): it owns the camera (free flight: drag to
// look, WASD to move, Shift faster, F to fly, E/Q up and down, keys 1-8 the scene's views; on a touch screen one finger
// looks, two fingers walk, and buttons show the views), the HUD and the URL
// switches, and hands the engine a scene document. Everything about what is drawn and fetched is the engine's.
import { open, type Engine } from '../engine/open.ts';
import type { Smooth } from '../units/post.ts';
import { readSwitches } from './switches.ts';
import type { Hooks } from './hooks.ts';

const hud = document.getElementById('hud')!, canvas = document.getElementById('view') as HTMLCanvasElement;
const q = new URLSearchParams(location.search);

async function main(): Promise<void> {
  const sw = readSwitches(location.search);
  const hk: Hooks | null = q.get('hooks') === '1' ? (await import('./hooks.ts')).hooks(q) : null;
  let e: Engine;
  // test (hooks only): open and close the engine `cycle` times; the ledger after each close goes on window.__app.cycles
  const cycles = hk ? Number(q.get('cycle') ?? 0) : 0;
  if (hk && cycles > 0) {
    const app = (globalThis as unknown as { __app: Record<string, unknown> }).__app, rows: { open: number; peak: number; afterClose: number; ms: number }[] = [];
    try {
      for (let i = 0; i < cycles; i++) {
        const t = performance.now();
        app['cycleAt'] = `${i} open`;
        const x = await open(canvas, { scene: sw.scene, ...(sw.budget ? { budget: sw.budget } : {}), tier: sw.tier, ...(hk.size ? { size: hk.size } : {}), textures: { bc: sw.bc !== 0 } });
        app['cycleAt'] = `${i} ready`;
        while (!x.stats().ready && performance.now() - t < 30000) await new Promise((r) => setTimeout(r, 50));
        await new Promise((r) => setTimeout(r, Number(q.get('hold') ?? 1500)));   // streaming under way (test: `hold` ms): units load, others are in flight
        const s = x.stats();
        app['cycleAt'] = `${i} close`;
        await x.close();
        rows.push({ open: s.gpu.total, peak: s.gpu.peak, afterClose: x.stats().gpu.total, ms: Math.round(performance.now() - t) });
        app['cycles'] = rows;
        // with --js-flags=--expose-gc (tools/open_close.cjs, OC_GC=1): collect, so a closed engine's objects are gone
        (globalThis as unknown as { gc?: () => void }).gc?.();
        await new Promise((r) => setTimeout(r, Number(q.get('pause') ?? 0)));   // test: time for the browser's GPU process between cycles
      }
    } catch (err) { app['error'] = String((err as Error)?.stack ?? err); }
    app['cycleDone'] = true; return;
  }
  try {
    e = await open(canvas, { scene: sw.scene, view: sw.view, ...(sw.pixels ? { maxPixels: sw.pixels * 1e6 } : {}), ...(sw.store ? { store: sw.store } : {}), ...(sw.budget ? { budget: sw.budget } : {}), tier: sw.tier, par: sw.par, par0: sw.par0, ...(hk?.size ? { size: hk.size } : {}), readable: !!hk?.readable, ...(hk?.without.length ? { without: hk.without } : {}), textures: { bc: sw.bc !== 0, check: !!hk?.texCheck },
      render: { detail: sw.detail, adapt: sw.adapt, debug: hk?.debug || sw.debug, ...(sw.aa ? { smooth: sw.aa as Smooth } : {}), scale: sw.scale, ...(sw.expo > 0 ? { exposure: { fixed: sw.expo } } : {}), ...(sw.bloom >= 0 ? { bloom: sw.bloom } : {}), weather: sw.weather, gi: sw.gi, giVoxel: sw.givox, giRatio: sw.giratio, air: sw.air, sand: sw.sand }, geometry: { ...(sw.geoindex ? { index: sw.geoindex } : {}), mode: sw.geo === 'lod' || sw.geo === 'mesh' || sw.geo === 'voxel' ? sw.geo : 'auto', tau: sw.tau, ...(sw.vtau ? { vtau: sw.vtau } : {}), cards: sw.geocards === 1, slots: sw.geoslots, tiles: sw.tiles !== 0, ...(sw.tileindex ? { tileIndex: sw.tileindex } : {}), tileSlots: sw.tileslots, raster: sw.raster === 'hw' ? 'hw' : 'compute', trim: sw.trim !== 0, occlusion: sw.occ === 'auto' ? 'auto' : sw.occ === '1' } });
  } catch (err) { hk?.fail(err); throw err; }
  const view = e.views[sw.view] ? sw.view : e.firstView, v = e.views[view]!;
  const cam = { pos: [...v.pos] as [number, number, number], yaw: v.yaw, pitch: v.pitch, eye: v.pos[1] - e.groundAt(v.pos[0], v.pos[2]), fly: 0, fov: 0 };
  // a tall screen sees 45 degrees across where it can, and never more than 85 degrees from bottom to top
  const fovOf = (w: typeof v) => { const up = w.fov ?? Math.PI / 3, wide = 2 * Math.atan(Math.tan(Math.PI / 8) * innerHeight / Math.max(1, innerWidth)); return Math.max(up, Math.min(wide, 1.48)); };
  cam.fov = fovOf(v);
  e.setCamera(cam);
  let shown = v;
  addEventListener('resize', () => { cam.fov = fovOf(shown); });
  const keys = new Set<string>(), names = Object.keys(e.views);
  const setView = (n: string) => { const w = e.views[n]; if (!w) return; cam.pos = [...w.pos]; cam.yaw = w.yaw; cam.pitch = w.pitch; shown = w; cam.fov = fovOf(w); cam.eye = w.pos[1] - e.groundAt(w.pos[0], w.pos[2]); };
  if (hk) { e.setTime(hk.time); hk.attach(e, view, cam, setView); }
  addEventListener('keydown', (ev) => { keys.add(ev.code); const n = '12345678'.indexOf(ev.key); if (n >= 0 && names[n]) setView(names[n]!); if (ev.code === 'KeyF') cam.fly = 1 - cam.fly; });
  addEventListener('keyup', (ev) => keys.delete(ev.code));
  // one pointer looks round; two walk: the middle of the two fingers up is forward, sideways is sideways
  const fingers = new Map<number, readonly [number, number]>();
  const walk = (ahead: number, side: number) => {
    const s = Math.sin(cam.yaw), c = Math.cos(cam.yaw);
    cam.pos[0] += s * ahead + c * side; cam.pos[2] += s * side - c * ahead;
    cam.pos[1] = e.groundAt(cam.pos[0], cam.pos[2]) + cam.eye;
  };
  canvas.addEventListener('pointerdown', (ev) => { canvas.setPointerCapture(ev.pointerId); fingers.set(ev.pointerId, [ev.clientX, ev.clientY]); });
  for (const up of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(up, (ev) => fingers.delete(ev.pointerId));
  canvas.addEventListener('pointermove', (ev) => {
    const at = fingers.get(ev.pointerId); if (!at) return;
    const dx = ev.clientX - at[0], dy = ev.clientY - at[1]; fingers.set(ev.pointerId, [ev.clientX, ev.clientY]);
    if (fingers.size > 1) walk(-dy * 0.02 / fingers.size, dx * 0.02 / fingers.size);
    else { cam.yaw += dx * 0.004; cam.pitch = Math.min(1.5, Math.max(-1.5, cam.pitch - dy * 0.004)); }
  });
  const touch = matchMedia('(pointer: coarse)').matches, bar = document.getElementById('views');
  if (touch && bar) for (const name of names.slice(0, 8)) { const b = document.createElement('button'); b.textContent = name; b.onclick = () => setView(name); bar.append(b); }
  let last = performance.now(), n = 0;
  const tick = () => {
    const now = performance.now(), dt = Math.min((now - last) / 1000, 0.1); last = now;
    const moving = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyQ'].some((k) => keys.has(k));
    if (moving) {
      const sp = (keys.has('ShiftLeft') ? 16 : 3.2) * dt, s = Math.sin(cam.yaw), c = Math.cos(cam.yaw); let dx = 0, dz = 0;
      if (keys.has('KeyW')) { dx += s; dz -= c; } if (keys.has('KeyS')) { dx -= s; dz += c; } if (keys.has('KeyD')) { dx += c; dz += s; } if (keys.has('KeyA')) { dx -= c; dz -= s; }
      cam.pos[0] += dx * sp; cam.pos[2] += dz * sp;
      if (cam.fly) { if (keys.has('KeyE')) cam.eye += sp; if (keys.has('KeyQ')) cam.eye = Math.max(0.3, cam.eye - sp); }
      cam.pos[1] = e.groundAt(cam.pos[0], cam.pos[2]) + cam.eye;
    }
    e.setCamera(cam);
    if (n++ % 15 === 0) {
      const s = e.stats(), mb = (b: number) => (b / 1e6).toFixed(1);
      hud.textContent = s.error ? 'error: ' + s.error : `${e.name}  net ${s.network.requests} req ${mb(s.network.bytes)} MB  GPU ${mb(s.gpu.total)} MB  frame ${s.frame.ms.toFixed(1)} ms${s.frame.gpuMs !== null ? ` GPU ${s.frame.gpuMs.toFixed(1)} ms` : ''}  triangles ${(s.triangles[0]! / 1e6).toFixed(2)}M + shadows ${((s.triangles[1]! + s.triangles[2]!) / 1e6).toFixed(2)}M  ${s.settled ? 'settled' : `${s.owed} units to come`}  ${s.tier.name} x${s.tier.samples}  textures ${s.textures.format}${s.tiles ? ` ${s.tiles.resident}/${s.tiles.slots} tiles` : ''}\n${touch ? 'one finger looks, two fingers walk' : 'views 1-8  WASD + drag  F fly'}`;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
main().catch((err) => { hud.textContent = 'error: ' + ((err as Error)?.message ?? err); console.error(err); });
