// The frame's passes as data and the graph that runs them: what each pass reads and writes, in which order
// they run (from those declarations), and the transient targets they use, leased from a pool that keeps
// them across frames while their size holds. And the device tiers that size the targets. Pure: the
// passes' record functions and the targets' make/drop come in from the app.

import type { FrameCeiling } from './ceiling.ts';

export interface PassDecl<C = unknown, T = unknown> {
  readonly name: string;
  readonly kind: 'compute' | 'render' | 'copy';
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  /** a pass that may be left out (a switch, or a pass the browser refused) without breaking the others */
  readonly optional?: boolean;
  /** record the pass; `target(name)` gives a transient target it reads or writes */
  readonly record?: (ctx: C, target: (name: string) => T) => void;
}

/** The order of the passes: a pass runs after every other pass that writes what it reads, wherever it was
 *  declared. Two passes that both read and write one thing (each draws over the picture) keep the order they are declared in, for that thing.
 *  A read of `name@prev` is a read of the last frame's (the depth pyramid): no dependency. Among
 *  passes free to run, the one declared first runs first. A cycle is refused. */
export function order(passes: readonly PassDecl<never>[], off: ReadonlySet<string> = new Set()): string[] {
  const on = passes.filter((p) => !off.has(p.name));
  for (const p of passes) if (off.has(p.name) && !p.optional) throw new Error(`pass ${p.name} cannot be left out`);
  const writers = new Map<string, number[]>();
  on.forEach((p, i) => p.writes.forEach((r) => writers.set(r, [...(writers.get(r) ?? []), i])));
  const deps = on.map((p, i) => new Set(p.reads.filter((r) => !r.endsWith('@prev')).flatMap((r) => (writers.get(r) ?? []).filter((j) => j !== i && !(j > i && p.writes.includes(r) && on[j]!.reads.includes(r))))));
  const done: string[] = [], placed = new Set<number>();
  while (placed.size < on.length) {
    const i = on.findIndex((_, k) => !placed.has(k) && [...deps[k]!].every((d) => placed.has(d)));
    if (i < 0) throw new Error('the passes have a cycle');
    placed.add(i); done.push(on[i]!.name);
  }
  return done;
}

/** A transient target: made from its description, leased for a frame, kept idle for the next frame. */
export interface TargetDesc { readonly size: readonly [number, number]; readonly format: string; readonly samples: number }
const keyOf = (d: TargetDesc) => `${d.size[0]}x${d.size[1]}:${d.format}:${d.samples}`;

/** Leases of targets by description: at most one idle set kept; a description no frame used is dropped. */
export class TargetPool<T> {
  readonly #idle = new Map<string, T[]>();
  #made = 0;
  #dropped = 0;
  /** the last frame's targets that a pass reads as `name@prev` */
  readonly prev = new Map<string, { d: TargetDesc; t: T }>();
  constructor(private readonly make: (d: TargetDesc) => T, private readonly drop: (t: T) => void) {}
  take(d: TargetDesc): T { const l = this.#idle.get(keyOf(d)); const t = l?.pop(); if (t !== undefined) return t; this.#made++; return this.make(d); }
  give(d: TargetDesc, t: T): void { const k = keyOf(d); const l = this.#idle.get(k) ?? []; l.push(t); this.#idle.set(k, l); }
  /** drop the idle targets of every description not in `keep` (the size changed) */
  trim(keep: ReadonlySet<string>): void { for (const [k, l] of this.#idle) if (!keep.has(k)) { for (const t of l) { this.drop(t); this.#dropped++; } this.#idle.delete(k); }
    for (const [r, p] of this.prev) if (!keep.has(keyOf(p.d))) { this.drop(p.t); this.#dropped++; this.prev.delete(r); }
  }
  get made(): number { return this.#made; }
  get dropped(): number { return this.#dropped; }
  get idle(): number { let n = 0; for (const l of this.#idle.values()) n += l.length; return n; }
}

/** Run a frame: order the passes, lease each transient target from the first pass that uses it to the
 *  last, record the passes in order. A transient that a pass reads as `name@prev` is held for the next frame. In the first
 *  frame, or after its description has changed, `name@prev` is the target of this frame. Returns the order (for the HUD and tests). */
export function runFrame<C, T>(passes: readonly PassDecl<C, T>[], ctx: C, transients: Readonly<Record<string, TargetDesc>>, pool: TargetPool<T>, off: ReadonlySet<string> = new Set()): string[] {
  const names = order(passes as readonly PassDecl<never>[], off), byName = new Map(passes.map((p) => [p.name, p]));
  const last = new Map<string, number>(), keep = new Set(names.flatMap((n) => byName.get(n)!.reads.filter((r) => r.endsWith('@prev') && r.slice(0, -5) in transients).map((r) => r.slice(0, -5))));
  names.forEach((n, i) => { const p = byName.get(n)!; for (const r of [...p.reads, ...p.writes]) if (r in transients) last.set(r, i); });
  const held = new Map<string, T>();
  names.forEach((n, i) => {
    const p = byName.get(n)!;
    const target = (r: string): T => {
      if (r.endsWith('@prev') && p.reads.includes(r)) { const b = r.slice(0, -5), was = pool.prev.get(b); return was && keyOf(was.d) === keyOf(transients[b]!) ? was.t : target(b); }
      if (!(r in transients)) throw new Error(`pass ${n}: ${r} is not a transient target`);
      if (!p.reads.includes(r) && !p.writes.includes(r)) throw new Error(`pass ${n} did not declare ${r}`);
      let t = held.get(r); if (t === undefined) { t = pool.take(transients[r]!); held.set(r, t); }
      return t;
    };
    p.record?.(ctx, target);
    for (const [r, t] of held) if (last.get(r) === i && !keep.has(r)) { pool.give(transients[r]!, t); held.delete(r); }
  });
  for (const r of keep) { const t = held.get(r), was = pool.prev.get(r); if (t === undefined) continue; if (was) pool.give(was.d, was.t); pool.prev.set(r, { d: transients[r]!, t }); }
  pool.trim(new Set(Object.values(transients).map(keyOf)));
  return names;
}

/** Device tiers: the target size, MSAA, the shadow map size and the voxels' bound for a class of device. `vtau`: the camera's
 *  voxels take this many times the cluster cut's error bound (1.5: a voxel of 1.5 pixels, about half the voxels; the owner's choice for every tier). `maxPixels`: the most pixels the engine draws; the
 *  browser enlarges the canvas to the page (2560 x 1440 on a 4K display: every buffer of the picture is 2.25 times smaller). */
export interface Tier { readonly name: 'desktop' | 'laptop' | 'phone'; readonly maxSide: number; readonly maxPixels: number; readonly samples: number; /** the texels of a side of the shadow map */ readonly shadow: number; /** 1: the near shadow through the soft filter (shaders/lib-sun.shade.ts), 0: through a narrow one with fewer reads */ readonly soft: number; readonly budget: number; readonly vtau: number; /** the most a frame draws (ceiling.ts), or null: no ceiling */ readonly frame: FrameCeiling | null }
export const TIERS: readonly Tier[] = [
  { name: 'desktop', maxSide: 3840, maxPixels: 2560 * 1440, samples: 4, shadow: 2048, soft: 1, budget: 1024e6, vtau: 1.5, frame: null },
  { name: 'laptop', maxSide: 2560, maxPixels: Infinity, samples: 4, shadow: 2048, soft: 1, budget: 640e6, vtau: 1.5, frame: null },
  { name: 'phone', maxSide: 1600, maxPixels: Infinity, samples: 1, shadow: 2048, soft: 0, budget: 512e6, vtau: 1.5, frame: { geometry: 25, ms: 250 } },
];
/** what a phone opens with after its browser took the GPU device away: half of everything */
export const LOW: Tier = { name: 'phone', maxSide: 1600, maxPixels: 0.6e6, samples: 1, shadow: 1024, soft: 0, budget: 320e6, vtau: 1.5, frame: { geometry: 12, ms: 250 } };
/** the voxels' bound in use: the one asked for, or the tier's */
export const voxelBound = (tier: Tier, asked?: number): number => (asked !== undefined && asked > 0 ? asked : tier.vtau);

export interface TierSignals {
  readonly userAgent?: string;
  /** navigator.userAgentData.mobile */
  readonly mobile?: boolean;
  /** the ADAPTER's maxBufferSize (the device's is what was requested) */
  readonly adapterMaxBuffer?: number;
  readonly fallback?: boolean;
  /** navigator.deviceMemory (GB, capped at 8 by the browser) */
  readonly deviceMemoryGB?: number;
  /** the URL switch `tier` ('' none) */
  readonly override?: string;
}
/** The tier of a device: the URL override; a phone by its form factor (mobile flag, user agent) or a
 *  software adapter; a laptop by a small memory hint or an adapter that cannot make a 1 GiB buffer; else desktop. */
export function tierOf(o: TierSignals): Tier {
  const by = (n: string) => TIERS.find((t) => t.name === n);
  if (o.override && by(o.override)) return by(o.override)!;
  if (o.mobile || /iPhone|iPad|Android|Mobile/.test(o.userAgent ?? '') || o.fallback) return by('phone')!;
  if ((o.deviceMemoryGB ?? 8) < 8 || (o.adapterMaxBuffer ?? Infinity) < 2 ** 30) return by('laptop')!;
  return by('desktop')!;
}

/** The size of the picture: the canvas in device pixels (at most 2 per CSS pixel), capped by the tier and the device. `asked`: a
 *  cap on the pixels in place of the tier's. */
export function targetSize(css: readonly [number, number], dpr: number, tier: Tier, maxTexture: number, asked?: number): [number, number] {
  const d = Math.min(dpr || 1, 2), cap = Math.min(tier.maxSide, maxTexture);
  let w = Math.max(1, Math.round(css[0] * d)), h = Math.max(1, Math.round(css[1] * d));
  const pixels = asked !== undefined && asked > 0 ? asked : tier.maxPixels, s = Math.min(1, cap / Math.max(w, h), Math.sqrt(pixels / (w * h)));
  w = Math.max(1, Math.floor(w * s + 1e-6)); h = Math.max(1, Math.floor(h * s + 1e-6));
  return [w, h];
}
