// Random scenes for the plan of the indirect light: for src/units/gi-plan.test.ts, and for the proof on a device (proof_entry.ts).
import { page, type Cl, type Spec } from './world.ts';

/** a scene of random models: pages of finer and finer clusters, plain plants, assemblies of library parts, and a model with no clusters */
export function randomSpec(R: () => number): Spec {
  const pick = (n: number): number => Math.floor(R() * n), pages: Spec['pages'][number][] = [], base: number[] = [], models: { mi: number; asset: number; parts: number[]; drawBase: number; asm: { part: number; first: number; count: number } | null }[] = [], balls: number[][] = [], inst: number[] = [];
  let draws = 0; const N = 2 + pick(4), mesh = R() < 0.15;
  for (let j = 0; j < N; j++) {
    const asm = R() < 0.5, own = 1 + pick(2), lib = asm ? 1 + pick(3) : 0, r0 = 1 + R() * 4, mine: Cl[][] = [], b = pages.length; let reach = 0;
    base.push(b);
    // part p: a coarse page. Then each cluster of a level names a page of the next, and that page holds what takes its place
    for (let p = 0; p < own + lib; p++) {
      const levels = 1 + pick(3), r = p < own ? r0 : 0.3 + R() * 1.2, many = R() < 0.15 ? 60 + pick(60) : 0; let err = 9, open: { at: readonly number[]; half: number }[] = [{ at: [0, p < own ? r : 0, 0], half: r }], at = mine.length; mine.push([]);
      for (let l = 0; l < levels; l++) {
        const e = l === levels - 1 ? 0.01 + R() * 0.03 : [2, 0.4, 0.07][l]! * (0.7 + 0.6 * R()), last = l === levels - 1, next = mine.length; if (!last) mine.push([]);
        const now = open.flatMap((o) => Array.from({ length: l === 0 && many ? many : 1 + pick(3) }, () => ({ at: [0, 1, 2].map((k) => o.at[k]! + (R() - 0.5) * o.half) as [number, number, number], half: o.half * (many ? 0.15 : 0.4 + 0.5 * R()) }))).slice(0, 120);
        for (const c of now) { mine[at]!.push({ part: p, err: e, up: err, at: c.at, half: c.half, flags: (R() < 0.2 ? 1 : 0) | (R() < 0.2 ? 2 : 0), ...(last ? {} : { child: next }) }); if (p < own) reach = Math.max(reach, Math.hypot(c.at[0], c.at[1] - r0, c.at[2]) + c.half * Math.sqrt(3)); }
        open = now; err = e; at = next;
      }
    }
    for (const l of mine) pages.push(page(l));
    const first = inst.length / 16, count = asm ? (R() < 0.3 ? 70 + pick(90) : 2 + pick(12)) : 0;
    for (let i = 0; i < count; i++) { const q = [R() - 0.5, R() - 0.5, R() - 0.5, R() - 0.5], l = Math.hypot(...q); inst.push((R() - 0.5) * 8, R() * 12, (R() - 0.5) * 8, 0.3 + R(), ...q.map((x) => x / l), 0, 0, 0, 1, R() < 0.8 ? -1 : 0.5, own + pick(lib), 0, 0); }
    const mi = j < N / 2 ? j : j + 1;
    balls[mi] = [0, r0, 0, reach]; models.push({ mi, asset: j, parts: Array.from({ length: own }, (_, p) => p), drawBase: draws, asm: asm ? { part: 0, first, count } : null }); draws += own + lib;
  }
  for (let i = 0; i <= N; i++) balls[i] ??= [0, 1, 0, 2];
  return { pages, base, models, inst: Float32Array.from(inst), balls, draws: Array.from({ length: draws }, (_, i) => ({ mat: R() < 0.5 ? i : -1 })), mesh, size: 256 };
}
export type Plants = (readonly [number, number, number])[];
/** some plants round a place */
export const some = (R: () => number, models: number, most: number, wide = 160): Plants => { const X = (R() - 0.5) * wide, Z = (R() - 0.5) * wide; return Array.from({ length: 1 + Math.floor(R() * most) }, () => [Math.floor(R() * models), X + (R() - 0.5) * 40, Z + (R() - 0.5) * 40] as const); };
