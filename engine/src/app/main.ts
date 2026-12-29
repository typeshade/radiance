// The forest page as a thin host of the engine (src/engine/open.ts): it owns the camera (two ways to move it, as in a
// first-person game and as on a web map: src/app/input.ts; buttons and the keys 1-8 show the scene's views), the HUD and the URL
// switches, and hands the engine a scene document. Everything about what is drawn and fetched is the engine's.
import { LoadLog } from '../engine/loading.ts';
import { open, type Engine } from '../engine/open.ts';
import type { Smooth } from '../units/post.ts';
import { again, keep } from './again.ts';
import { wordsOf } from '../frame/refused.ts';
import { input, type Input, type Mode } from './input.ts';
import { LoadPanel } from './loading.ts';
import { readSwitches } from './switches.ts';
import type { Hooks } from './hooks.ts';

const hud = document.getElementById('hud')!, canvas = document.getElementById('view') as HTMLCanvasElement;
const q = new URLSearchParams(location.search);

const touch = matchMedia('(pointer: coarse)').matches, ko = navigator.language.startsWith('ko');
const words = ko ? { walk: '걷기', map: '지도' } : { walk: 'Walk', map: 'Map' };
const help = (mode: Mode, held: boolean, maps: boolean): string => mode === 'walk'
  ? touch ? (ko ? '왼쪽을 밀어서 걷고, 오른쪽을 끌어서 둘러봐요' : 'push the left side to walk, drag the right side to look')
    : held ? (ko ? `WASD 걷기 · Shift 달리기 · Space 점프${maps ? ' · M 지도' : ''} · Esc 마우스 풀기` : `WASD walk · Shift run · Space jump${maps ? ' · M map' : ''} · Esc frees the mouse`)
      : ko ? `화면을 누르면 마우스로 둘러봐요 · WASD 걷기${maps ? ' · M 지도' : ''}` : `click to look round with the mouse · WASD walk${maps ? ' · M map' : ''}`
  : touch ? (ko ? '한 손가락 이동 · 두 손가락 확대, 회전, 기울이기' : 'one finger moves · two zoom, turn and tilt')
    : ko ? '끌어서 이동 · 휠 확대 · 오른쪽 버튼으로 끌어서 회전, 기울이기 · M 걷기' : 'drag to move · wheel to zoom · right button to turn and tilt · M walk';

const log = new LoadLog(), panel = new LoadPanel(document.getElementById('load')!, log, ko);
// the page's own code, which is here by now
for (const e of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) if (e.name.endsWith('.js')) log.add(e.name, 'code', e.decodedBodySize, e.startTime, e.responseEnd);

async function main(): Promise<void> {
  if (q.get('cycle') === null) panel.start(); else panel.stop();
  const sw = readSwitches(location.search);
  const hk: Hooks | null = q.get('hooks') === '1' ? (await import('./hooks.ts')).hooks(q) : null;
  let e: Engine;
  const tab = (() => { try { return sessionStorage; } catch { return null; } })(), back = again(tab, location.search);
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
    } catch (err) { app['error'] = wordsOf(err); }
    app['cycleDone'] = true; return;
  }
  try {
    e = await open(canvas, { scene: sw.scene, view: sw.view, loading: log, ...(sw.pixels ? { maxPixels: sw.pixels * 1e6 } : {}), ...(sw.store ? { store: sw.store } : {}), ...(sw.budget ? { budget: sw.budget } : {}), tier: sw.tier, ...(back ? { low: true } : {}), par: sw.par, par0: sw.par0, ...(hk?.size ? { size: hk.size } : {}), readable: !!hk?.readable, ...(hk?.without.length ? { without: hk.without } : {}), textures: { bc: sw.bc !== 0, check: !!hk?.texCheck },
      render: { detail: sw.detail, adapt: sw.adapt, debug: hk?.debug || sw.debug, ...(sw.shadow === 'soft' || sw.shadow === 'narrow' || sw.shadow === 'rays' || sw.shadow === 'rays2' ? { shadowEdge: sw.shadow } : {}), ...(hk ? { shadowSwitch: true } : {}), ...(sw.aa ? { smooth: sw.aa as Smooth } : {}), scale: sw.scale, ...(sw.expo > 0 ? { exposure: { fixed: sw.expo } } : {}), ...(sw.bloom >= 0 ? { bloom: sw.bloom } : {}), weather: sw.weather, gi: sw.gi, giVoxel: sw.givox, giRatio: sw.giratio, air: sw.air, sand: sw.sand }, geometry: { ...(sw.geoindex ? { index: sw.geoindex } : {}), mode: sw.geo === 'lod' || sw.geo === 'mesh' || sw.geo === 'voxel' ? sw.geo : 'auto', tau: sw.tau, ...(sw.suntau ? { sunTau: sw.suntau } : {}), ...(sw.vtau ? { vtau: sw.vtau } : {}), cards: sw.geocards === 1, slots: sw.geoslots, tiles: sw.tiles !== 0, ...(sw.tileindex ? { tileIndex: sw.tileindex } : {}), tileSlots: sw.tileslots, raster: sw.raster === 'hw' ? 'hw' : 'compute', trim: sw.trim !== 0, occlusion: sw.occ === 'auto' ? 'auto' : sw.occ === '1' } });
  } catch (err) { hk?.fail(err); throw err; }
  const view = Object.hasOwn(e.views, sw.view) ? sw.view : e.firstView, v = e.views[view]!;
  const cam = { pos: [...v.pos] as [number, number, number], yaw: v.yaw, pitch: v.pitch, eye: v.pos[1] - e.groundAt(v.pos[0], v.pos[2]), fov: 0 };
  // a tall screen sees 45 degrees across where it can, and never more than 85 degrees from bottom to top
  const fovOf = (w: typeof v) => { const up = w.fov ?? Math.PI / 3, wide = 2 * Math.atan(Math.tan(Math.PI / 8) * innerHeight / Math.max(1, innerWidth)); return Math.max(up, Math.min(wide, 1.48)); };
  if (back) { cam.pos = [...back.pos]; cam.yaw = back.yaw; cam.pitch = back.pitch; cam.eye = back.pos[1] - e.groundAt(back.pos[0], back.pos[2]); }
  cam.fov = fovOf(v);
  e.setCamera(cam);
  let shown = v;
  addEventListener('resize', () => { cam.fov = fovOf(shown); });
  const names = Object.keys(e.views), modes: Partial<Record<Mode, HTMLElement>> = {}, hint = document.getElementById('hint');
  const move: Input = input(canvas, document.getElementById('stick'), cam, e, (m) => {
    document.body.dataset['move'] = m; for (const k of ['walk', 'map'] as const) modes[k]?.setAttribute('aria-pressed', String(k === m));
    if (hint) hint.textContent = help(m, document.pointerLockElement === canvas, sw.map !== 0);
  }, sw.map !== 0);
  const setView = (n: string) => { const w = e.views[n]; if (!w) return; cam.pos = [...w.pos]; cam.yaw = w.yaw; cam.pitch = w.pitch; shown = w; cam.fov = fovOf(w); cam.eye = w.pos[1] - e.groundAt(w.pos[0], w.pos[2]); move.placed(); };
  if (hk) { e.setTime(hk.time); hk.attach(e, view, cam, setView); }
  addEventListener('keydown', (ev) => { const n = '12345678'.indexOf(ev.key); if (n >= 0 && names[n] && !ev.ctrlKey && !ev.metaKey && !ev.altKey) setView(names[n]!); });
  // (a button that keeps the focus would take the next Space)
  const button = (into: HTMLElement | null, label: string, does: () => void) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.onclick = () => { does(); b.blur(); }; into?.append(b); return b; };
  for (const name of names.slice(0, 8)) button(document.getElementById('views'), name, () => setView(name));
  if (sw.map !== 0) for (const m of ['walk', 'map'] as const) modes[m] = button(document.getElementById('modes'), words[m], () => move.set(m));
  move.placed(sw.move === 'walk' || sw.move === 'map' ? sw.move : undefined);
  let last = performance.now(), n = 0;
  const tick = () => {
    const now = performance.now(), dt = Math.min((now - last) / 1000, 0.1); last = now;
    move.tick(dt);
    e.setCamera(cam);
    if (n++ % 15 === 0) {
      const s = e.stats(), mb = (b: number) => (b / 1e6).toFixed(1);
      if (s.lost && s.tier.name === 'phone' && !back && keep(tab, { at: location.search, pos: cam.pos, yaw: cam.yaw, pitch: cam.pitch, note: `GPU lost at ${mb(s.gpu.total)} MB, peak ${mb(s.gpu.peak)}, ${(performance.now() / 1000).toFixed(0)} s, ${s.error ?? ''}` })) { location.reload(); return; }
      if (s.error) panel.fail(back ? `${s.error}\n${back.note}` : s.error);
      // the box goes when the view is whole, or when someone walks off before that: what comes from then on is in the line below it
      else if (panel.shown && s.ready && (((s.settled || s.caughtUp) && (!s.gi || s.gi.atRest)) || Math.hypot(cam.pos[0] - v.pos[0], cam.pos[2] - v.pos[2]) > 0.5)) panel.stop();
      hud.hidden = panel.shown;
      hud.textContent = s.error ? 'error: ' + s.error : `${e.name}  net ${s.network.requests} req ${mb(s.network.bytes)} MB  GPU ${mb(s.gpu.total)} MB  frame ${s.frame.ms.toFixed(1)} ms${s.frame.gpuMs !== null ? ` GPU ${s.frame.gpuMs.toFixed(1)} ms` : ''}  triangles ${(s.triangles[0]! / 1e6).toFixed(2)}M + shadows ${((s.triangles[1]! + s.triangles[2]!) / 1e6).toFixed(2)}M  ${s.settled ? 'settled' : `${s.owed} units to come`}  ${s.tier.name} x${s.tier.samples}  textures ${s.textures.format}${s.tiles ? ` ${s.tiles.resident}/${s.tiles.slots} tiles` : ''}${s.clusters && s.clusters.coarser > 1 ? `  tau x${s.clusters.coarser.toFixed(2)}` : ''}${s.refused ? `  ${s.refused}` : ''}${back ? `  ${back.note}, low` : ''}`;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
main().catch((err) => { const why = String((err as Error)?.message ?? err); hud.textContent = 'error: ' + why; hud.hidden = true; panel.fail(why); console.error(err); });
