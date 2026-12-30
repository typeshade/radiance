// Which units a view wants, and how much (the need score: about how many pixels wide the error is that
// the unit takes away; a missing plant scores above everything). Port of the need=view rules of
// main.js (stream), computed on the CPU from the scene and a camera.
//
// Difference from the live page (stated, not hidden): the live page reads, for LOD files and images,
// what the culling kernel found in the picture (`ns`, cull.shade.ts). Here the nearest plant of a model
// is bounded per map cell (store/ground.ts, nearestBound) over the cells whose box is in the view, so
// a plant hidden behind another, or a cell box in view with no plant in view, still counts: the CPU
// estimate asks for at least what the kernel asks for. The kernel's report replaces it in stage B.
import type { Material, Tables } from '../store/catalog.ts';
import { drawnTo, thinsFrom, type Scene } from '../store/types.ts';
import { nearestBound } from '../store/ground.ts';
import type { PlantFile } from '../store/plants.ts';
import type { SceneUnits } from './catalog.ts';
import { FIRST } from './catalog.ts';
import type { ModelInfo } from '../scene/models.ts';
import { basis, boxIn, mul, norm, perspective, planesOf, viewMatrix, type Plane } from '../scene/math.ts';
import type { Camera, Lead } from '../scene/camera.ts';
export type { Camera, Lead } from '../scene/camera.ts';

export const PIX = 2 * Math.tan(Math.PI / 6) / 1080;   // a pixel's width at 1 m in a 1080-line picture, 60 degree field
export const ANISO = 8;
/** how wide (in pixels at 1 m) the texels of an image are where they show widest: at `d` m of the plant, and for a material
 *  with a trunk also the trunk's texels at `axis` m of the plant's axis. mm: the texel's size for the material's full image */
export function texelAt(m: Pick<Material, 'texel_mm' | 'trunk'>, d: number, axis: number): number {
  const t = m.trunk; return Math.max(m.texel_mm / 1000 / Math.max(d, 1e-3), t ? t.texel_mm / 1000 / Math.max(axis - t.r, 0.05) : 0) / PIX;
}
export const OG = 32;                                   // the grid of cells a model's plants are known by
export const SUN: readonly [number, number, number] = norm([0.46, 0.66, 0.36]);


export interface NeedContext {
  readonly man: Tables;
  readonly scene: Scene;
  readonly units: SceneUnits;
  readonly info: readonly ModelInfo[];
  /** per model: the cells of an OG x OG grid it has plants in (from the plant files that are here) */
  readonly cells: readonly (readonly number[])[];
  /** groundCells(heights, scene, OG) */
  readonly ground: Float64Array;
  /** of each near-plant square: the heights under it (main.js, heightRange) */
  readonly tileBox: ReadonlyMap<string, TileBox>;
  readonly lodBias?: number;
}
export interface TileBox { readonly h0: number; readonly h1: number; readonly lo: readonly number[]; readonly hi: readonly number[]; readonly slo: readonly number[]; readonly shi: readonly number[] }

/** The LOD scale of a picture: its height in pixels and its field of view (main.js, render). */
export const lodScaleOf = (cam: Camera, bias = 1): number => bias * (Math.tan(cam.fov / 2) / Math.tan(Math.PI / 6)) * (1080 / cam.height);

/** The view the page fetches for: the picture's, widened by the lead's angle and seen from the lead's way behind. */
export function needPlanes(cam: Camera, lead: Lead): Plane[] {
  const b = basis(cam.yaw, cam.pitch), th = Math.tan(cam.fov / 2);
  if (lead.metres <= 0 && lead.angle <= 0) return planesOf(mul(perspective(cam.fov, cam.aspect, 0.15, 3000), viewMatrix(cam.pos, b)));
  const hy = Math.min(cam.fov / 2 + lead.angle, 1.45), hx = Math.min(Math.atan(th * cam.aspect) + lead.angle, 1.45), back = cam.pos.map((v, i) => v - b.f[i]! * lead.metres);
  return planesOf(mul(perspective(2 * hy, Math.tan(hx) / Math.tan(hy), 0.15, 3000), viewMatrix(back, b)));
}

/** The box of each near-plant square: its plants' reach up and out, and the same drawn out along the sunlight (main.js). */
export function tileBoxes(man: Tables, scene: Scene, info: readonly ModelInfo[], heights: Uint16Array, near: readonly PlantFile[]): Map<string, TileBox> {
  const HN = scene.height.n, out = new Map<string, TileBox>();
  const ix = (v: number) => Math.min(HN - 1, Math.max(0, Math.round((v / scene.size + 0.5) * (HN - 1))));
  const NEARP = man.models.reduce((o, m, mi) => {
    const P = scene.modelParams[mi]!; if (!scene.perModel[mi] || P.far > scene.plants.near) return o;
    const I = info[mi]!, S = P.smax * (P.keep ? Math.min(P.keep.most, Math.max(scene.plants.near / thinsFrom(P), 1)) : 1), R = I.cyl[0] * S + I.reach;   // (S: with what it grows by in the reach of the squares)
    return { top: Math.max(o.top, (m.lo[1] + m.size[1]) * S + I.reach), r: Math.max(o.r, R) };
  }, { top: 0, r: 0 });
  for (const pf of near) {
    const lo2 = pf.lo!, hi2 = pf.hi!; let a = 65535, b = 0;
    for (let j = ix(lo2[1]); j <= ix(hi2[1]); j++) for (let i = ix(lo2[0]); i <= ix(hi2[0]); i++) { const h = heights[i + HN * j]!; a = Math.min(a, h); b = Math.max(b, h); }
    const [h0, h1] = [a, b].map((h) => h / 65535 * (scene.height.max - scene.height.min) + scene.height.min) as [number, number];
    const lo = [lo2[0] - NEARP.r, h0 - 1, lo2[1] - NEARP.r], hi = [hi2[0] + NEARP.r, h1 + NEARP.top, hi2[1] + NEARP.r];
    const t = (hi[1]! - scene.height.min) / SUN[1], sh = SUN.map((v) => -v * t);
    out.set('near:' + pf.file.p, { h0, h1, lo, hi, slo: lo.map((v, i) => Math.min(v, v + sh[i]!)), shi: hi.map((v, i) => Math.max(v, v + sh[i]!)) });
  }
  return out;
}

// A step of images is wanted by what the view needs of it, measured from the first image, and not from
// the step that is loaded now: a loaded step keeps its score while the view wants it, so the budget
// does not take it for unwanted, and an evicted step is not wanted more than before (no thrash). The
// manager does not fetch a step no finer than the loaded one (spent).
// heard: the culling kernel has said how near the plants are. This bound takes the nearest corner of a cell, which may be the
// camera's own cell. So a material with a look, whose first image is small and always here, waits for the kernel's word.
export function needs(ctx: NeedContext, cam: Camera, lead: Lead = { metres: 0, angle: 0 }, heard = true): Map<string, number> {
  const { man, scene, units, info } = ctx, out = new Map<string, number>(), scale = lodScaleOf(cam, ctx.lodBias ?? 1);
  const planes = needPlanes(cam, lead), NM = man.models.length;
  // near plants: their box in the view within the draw distance, or their shadow's box within the shadow distance
  const farNear = man.models.reduce((o, _m, mi) => { const P = scene.modelParams[mi]!; return scene.perModel[mi] && P.far <= scene.plants.near ? { far: Math.max(o.far, Math.min(drawnTo(P), scene.plants.near)), shadow: Math.max(o.shadow, P.shadow) } : o; }, { far: 0, shadow: 0 });
  for (const [id, pf] of units.tiles) {
    const T = ctx.tileBox.get(id)!, p = cam.pos;
    const d = Math.hypot(Math.max(pf.lo![0] - p[0], p[0] - pf.hi![0], 0), Math.max(p[1] - T.h1 - 3, T.h0 - p[1], 0), Math.max(pf.lo![1] - p[2], p[2] - pf.hi![1], 0));
    const seen = d < farNear.far / scale + lead.metres && boxIn(planes, T.lo, T.hi), shade = !seen && d < farNear.shadow / scale + lead.metres && boxIn(planes, T.slo, T.shi);
    if (seen || shade) out.set(id, 1e6 - d);
  }
  // the nearest plant of each model among the cells in the view (times the LOD scale, less the lead)
  const cs = scene.size / OG, near = new Float64Array(NM).fill(Infinity);
  for (let mi = 0; mi < NM; mi++) {
    const m = man.models[mi]!, P = scene.modelParams[mi]!, I = info[mi]!, top = (m.lo[1] + m.size[1]) * P.smax + I.reach, r = I.cyl[0] * P.smax + I.reach;
    const seen = ctx.cells[mi]!.filter((c) => { const i = c % OG, j = (c - i) / OG, g = 4 * c; return boxIn(planes, [(i - OG / 2) * cs - r, ctx.ground[g]! - 1, (j - OG / 2) * cs - r], [(i + 1 - OG / 2) * cs + r, ctx.ground[g + 1]! + top, (j + 1 - OG / 2) * cs + r]); });
    near[mi] = Math.max(nearestBound(I.cyl, P, seen, ctx.ground, OG, scene.size, cam.pos) - lead.metres, 0) * scale;
  }
  // LOD files: wanted when a plant that is drawn wants that LOD or a finer one; the far pictures' LOD always
  const capK = (mi: number) => {
    const I = info[mi]!; if (!I.imp) return 99;
    if ((scene.modelParams[mi]!.cover ?? 0) >= 0.75) return 0;
    const m = man.models[mi]!; let k = 0; for (const t of I.lodDist) if (0.85 * I.imp.dist > t) k++;
    const rule = Math.min(k, m.nlod - 1), first = new Set(m.need[m.nlod - 1]); let base = m.nlod - 1; while (base > 0 && m.need[base - 1]!.every((f) => first.has(f))) base--;
    return Math.min(rule, base);
  };
  for (const [id, L] of units.lod) {
    let best = 0;
    for (const [mi, k] of L.uses) {
      if (k >= capK(mi)) best = Math.max(best, 1);
      const P = scene.modelParams[mi]!, d = near[mi]!, dist = info[mi]!.lodDist;
      if (d / scale > drawnTo(P)) continue;   // beyond the model's draw distance: not drawn
      let want = 0; for (const t of dist) if (d > t) want++;
      if (want <= k) best = Math.max(best, Math.max((k < dist.length ? dist[k]! : 1e3) / Math.max(d, 0.3), 1));
    }
    if (best > 0) out.set(id, best);
  }
  // images: the step a view needs, by the pixels a texel of the shown step is wide on the nearest plant
  for (const [id, I] of units.images) {
    const m = man.materials[I.pair.mat]!, ms = [...I.pair.models];
    if (m.look && !heard) continue;
    const px = (div: number) => {
      let n = 0;
      for (const mi of ms) {
        const P = scene.modelParams[mi]!, d = near[mi]!; if (!Number.isFinite(d) || d / scale > drawnTo(P)) continue;
        // the way to the axis: the kernel measures it (kernelNeeds, a frame later); here the far side of the plant's cylinder
        n = Math.max(n, div * texelAt(m, d / P.smax, d / P.smax + info[mi]!.cyl[0]));
        if (I.pair.cards && div > 1) n = Math.max(n, 1);
      }
      for (const mi of ms) if (div > 1 && (scene.modelParams[mi]!.cover ?? 0) >= 0.75 && info[mi]!.imp) n = Math.max(n, 1);
      return (m.aniso ?? ANISO) * n;
    };
    const now = FIRST, divs = [...m.steps.map((s) => s.div), 1];
    if (now <= I.div || px(now) <= 1) continue;
    const target = divs.find((v) => v < now && px(v) <= 1) ?? 1;
    if (I.div === target) out.set(id, px(now));
  }
  // the ground: a texel of what is shown on the nearest ground the camera may see
  const groundPixels = (metres: number) => {
    const below = Math.max(cam.eye - lead.metres, 0.2), down = cam.fov / 2 + lead.angle - cam.pitch;
    return metres / (Math.max(below / Math.sin(Math.min(Math.max(down, 0.05), Math.PI / 2)), below) * scale * PIX);
  };
  const gm = man.ground.map((g) => man.materials[g.mat]!), gtexel = Math.min(...gm.map((m) => m.texel_mm / 1000)), gdivs = [...units.ground.values()].map((g) => g.div).sort((a, b) => b - a);
  const gnow = FIRST;
  if (groundPixels(gnow * gtexel) > 1) {
    const target = gdivs.find((v) => v < gnow && groundPixels(v * gtexel) <= 1) ?? 1;
    if (target < gnow) out.set('ground:' + target, groundPixels(gnow * gtexel));
  }
  // detail records: a texel of the full image more than half a pixel wide on the nearest plant or ground
  for (const [id, D] of units.detail) {
    let px = 0;
    for (const i of D.users) {
      const m = man.materials[i]!;
      if (man.ground.some((g) => g.mat === i)) px = Math.max(px, groundPixels(2 * m.texel_mm / 1000));
      else for (const t of units.pairs) if (t.mat === i || man.materials[t.mat]!.d === m.d) for (const mi of t.models) { const d = near[mi]!; if (Number.isFinite(d)) px = Math.max(px, 2 * m.texel_mm / 1000 / (Math.max(d / scene.modelParams[mi]!.smax, 1e-3) * PIX)); }
    }
    if (px > 1) out.set(id, px / 2);
  }
  return out;
}

/** The cells each model has plants in, from decoded plant words (main.js, putPlants). */
export function addCells(cells: Set<number>[], words: Uint32Array): void {
  for (let i = 0; i < words.length; i += 2) {
    const a = words[i]!, mi = words[i + 1]! & 1023, c = ((a & 16383) >> 9) + OG * (((a >>> 14) & 16383) >> 9);
    cells[mi]?.add(c);
  }
}

/** What the culling kernel said of the view (units/meshes.ts KernelNeeds), per model. */
export interface KernelWord { readonly frame: number; readonly lod: readonly [ArrayLike<number>, ArrayLike<number>]; readonly dn: readonly [ArrayLike<number>, ArrayLike<number>]; readonly x: ArrayLike<number>; readonly cas: ArrayLike<number>; readonly axis?: ArrayLike<number> }

/** The need of the mesh units (LOD files), the image units and the detail records of the meshes, from the culling
 *  kernel's word on the view (port of main.js need=view: lodScore, the pairs' px, the detail records'), in place of
 *  the CPU bound of `needs`. The kernel measures over the plants that are in the view widened by the lead (frustum and
 *  draw distance; the shadow cascades over what casts into the camera's picture). Far pictures are not ported (B2):
 *  no LOD and no image is wanted for them. `cascadeTexel`: metres a texel of each cascade is wide. */
export function kernelNeeds(ctx: NeedContext, ns: KernelWord, out: Map<string, number>, cascadeTexel: readonly [number, number]): void {
  const { man, scene, units, info } = ctx;
  for (const [id, L] of units.lod) {
    let best = 0;
    for (const [mi, k] of L.uses) for (let s = 0; s < 2; s++) if ((ns.lod[s]![mi] ?? 99) <= k) {
      const dist = info[mi]!.lodDist;
      best = Math.max(best, (s ? 0.3 : 1) * Math.max((k < dist.length ? dist[k]! : 1e3) / Math.max(ns.dn[s]![mi] ?? Infinity, 0.3), 1));
    }
    if (best > 0) out.set(id, best); else out.delete(id);
  }
  const pixelsOn = (mi: number, metres: number) => metres / (Math.max(ns.x[mi] ?? Infinity, 1e-3) * PIX);
  for (const [id, I] of units.images) {
    const m = man.materials[I.pair.mat]!, ms = [...I.pair.models];
    const px = (div: number) => {
      let n = 0;
      for (const mi of ms) {
        n = Math.max(n, div * texelAt(m, ns.x[mi] ?? Infinity, ns.axis?.[mi] ?? ns.x[mi] ?? Infinity));
        // a cut-out's hole in a shadow map; an opaque material with a look casts its shadow with no image
        const cs = m.look && !m.alpha ? 0 : ns.cas[mi] ?? 0; if (cs) n = Math.max(n, div * m.texel_mm / 1000 * scene.modelParams[mi]!.smax / cascadeTexel[cs - 1]!);
        if (I.pair.cards && div > 1 && Number.isFinite(ns.x[mi] ?? Infinity)) n = Math.max(n, 1);
      }
      return (m.aniso ?? ANISO) * n;
    };
    const now = FIRST, divs = [...m.steps.map((s) => s.div), 1];
    out.delete(id);
    if (now <= I.div || px(now) <= 1) continue;
    const target = divs.find((v) => v < now && px(v) <= 1) ?? 1;
    if (I.div === target) out.set(id, px(now));
  }
  for (const [id, D] of units.detail) {
    if (D.users.some((i) => man.ground.some((g) => g.mat === i))) continue;   // the ground's: from the CPU rule
    let px = 0;
    for (const i of D.users) for (const t of units.pairs) if (t.mat === i || man.materials[t.mat]!.d === man.materials[i]!.d) for (const mi of t.models) px = Math.max(px, pixelsOn(mi, 2 * man.materials[i]!.texel_mm / 1000));
    if (px > 1) out.set(id, px / 2); else out.delete(id);
  }
}
