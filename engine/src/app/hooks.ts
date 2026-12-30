// Test hooks of the page, in a module of their own: the page imports it only when the URL asks (`hooks=1`), so
// the shipped build is what a measurement runs (tools/run_view.cjs) and a visitor never fetches this file.
// It fixes the picture's size and the clock, keeps the canvas readable, and puts the engine's numbers, a
// read-back of the canvas and a frame bench on `window.__app`.
import { wordsOf } from '../frame/refused.ts';
import type { Engine } from '../engine/open.ts';
import { giCurve } from '../units/gi-curve.ts';
import { DEBUG_NAMES } from './switches.ts';

/** the host's camera: the host hands it to the engine every frame, so the hooks move it, not the engine's */
export interface HostCamera { pos: [number, number, number]; yaw: number; pitch: number; eye: number; fov?: number }

export interface Hooks { readonly size?: readonly [number, number]; readonly time: number | null; readonly readable: boolean; /** without=<names>: device features not to ask for, by their names in gpu/ext.ts Caps (atomicVec2u: a device without 64-bit atomics) */ readonly without: readonly string[]; /** the terrain debug view (debug=N, shaders/terrain.shade.ts opts.y) */ readonly debug: number; /** texcheck=1: measure each image's compression error at load */ readonly texCheck: boolean; attach(e: Engine, view: string, cam: HostCamera, setView: (name: string) => void): void; fail(e: unknown): void }
export function hooks(q: URLSearchParams): Hooks {
  const app: Record<string, unknown> = ((globalThis as unknown as { __app: Record<string, unknown> }).__app = { ready: false, settled: false, error: null });
  const res = q.get('res'), time = q.has('time') ? Number(q.get('time')) : null;
  return {
    ...(res ? { size: res.split('x').map(Number) as [number, number] } : {}), time, readable: q.get('shot') === '1', without: (q.get('without') ?? '').split(',').filter(Boolean), debug: Number(DEBUG_NAMES[q.get('debug') ?? ''] ?? q.get('debug') ?? 0) || 0, texCheck: q.get('texcheck') === '1',
    attach(e, view, cam, setView) {
      app['engine'] = e; app['view'] = view;
      app['read'] = () => e.read();
      app['bench'] = (n: number) => e.bench(n);
      app['setCamera'] = (p: { pos: readonly [number, number, number]; yaw: number; pitch: number }) => { cam.pos = [p.pos[0], p.pos[1], p.pos[2]]; cam.yaw = p.yaw; cam.pitch = p.pitch; cam.eye = p.pos[1] - e.groundAt(p.pos[0], p.pos[2]); };
      // the field of view in radians: a narrow one draws the middle of a view larger (the supersampled references of tools/hero)
      app['setRaster'] = (kind: 'hw' | 'compute') => { e.setRaster(kind); };
      app['setPost'] = (p: Parameters<Engine['setPost']>[0]) => { e.setPost(p); };
      app['setDebug'] = (view: number) => { e.setDebug(view); };
      app['setGi'] = (on: boolean, tune?: Parameters<Engine['setGi']>[1]) => { e.setGi(on, tune); };
      // the time of the other ways of the indirect light against the cells that a frame takes (units/gi-curve.ts), once the light is at rest
      app['giCurve'] = (cells?: readonly number[], frames?: number) => e.light && giCurve(e.light, cells, frames);
      app['setAir'] = (on: boolean, p?: Parameters<Engine['setAir']>[1]) => e.setAir(on, p);
      app['setSand'] = (on: boolean, p?: Parameters<Engine['setSand']>[1]) => { e.setSand(on, p); };
      app['setSun'] = (dir: readonly [number, number, number], color?: readonly [number, number, number, number]) => { e.setSun(dir, color); };
      app['setTrim'] = (on: boolean) => { e.setTrim(on); };
      app['setShadowTurns'] = (on: boolean) => { e.setShadowTurns(on); };
      app['setShadowEdge'] = (edge: 'soft' | 'narrow' | 'history') => { e.setShadowEdge(edge); };
      app['setOcclusion'] = (on: boolean | 'auto') => { e.setOcclusion(on); };
      app['setFov'] = (fov: number) => { cam.fov = fov; };
      app['setView'] = (name: string) => { if (!e.views[name]) return false; setView(name); app['view'] = name; return true; };
      const tick = () => { const s = e.stats(); app['stats'] = s; app['ready'] = s.ready; app['settled'] = s.settled; app['error'] = s.error; app['settledAt'] = s.settledAt; requestAnimationFrame(tick); };
      tick();
    },
    fail(err) { app['error'] = wordsOf(err); },
  };
}
