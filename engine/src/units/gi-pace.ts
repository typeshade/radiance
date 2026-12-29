// The pace of the indirect light (docs/gi.md, The plan on the GPU).

/** How much work a frame may do: as much as takes `ms` on this GPU in this scene, by the times of the last frames. A slow frame counts at
 *  once and is forgotten slowly. Before the first time is known, and on a GPU that gives none, it is `start` of a unit (gi.ts WORK), and never less
 *  than `least` or more than `most`. A frame with less work than `small` says little: what is there in each frame is most of its time */
export class Pace {
  room: number; #each = 0;
  constructor(readonly ms = 1.7, readonly start = 0.5, readonly least = 0.25, readonly most = 3, readonly small = 0.2) { this.room = start; }
  seen(ms: number, work: number): void {
    if (work < this.small) return;
    const each = ms / work; this.#each = Math.max(each, this.#each + (each - this.#each) * 0.05); this.room = Math.min(Math.max(this.ms / this.#each, this.least), this.most);
  }
}
