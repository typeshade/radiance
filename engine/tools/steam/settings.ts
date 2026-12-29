// What the trial is told: the box, the spring, the weather of the cave, the light, the cameras. Every number can be set by a query of the page, e.g. humidity=0.8.
import type { V3 } from '../../src/units/steam-physics.ts';
export type { V3 } from '../../src/units/steam-physics.ts';
export { coldDraught, freeConvection, saturation, ventsAt, windAt } from '../../src/units/steam-physics.ts';
export interface Camera { readonly eye: V3; readonly to: V3; /** degrees from the lower to the upper edge */ readonly fov: number }
export interface Settings {
  /** the grid: its low corner (m), its cells and the side of one (m) */
  low: V3; cells: V3; side: number; /** a step of the air (s) */ dt: number;
  /** the air of the cave and the water (C), and the share of the vapour that this air could hold */
  cave: number; humidity: number; water: number; /** how much warmer the cave's air is with each metre up (K/m) */ warmer: number;
  /** the air over the roof (C, and its share of the vapour it could hold), and how much of the draught that it makes (coldDraught) there is */
  outside: number; outsideHumidity: number; draught: number;
  /** the middle of the pool (x and z, m), how far its shore lies from there at 24 angles of 15 degrees from x toward z (m), and what the air takes
   *  from the water: 1 is what still air takes by its own lift (freeConvection) */
  pool: readonly [number, number]; shore: readonly number[]; transfer: number;
  /** the wind (m/s), its slow swings (a share), and the eddies in it (m/s2) */
  wind: V3; swing: number; eddies: number;
  /** a gust: when it begins (s), how long, and what it adds (m/s) */
  gust: number; gustLong: number; gustBy: V3;
  /** someone walks from `walkFrom` to `walkTo` (x, z) from this time on (s; less than 0: nobody), so fast (m/s) */
  walk: number; walkFrom: readonly [number, number]; walkTo: readonly [number, number]; walkSpeed: number;
  /** The places where steam blows out of the rock, at most three: x, z (m), the radius (m) and the speed (m/s) of each, one after the other. None: an empty list */
  vents: readonly number[]; /** how warm that steam is (C) */ ventWarm: number; /** how uneven it blows, 0 to 1 */ puffs: number;
  /** how strongly the lift churns the air below the size of a few cells, over the lift */ churn: number; /** how fast the draught under the roof takes the steam away at the top of the box (1/s) */ thin: number;
  relax: number; rounds: number; /** how much of the smear is taken out of the velocity, 0 to 1. With none the air is some 900 times as thick as air is */ sharp: number;
  sun: V3; sunLight: number; /** the hole in the roof: its middle and its radii along x and z (m) */ hole: readonly [number, number, number, number, number]; exposure: number; /** how much of the light that is turned many times thick steam has, 0 to 1 */ many: number;
  /** a droplet's radius (um), how uneven a cell is inside, the side of the noise that shows it (m), how long that is carried (s), a step along a ray (cells) */
  radius: number; uneven: number; noise: number; carried: number; step: number;
}
/** (the box is 21 x 7 x 16.8 m. The pool is 16.5 x 11 m, and the wisps are gone 5 m above it) */
const MIDDLE = [-2.4, -9.6] as const;
/** the outline of the pool in the owner's scene of a hot spring (x, z) */
const OUTLINE = [[6.1, -9.6], [6.2, -7.3], [3.87, -5.98], [2.24, -4.96], [0.33, -4.88], [-0.99, -4.36], [-2.4, -4.75], [-3.68, -4.82], [-5.05, -5], [-6.62, -5.38], [-8.35, -6.17], [-9.2, -7.78], [-10.27, -9.6], [-9.76, -11.57], [-9.12, -13.48], [-8.02, -15.22],
  [-5.7, -15.32], [-3.94, -15.36], [-2.4, -14.82], [-1.11, -14.42], [0.04, -13.83], [1.52, -13.52], [3.22, -12.84], [4.67, -11.49]] as const;
export const SETTINGS: Settings = {
  low: [-12.3, 0, -18.2], cells: [120, 40, 96], side: 0.175, dt: 1 / 15,
  cave: 14, humidity: 0.78, water: 45, warmer: 0.3, outside: 4, outsideHumidity: 0.8, draught: 1, pool: MIDDLE, shore: OUTLINE.map(([x, z]) => Math.hypot(x - MIDDLE[0], z - MIDDLE[1])), transfer: 1,
  wind: [0.2, 0, -0.07], swing: 0.7, eddies: 0.3, gust: -1, gustLong: 3, gustBy: [3, 0, -0.8],
  walk: -1, walkFrom: [-9.5, -3.6], walkTo: [8, -4.2], walkSpeed: 1.5,
  vents: [], ventWarm: 99, puffs: 0.75, churn: 0, thin: 0,
  relax: 1.6, rounds: 6, sharp: 1,
  sun: [0.176, 0.881, -0.44], sunLight: 6, hole: [3, 25, -24, 5.2, 6.2], exposure: 2.4, many: 0,
  radius: 11, uneven: 0.85, noise: 1.9, carried: 1.6, step: 1,
};
/** Three springs. `spring`: the first settings of the trial. `bath`: an open-air bath on a cold day, with thin steam over the water. `jigoku`: a boiling pond as those of Beppu, where steam blows out
 *  of the rock at the shore, mixed with some air in the cracks (so 75 C, with less than half the water of pure steam). The query preset=jigoku takes one, and every other number of the query is set over it */
export const PRESETS: Readonly<Record<string, Partial<Settings>>> = {
  spring: {},
  bath: { cave: 5, humidity: 0.75, water: 42, outside: 0, wind: [0.35, 0, -0.2], many: 1 },
  jigoku: {
    low: [-13.2, 0, -22.6], cells: [104, 52, 84], side: 0.225, cave: 12, humidity: 0.4, water: 98, warmer: 2.5, transfer: 0.02, draught: 0, wind: [0.7, 0, -0.3], eddies: 0.6, exposure: 1.2,
    vents: [-5, -15.2, 0.7, 0.6, 3.2, -13.9, 0.35, 0.5, -9.9, -10, 0.35, 0.4], ventWarm: 75, puffs: 1, churn: 5, thin: 1.5, radius: 18, uneven: 1.3, noise: 1.2, carried: 0.8, many: 1,
  },
};
/** a camera of the owner's scene: radians, yaw 0 looks along -z and turns toward x */
const facing = (eye: V3, yaw: number, pitch: number, fov: number): Camera => ({ eye, to: [eye[0] + Math.sin(yaw) * Math.cos(pitch), eye[1] + Math.sin(pitch), eye[2] - Math.cos(yaw) * Math.cos(pitch)], fov: fov * 180 / Math.PI });
export const VIEWS: Readonly<Record<string, Camera>> = {
  passage: facing([0.35, 4.35, 7.4], -0.0238, 0.1435, 1.0701),
  spring: facing([-7.6, 2.5, -1.2], 0.3835, 0.2924, 1.1486),
  ledge: facing([12.3, 11.5, -5], -0.9263, -0.4179, 1.0248),
};

/** the settings of a query. cell=0.5: a coarser grid over the same box */
export function settingsOf(q: URLSearchParams): Settings {
  const name = q.get('preset') ?? 'spring', preset = PRESETS[name]; if (!preset) throw new Error(`no preset '${name}': there are ${Object.keys(PRESETS).join(', ')}`);
  const s: Record<string, unknown> = { ...SETTINGS, ...preset };
  for (const [k, d] of Object.entries(SETTINGS) as [string, unknown][]) { const v = q.get(k); if (v === null) continue; s[k] = Array.isArray(d) ? (v ? v.split(',').map(Number) : []) : typeof d === 'boolean' ? v !== '0' : Number(v); }
  const cell = q.get('cell'); if (cell) { const was = s['side'] as number; s['side'] = Number(cell); s['cells'] = (s['cells'] as V3).map((n) => Math.round(n * was / Number(cell) / 4) * 4); }
  return s as unknown as Settings;
}

/** who walks: a capsule of a person's size */
export function bodyAt(s: Settings, t: number): { a: V3; b: V3; r: number; v: V3 } | null {
  if (s.walk < 0) return null; const dx = s.walkTo[0] - s.walkFrom[0], dz = s.walkTo[1] - s.walkFrom[1], l = Math.hypot(dx, dz), d = (t - s.walk) * s.walkSpeed; if (d < 0 || d > l) return null;
  const x = s.walkFrom[0] + dx * d / l, z = s.walkFrom[1] + dz * d / l; return { a: [x, 0.1, z], b: [x, 1.45, z], r: 0.3, v: [dx / l * s.walkSpeed, 0, dz / l * s.walkSpeed] };
}
