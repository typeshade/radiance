// A camera path: poses over time, and the lead the page fetches ahead by (main.js, track). The replay
// test feeds the needs of each pose to the resource manager instead of a recording of the old page.
import type { Scene } from '../store/types.ts';
import { groundAt } from '../store/plants.ts';
import type { Camera, Lead } from './camera.ts';

export interface Pose { readonly t: number; readonly cam: Camera; readonly lead: Lead }
export interface Leg { readonly seconds: number; readonly speed?: number; readonly turn?: number }

/** From a named view: each leg walks `speed` m/s forward and turns `turn` rad/s, sampled every `step` ms.
 *  The lead is the most speed and turn of the last half second times the fetch time and a half more (fetchS: 1 s). */
export function walk(scene: Scene, heights: Uint16Array, view: string, legs: readonly Leg[], o: { step?: number; width?: number; height?: number; fetchS?: number } = {}): Pose[] {
  const v = scene.views[view]; if (!v) throw new Error(`no view ${view}`);
  const step = o.step ?? 250, W = o.width ?? 1920, H = o.height ?? 1080, fetchS = o.fetchS ?? 1, eye = v.pos[1] - groundAt(heights, scene, v.pos[0], v.pos[2]);
  const lim = scene.size / 2 - 2, out: Pose[] = [];
  let x = v.pos[0], z = v.pos[2], yaw = v.yaw, t = 0;
  for (const leg of legs) {
    const sp = leg.speed ?? 0, tw = leg.turn ?? 0;
    for (let s = 0; s < leg.seconds * 1000; s += step) {
      const y = groundAt(heights, scene, x, z) + eye;
      const lead: Lead = { metres: sp > 0.05 ? Math.min(sp * fetchS * 1.5, 40) : 0, angle: Math.abs(tw) > 0.01 ? Math.min(Math.abs(tw) * fetchS * 1.5, 0.6) : 0 };
      out.push({ t, cam: { pos: [x, y, z], yaw, pitch: v.pitch, fov: Math.PI / 3, eye, aspect: W / H, height: H }, lead });
      const dt = step / 1000;
      x = Math.min(lim, Math.max(-lim, x + Math.sin(yaw) * sp * dt)); z = Math.min(lim, Math.max(-lim, z - Math.cos(yaw) * sp * dt)); yaw += tw * dt; t += step;
    }
  }
  return out;
}
