// A second host: a camera that circles the scene's first view, no input, no HUD but one line. It proves the
// engine's entry is all a host needs (scene in, picture out): `orbit.html?scene=scenes/patch.scene.json`.
import { open } from '../engine/open.ts';

const canvas = document.getElementById('view') as HTMLCanvasElement, line = document.getElementById('hud')!;
const q = new URLSearchParams(location.search);
open(canvas, { scene: q.get('scene') ?? 'scenes/patch.scene.json' }).then((e) => {
  const v = e.views[e.firstView]!, r = Math.hypot(v.pos[0], v.pos[2]) || 10, t0 = performance.now();
  (globalThis as unknown as { __orbit: unknown }).__orbit = e;
  const tick = () => {
    const a = (performance.now() - t0) / 1000 * 0.1 + Math.atan2(v.pos[0], v.pos[2]), x = Math.sin(a) * r, z = Math.cos(a) * r;
    e.setCamera({ pos: [x, e.groundAt(x, z) + 2.5, z], yaw: Math.atan2(-x, z) + Math.PI, pitch: v.pitch });
    const s = e.stats(); line.textContent = `${e.name}: ${s.network.requests} requests, ${(s.network.bytes / 1e6).toFixed(2)} MB, GPU ${(s.gpu.total / 1e6).toFixed(1)} MB${s.error ? '  error: ' + s.error : ''}`;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}).catch((err) => { line.textContent = 'error: ' + ((err as Error)?.message ?? err); });
