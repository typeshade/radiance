// What holds in each frame of the plan of the indirect light, whatever the scene: which blocks come first, how much a frame does, and the round of the
// light. (reference.ts says what a block holds.)
import type { Did } from './did.ts';
import { blockAt, placeOf, SPAN, VOXEL } from './reference.ts';

/** lib-giplan.shade.ts: the units of work, and what a filled block, a cluster and a traced block take */
const UNIT = 30000, COST = { fill: 5000, cluster: 6, trace: 3750 }, NEAR = 1e-3;
/** the sets of other ways by the volume of a cell (lib-gifine.shade.ts setsOf), the steps after the last one, the frames of a look that take sets, and those that a view gets in all, its looks, and how few cells end them (giplan.shade.ts) */
export const SETS = [4, 8] as const, GLIDE = 8, SPELL = 6, CASTS = 90, LOOKS = 15, FEW = 64;
/** Looks at one frame after another, and says what is wrong. all: every page of the scene is here, so each block that was filled is known */
export function watch(): (d: Did, eye: readonly number[], room: readonly [fill: number, trace: number, other: number], all: boolean) => string[] {
  let was: Did | null = null, waited = 0, now = 0;
  /** the blocks whose ways were traced: where each lay, and the last frame. changed: by volume, the last frame that filled an unknown block */
  const traced = new Map<number, { at: string; when: number }>(), changed = [0, 0];
  /** the steps of the light since the last set of other ways, the frames since the last look that took some, and since one of them */
  let glided = 0, spell = 0, casts = 0;
  return (d, eye, room, all) => {
    const bad: string[] = [], say = (ok: boolean, s: string): void => { if (!ok) bad.push(s); }, before = was; was = d; now++;
    const known = (f: Did, i: number): boolean => ((f.known[i >> 5]! >>> (i & 31)) & 1) === 1, at = (f: Did, i: number): string => blockAt(f.org[i >> 8]!, i & 255).join();
    const far = (i: number): number => Math.hypot(...blockAt(d.org[i >> 8]!, i & 255).map((c, a) => c + 0.5 - eye[a]! / (VOXEL[i >> 8]! * 16)));
    const fills = d.fills.map((f) => f.block), jobs = d.fills.reduce((n, f) => n + f.jobs.length, 0), over = d.fills.some((f) => f.over);
    say(!fills.length || !d.traces.length, 'it fills and traces');
    for (const l of [fills, d.traces, d.clears]) say(new Set(l).size === l.length, `a block is twice on the list ${l}`);
    // the work of a frame
    const others = Math.floor(d.cells * COST.trace / 512);
    say(d.cells < 2 || others <= (room[2] + 0.001) * UNIT + 1, `its work ${others} for other ways is more than the room ${room}`);
    say(over || d.work === fills.length * COST.fill + jobs * COST.cluster + d.traces.length * COST.trace + others, `its work is not ${d.work}`);
    say(fills.length + d.traces.length < 2 || d.work <= (room[d.traces.length ? 1 : 0]! + 0.001) * UNIT + 1, `its work ${d.work} is more than the room ${room}`);
    // the order: the unknown blocks of the coarse volume, those of the fine one, then what is filled again. The near before the far. (A block that was
    // known is unknown again when a plant in it came or went, so it may stand at either place)
    const unknown = (i: number): number => (i >> 8 ? 0 : 1000) + far(i), again = (i: number): number => 2000 + far(i) + (i >> 8) * 2; let end = 0;
    if (all) for (const b of fills) {
      const now = [unknown(b), ...(before && known(before, b) && at(before, b) === at(d, b) ? [again(b)] : [])].find((k) => k >= end - NEAR); say(now !== undefined, `it fills ${b} after one that comes later`); end = now ?? end;
    }
    if (all && fills.length && end < 2000) for (let i = 0; i < 512; i++) if (!known(d, i) && unknown(i) < end - NEAR) say(false, `it fills ${fills.at(-1)} and leaves ${i}, which comes first`);
    if (all) for (const b of fills) say(known(d, b), `${b} is filled and not known`);
    // no way before the coarse volume is known. Three weights at most follow each other
    if (all && d.traces.length) for (let i = 256; i < 512; i++) if (!known(d, i)) { say(false, `it traces before block ${i} is known`); break; }
    const turns = d.traces.filter((b, i) => i && far(d.traces[i - 1]!) + (d.traces[i - 1]! >> 8) * 2 > far(b) + (b >> 8) * 2 + NEAR).length; say(turns <= 2, `it traces ${d.traces} in no order`);
    // Once nothing is left to do, no way is older than what it may have met: those of the fine volume go on in the coarse one
    for (const b of fills) if (!(before && known(before, b) && at(before, b) === at(d, b))) changed[b >> 8] = now;
    for (const b of d.traces) traced.set(b, { at: at(d, b), when: now });
    // (a block that nothing lies next to any more has no ways: one beside a block that was emptied, or at the edge of its volume, may be such)
    const round = (b: number): number[][] => { const c = blockAt(d.org[b >> 8]!, b & 255); return Array.from({ length: 27 }, (_, k) => [c[0] + k % 3 - 1, c[1] + Math.floor(k / 3) % 3 - 1, c[2] + Math.floor(k / 9) - 1]); };
    for (const b of d.clears) for (const [x, y, z] of round(b)) traced.delete((b >> 8) * 256 + placeOf(x!, y!, z!));
    for (const [b, t] of traced) { const o = d.org[b >> 8]!, c = blockAt(o, b & 255); if (t.at !== c.join() || c.some((x, a) => x === o[a]! || x === o[a]! + SPAN[a]! - 1)) traced.delete(b); }
    if (all && d.done) for (const [b, t] of traced) say(t.when >= Math.max(changed[1]!, b >> 8 ? 0 : changed[0]!), `the ways of ${b} are older than what stands there`);
    // the round of the light
    say(d.first + d.steps <= 4, 'it takes more steps than a round has'); if (before) say(d.first === (before.first + before.steps) % 4, `the light goes on at step ${d.first}`);
    say(d.rounds - (before?.rounds ?? 0) === (d.steps && d.first + d.steps === 4 ? 1 : 0), 'its rounds are not those of its steps');
    waited = d.shown && d.todo && !d.steps ? waited + 1 : 0; say(waited <= 2, `the light waits ${waited} frames`);
    // The other ways: only in frames that fill and trace nothing. A look, at most SPELL frames with sets, a step of the light. A view gets CASTS such
    // frames at most, whatever the scene holds, and at rest the light has taken all of them
    const busy = fills.length > 0 || d.traces.length > 0 || d.clears.length > 0; say(!(d.cells || d.looks) || (d.shown && !busy && d.steps < 2), 'it looks along other ways while blocks wait');
    if (d.looks) spell = 0; if (d.cells) { spell++; casts++; glided = 0; } if (d.casts === 0) casts = 0; if (d.casts === 1 && d.cells) casts = 1;
    say(!d.looks || !d.cells, 'it looks and takes sets'); say(spell <= SPELL, `${spell} frames take the cells of one look`); say(d.casts === casts && casts <= CASTS && d.turns <= LOOKS, `this view gave ${casts} frames to other ways, and the plan says ${d.casts}`);
    if (d.glides && d.casts > 0) glided++; if (d.done && !d.finer && before?.finer && before.casts === d.casts && casts) say(glided >= GLIDE, `it rests after ${glided} steps`);
    return bad;
  };
}
