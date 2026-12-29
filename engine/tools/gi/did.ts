// What a frame of the plan of the indirect light did, read from the buffers that its kernels wrote, and what each block holds after it.
import { AT as READ, ROOM, SIZE } from '../../src/units/gi-work.ts';

/** by block (volume * 256 + its place): which one it is, and its clusters. over: it has more of them than a frame's list holds */
export type Held = Map<number, { at: string; jobs: string[]; over?: boolean }>;
/** a job: `[page in the scene << 8 | cluster, plant, draw, part instance + 1]` */
export interface Did {
  fills: { block: number; at: string; jobs: number[][]; over: boolean }[]; traces: number[]; clears: number[];
  todo: number; shown: boolean; /** the first step of the light, and how many */ first: number; steps: number; rounds: number; unseen: number;
  /** a bit for each block that is known */ known: Uint32Array; left: number[]; work: number; /** blocks that took a set of other ways, with its number and what is known of their cells, and those that are to be counted for them */ sets: { block: number; set: number; layers: number }[]; counts: number[]; /** how many blocks wait for some, and whether steps to them, or sets, are left */ wait: number; finer: boolean; /** it took such a step */ glides: boolean; asked: number[]; done: boolean; /** the lowest blocks of the volumes */ org: number[][];
}
const FILL = 12;
/** the places of the numbers in the state (giplan.shade.ts Light), in words: those that the engine reads, and three more */
export const AT = { ...READ, org: 0, known: 16, first: 50, clears: 55 } as const;
/** the places of the parts in the bytes of a frame, for `jobs` jobs at most */
export const PART = { light: 0, asked: SIZE.light, atWork: SIZE.light + 16, wipes: SIZE.light + 16 + SIZE.atWork, jobs: SIZE.light + 16 + SIZE.atWork + 2048 } as const;

/** pageOf: the page in the scene of each slot, as it was in that frame. jobs: as many can be there (0: none was asked for) */
export function didOf(bytes: ArrayBuffer, from: number, pageOf: ArrayLike<number>, jobs: number): Did {
  const U = new Uint32Array(bytes, from), I = new Int32Array(bytes, from), W = PART.atWork / 4, J = PART.jobs / 4, asked = [...U.subarray(PART.asked / 4, PART.asked / 4 + 4)], n = Math.min(asked[3]!, ROOM.jobs);
  if (n > jobs && jobs) throw new Error(`${asked[3]} jobs, more than are read back`);
  const d: Did = {
    fills: [], traces: [], clears: [...U.subarray(PART.wipes / 4, PART.wipes / 4 + U[AT.clears]!)], shown: U[AT.shown] !== 0, todo: U[AT.todo]!, first: U[AT.first]!, steps: U[AT.steps]!, work: U[AT.work]!, rounds: U[AT.rounds]!, unseen: U[AT.unseen]!,
    known: U.slice(AT.known, AT.known + 16), left: [U[AT.left]!, U[AT.left + 1]!], asked, sets: [], counts: [], wait: U[AT.fine]!, finer: (U[AT.fine + 3]! & 1) !== 0, glides: (U[AT.fine + 3]! & 2) !== 0, done: false, org: [AT.org, AT.org + 4].map((k) => [...I.subarray(k, k + 3)]) };
  d.done = d.shown && !d.todo && !d.left[0] && !d.left[1];
  for (let i = 0; i < U[AT.fills]!; i++) d.fills.push({ block: I[W + 4 * i + 3]!, at: I.slice(W + 4 * i, W + 4 * i + 3).join(), jobs: [], over: asked[3]! > ROOM.jobs });
  for (let i = 0; i < U[AT.traces]!; i++) d.traces.push(I[W + 4 * (FILL + i) + 3]! & 511);
  for (let i = 0; i < U[AT.sets]!; i++) { const w = I[W + 4 * (FILL + i) + 3]!, block = w & 511, set = w >> 10 & 15; if (set === 15) d.counts.push(block); else d.sets.push({ block, set, layers: w >> 16 & 255 }); }
  for (let i = 0; i < Math.min(n, jobs); i++) {
    const [cluster, plant, draw, tag] = U.subarray(J + 4 * i, J + 4 * i + 4) as unknown as [number, number, number, number], f = d.fills[tag & 255]; if (!f) throw new Error('a job of a block that is not at work');
    f.jobs.push([pageOf[cluster >>> 8]! * 256 + (cluster & 255), plant, draw, tag >>> 8]);
  }
  return d;
}
/** what the blocks hold after that frame */
export function keep(held: Held, d: Did): void {
  for (const c of d.clears) held.delete(c);
  for (const f of d.fills) held.set(f.block, { at: f.at, jobs: f.jobs.map((j) => j.join()).sort(), over: f.over });
}
