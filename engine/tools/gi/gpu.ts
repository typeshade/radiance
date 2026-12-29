// The plan of the indirect light on the GPU (src/units/gi-work.ts) for a scene of world.ts: the buffers that the engine would hold, kept up to date
// as the scene changes, and what the kernels wrote, read back.
import { TEX, type Buf, type Tex } from '../../src/gpu/handles.ts';
import { openEngineGpu, type EngineGpu } from '../../src/gpu/device.ts';
import { openGpu, type Gpu } from '../../src/gpu/ext.ts';
import type { PassClock } from '../../src/gpu/clock.ts';
import { structOf, type RasterPack } from '../../src/gpu/raster.ts';
import { Shader, viewOf } from '../../src/gpu/work.ts';
import type { InstanceRun } from '../../src/units/meshes.ts';
import { GiWork, ROOM, SIZE } from '../../src/units/gi-work.ts';
import { HEIGHTS, LAND, PARAMS, recordOf, type World } from './world.ts';

export type Eg = EngineGpu<'texprep'>;
export interface Packs { readonly giplan: RasterPack; readonly place: RasterPack }
export async function open(): Promise<{ gpu: Gpu; eg: Eg }> { const gpu = await openGpu(document.createElement('canvas')); return { gpu, eg: await openEngineGpu(gpu, {}) as unknown as Eg }; }

/** what a frame did. A block: volume * 256 + its place. jobs: `[page in the scene << 8 | cluster, plant, draw, part instance + 1]`, by filled block */
export interface Did { fills: { block: number; at: string; jobs: number[][]; /** it has more clusters than a frame's list holds */ over: boolean }[]; traces: number[]; clears: number[]; todo: number; shown: boolean; steps: number; rounds: number; unseen: number; /** a bit for each block that is known */ known: Uint32Array; left: number[]; work: number; asked: number[]; done: boolean; /** the lowest blocks of the volumes */ org: number[][] }
const PAGE = 65536, REC = 16, FILL = 12, BACK = 16;

/** o.place: the placement kernel makes the records of the plants, as in the engine. Else they are today's (gi.ts #rise), rounded to 32 bits. o.slots: page slots, o.plants: slots of plants, o.jobs: jobs read back of a frame at most */
export async function device(eg: Eg, packs: Packs, w: World, o: { slots: number; plants: number; jobs: number; place: boolean }) {
  const S = 128 | 8, s = w.spec, C = w.clusters, buf = (n: number, use = S): Buf => eg.buffer(n, use, 'images', 'gi', 'scene');
  const pages = buf(o.slots * PAGE), cbox = buf(o.slots * 128 * 32), slots = buf(s.pages.length * 4), insts = buf(o.plants * 48, S | 4), pinst = buf(Math.max(s.inst.byteLength, 16)), mats = buf(s.draws.length * 16);
  const packed = buf(o.plants * 8), models = buf(s.balls.length * 128), placing = buf(16, 64 | 8), spot = buf(SIZE.place, 64 | S | 4);
  if (s.inst.length) eg.work.write(pinst, 0, s.inst);
  eg.work.write(models, 0, new Float32Array(s.balls.flatMap(() => [...Array<number>(16).fill(0), PARAMS.smin, PARAMS.smax, PARAMS.lean, PARAMS.sink, ...Array<number>(12).fill(0)])));
  const n = LAND.n, height: Tex = eg.rawTexture({ size: [n, n], format: 'r32float', usage: TEX.READ | TEX.COPY_DST }, n * n * 4, 'images', 'gi');
  eg.raster.queue.writeTexture({ texture: height as GPUTexture }, Float32Array.from(HEIGHTS, (h) => h / 65535 * (LAND.max - LAND.min) + LAND.min), { bytesPerRow: n * 4 }, [n, n]);
  const heightTex = viewOf(height), place = new Shader(eg.raster, packs.place, 'place').kernel('place');
  const plan = new GiWork(eg, packs.giplan, { models: C.models, pages: C.assets.map((a) => a.pages.length), base: s.base, draws: s.draws.length, parts: s.inst, balls: s.balls, size: s.size, voxel: 0.25, ratio: 4, mesh: s.mesh }, { cbox, slots, pinst, mats, heightTex, place: spot });
  await Promise.all([plan.ready, place.ready]); plan.bind(pages, insts);
  const placed = place.bind({ placing: { buffer: placing }, packed: { buffer: packed }, models: { buffer: models }, insts: { buffer: insts }, heightTex });

  /** page slot + 1 by page, as the GPU has it, and the page of each slot */
  const here = new Uint32Array(s.pages.length), pageIn = new Int32Array(o.slots).fill(-1); const runs = new Set<InstanceRun>(), coloured = new Uint8Array(s.draws.length); let grounds = false, sun = '', first = true;
  /** the pages and plants that came and went since the last frame, onto the GPU */
  const sync = (): void => {
    let change = first; first = false;
    s.pages.forEach((p, g) => {
      const to = C.usable[g] ? C.slot[g]! + 1 : 0; if (to === here[g]) return; here[g] = to; change = true; if (!to) return; pageIn[to - 1] = g;
      const m = p.rec.length / REC, a = new Uint32Array(4 + p.rec.length); a[1] = m; a.set(p.rec, 4); eg.work.write(pages, (to - 1) * PAGE, a); eg.work.write(cbox, (to - 1) * 128 * 32, p.box);
    });
    if (change) { eg.work.write(slots, 0, here); plan.version.pages++; }
    const R = w.mesh.placedRuns; let moved = false;
    for (const r of runs) if (!R.has(r)) { runs.delete(r); eg.work.write(insts, r.first * 48, new Float32Array(r.count * 12)); moved = true; }
    for (const r of R) if (!runs.has(r)) {
      runs.add(r); moved = true; if (r.first + r.count > o.plants) throw new Error('more plants than slots'); plan.slots = Math.max(plan.slots, r.first + r.count);
      if (!o.place) { eg.work.write(insts, r.first * 48, Float32Array.from(Array.from({ length: r.count }, (_, i) => recordOf(w, r, i)).flat())); continue; }
      eg.work.write(packed, r.first * 8, r.words); eg.work.write(placing, 0, new Float32Array([s.size, r.count, r.first, 0]));
      eg.work.now('place', (c) => { const p = c.compute(); p.use(place).run(placed, Math.ceil(r.count / 64)); p.end(); });
    }
    if (moved) plan.version.plants++;
  };
  /** the mean colours are found after the plan of a frame (gi.ts #means) */
  const colours = (): void => {
    if (!w.mesh.tex.size) return; let come = false;
    s.draws.forEach((d, i) => { if (coloured[i] || !((d.mat >= 0 && w.mesh.tex.has(d.mat)) || (d.tiles && C.rock))) return; coloured[i] = 1; come = true; eg.work.write(mats, i * 16, new Float32Array([0.2, 0.2, 0.2, 1])); });
    if (come) plan.version.draws++; if (!grounds) { grounds = true; plan.version.grounds++; }
  };
  const word = new Map(structOf(packs.giplan, 'light').fields.map((f) => [f.name, f.offset / 4]));
  const part = { light: 0, asked: SIZE.light, atWork: SIZE.light + 16, wipes: SIZE.light + 16 + SIZE.atWork, jobs: SIZE.light + 16 + SIZE.atWork + 2048 }, ROW = Math.ceil((part.jobs + o.jobs * 16) / 256) * 256;
  const back = buf(ROW * BACK, 1 | 8), held = new Map<number, { at: string; jobs: string[]; over?: boolean }>();
  let queue: { slots: Int32Array }[] = [];
  const read = async (): Promise<Did[]> => {
    const out: Did[] = [], q = queue; queue = []; if (!q.length) return out;
    await eg.work.read(back, (bytes) => q.forEach(({ slots: pageOf }, k) => {
      const at = k * ROW, U = new Uint32Array(bytes, at, ROW / 4), I = new Int32Array(bytes, at, ROW / 4), L = (name: string, i = 0): number => U[word.get(name)! + i]!, W = part.atWork / 4;
      const asked = [0, 1, 2, 3].map((i) => U[part.asked / 4 + i]!), fills = L('fills'), traces = L('traces'), clears = L('clears'); if (Math.min(asked[3]!, ROOM.jobs) > o.jobs && o.jobs) throw new Error(`${asked[3]} jobs, more than are read back`);
      const d: Did = { fills: [], traces: [], clears: [...U.subarray(part.wipes / 4, part.wipes / 4 + clears)], shown: L('shown') !== 0, todo: L('todo'), steps: L('steps'), work: L('work'), rounds: L('rounds'), unseen: L('unseen'), known: U.slice(word.get('known')!, word.get('known')! + 16), left: [L('left'), L('left', 1)], asked, done: false, org: [0, 1].map((v) => [...I.subarray(word.get('org')! + v * 4, word.get('org')! + v * 4 + 3)]) };
      d.done = d.shown && !d.todo && !d.left[0] && !d.left[1];
      for (let i = 0; i < fills; i++) d.fills.push({ block: I[W + 4 * i + 3]!, at: I.slice(W + 4 * i, W + 4 * i + 3).join(), jobs: [], over: asked[3]! > ROOM.jobs });
      for (let i = 0; i < traces; i++) d.traces.push(I[W + 4 * (FILL + i) + 3]!);
      for (let i = 0, J = part.jobs / 4; i < Math.min(asked[3]!, o.jobs); i++) { const j = U.subarray(J + 4 * i, J + 4 * i + 4), f = d.fills[j[3]! & 255]; if (!f) throw new Error('a job of a block that is not at work'); f.jobs.push([pageOf[j[0]! >>> 8]! * 256 + (j[0]! & 255), j[1]!, j[2]!, j[3]! >>> 8]); }
      for (const c of d.clears) held.delete(c); for (const f of d.fills) held.set(f.block, { at: 'at ' + f.at, jobs: f.jobs.map((j) => j.join()).sort(), over: f.over }); out.push(d);
    })); return out;
  };
  return { plan, held, sync, /** the frames since the last read */ read,
    /** a frame. Every BACK frames at the latest `read` takes what they did */
    frame(x: number, y: number, z: number, light = '', room = 0.5, each?: PassClock): boolean {
      sync(); const now = `${light} ${C.pagesVersion} ${w.mesh.version} ${w.mesh.placedVersion} ${w.mesh.tex.size}`; if (now !== sun) { sun = now; plan.version.light++; }
      plan.timed(each ?? null); const k = queue.length; queue.push({ slots: pageIn.slice() });
      eg.work.now('gi plan', (c) => {
        each?.begin(); plan.record(c, x, y, z, room, room);
        for (const [b, at, size] of [[plan.light, part.light, SIZE.light], [plan.asked, part.asked, 16], [plan.atWork, part.atWork, SIZE.atWork], [plan.wipes, part.wipes, 2048], [plan.jobs, part.jobs, o.jobs * 16]] as const) if (size) c.copy(b, 0, back, k * ROW + at, size);
        if (each) c.time(each);
      });
      each?.read(); colours(); return queue.length === BACK;
    },
    /** until nothing is left to do. How many frames it took, and what they did */
    async rest(x: number, y: number, z: number, light = ''): Promise<Did[]> {
      const out: Did[] = []; for (;;) { while (!this.frame(x, y, z, light)); out.push(...await read()); if (out.slice(-3).every((d) => d.done)) return out; if (out.length > 20000) throw new Error('the plan on the GPU finds no rest'); }
    },
    /** the records of the plants */
    async records(): Promise<Float32Array> {
      const b = buf(o.plants * 48, 1 | 8); eg.work.now('records', (c) => c.copy(insts, 0, b, 0, o.plants * 48)); let l = new Float32Array(0); await eg.work.read(b, (x) => { l = new Float32Array(x.slice(0)); }); eg.free(b); return l;
    },
    close(): void { eg.freeOwner('gi'); } };
}
