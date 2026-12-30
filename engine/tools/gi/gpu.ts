// The plan of the indirect light on the GPU (src/units/gi-work.ts) for a scene of world.ts: the buffers that the engine would hold, kept up to date
// as the scene changes, and what the kernels wrote, read back.
import { TEX, type Buf, type Tex } from '../../src/gpu/handles.ts';
import { openEngineGpu, type EngineGpu } from '../../src/gpu/device.ts';
import { openGpu, type Gpu } from '../../src/gpu/ext.ts';
import type { PassClock } from '../../src/gpu/clock.ts';
import type { RasterPack } from '../../src/gpu/raster.ts';
import { Shader, viewOf } from '../../src/gpu/work.ts';
import { GiWork, GROUPS, SIZE } from '../../src/units/gi-work.ts';
import { buffersOf } from './buffers.ts';
import { didOf, keep, PART, type Did, type Held } from './did.ts';
import { HEIGHTS, LAND, PARAMS, type Run, type World } from './world.ts';

export type Eg = EngineGpu<'texprep'>;
export interface Packs { readonly giplan: RasterPack; readonly place: RasterPack; readonly count: RasterPack }
export async function open(): Promise<{ gpu: Gpu; eg: Eg }> { const gpu = await openGpu(document.createElement('canvas')); return { gpu, eg: await openEngineGpu(gpu, {}) as unknown as Eg }; }

const BACK = 16;

/** o.place: the placement kernel makes the records of the plants, as in the engine. Else they are those of world.ts. o.slots: page slots, o.plants: slots of plants, o.jobs: jobs read back of a frame at most */
export async function device(eg: Eg, packs: Packs, w: World, o: { slots: number; plants: number; jobs: number; place: boolean }) {
  const S = 128 | 8, s = w.spec, C = w.clusters, buf = (n: number, use = S): Buf => eg.buffer(n, use, 'images', 'gi', 'scene');
  const stood = (r: Run): void => {
    eg.work.write(packed, r.first * 8, r.words); eg.work.write(placing, 0, new Float32Array([s.size, r.count, r.first, 0]));
    eg.work.now('place', (c) => { const p = c.compute(); p.use(place).run(placed, Math.ceil(r.count / 64)); p.end(); });
  };
  const { pages, cbox, slots, insts, pinst, pageIn, sync: bring } = buffersOf(eg, w, o, o.place ? stood : undefined), mats = buf(s.draws.length * 16);
  const packed = buf(o.plants * 8), models = buf(s.balls.length * 128), placing = buf(16, 64 | 8), spot = buf(SIZE.place, 64 | S | 4);
  eg.work.write(models, 0, new Float32Array(s.balls.flatMap(() => [...Array<number>(16).fill(0), PARAMS.smin, PARAMS.smax, PARAMS.lean, PARAMS.sink, ...Array<number>(12).fill(0)])));
  const n = LAND.n, height: Tex = eg.rawTexture({ size: [n, n], format: 'r32float', usage: TEX.READ | TEX.COPY_DST }, n * n * 4, 'images', 'gi');
  eg.raster.queue.writeTexture({ texture: height as GPUTexture }, Float32Array.from(HEIGHTS, (h) => h / 65535 * (LAND.max - LAND.min) + LAND.min), { bytesPerRow: n * 4 }, [n, n]);
  const heightTex = viewOf(height), place = new Shader(eg.raster, packs.place, 'place').kernel('place'), count = new Shader(eg.raster, packs.count, 'count').kernel('count');
  const plan = new GiWork(eg, packs.giplan, { models: C.models, pages: C.assets.map((a) => a.pages.length), base: s.base, draws: s.draws.length, parts: s.inst, balls: s.balls, size: s.size, voxel: 0.25, ratio: 4, mesh: s.mesh }, { cbox, slots, pinst, mats, heightTex, place: spot });
  await Promise.all([plan.ready, place.ready, count.ready]); plan.bind(pages, insts);
  const placed = place.bind({ placing: { buffer: placing }, packed: { buffer: packed }, models: { buffer: models }, insts: { buffer: insts }, heightTex });

  const counted = count.bind({ asked: { buffer: plan.asked }, took: { buffer: buf(16) } });
  const coloured = new Uint8Array(s.draws.length); let grounds = false, sun = '';
  /** the pages and plants that came and went since the last frame, onto the GPU */
  const sync = (): void => { const come = bring(); if (come.pages) plan.version.pages++; if (come.plants) plan.version.plants++; plan.slots = w.mesh.inst.pool.high; };
  /** the mean colours are found after the plan of a frame (gi-means.ts) */
  const colours = (): void => {
    if (!w.mesh.tex.size) return; let come = false;
    s.draws.forEach((d, i) => { if (coloured[i] || !((d.mat >= 0 && w.mesh.tex.has(d.mat)) || (d.tiles && C.rock))) return; coloured[i] = 1; come = true; eg.work.write(mats, i * 16, new Float32Array([0.2, 0.2, 0.2, 1])); });
    if (come) plan.version.draws++; if (!grounds) { grounds = true; plan.version.grounds++; }
  };
  const ROW = Math.ceil((PART.jobs + o.jobs * 16) / 256) * 256, back = buf(ROW * BACK, 1 | 8), held: Held = new Map(); let queue: Int32Array[] = [];
  const read = async (): Promise<Did[]> => {
    const out: Did[] = [], q = queue; queue = [];
    if (q.length) await eg.work.read(back, (bytes) => q.forEach((pageOf, k) => { const d = didOf(bytes, k * ROW, pageOf, o.jobs); keep(held, d); out.push(d); }));
    return out;
  };
  return { plan, held, sync, /** the frames since the last read */ read,
    /** a frame. Every BACK frames at the latest `read` takes what they did */
    frame(x: number, y: number, z: number, light = '', room = 0.5, each?: PassClock): boolean {
      sync(); const now = `${light} ${C.moves} ${w.mesh.version} ${w.mesh.placedVersion} ${w.mesh.tex.size}`; if (now !== sun) { sun = now; plan.version.light++; }
      plan.timed(each ?? null); const k = queue.length; queue.push(pageIn.slice());
      eg.work.now('gi plan', (c) => {
        each?.begin(); plan.record(c, x, y, z, room, room, room / 4); const p = c.compute(); p.use(count).runBy(counted, plan.go, GROUPS.level * 4); p.end();
        for (const [b, at, size] of [[plan.light, PART.light, SIZE.light], [plan.asked, PART.asked, 16], [plan.atWork, PART.atWork, SIZE.atWork], [plan.wipes, PART.wipes, 2048], [plan.jobs, PART.jobs, o.jobs * 16]] as const) if (size) c.copy(b, 0, back, k * ROW + at, size);
        if (each) c.time(each);
      });
      each?.read(); colours(); return queue.length === BACK;
    },
    /** until nothing is left to do. How many frames it took, and what they did */
    async rest(x: number, y: number, z: number, light = ''): Promise<Did[]> {
      const out: Did[] = []; for (;;) { while (!this.frame(x, y, z, light)); out.push(...await read()); if (out.slice(-3).every((d) => d.done && !d.finer)) return out; if (out.length > 20000) throw new Error('the plan on the GPU finds no rest'); }
    },
    /** the records of the plants */
    async records(): Promise<Float32Array> {
      const b = buf(o.plants * 48, 1 | 8); eg.work.now('records', (c) => c.copy(insts, 0, b, 0, o.plants * 48)); let l = new Float32Array(0); await eg.work.read(b, (x) => { l = new Float32Array(x.slice(0)); }); eg.free(b); return l;
    },
    close(): void { eg.freeOwner('gi'); } };
}
