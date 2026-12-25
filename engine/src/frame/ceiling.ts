// The frame's ceiling: a tier that names the GPU time its triangles and voxels may take (graph.ts Tier) gets a factor on the
// cluster cut's error bound that keeps the picture under it. Past a ceiling the factor goes up, so the cut takes coarser
// clusters and asks for fewer pages. It comes back down only while there is room for the step, so it does not swing.
// A tier without ceilings keeps the factor at exactly 1.

/** what a frame drew, read back, and what its cut asked of the page pool */
export interface FrameLoad {
  readonly triangles: number; readonly voxels: number;
  /** the pages the cut wants, with what they depend on: those that got a slot, those left out, and the slots */
  readonly pages: number; readonly leftOut: number; readonly slots: number;
  /** ms between two frames. A browser ends the page's GPU process when one submission runs for seconds */
  readonly ms: number;
}
export interface FrameCeiling { /** ms for the camera's triangles and voxels, by MS_PER_M */ readonly geometry: number; readonly ms: number }

/** the GPU's ms for a million of each: an iPhone on iOS 27.2.1, 593 x 1010, Safari and Chrome (2 to 9 M triangles 11 to 13.5, 2 to 24 M voxels 14.5 to 17) */
export const MS_PER_M = { triangles: 12, voxels: 15 } as const;

/** the factor's largest value, the share of a ceiling under which it comes down, and its step down */
const MOST = 8, ROOM = 0.7, DOWN = 0.95;

export class Governor {
  factor = 1;
  /** the largest share of a ceiling in the last reading (1: at it) */
  load = 0;
  #from = 0;
  constructor(readonly o: FrameCeiling | null) {}
  /** a reading of frame `frame`, taken at frame `now`: true when the factor changed. A reading of a frame from before the last change says
   *  nothing about the factor in force, and the pages of a coarser cut need some frames to be let go */
  read(l: FrameLoad, frame: number, now: number): boolean {
    if (!this.o || frame < this.#from) return false;
    this.load = Math.max((l.triangles * MS_PER_M.triangles + l.voxels * MS_PER_M.voxels) / 1e6 / this.o.geometry, l.ms / this.o.ms, l.leftOut > 0 ? 1 + l.leftOut / l.slots : Math.min(1, l.pages / l.slots));
    // a cut at twice the bound draws between a half and a quarter
    const was = this.factor;
    if (this.load > 1) this.factor = Math.min(MOST, was * Math.min(1.5, Math.max(1.03, Math.sqrt(this.load))));
    else if (this.load < ROOM && was > 1) this.factor = Math.max(1, was * DOWN);
    if (this.factor === was) return false;
    this.#from = now + 8; return true;
  }
}
