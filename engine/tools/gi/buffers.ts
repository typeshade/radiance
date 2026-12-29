// A scene of world.ts in the buffers that the plan of the indirect light reads, kept up to date as the scene changes. For a real device (gpu.ts) and
// for the one that runs the kernels on the CPU (cpu.ts).
import type { EngineGpu } from '../../src/gpu/device.ts';
import type { Buf } from '../../src/gpu/handles.ts';
import { recordOf, type Run, type World } from './world.ts';

const PAGE = 65536, REC = 16, STORE = 128 | 8, SPARE = 4;
/** o.slots: page slots, o.plants: slots of plants. plants: stands a run up (absent: with the records of recordOf, rounded to 32 bits) */
export function buffersOf(eg: Pick<EngineGpu<'texprep'>, 'buffer' | 'work'>, w: World, o: { readonly slots: number; readonly plants: number }, plants?: (r: Run) => void) {
  const s = w.spec, C = w.clusters, buf = (label: string, n: number, use = STORE): Buf => eg.buffer(n, use, 'images', 'gi', label);
  const pages = buf('scene pages', o.slots * PAGE), cbox = buf('scene boxes', o.slots * 128 * 32), slots = buf('scene slots', s.pages.length * 4), insts = buf('scene plants', o.plants * 48, STORE | SPARE);
  const pinst = buf('scene parts', Math.max(s.inst.byteLength, 16)); if (s.inst.length) eg.work.write(pinst, 0, s.inst);
  /** page slot + 1 by page, as the device has it, and the page of each slot */
  const here = new Uint32Array(s.pages.length), pageIn = new Int32Array(o.slots).fill(-1), runs = new Set<Run>(); let first = true;
  return { pages, cbox, slots, insts, pinst, pageIn,
    /** what came and went since the last call goes to the device. Whether it was a page, and whether it was a plant */
    sync(): { pages: boolean; plants: boolean } {
      let turned = first, moved = false; first = false;
      s.pages.forEach((p, g) => {
        const to = C.usable[g] ? C.slot[g]! + 1 : 0; if (to === here[g]) return; here[g] = to; turned = true; if (!to) return; pageIn[to - 1] = g;
        const a = new Uint32Array(4 + p.rec.length); a[1] = p.rec.length / REC; a.set(p.rec, 4); eg.work.write(pages, (to - 1) * PAGE, a); eg.work.write(cbox, (to - 1) * 128 * 32, p.box);
      });
      if (turned) eg.work.write(slots, 0, here);
      for (const r of runs) if (!w.mesh.runs.has(r)) { runs.delete(r); eg.work.write(insts, r.first * 48, new Float32Array(r.count * 12)); moved = true; }
      for (const r of w.mesh.runs) if (!runs.has(r)) {
        runs.add(r); moved = true; if (r.first + r.count > o.plants) throw new Error('more plants than slots');
        if (plants) plants(r); else eg.work.write(insts, r.first * 48, Float32Array.from(Array.from({ length: r.count }, (_, i) => recordOf(w, r, i)).flat()));
      }
      return { pages: turned, plants: moved };
    } };
}
