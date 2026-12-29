// The ripples of still water: a few plane waves, each with the speed of a wave of its length (design record 0115, section 2).

/** one wave: radians a metre along x and z, the height of its crest (m), radians a second, its phase at the time 0 */
export interface Wave { readonly kx: number; readonly kz: number; readonly crest: number; readonly speed: number; readonly phase: number }

const GRAVITY = 9.81;
/** the tension of the surface over the density of water (m^3/s^2): it drives the short ripples */
const TENSION = 7.28e-5;
/** each wave is so much shorter than the one before. No simple ratio, so the sum does not repeat soon */
const SHORTER = 0.67;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** radians a second of a wave in deep water with `k` radians a metre */
export const speedOf = (k: number): number => Math.sqrt(GRAVITY * k + TENSION * k * k * k);

/** `n` waves, the first `length` metres long. height: the standard deviation of their sum (m). seed: another number lays them another way */
export function wavesOf(height: number, length: number, n: number, seed: number): Wave[] {
  const lengths = Array.from({ length: n }, (_, i) => length * SHORTER ** i);
  // (a wave of half the length has a third of the height: the short ones are flatter, and a calm surface has few of them)
  const share = lengths.map((l) => (l / length) ** 1.5), all = Math.sqrt(share.reduce((s, a) => s + a * a / 2, 0));
  return lengths.map((l, i) => {
    const k = 2 * Math.PI / l, turn = seed * 1.7 + i * GOLDEN;
    return { kx: k * Math.cos(turn), kz: k * Math.sin(turn), crest: height * share[i]! / all, speed: speedOf(k), phase: (seed * 2.3 + i * 1.9) % (2 * Math.PI) };
  });
}
/** the phase of a wave at a time, 0 to 2 pi: counted here, where a number has the digits for a clock of days */
export const phaseAt = (w: Wave, time: number): number => (w.phase + w.speed * time) % (2 * Math.PI);
