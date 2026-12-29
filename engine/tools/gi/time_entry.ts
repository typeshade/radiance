// The time of the plan of the indirect light on this device: each kernel of src/units/gi-work.ts by the GPU's clock, and today's plan() (gi.ts) on
// the CPU, on one synthetic scene. The page of tools/gi/build.ts. It takes about a minute at most, in one window. window.result.text is the table.
// The scene, by the query. What stands there is of the size of the largest scene:
// - plants=680000 (src/scene/plant-loops.test.ts) on size=420 metres (docs/picture.md), in runs=64 tiles.
// - assets=46, pages=757, models=119 with clusters, slots=512 page slots (PROGRESS.md).
// No record says how the plants spread over the models. These are assumed: trees=4000 of the plants are large, asm=2 of the large models are made
// of loose=300 part instances that no aggregate stands for, and the rest are small plants of one page.
// room=0.5: the work of a frame (gi.ts Pace). s=4: seconds for each of the four parts, on each side. cpu=0: the GPU alone.
import { PassClock } from '../../src/gpu/clock.ts';
import { ROOM } from '../../src/units/gi-work.ts';
import type { InstanceRun } from '../../src/units/meshes.ts';
import { device, open, type Did, type Packs } from './gpu.ts';
import { light, page, random, world, type Cl, type Spec, type World } from './world.ts';

const q = new URLSearchParams(location.search), num = (k: string, d: number): number => Number(q.get(k) ?? d);
const O = { plants: num('plants', 680000), size: num('size', 420), runs: num('runs', 64), assets: num('assets', 46), pages: num('pages', 757), models: num('models', 119), slots: num('slots', 512), trees: num('trees', 4000), asm: num('asm', 2), loose: num('loose', 300), room: num('room', 0.5), s: num('s', 4) };

/** a fifth of the assets are large: the pages that the small ones leave are theirs, in three levels. A small one has one page of a few clusters */
function sizeOf(R: () => number): { spec: Spec; large: number[]; small: number[] } {
  const pages: Spec['pages'][number][] = [], base: number[] = [], models: Spec['models'][number][] = [], balls: number[][] = [], inst: number[] = [], large: number[] = [], small: number[] = [], big = Math.max(Math.round(O.assets / 5), 1), each = Math.max(Math.floor((O.pages - (O.assets - big)) / big), 4), parts = 2;
  const box = (r: number, h: number, half: number): Pick<Cl, 'at' | 'half'> => ({ at: [(R() - 0.5) * 2 * r, R() * h, (R() - 0.5) * 2 * r], half });
  for (let a = 0; a < O.assets; a++) {
    base.push(pages.length); if (a >= big) { const n = 1 + Math.floor(R() * 4); pages.push(page(Array.from({ length: n }, () => ({ part: 0, err: 0.03, up: 9, ...box(0.3, 0.6, 0.2) })))); continue; }
    // part 0 the tree's own, part 1 what an assembly stands up
    const mid = Math.max(Math.floor((each - 1) / 9), 1), fine = each - 1 - mid;
    pages.push(page(Array.from({ length: 24 }, (_, i) => ({ part: i % 8 ? 0 : 1, err: 1.2, up: 9, child: 1 + i % mid, ...(i % 8 ? box(2.5, 16, 2) : box(0.5, 0.5, 0.5)) }))));
    for (let m = 0; m < mid; m++) pages.push(page(Array.from({ length: 96 }, (_, i) => ({ part: i % 8 ? 0 : 1, err: 0.35, up: 1.2, child: 1 + mid + (m + i * mid) % fine, ...(i % 8 ? box(3, 18, 0.8) : box(0.5, 0.5, 0.2)) }))));
    for (let m = 0; m < fine; m++) pages.push(page(Array.from({ length: 128 }, (_, i) => ({ part: i % 8 ? 0 : 1, err: 0.04, up: 0.35, ...(i % 8 ? box(3, 18, 0.3) : box(0.5, 0.5, 0.1)) }))));
  }
  for (let mi = 0; mi < O.models; mi++) {
    const asset = mi % O.assets, tall = asset < big, made = tall && large.length < O.asm, first = inst.length / 16;
    if (made) for (let i = 0; i < O.loose; i++) { const l = [R() - 0.5, R() - 0.5, R() - 0.5, R() - 0.5], n = Math.hypot(...l); inst.push((R() - 0.5) * 6, 2 + R() * 16, (R() - 0.5) * 6, 0.5 + R(), ...l.map((x) => x / n), 0, 0, 0, 1, -1, 1, 0, 0); }
    models.push({ mi, asset, parts: made || !tall ? [0] : [0, 1], drawBase: mi * parts, asm: made ? { part: 0, first, count: O.loose } : null }); balls.push(tall ? [0, 9, 0, 11.5] : [0, 0.3, 0, 0.9]); (tall ? large : small).push(mi);
  }
  return { spec: { pages, base, models, inst: Float32Array.from(inst), balls, draws: Array.from({ length: O.models * parts }, () => ({ mat: -1 })), mesh: false, size: O.size }, large, small: small.length ? small : large };
}
type Plants = (readonly [number, number, number])[];
interface Stage { readonly w: World; readonly tiles: { run: InstanceRun; readonly plants: Plants }[]; readonly spare: number[] }
/** the scene as it stands, with as many pages as there are slots: the coarse ones first */
function stage(spec: Spec, tiles: readonly Plants[]): Stage {
  const w = world(spec), order = spec.pages.map((_, g) => g).sort((a, b) => levelOf(spec, a) - levelOf(spec, b) || a - b); order.forEach((g, i) => { if (i < O.slots) w.page(g, true, i); });
  return { w, tiles: tiles.map((plants) => ({ run: w.land(plants), plants })), spare: order.slice(Math.min(O.slots, order.length) - 40, O.slots) };
}
const levelOf = (s: Spec, g: number): number => -new Float32Array(s.pages[g]!.rec.buffer)[9]!;

/** what changes before frame i of each part, and where the eye is */
const PARTS: readonly { readonly name: string; readonly what: string; readonly go: (s: Stage, i: number) => readonly [number, number] }[] = [
  { name: 'rest', what: 'nothing changes', go: () => [3.3, 5.1] },
  { name: 'walk', what: 'the eye goes 8 m/s at 60 frames a second', go: (_, i) => [3.3 + i * 8 / 60, 5.1] },
  { name: 'pages', what: 'a page leaves or comes back in each frame', go: (s, i) => { const g = s.spare[(i >> 1) % s.spare.length]!; s.w.page(g, i % 2 === 1); return [3.3, 5.1]; } },
  { name: 'plants', what: 'the tile of plants under the eye leaves or lands in each frame', go: (s, i) => { const t = s.tiles[under]!; if (i % 2) t.run = s.w.land(t.plants, t.run.first); else s.w.drop(t.run); return [3.3, 5.1]; } },
];
let under = 0;
const stats = (l: readonly number[]): string => { const s = [...l].sort((a, b) => a - b), at = (f: number): number => s[Math.min(Math.floor(f * s.length), s.length - 1)] ?? NaN; return [l.reduce((a, b) => a + b, 0) / l.length, at(0.5), at(0.95), s.at(-1) ?? NaN].map((x) => x.toFixed(3).padStart(9)).join(''); };

(globalThis as unknown as { result: Promise<object> }).result = (async () => {
  const packs = await (await fetch('programs.json')).json() as Packs, { gpu, eg } = await open(), R = random(num('seed', 1)), { spec, large, small } = sizeOf(R), t0 = performance.now(), side = Math.max(Math.round(Math.sqrt(O.runs)), 1), tiles: Plants[] = Array.from({ length: side * side }, () => []);
  for (let i = 0; i < O.plants; i++) { const from = i < O.trees ? large : small, x = (R() - 0.5) * O.size, z = (R() - 0.5) * O.size; tiles[Math.min(Math.floor((x / O.size + 0.5) * side), side - 1) + side * Math.min(Math.floor((z / O.size + 0.5) * side), side - 1)]!.push([from[Math.floor(R() * from.length)]!, x, z]); }
  under = Math.floor((3.3 / O.size + 0.5) * side) + side * Math.floor((5.1 / O.size + 0.5) * side);
  const soft = gpu.info.fallback || /swiftshader|llvmpipe|basic render/i.test(`${gpu.info.architecture} ${gpu.info.description}`), out: string[] = [], line = (s = ''): void => { out.push(s); }, errors: string[] = [], clocked = gpu.caps.timestamp;
  line(`GPU: ${gpu.info.vendor} ${gpu.info.architecture} ${gpu.info.description}`); line(`Browser: ${navigator.userAgent}`); if (soft) line('THIS GPU IS SOFTWARE. ITS TIMES SAY NOTHING OF A REAL GPU.'); if (!clocked) line('This GPU has no clock for the page (timestamp-query): there are no times of the kernels.');
  line(`Scene: ${JSON.stringify({ ...O, draws: spec.draws.length, partInstances: spec.inst.length / 16, pagesMade: spec.pages.length })}`); line(`All times in ms. ${' '.repeat(18)}     mean   median      95%      max`);
  const wide = (s: string): string => s.padEnd(35);
  // the GPU
  const g = stage(spec, tiles), d = await device(eg, packs, g.w, { slots: O.slots, plants: O.plants, jobs: 0, place: true }); let last: Did | undefined; const most = [0, 0, 0, 0], see = (l: Did[]): void => l.forEach((x) => { last = x; x.asked.forEach((n, k) => { most[k] = Math.max(most[k]!, n); }); });
  for (const end = performance.now() + 2 * O.s * 1000; performance.now() < end && !last?.done;) { while (!d.frame(3.3, 8.2, 5.1, '', 3)); see(await d.read()); }
  line(`GPU: ${last!.done ? 'all blocks are filled and traced' : `blocks left to fill and trace: ${last!.left}`} before the parts begin. Bytes that today's light does not have: ${d.plan.bytes}`);
  const mean: Record<string, number> = {};
  for (const p of PARTS) {
    const clock = new PassClock(eg, 14, 'gi plan'), record: number[] = [], end = performance.now() + O.s * 1000; let i = 0; const before = most[3]!; most[3] = 0;
    for (; performance.now() < end && i < 600; i++) {
      const [x, z] = p.go(g, i); d.sync(); await eg.work.done(); const t = performance.now(), full = d.frame(x, 8.2, z, '', O.room, clock); record.push(performance.now() - t); await eg.work.done(); if (full) see(await d.read());
    }
    if (i % 2) p.go(g, i); see(await d.read()); await new Promise((ok) => setTimeout(ok, 50));
    line(); line(`${p.name}: ${p.what}. ${i} frames, at most ${most[3]} clusters listed`); most[3] = Math.max(most[3]!, before);
    for (const [kind, l] of Object.entries(clock.ms)) if (l.length) line(`  ${wide(kind === 'frame' ? 'GPU, all kernels' : 'GPU, ' + kind)}${stats(l)}`); line(`  ${wide('CPU, to record the kernels')}${stats(record)}`); mean[p.name] = clock.ms['frame']!.reduce((a, b) => a + b, 0) / Math.max(clock.ms['frame']!.length, 1);
  }
  line(); (['cuts', 'items', 'crowds', 'jobs'] as const).forEach((n, k) => { line(`${n}: at most ${most[k]} asked, ${ROOM[n]} fit${most[k]! > ROOM[n] ? `: TOO MANY, THE REST WAS DROPPED${n === 'jobs' ? ' (a block alone has more. Today\'s light drops them too)' : ''}` : ''}`); });
  errors.push(...gpu.errors); d.close(); await eg.dispose();
  // today's plan, on a scene of its own
  if (num('cpu', 1)) {
    const c = stage(spec, tiles), l = await light(c.w); l.g.clock.seen!(0.5, 1, new Map()); l.g.clock.seen!(0.5, -1, new Map()); const t = performance.now(); l.frame(3.3, 5.1, [0, 1, 0], 8.2); line(); line(`CPU, the first plan(): ${(performance.now() - t).toFixed(0)} ms`);
    for (const end = performance.now() + 2 * O.s * 1000; performance.now() < end && !l.g.atRest;) l.frame(3.3, 5.1, [0, 1, 0], 8.2);
    line(`CPU: ${l.g.atRest ? 'all blocks are filled and traced' : `blocks left to fill and trace: ${l.g.stats.left}`} before the parts begin`);
    for (const p of PARTS) { const ms: number[] = [], end = performance.now() + O.s * 1000; let i = 0; for (; performance.now() < end && i < 600; i++) { const [x, z] = p.go(c, i), a = performance.now(); l.plan(x, z, 8.2); ms.push(performance.now() - a); } if (i % 2) p.go(c, i); line(`  ${wide(`CPU, today's plan(), ${p.name} (${i})`)}${stats(ms)}`); await new Promise((ok) => setTimeout(ok, 0)); }
  }
  line(); line(`${((performance.now() - t0) / 1000).toFixed(0)} s in all`); return { text: out.join('\n') + (errors.length ? '\nERRORS\n' + errors.join('\n') : ''), errors, mean };
})();
