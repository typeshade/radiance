// The plan of the indirect light on the GPU against today's (src/units/gi.ts), on this device. The page of tools/gi/build.ts.
// ?part=frames|histories|scenes, ?seed= the first seed, ?n= how many, ?place=1: the placement kernel stands the plants up. window.result: what was compared, and the differences by kind:
// - face: a cluster that one of them has in a block and the other has not, whose box ends less than 1 mm from a side of the block. ball: the same for
//   the ball round the plant. (The GPU counts with 32 bits a number, the CPU with 64.)
// - place (with &place=1 alone): the record that the placement kernel made of the plant lies a little off today's, and by it the GPU is right.
// - fault: every other difference. A block with more clusters than a list holds is not compared: notes counts these.
import { stood, turn } from '../../src/units/gi.ts';
import { ROOM } from '../../src/units/gi-work.ts';
import type { InstanceRun } from '../../src/units/meshes.ts';
import { device, open, type Did, type Eg, type Packs } from './gpu.ts';
import { light, page, PAGES, random, recordOf, world, type Cl, type Spec, type World } from './world.ts';

const q = new URLSearchParams(location.search), place = q.get('place') === '1';
const said = { frames: 0, blocks: 0, jobs: 0, worlds: 0, face: 0, ball: 0, place: 0, fault: 0, faults: [] as string[], errors: [] as string[], notes: {} as Record<string, number> };
const fault = (s: string): void => { said.fault++; if (said.faults.length < 30) said.faults.push(s); };
const note = (s: string, n = 1): void => { said.notes[s] = (said.notes[s] ?? 0) + n; };

/** a scene of random models: pages of finer and finer clusters, plain plants, assemblies of library parts, and a model with no clusters */
function randomSpec(R: () => number): Spec {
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
type Plants = (readonly [number, number, number])[];
const some = (R: () => number, models: number, most: number, wide = 160): Plants => { const X = (R() - 0.5) * wide, Z = (R() - 0.5) * wide; return Array.from({ length: 1 + Math.floor(R() * most) }, () => [Math.floor(R() * models), X + (R() - 0.5) * 40, Z + (R() - 0.5) * 40] as const); };

/** where a plant, or a part instance of it, stands: by its two words, or by the record that the placement kernel made of them */
function standing(w: World, slot: number, tag: number, rec?: Float32Array) {
  const s = w.spec, run = [...w.mesh.placedRuns].find((r) => slot >= r.first && slot < r.first + r.count)!, mi = run.words[2 * (slot - run.first) + 1]! & 1023, r = rec?.subarray(slot * 12, slot * 12 + 8) ?? recordOf(w, run, slot - run.first);
  const p = [r[0]!, r[1]!, r[2]!] as [number, number, number], q = [r[4]!, r[5]!, r[6]!, r[7]!] as [number, number, number, number];
  return { mi, ...(tag ? stood(p, r[3]!, q, s.inst.subarray(16 * (tag - 1), 16 * (tag - 1) + 8)) : { p, s: r[3]!, m: turn(...q) }) };
}
/** how far, in metres, a cluster in a block is from being out of it (above 0: it is in), by its box and by the ball round its plant. id -1: the ball alone */
function margins(w: World, block: number, at: string, job: string, rec?: Float32Array): { box: number; ball: number } {
  const [id, slot, , tag] = job.split(',').map(Number) as [number, number, number, number], s = w.spec, c = id & 255, vs = block >> 8 ? 1 : 0.25, lo = at.slice(3).split(',').map((x) => Number(x) * vs), size = vs * 16;
  const T = standing(w, slot, tag, rec), m = T.m, B = s.pages[Math.max(id >> 8, 0)]!.box; let box = Infinity;
  const on = (v: ArrayLike<number>, r: number, o = 0): number => T.p[r]! + T.s * (m[3 * r]! * v[o]! + m[3 * r + 1]! * v[o + 1]! + m[3 * r + 2]! * v[o + 2]!);
  if (id >= 0) for (const r of [0, 1, 2]) { const mid = on(B, r, c * 8), e = T.s * (Math.abs(m[3 * r]!) * B[c * 8 + 4]! + Math.abs(m[3 * r + 1]!) * B[c * 8 + 5]! + Math.abs(m[3 * r + 2]!) * B[c * 8 + 6]!); box = Math.min(box, mid + e - lo[r]!, lo[r]! + size - (mid - e)); }
  if (tag) return { box, ball: Infinity }; const P = s.balls[T.mi]!; let d = 0; for (const r of [0, 1, 2]) { const o = on(P, r); d += Math.max(lo[r]! - o, o - lo[r]! - size, 0) ** 2; }
  return { box, ball: P[3]! * T.s + 0.1 - Math.sqrt(d) };
}
type Held = Map<number, { at: string; jobs: string[]; over?: boolean }>;
/** the blocks of the light on the CPU, with the page of each cluster in place of its slot */
function named(w: World, held: ReadonlyMap<number, readonly string[]>, only?: readonly number[]): Held {
  const pageIn = new Map<number, number>(); w.clusters.usable.forEach((u, g) => { if (u) pageIn.set(w.clusters.slot[g]!, g); });
  const name = (j: string): string => { const n = j.split(',').map(Number); return [pageIn.get(n[0]! >>> 8)! * 256 + (n[0]! & 255), ...n.slice(1)].join(); }, out: Held = new Map();
  for (const [b, l] of held) if (!only || only.includes(b)) { const at = l.find((x) => x.startsWith('at '))!; out.set(b, { at, jobs: l.filter((x) => x !== at).map(name).sort() }); }
  return out;
}
/** a: the GPU's blocks, b: the CPU's */
function compare(w: World, a: Held, b: Held, where: string, rec?: Float32Array): void {
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k), y = b.get(k); said.blocks++; said.jobs += y?.jobs.length ?? 0;
    if (x && y && x.at !== y.at) { fault(`${where}: block ${k} is ${x.at} and ${y.at}`); continue; }
    // (neither light has room for all of them, and each leaves others out)
    if (x?.over) { note('blocks with more clusters than a list holds'); if (x.jobs.length !== ROOM.jobs || y?.jobs.length !== ROOM.jobs) fault(`${where}: block ${k} has ${x.jobs.length} and ${y?.jobs.length} of too many clusters`); continue; }
    const X = new Set(x?.jobs), Y = new Set(y?.jobs); if (X.size !== (x?.jobs.length ?? 0)) fault(`${where}: block ${k} has a cluster twice`); let near = 0, far = 0;
    for (const [has, other, who] of [[X, Y, 'the GPU'], [Y, X, 'the CPU']] as const) for (const j of has) if (!other.has(j)) {
      const m = margins(w, k, (x ?? y)!.at, j); if (Math.abs(m.box) < 1e-3) { said.face++; near++; } else if (Math.abs(m.ball) < 1e-3) { said.ball++; near++; } else {
        const own = rec ? margins(w, k, (x ?? y)!.at, j, rec) : null, by = own ? Math.min(own.box, own.ball) : 0;
        if (own && (Math.abs(by) < 1e-3 || by > 0 === (has === X))) { said.place++; near++; continue; }
        far++; fault(`${where}: block ${k} ${(x ?? y)!.at}: ${who} alone has ${j}, box ${m.box.toFixed(4)} ball ${m.ball.toFixed(4)}`);
      }
    }
    if ((!x || !y) && !near && !far) fault(`${where}: ${x ? 'the GPU' : 'the CPU'} alone holds block ${k}`);
  }
}
/** an eye whose blocks have no two distances so near that 32 bits may change their order */
function eyeOf(R: () => number, wide: number): [number, number, number] {
  for (;;) {
    const e: [number, number, number] = [(R() - 0.5) * wide, 3 + R() * 20, (R() - 0.5) * wide]; let ok = true;
    for (const [v, size] of [[0, 4], [1, 16]] as const) {
      const f = [e[0] / size, e[1] / size, e[2] / size], o = [Math.round(f[0]! - 4), Math.round(f[1]! + 0.8 - 2), Math.round(f[2]! - 4)], d: number[] = [];
      for (let x = -1; x < 9; x++) for (let y = -1; y < 5; y++) for (let z = -1; z < 9; z++) d.push(Math.hypot(o[0]! + x + 0.5 - f[0]!, o[1]! + y + 0.5 - f[1]!, o[2]! + z + 0.5 - f[2]!) + v * 2);
      d.sort((a, b) => a - b); if (d.some((x, i) => i > 0 && x - d[i - 1]! < 4e-6)) ok = false;
    }
    if (ok) return e; note('eyes not taken: two blocks as far off as each other');
  }
}

/** fresh lights on a scene that stands still, the eye on its way: each frame of both does the same work in the same blocks */
async function frames(eg: Eg, packs: Packs, seed: number): Promise<void> {
  const R = random(seed), w = seed % 5 === 0 ? world() : world(randomSpec(R)), n = w.spec.balls.length; for (let i = 0, k = 4 + Math.floor(R() * 12); i < k; i++) w.land(some(R, n, 40, 60));
  // (in two of three scenes some pages are not here)
  const gone = seed % 3 ? 0.3 : 0; w.spec.pages.forEach((_, g) => w.page(g, R() >= gone));
  const cpu = await light(w), gpu = await device(eg, packs, w, { slots: w.spec.pages.length, plants: 1024, jobs: 32768, place }), log: { last: typeof cpu.last; held: Map<number, string[]>; rounds: number; unseen: number; left: number[]; shown: boolean }[] = [];
  gpu.sync(); const rec = place ? await gpu.records() : undefined; let bad = false;
  const check = (did: Did[]): void => did.forEach((d, i) => {
    const c = log[i]!, where = `seed ${seed} frame ${said.frames++}`; if (bad) return; const before = said.fault, s = (l: number[]): string => [...l].sort((a, b) => a - b).join();
    if (d.fills.map((f) => f.block).join() !== c.last.fills.join()) fault(`${where}: filled ${d.fills.map((f) => f.block)} and ${c.last.fills}, work ${d.work}`);
    else compare(w, new Map(d.fills.map((f) => [f.block, { at: 'at ' + f.at, jobs: f.jobs.map((j) => j.join()), over: f.over }])), named(w, c.held), where, rec);
    if (d.traces.join() !== c.last.traces.join()) fault(`${where}: traced ${d.traces} and ${c.last.traces}`); if (s(d.clears) !== s(c.last.clears)) fault(`${where}: cleared ${s(d.clears)} and ${s(c.last.clears)}`);
    let odd = 0;
    const known = c.last.known; if (known) d.known.forEach((x, k) => { for (let i = 0; i < 32; i++) if (((x ^ known[k]!) >>> i) & 1) {
      const b = k * 32 + i, o = d.org[b >> 8]!, c3 = [b & 7, (b >> 3) & 3, (b >> 5) & 7].map((p, a) => (o[a]! + ((p - o[a]!) & (a === 1 ? 3 : 7))) * 16), at = 'at ' + c3.join(), m = [...w.mesh.placedRuns].flatMap((r) => Array.from({ length: r.count }, (_, p) => Math.abs(margins(w, b, at, `-1,${r.first + p},0,0`).ball))).reduce((a, x) => Math.min(a, x), Infinity);
      if (m < 1e-3) { said.ball++; odd++; } else fault(`${where}: block ${b} ${at} is known to ${(x >>> i) & 1 ? 'the GPU' : 'the CPU'} alone, ball ${m}`);
    } });
    if (odd) { note('scenes left at a ball that ends at a side of a block'); bad = true; return; }
    if (d.rounds !== c.rounds || d.unseen !== c.unseen || d.left.join() !== c.left.join() || d.shown !== c.shown) fault(`${where}: rounds ${d.rounds} ${c.rounds}, unseen ${d.unseen} ${c.unseen}, left ${d.left} ${c.left}, shown ${d.shown} ${c.shown}`);
    note('fills', d.fills.length); note('traces', d.traces.length); bad = said.fault > before;   // (what follows a fault in this scene says nothing)
  });
  for (let leg = 0; leg < 8; leg++) {
    const [x, y, z] = eyeOf(R, leg > 5 ? 220 : 30);
    for (let i = 0, still = 0; i < 1500 && still < 2; i++) {
      cpu.frame(x, z, [0, 1, 0], y); const S = cpu.g.stats; log.push({ last: { ...cpu.last }, held: new Map(cpu.last.fills.map((b) => [b, cpu.held.get(b)!])), rounds: S.rounds, unseen: S.unseen, left: [...S.left], shown: cpu.g.values.gi[0] === 1 }); still = cpu.g.atRest ? still + 1 : 0;
      if (gpu.frame(x, y, z)) { check(await gpu.read()); log.length = 0; }
    }
  }
  check(await gpu.read()); gpu.close();
}

/** plants and pages come and go under a moving eye: at last every block of the GPU's light holds what a light on the CPU that starts then puts there */
async function histories(eg: Eg, packs: Packs, seed: number): Promise<void> {
  const R = random(seed * 7919), pick = (n: number): number => Math.floor(R() * n), w = seed % 4 === 0 ? world() : world(randomSpec(R)), n = w.spec.balls.length, NP = w.spec.pages.length, slots = NP + 3, runs: InstanceRun[] = [];
  const free = (): number => { const used = new Set([...w.clusters.usable].flatMap((u, g) => (u ? [w.clusters.slot[g]!] : []))); let s = pick(slots); while (used.has(s)) s = (s + 1) % slots; return s; }, turnPage = (g: number, here: boolean): void => w.page(g, here, here && !w.clusters.usable[g] ? free() : undefined);
  const gpu = await device(eg, packs, w, { slots, plants: 4096, jobs: 32768, place }); let [x, y, z] = [0, 8, 0];
  for (let step = 0; step < 120; step++) {
    const k = pick(11);
    if (k < 4) runs.push(w.land(some(R, n, 24)));
    else if (k === 4 && runs.length) w.drop(runs.splice(pick(runs.length), 1)[0]!);
    else if (k === 5 && runs.length) { const i = pick(runs.length), was = runs[i]!; w.drop(was); runs[i] = w.land(some(R, n, 24).slice(0, was.count), was.first); }   // (the same slots in the same frame)
    else if (k < 8) for (let i = 1 + pick(3); i > 0; i--) turnPage(pick(NP), R() < 0.7);
    else if (k === 8) { x = (R() - 0.5) * 60; z = (R() - 0.5) * 60; }
    else if (k === 9) y = 4 + R() * 24; else w.mesh.tex.set(pick(w.spec.draws.length), { color: {} });
    for (let i = pick(3) ? pick(40) : 0; i > 0; i--) if (gpu.frame(x, y, z)) said.frames += (await gpu.read()).length;
  }
  for (let g = 0; g < NP; g++) turnPage(g, true);
  // (an eye from which both lights have their volumes at one place, whichever way they came)
  const cpu = await light(w), at = [16, 4.5, -16] as const; cpu.rest(at[0], at[2], at[1]); const did = await gpu.rest(...at); said.frames += did.length;
  if (did.at(-1)!.unseen) fault(`history ${seed}: ${did.at(-1)!.unseen} blocks stay unknown`); compare(w, gpu.held, named(w, cpu.held), `history ${seed}`, place ? await gpu.records() : undefined); note('plants', [...w.mesh.placedRuns].reduce((a, r) => a + r.count, 0));
  if (place) { const l = await gpu.records(); let most = 0; for (const r of w.mesh.placedRuns) for (let i = 0; i < r.count; i++) recordOf(w, r, i).slice(0, 8).forEach((x, k) => { most = Math.max(most, Math.abs(x - l[(r.first + i) * 12 + k]!)); }); said.notes['the most that a number of a record is off, in millionths'] = Math.max(said.notes['the most that a number of a record is off, in millionths'] ?? 0, Math.round(most * 1e6)); }
  // pages that leave change no block, and coming back into other slots neither
  const kept = JSON.stringify([...gpu.held].sort((a, b) => a[0] - b[0])); let fills = 0; const go = async (): Promise<void> => { const l = await gpu.rest(...at); said.frames += l.length; for (const d of l) fills += d.fills.length; };
  for (let i = 0; i < 4; i++) { for (let k = 1 + pick(NP); k > 0; k--) turnPage(pick(NP), false); await go(); } w.spec.pages.forEach((_, g) => turnPage(g, false)); await go(); note('pages that left', NP); for (let g = 0; g < NP; g++) { turnPage(g, true); if (R() < 0.3) await go(); } await go();
  if (fills) fault(`history ${seed}: ${fills} blocks were filled for pages that left and came back`); if (JSON.stringify([...gpu.held].sort((a, b) => a[0] - b[0])) !== kept) fault(`history ${seed}: a block changed as pages left and came back`);
  gpu.close();
}

/** the scenes of src/units/gi-plan.test.ts, one after another: what each asks of today's light, asked of the GPU's */
async function scenes(eg: Eg, packs: Packs): Promise<void> {
  const start = async (all = true) => { const w = world(); if (all) PAGES.forEach((_, g) => w.page(g, true)); const l = await device(eg, packs, w, { slots: 5, plants: 256, jobs: 32768, place }); return { w, l, rest: async (x: number, z: number, y = 8) => { const d = await l.rest(x, y, z); said.frames += d.length; return { fills: d.reduce((a, b) => a + b.fills.length, 0), traces: d.reduce((a, b) => a + b.traces.length, 0), rounds: d.at(-1)!.rounds, unseen: d.at(-1)!.unseen, shown: d.at(-1)!.shown, did: d }; } }; };
  const must = (name: string, ok: boolean, more: unknown = ''): void => { note('scenes'); if (!ok) fault(`${name}: ${JSON.stringify(more)}`); }, same = async (name: string, w: World, held: Held, x: number, z: number): Promise<void> => { const c = await light(w); c.rest(x, z); compare(w, held, named(w, c.held), name); };
  { const { w, l, rest } = await start(); w.land([[0, 20, 20], [1, -20, 10]]); await rest(0, 0); await same('two plants', w, l.held, 0, 0); const before = JSON.stringify([...l.held].sort((a, b) => a[0] - b[0])), run = w.land([[0, 2, 2]]), r = await rest(0, 0); must('a run that comes', r.fills > 0 && r.fills < 60, r.fills); await same('three plants', w, l.held, 0, 0);
    w.drop(run); await rest(0, 0); must('a run that goes', JSON.stringify([...l.held].sort((a, b) => a[0] - b[0])) === before); l.close(); }
  { const { w, l, rest } = await start(), a = await rest(0, 0); w.land([[1, 100, 100]]); const b = await rest(0, 0); must('a run outside the volumes', b.fills === 0 && b.rounds === a.rounds + 8, [b.fills, a.rounds, b.rounds]); l.close(); }
  { const { w, l, rest } = await start(); w.land([[0, 2, 2], [1, -20, 10]]); const a = await rest(0, 0), i = a.did.findIndex((d) => d.traces.length); must('no way before the coarse volume', i > 0 && a.did[i]!.unseen <= 256 && !a.did[i]!.shown && a.did.slice(0, i).every((d) => !d.rounds), i); must('the light shows', a.unseen === 0 && a.shown); l.close(); }
  { const { w, l, rest } = await start(false); w.land([[0, 2, 2]]); must('no page is here', (await rest(0, 0)).unseen > 0); PAGES.forEach((_, g) => w.page(g, true)); must('its pages come', (await rest(0, 0)).unseen === 0); await same('pages that came late', w, l.held, 0, 0); l.close(); }
  { const { w, l, rest } = await start(); w.mesh.tex.set(0, { color: {} }); w.land([[0, 2, 2]]); await rest(0, 0); const its = [...l.held.values()].filter((b) => b.jobs.length).length; w.clusters.rock = [0.2, 0.2, 0.2]; w.land([[1, 100, 100]]); const a = await rest(0, 0); must('a colour that comes late', its > 0 && a.fills === its && its < l.held.size && a.traces > 0, [its, a.fills]); w.land([[1, 100, 100]]); must('and once', (await rest(0, 0)).fills === 0); l.close(); }
  { const { w, l, rest } = await start(); w.land([[0, 2, 2]]); await rest(0, 0); let at = 0; const turnSun = async (n: number): Promise<number> => { const r: number[] = []; for (let i = 0; i < n; i++) if (l.frame(0, 8, 0, 'sun ' + ++at)) r.push(...(await l.read()).map((d) => d.rounds)); r.push(...(await l.read()).map((d) => d.rounds)); said.frames += n; return r.at(-1)!; };
    const a = await turnSun(400), b = await turnSun(400); must('a sun that moves', b - a === 100, [a, b]); w.land([[0, 4, 4]]); const c = await turnSun(400), d = await turnSun(400); must('a sun that moves, after a run', d - c === 100, [c, d]); l.close(); }
  { const { w, l, rest } = await start(); w.clusters.draws[1]!.mat = 5; w.mesh.tex.set(0, { color: {} }); w.land([[1, 2, 2]]); await rest(0, 0); w.mesh.tex.set(5, { color: {} }); const a = await rest(0, 0); must('an image that comes', a.fills > 0 && a.traces > 0, [a.fills, a.traces]); l.close(); }
  { const { w, l, rest } = await start(); w.land([[1, 2, 2]]); await rest(0, 0); must('only sky comes in', (await rest(0, 0, 14)).traces > 0); l.close(); }
  { const { w, l, rest } = await start(); w.land([[0, 2, 2], [1, -8, 6]]); await rest(0, 0, 4); const guess = new Set<number>(), see = (d: Did[]): void => { for (const f of d) { for (const c of f.clears) guess.delete(c); for (const t of f.traces) if (t < 256) { if (f.unseen) guess.add(t); else guess.delete(t); } } }; for (let i = 0; i < 7; i++) l.frame(4, 4, 0); see(await l.read()); see((await rest(4, 0, 8)).did); must('ways traced while the sky was unknown', guess.size === 0, [...guess]); l.close(); }
  { const spec = world().spec, w = world({ ...spec, balls: [spec.balls[0]!, [0, 24, 0, 9]], draws: [{ mat: 0 }, { mat: 1 }, { mat: 1 }] }), l = await device(eg, packs, w, { slots: 5, plants: 256, jobs: 32768, place }), rest = async (): Promise<Did[]> => { const d = await l.rest(0, 8, 0); said.frames += d.length; return d; };
    [0, 1].forEach((g) => w.page(g, true)); w.land([[1, 70, 2]]); must('its page is not here', (await rest()).at(-1)!.unseen > 0); w.mesh.tex.set(0, { color: {} }); w.land([[0, 126, 126]]); await rest(); w.mesh.tex.set(1, { color: {} }); w.page(2, true); const d = await rest(); must('a first page that brings only sky', d.at(-1)!.unseen === 0 && d.some((f) => f.traces.length > 0)); l.close(); }
}

const part = q.get('part') ?? 'frames', seed = Number(q.get('seed') ?? 1), n = Number(q.get('n') ?? 4);
(globalThis as unknown as { result: Promise<object> }).result = (async () => {
  const packs = await (await fetch('programs.json')).json() as Packs, { gpu, eg } = await open(), t = performance.now(); let gone = ''; void gpu.lost.then((l) => { gone = l; });
  try { if (part === 'scenes') { await scenes(eg, packs); said.worlds = 1; } else for (let i = 0; i < n; i++) { await (part === 'frames' ? frames : histories)(eg, packs, seed + i); said.worlds++; } } catch (e) { said.errors.push(String((e as Error).stack ?? e)); }
  if (gone) said.errors.push('lost: ' + gone); said.errors.push(...gpu.errors);
  return { part, seed, ...said, seconds: Math.round((performance.now() - t) / 100) / 10, adapter: `${gpu.info.vendor} ${gpu.info.architecture} ${gpu.info.description}` };
})();
