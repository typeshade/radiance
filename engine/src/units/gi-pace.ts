// The pace of the indirect light (docs/gi.md, The plan on the GPU).

/** How much work a frame may do: as much as takes MS on this GPU in this scene, by the times of the last frames. A slow frame counts at
 *  once and is forgotten slowly. Before the first time is known, and on a GPU that gives none, it is half of a unit (gi.ts WORK), and never more than MOST. */
const MS = 1.7, MOST = 3;
export class Pace {
  room = 0.5; #each = 0;
  seen(ms: number, work: number): void {
    if (work < 0.2) return;   // (such a frame says little: the light's own passes are most of it)
    const each = ms / work; this.#each = Math.max(each, this.#each + (each - this.#each) * 0.05); this.room = Math.min(Math.max(MS / this.#each, 0.25), MOST);
  }
}
