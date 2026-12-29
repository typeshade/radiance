// The laws that drive the steam over warm water, on the CPU (the engine's units/steam.ts and the trial of tools/steam): how much vapour air can hold, how fast it takes heat and
// vapour from the water, the cold air that sinks through a hole in the roof, and the wind.
export type V3 = readonly [number, number, number];
/** The air round the water (C, and its share of the vapour that it could hold), the water (C), the air outside, and the hole between the two: its middle over the water and its
 *  radii along x and z (m) */
export interface Cave { readonly cave: number; readonly humidity: number; readonly water: number; readonly outside: number; readonly outsideHumidity: number; readonly hole: readonly [number, number, number, number, number] }
/** the places where steam blows out of the rock: x, z, the radius (m) and the speed (m/s) of each, one after the other, and how uneven it blows (0 to 1) */
export interface Vents { readonly vents: readonly number[]; readonly puffs: number }
/** the wind (m/s), its slow swings (a share), and a gust: when it begins (s; less than 0: never), how long, and what it adds (m/s) */
export interface Wind { readonly wind: V3; readonly swing: number; readonly gust: number; readonly gustLong: number; readonly gustBy: V3 }

/** saturation of lib-steam.shade.ts on the CPU (steam.test.ts holds the two together) */
export const saturation = (t: number): number => 216.7 * 6.112 * Math.exp(17.62 * t / (243.12 + t)) / (273.15 + t);

/** How fast still air takes heat and vapour from warm water below it (m/s), by Nu = 0.14 Ra^(1/3) and the same for vapour (Sh): the length falls out. The lift of the air at the
 *  water counts its heat and its vapour. The two speeds lie 10 % apart, and the grid carries both alike, so this is their mean */
export function freeConvection(s: Pick<Cave, 'cave' | 'humidity' | 'water'>): { heat: number; vapour: number; mean: number } {
  const FRICTION = 1.6e-5, HEAT = 2.25e-5, VAPOUR = 2.6e-5, lighter = Math.max((s.water - s.cave) / (273.15 + (s.water + s.cave) / 2) + 0.61 * (saturation(s.water) - s.humidity * saturation(s.cave)) / 1200, 0);
  const of = (d: number): number => 0.14 * d * Math.cbrt(9.81 * lighter / (FRICTION * d)), heat = of(HEAT), vapour = of(VAPOUR); return { heat, vapour, mean: (heat + vapour) / 2 };
}

/** The air of outside is colder and heavier than the cave's, so it sinks through the hole and as much warm air leaves beside it. What goes through a level hole of the width D is
 *  0.055 (g' D^5)^(1/2) (Epstein 1988), g' the weight that is too much. It falls as a plume (Morton, Taylor and Turner 1956, with the numbers of Fischer and others 1979) and then
 *  runs over the ground as the flow of a jet on a wall: its speed and its cold fall as 1 / distance. At 1 m from the place it falls on, for coldAir of steamair.shade.ts */
export function coldDraught(s: Cave): { through: number; falls: number; cool: number; dry: number; speed: number } {
  const vapour = s.humidity * saturation(s.cave), over = s.outsideHumidity * saturation(s.outside), apart = s.cave - s.outside, heavy = 9.81 * Math.max(apart / (273.15 + s.cave) + 0.61 * (vapour - over) / 1200, 0), D = 2 * Math.sqrt(s.hole[3] * s.hole[4]), far = s.hole[1];
  const through = 0.055 * Math.sqrt(heavy * D ** 5), flux = heavy * through, falls = 4.7 * Math.cbrt(flux / far), left = heavy > 0 ? Math.min(9.1 * Math.cbrt(flux * flux) / far ** (5 / 3) / heavy, 1) : 0, wide = 0.1 * far; return { through, falls, cool: apart * left * wide, dry: (vapour - over) * left * wide, speed: falls * wide };
}

const bump = (x: number): number => (x <= 0 || x >= 1 ? 0 : Math.sin(Math.PI * Math.sqrt(x)) ** 2);
/** the wind outside the box at the time t, into `out`: slow swings of three lengths, and the gust */
export function windInto(out: number[], s: Wind, t: number): void {
  const a = 1 + s.swing * (0.6 * Math.sin(t * 0.43 + 0.4) + 0.4 * Math.sin(t * 1.07 + 2)), turn = s.swing * (0.7 * Math.sin(t * 0.31 + 1.1) + 0.3 * Math.sin(t * 0.83)), g = s.gust >= 0 ? bump((t - s.gust) / s.gustLong) : 0, w = s.wind, by = s.gustBy;
  out[0] = (w[0] * Math.cos(turn) - w[2] * Math.sin(turn)) * a + g * by[0]; out[1] = w[1] * a + g * by[1]; out[2] = (w[0] * Math.sin(turn) + w[2] * Math.cos(turn)) * a + g * by[2];
}
export function windAt(s: Wind, t: number): V3 { const o = [0, 0, 0]; windInto(o, s, t); return o as unknown as V3; }
const some = (i: number, seed: number): number => { const v = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453; return v - Math.floor(v); };
/** a number from 0 to 1 that goes smoothly from one value to the next, one a unit of x */
const wander = (x: number, seed: number): number => { const i = Math.floor(x), f = x - i, k = f * f * (3 - 2 * f); return some(i, seed) * (1 - k) + some(i + 1, seed) * k; };
/** The vent i at the time t, as the shader has it, into `out`: x, z, the radius and the speed. Water boils under the rock, so the steam comes in puffs: slow ones of about 2 s, and short ones of about 0.4 s */
export function ventInto(out: number[], s: Vents, i: number, t: number): void {
  const k = 0.6 * wander(t / 1.9, i + 1) + 0.4 * wander(t / 0.4, i + 11), l = s.vents; out[0] = l[i * 4] ?? 0; out[1] = l[i * 4 + 1] ?? 0; out[2] = l[i * 4 + 2] ?? 0; out[3] = (l[i * 4 + 3] ?? 0) * Math.max(1 + s.puffs * (2.4 * k - 1.2), 0);
}
export const ventsAt = (s: Vents, t: number): [number, number, number, number][] => [0, 1, 2].map((i) => { const o: [number, number, number, number] = [0, 0, 0, 0]; ventInto(o, s, i, t); return o; });
