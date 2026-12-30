// What the culling kernel and the need rules know of each model (port of main.js: impOf, lodTris,
// cardCap, reachOf, sphereOf, cylOf, fillModels' LOD distances). Pure: no GPU.
import type { Tables } from '../store/catalog.ts';
import { thinsFrom, type Scene } from '../store/types.ts';

export interface FarPicture { readonly c: [number, number, number]; readonly hx: number; readonly hy: [number, number]; readonly tw: number; readonly th: number; readonly dist: number; readonly rr: number }
export interface ModelInfo {
  readonly lodTris: readonly number[];
  readonly cardCap: number;
  readonly reach: number;
  readonly sphere: readonly [number, number, number, number];
  /** [radius, bottom, top, far-picture distance] of the cylinder the LOD distance is measured to */
  readonly cyl: readonly [number, number, number, number];
  readonly imp: FarPicture | null;
  /** the distance at which each LOD after the first starts (1e9: none) */
  readonly lodDist: readonly number[];
  /** the numbers of its `keep` (shaders/algorithm/thinning.shade.ts Thinning); a start of 0: it has none */
  readonly keep: readonly [start: number, most: number, end: number];
}

export const IMP = { na: 8, el: [5, 45].map((a) => a * Math.PI / 180) as [number, number], mag: 1.25, ss: 4, mips: 5 };

export function modelInfo(man: Tables, scene: Scene, o: { lodQ?: number; wind?: number; imp?: boolean } = {}): ModelInfo[] {
  const lodQ = o.lodQ ?? 90000, wind = o.wind ?? 1;
  return man.models.map((m, mi) => {
    const P = scene.modelParams[mi]!, per = scene.perModel[mi] ?? 0;
    let imp: FarPicture | null = null;
    if ((o.imp ?? true) && (P.cover ?? 0) > 0 && per) {
      const foot = Math.hypot(m.size[0], m.size[2]) / 2, c: [number, number, number] = [m.lo[0] + m.size[0] / 2, m.lo[1] + m.size[1] / 2, m.lo[2] + m.size[2] / 2], hx = 1.04 * foot;
      const hy = IMP.el.map((e) => 1.04 * (m.size[1] / 2 * Math.cos(e) + foot * Math.sin(e))) as [number, number];
      const th = (P.cover ?? 0) >= 0.75 ? 256 : 128, tw = hx / hy[0] < 0.6 ? th / 2 : th;
      const texel = Math.max(2 * hx / tw, 2 * hy[0] / th) * (P.smin + P.smax) / 2, dist = texel / (2 * Math.tan(Math.PI / 6) / 1080 * IMP.mag);
      imp = { c, hx, hy, tw, th, dist, rr: Math.hypot(hx, m.size[1] / 2) };
    }
    const lodTris = Array.from({ length: m.nlod }, (_, k) => m.parts.reduce((s, p) => s + (p.lods[k] ? p.lods[k]!.ni / 3 : 0) + (p.cards ? 2 * (p.cards.counts[k] ?? 0) : 0), 0));
    const cardCap = m.parts.some((p) => p.cards) ? 0.35 * m.radius : 0;
    const reach = 1.42 * cardCap + (1.21 * P.sway + 1.46 * P.flutter) * Math.max(Math.abs(wind), 1) / P.smin;
    const s = m.sphere, sphere: [number, number, number, number] = [s[0], s[1], s[2], s[3] + reach];
    const cyl: [number, number, number, number] = [Math.max(Math.abs(m.lo[0]), Math.abs(m.lo[0] + m.size[0]), Math.abs(m.lo[2]), Math.abs(m.lo[2] + m.size[2])), m.lo[1], m.lo[1] + m.size[1], imp ? imp.dist : 0];
    const r = m.sphere[3] * (P.smin + P.smax) / 2, d: number[] = [];
    for (let k = 1; k <= 5; k++) d.push(k < m.nlod ? Math.max(r * Math.sqrt(lodQ / Math.max(lodTris[k]!, 1)), d[k - 2] ?? 0) : 1e9);
    return { lodTris, cardCap, reach, sphere, cyl, imp, lodDist: d, keep: P.keep ? [thinsFrom(P), P.keep.most, P.keep.end] : [0, 1, 0] };
  });
}
