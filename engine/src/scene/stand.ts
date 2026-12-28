// Where a plant stands, on the CPU, as the placement kernel puts it (shaders/place.shade.ts): its two packed words, the ground's
// height and slope at it, and its model's parameters (size, lean, sink).
import { groundGrad } from '../store/plants.ts';
import type { Stand } from '../resources/look-ahead.ts';
import type { Scene } from '../store/types.ts';

/** the model of the plant at word 2 i */
export const modelAt = (words: Uint32Array, i: number): number => words[2 * i + 1]! & 1023;
export function standOf(words: Uint32Array, i: number, scene: Scene, heights: Uint16Array): Stand {
  const a = words[2 * i]!, b = words[2 * i + 1]!, P = scene.modelParams[b & 1023]!;
  const x = ((a & 16383) / 16383 - 0.5) * scene.size, z = (((a >>> 14) & 16383) / 16383 - 0.5) * scene.size, yaw = ((b >>> 10) & 255) / 256 * 2 * Math.PI, s = P.smin + (P.smax - P.smin) * ((b >>> 18) & 127) / 127;
  // the way up, between the vertical and the ground's normal, and the shortest turn to it after the turn about the vertical
  const [h, gx, gz] = groundGrad(heights, scene, x, z), l = Math.hypot(gx, 1, gz), nx = -gx / l * P.lean, ny = 1 + (1 / l - 1) * P.lean, nz = -gz / l * P.lean, n = Math.hypot(nx, ny, nz);
  const ux = nx / n, uy = ny / n, uz = nz / n, k = 1 / Math.hypot(uz, ux, 1 + uy), ax = uz * k, az = -ux * k, aw = (1 + uy) * k, sy = Math.sin(yaw / 2), cy = Math.cos(yaw / 2);
  return { p: [x, h - P.sink * s, z], s, q: [cy * ax - az * sy, aw * sy, cy * az + ax * sy, aw * cy] };
}
