// The plan of the indirect light (src/units/gi-work.ts, shaders/giplan.shade.ts) on this device. The page of tools/gi/build.ts.
// ?part=frames|histories|scenes, ?seed= the first seed, ?n= how many, ?place=1: the placement kernel stands the plants up. Each filled block is held to the
// reference (reference.ts), and each frame to the rules (rules.ts). window.result: what was compared, the differences by kind (reference.ts Differences:
// `place` with &place=1 alone), and the faults.
import { compare, contents, none, type Differences } from './reference.ts';
import { randomSpec, some } from './random_spec.ts';
import { watch } from './rules.ts';
import type { Did, Held } from './did.ts';
import { device, open, type Eg, type Packs } from './gpu.ts';
import { PAGES, random, recordOf, world, type Run, type World } from './world.ts';

const q = new URLSearchParams(location.search), place = q.get('place') === '1';
const said = { frames: 0, blocks: 0, jobs: 0, worlds: 0, face: 0, ball: 0, place: 0, loose: 0, full: 0, fault: 0, faults: [] as string[], errors: [] as string[], notes: {} as Record<string, number> };
const fault = (s: string): void => { said.fault++; if (said.faults.length < 30) said.faults.push(s); };
const note = (s: string, n = 1): void => { said.notes[s] = (said.notes[s] ?? 0) + n; };
const hold = (d: Differences, where: string): void => { for (const k of ['blocks', 'jobs', 'face', 'ball', 'place', 'loose', 'full'] as const) said[k] += d[k]; for (const f of d.faults) fault(`${where}: ${f}`); };
type Device = Awaited<ReturnType<typeof device>>;
/** all blocks, for the volumes of the frame `d` */
const whole = (w: World, l: Device, d: Did, where: string, rec?: Float32Array): void => hold(compare(w, l.held, contents(w, d.org), none(), rec), where);
const text = (h: Held): string => JSON.stringify([...h].sort((a, b) => a[0] - b[0]));

/** a scene that stands still, the eye on its way: each frame fills what comes first, with what stands there */
async function frames(eg: Eg, packs: Packs, seed: number): Promise<void> {
  const R = random(seed), w = seed % 5 === 0 ? world() : world(randomSpec(R)), n = w.spec.balls.length; for (let i = 0, k = 4 + Math.floor(R() * 12); i < k; i++) w.land(some(R, n, 40, 60));
  // (in two of three scenes some pages are not here)
  const gone = seed % 3 ? 0.3 : 0; w.spec.pages.forEach((_, g) => w.page(g, R() >= gone));
  const gpu = await device(eg, packs, w, { slots: w.spec.pages.length, plants: 1024, jobs: 32768, place }), look = watch(); gpu.sync(); const rec = place ? await gpu.records() : undefined;
  for (let leg = 0; leg < 8; leg++) {
    const wide = leg > 5 ? 220 : 30, eye = [(R() - 0.5) * wide, 3 + R() * 20, (R() - 0.5) * wide] as const, did = await gpu.rest(...eye);
    did.forEach((d, i) => {
      const where = `seed ${seed} eye ${leg} frame ${i}`; said.frames++; note('fills', d.fills.length); note('traces', d.traces.length); for (const f of look(d, eye, [0.5, 0.5, 0.125], !gone)) fault(`${where}: ${f}`);
      if (d.fills.length) hold(compare(w, new Map(d.fills.map((f) => [f.block, { at: f.at, jobs: f.jobs.map((j) => j.join()), over: f.over }])), contents(w, d.org, new Set(d.fills.map((f) => f.block))), none(), rec), where);
    });
    whole(w, gpu, did.at(-1)!, `seed ${seed} after eye ${leg}`, rec);
  }
  gpu.close();
}

/** plants and pages come and go under a moving eye: at last every block holds what the scene has there */
async function histories(eg: Eg, packs: Packs, seed: number): Promise<void> {
  const R = random(seed * 7919), pick = (n: number): number => Math.floor(R() * n), w = seed % 4 === 0 ? world() : world(randomSpec(R)), n = w.spec.balls.length, NP = w.spec.pages.length, slots = NP + 3, runs: Run[] = [];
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
  const at = [16, 4.5, -16] as const, did = await gpu.rest(...at); said.frames += did.length;
  if (did.at(-1)!.unseen) fault(`history ${seed}: ${did.at(-1)!.unseen} blocks stay unknown`); whole(w, gpu, did.at(-1)!, `history ${seed}`, place ? await gpu.records() : undefined); note('plants', [...w.mesh.runs].reduce((a, r) => a + r.count, 0));
  if (place) { const l = await gpu.records(); let most = 0; for (const r of w.mesh.runs) for (let i = 0; i < r.count; i++) recordOf(w, r, i).slice(0, 8).forEach((x, k) => { most = Math.max(most, Math.abs(x - l[(r.first + i) * 12 + k]!)); }); said.notes['the most that a number of a record is off, in millionths'] = Math.max(said.notes['the most that a number of a record is off, in millionths'] ?? 0, Math.round(most * 1e6)); }
  // pages that leave change no block, and coming back into other slots neither
  const kept = text(gpu.held); let fills = 0; const go = async (): Promise<void> => { const l = await gpu.rest(...at); said.frames += l.length; for (const d of l) fills += d.fills.length; };
  for (let i = 0; i < 4; i++) { for (let k = 1 + pick(NP); k > 0; k--) turnPage(pick(NP), false); await go(); } w.spec.pages.forEach((_, g) => turnPage(g, false)); await go(); note('pages that left', NP); for (let g = 0; g < NP; g++) { turnPage(g, true); if (R() < 0.3) await go(); } await go();
  if (fills) fault(`history ${seed}: ${fills} blocks were filled for pages that left and came back`); if (text(gpu.held) !== kept) fault(`history ${seed}: a block changed as pages left and came back`);
  gpu.close();
}

/** the scenes of src/units/gi-plan.test.ts, one after another: on this device */
async function scenes(eg: Eg, packs: Packs): Promise<void> {
  const start = async (all = true) => { const w = world(); if (all) PAGES.forEach((_, g) => w.page(g, true)); const l = await device(eg, packs, w, { slots: 5, plants: 256, jobs: 32768, place }); return { w, l, rest: async (x: number, z: number, y = 8) => { const d = await l.rest(x, y, z); said.frames += d.length; return { fills: d.reduce((a, b) => a + b.fills.length, 0), traces: d.reduce((a, b) => a + b.traces.length, 0), rounds: d.at(-1)!.rounds, unseen: d.at(-1)!.unseen, shown: d.at(-1)!.shown, did: d }; } }; };
  const must = (name: string, ok: boolean, more: unknown = ''): void => { note('scenes'); if (!ok) fault(`${name}: ${JSON.stringify(more)}`); }, same = (name: string, w: World, l: Device, r: { did: Did[] }): void => whole(w, l, r.did.at(-1)!, name);
  { const { w, l, rest } = await start(); w.land([[0, 20, 20], [1, -20, 10]]); same('two plants', w, l, await rest(0, 0)); const before = text(l.held), run = w.land([[0, 2, 2]]), r = await rest(0, 0); must('a run that comes', r.fills > 0 && r.fills < 60, r.fills); same('three plants', w, l, r);
    w.drop(run); await rest(0, 0); must('a run that goes', text(l.held) === before); l.close(); }
  { const { w, l, rest } = await start(), a = await rest(0, 0); w.land([[1, 100, 100]]); const b = await rest(0, 0); must('a run outside the volumes', b.fills === 0 && b.rounds === a.rounds + 8, [b.fills, a.rounds, b.rounds]); l.close(); }
  { const { w, l, rest } = await start(); w.land([[0, 2, 2], [1, -20, 10]]); const a = await rest(0, 0), i = a.did.findIndex((d) => d.traces.length); must('no way before the coarse volume', i > 0 && a.did[i]!.unseen <= 256 && !a.did[i]!.shown && a.did.slice(0, i).every((d) => !d.rounds), i); must('the light shows', a.unseen === 0 && a.shown); l.close(); }
  { const { w, l, rest } = await start(false); w.land([[0, 2, 2]]); must('no page is here', (await rest(0, 0)).unseen > 0); PAGES.forEach((_, g) => w.page(g, true)); const a = await rest(0, 0); must('its pages come', a.unseen === 0); same('pages that came late', w, l, a); l.close(); }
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
