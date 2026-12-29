// What the trial is told: the box, the spring, the weather of the cave, the light, the cameras. Every number can be set by a query of the page, e.g. humidity=0.8.
export type V3 = readonly [number, number, number];
export interface Camera { readonly eye: V3; readonly to: V3; /** degrees from the lower to the upper edge */ readonly fov: number }
export interface Settings {
  /** the grid: its low corner (m), its cells and the side of one (m) */
  low: V3; cells: V3; side: number; /** a step of the air (s) */ dt: number;
  /** the air of the cave and the water (C), and the share of the vapour that this air could hold */
  cave: number; humidity: number; water: number;
  /** x, z and radius (m), and how fast the air takes heat and vapour from the water (m/s) */
  pool: V3; transfer: number;
  /** the wind (m/s), its slow swings (a share), and the eddies in it (m/s2) */
  wind: V3; swing: number; eddies: number;
  /** a gust: when it begins (s), how long, and what it adds (m/s) */
  gust: number; gustLong: number; gustBy: V3;
  /** someone walks from `walkFrom` to `walkTo` (x, z) from this time on (s; less than 0: nobody), so fast (m/s) */
  walk: number; walkFrom: readonly [number, number]; walkTo: readonly [number, number]; walkSpeed: number;
  relax: number; rounds: number; sharp: boolean;
  sun: V3; sunLight: number; hole: readonly [number, number, number, number]; exposure: number;
  /** a droplet's radius (um), how uneven a cell is inside, the side of the noise that shows it (m), how long that is carried (s), a step along a ray (cells) */
  radius: number; uneven: number; noise: number; carried: number; step: number;
}
const BOX: V3 = [24, 14, 24], SUN: V3 = [0.56, 1, -0.36], ROOF = 15.5;
export const SETTINGS: Settings = {
  low: [-12, 0, -12], cells: [96, 56, 96], side: 0.25, dt: 1 / 30,
  cave: 14, humidity: 0.56, water: 66, pool: [0, 0, 6.6], transfer: 0.0016,
  wind: [0.3, 0, 0.12], swing: 0.7, eddies: 1, gust: -1, gustLong: 2.2, gustBy: [2.2, 0, 0.9],
  walk: -1, walkFrom: [-8, 1.5], walkTo: [8, 0.5], walkSpeed: 1.5,
  relax: 1.6, rounds: 6, sharp: false,
  sun: SUN, sunLight: 6, hole: [0.4 + SUN[0] * ROOF, ROOF, 0.2 + SUN[2] * ROOF, 3.1], exposure: 1.8,
  radius: 11, uneven: 0.7, noise: 3, carried: 1.6, step: 1,
};
export const VIEWS: Readonly<Record<string, Camera>> = {
  passage: { eye: [-11.4, 2.3, 4.6], to: [0.5, 3.4, -0.3], fov: 48 },
  shore: { eye: [-4.9, 0.8, 6.3], to: [1, 4, -1.6], fov: 64 },
  ledge: { eye: [-7.2, 7.4, 8], to: [0.6, 1.3, -0.5], fov: 46 },
};

/** the settings of a query. cell=0.5: a coarser grid over the same box */
export function settingsOf(q: URLSearchParams): Settings {
  const s: Record<string, unknown> = { ...SETTINGS };
  for (const [k, d] of Object.entries(SETTINGS) as [string, unknown][]) { const v = q.get(k); if (v === null) continue; s[k] = Array.isArray(d) ? v.split(',').map(Number) : typeof d === 'boolean' ? v !== '0' : Number(v); }
  const cell = q.get('cell'); if (cell) { s['side'] = Number(cell); s['cells'] = BOX.map((m) => Math.round(m / Number(cell) / 4) * 4); }
  return s as unknown as Settings;
}

/** saturation of lib-steam.shade.ts, for the page (steam.test.ts holds the two together) */
export const saturation = (t: number): number => 216.7 * 6.112 * Math.exp(17.62 * t / (243.12 + t)) / (273.15 + t);

const bump = (x: number): number => (x <= 0 || x >= 1 ? 0 : Math.sin(Math.PI * Math.sqrt(x)) ** 2);
/** the wind outside the box at the time t: slow swings of three lengths, and the gust */
export function windAt(s: Settings, t: number): V3 {
  const a = 1 + s.swing * (0.6 * Math.sin(t * 0.43 + 0.4) + 0.4 * Math.sin(t * 1.07 + 2)), turn = s.swing * (0.7 * Math.sin(t * 0.31 + 1.1) + 0.3 * Math.sin(t * 0.83)), g = s.gust >= 0 ? bump((t - s.gust) / s.gustLong) : 0;
  const [x, y, z] = s.wind; return [(x * Math.cos(turn) - z * Math.sin(turn)) * a + g * s.gustBy[0], y * a + g * s.gustBy[1], (x * Math.sin(turn) + z * Math.cos(turn)) * a + g * s.gustBy[2]];
}
/** who walks: a capsule of a person's size */
export function bodyAt(s: Settings, t: number): { a: V3; b: V3; r: number; v: V3 } | null {
  if (s.walk < 0) return null; const dx = s.walkTo[0] - s.walkFrom[0], dz = s.walkTo[1] - s.walkFrom[1], l = Math.hypot(dx, dz), d = (t - s.walk) * s.walkSpeed; if (d < 0 || d > l) return null;
  const x = s.walkFrom[0] + dx * d / l, z = s.walkFrom[1] + dz * d / l; return { a: [x, 0.1, z], b: [x, 1.45, z], r: 0.3, v: [dx / l * s.walkSpeed, 0, dz / l * s.walkSpeed] };
}
