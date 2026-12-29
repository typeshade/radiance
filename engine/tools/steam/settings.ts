// What the trial is told: the box, the spring, the weather of the cave, the light, the cameras. Every number can be set by a query of the page, e.g. humidity=0.8.
export type V3 = readonly [number, number, number];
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
  relax: number; rounds: number; /** how much of the smear is taken out of the velocity, 0 to 1. With none the air is some 900 times as thick as air is */ sharp: number;
  sun: V3; sunLight: number; /** the hole in the roof: its middle and its radii along x and z (m) */ hole: readonly [number, number, number, number, number]; exposure: number;
  /** a droplet's radius (um), how uneven a cell is inside, the side of the noise that shows it (m), how long that is carried (s), a step along a ray (cells) */
  radius: number; uneven: number; noise: number; carried: number; step: number;
}
/** the box (m). The pool is 16.5 x 11 m, and the wisps are gone 5 m above it */
const BOX: V3 = [21, 7, 16.8], MIDDLE = [-2.4, -9.6] as const;
/** the outline of the pool in the owner's scene of a hot spring (x, z) */
const OUTLINE = [[6.1, -9.6], [6.2, -7.3], [3.87, -5.98], [2.24, -4.96], [0.33, -4.88], [-0.99, -4.36], [-2.4, -4.75], [-3.68, -4.82], [-5.05, -5], [-6.62, -5.38], [-8.35, -6.17], [-9.2, -7.78], [-10.27, -9.6], [-9.76, -11.57], [-9.12, -13.48], [-8.02, -15.22],
  [-5.7, -15.32], [-3.94, -15.36], [-2.4, -14.82], [-1.11, -14.42], [0.04, -13.83], [1.52, -13.52], [3.22, -12.84], [4.67, -11.49]] as const;
export const SETTINGS: Settings = {
  low: [-12.3, 0, -18.2], cells: [120, 40, 96], side: 0.175, dt: 1 / 15,
  cave: 14, humidity: 0.78, water: 45, warmer: 0.3, outside: 4, outsideHumidity: 0.8, draught: 1, pool: MIDDLE, shore: OUTLINE.map(([x, z]) => Math.hypot(x - MIDDLE[0], z - MIDDLE[1])), transfer: 1,
  wind: [0.2, 0, -0.07], swing: 0.7, eddies: 0.3, gust: -1, gustLong: 2.2, gustBy: [1.8, 0, -0.6],
  walk: -1, walkFrom: [-9.5, -3.6], walkTo: [8, -4.2], walkSpeed: 1.5,
  relax: 1.6, rounds: 6, sharp: 1,
  sun: [0.176, 0.881, -0.44], sunLight: 6, hole: [3, 25, -24, 5.2, 6.2], exposure: 2.4,
  radius: 11, uneven: 0.85, noise: 1.9, carried: 1.6, step: 1,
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
  const s: Record<string, unknown> = { ...SETTINGS };
  for (const [k, d] of Object.entries(SETTINGS) as [string, unknown][]) { const v = q.get(k); if (v === null) continue; s[k] = Array.isArray(d) ? v.split(',').map(Number) : typeof d === 'boolean' ? v !== '0' : Number(v); }
  const cell = q.get('cell'); if (cell) { s['side'] = Number(cell); s['cells'] = BOX.map((m) => Math.round(m / Number(cell) / 4) * 4); }
  return s as unknown as Settings;
}

/** saturation of lib-steam.shade.ts, for the page (steam.test.ts holds the two together) */
export const saturation = (t: number): number => 216.7 * 6.112 * Math.exp(17.62 * t / (243.12 + t)) / (273.15 + t);

/** How fast still air takes heat and vapour from warm water below it (m/s), by Nu = 0.14 Ra^(1/3) and the same for vapour (Sh): the length falls out. The lift of the air at the
 *  water counts its heat and its vapour. The two speeds lie 10 % apart, and the grid carries both alike, so this is their mean */
export function freeConvection(s: Pick<Settings, 'cave' | 'humidity' | 'water'>): { heat: number; vapour: number; mean: number } {
  const FRICTION = 1.6e-5, HEAT = 2.25e-5, VAPOUR = 2.6e-5, lighter = Math.max((s.water - s.cave) / (273.15 + (s.water + s.cave) / 2) + 0.61 * (saturation(s.water) - s.humidity * saturation(s.cave)) / 1200, 0);
  const of = (d: number): number => 0.14 * d * Math.cbrt(9.81 * lighter / (FRICTION * d)), heat = of(HEAT), vapour = of(VAPOUR); return { heat, vapour, mean: (heat + vapour) / 2 };
}

/** The air of outside is colder and heavier than the cave's, so it sinks through the hole and as much warm air leaves beside it. What goes through a level hole of the width D is
 *  0.055 (g' D^5)^(1/2) (Epstein 1988), g' the weight that is too much. It falls as a plume (Morton, Taylor and Turner 1956, with the numbers of Fischer and others 1979) and then
 *  runs over the ground as the flow of a jet on a wall: its speed and its cold fall as 1 / distance. At 1 m from the place it falls on, for coldAir of sim.shade.ts */
export function coldDraught(s: Settings): { through: number; falls: number; cool: number; dry: number; speed: number } {
  const vapour = s.humidity * saturation(s.cave), over = s.outsideHumidity * saturation(s.outside), apart = s.cave - s.outside, heavy = 9.81 * Math.max(apart / (273.15 + s.cave) + 0.61 * (vapour - over) / 1200, 0), D = 2 * Math.sqrt(s.hole[3] * s.hole[4]), far = s.hole[1];
  const through = 0.055 * Math.sqrt(heavy * D ** 5), flux = heavy * through, falls = 4.7 * Math.cbrt(flux / far), left = heavy > 0 ? Math.min(9.1 * Math.cbrt(flux * flux) / far ** (5 / 3) / heavy, 1) : 0, wide = 0.1 * far; return { through, falls, cool: apart * left * wide, dry: (vapour - over) * left * wide, speed: falls * wide };
}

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
