// The mean colours of the materials and of the grounds, for the voxels of the indirect light (docs/gi.md, What a voxel holds).
import type { EngineGpu } from '../gpu/device.ts';
import type { Buf, Smp, View } from '../gpu/handles.ts';
import type { Commands, Kernel } from '../gpu/work.ts';
import type { ClusterRaster } from './clusters.ts';
import { Means } from './means.ts';
import type { MeshRaster } from './meshes.ts';

/** bytes a run of a kernel in its buffer */
export const RUN = 256;

export class GiMeans {
  readonly #taken: Means<string>;
  /** draws: the records of the draws in `mats`. Those of the grounds follow them. runs: a run of the kernel `mean` for each record */
  constructor(readonly eg: EngineGpu<'texprep'>, readonly mesh: MeshRaster, readonly clusters: ClusterRaster | null, readonly kernel: Kernel, readonly runs: Buf, readonly mats: Buf, readonly draws: number, readonly ground: () => { readonly view: View; readonly n: number }, readonly smp: Smp) { this.#taken = new Means(eg, 'gi', draws + ground().n); }
  /** a frame begins. True: a mean whose images were read as empty is to be taken again */
  begin(): boolean { return this.#taken.begin(); }
  /** after the frame's submit */
  afterSubmit(): void { this.#taken.afterSubmit(); }

  /** the mean colours of the materials and grounds whose images have come. 1: one of a draw came, 2: one of a ground */
  come(work: Commands): number {
    const G = this.ground(), todo: { key: string; at: number; color: View | null; layer: number }[] = [], any = [...this.mesh.tex.values()][0]?.color; if (!any) return 0;
    // the rocks with texture tiles name their mean colour, with the scene's tint on it (units/tiles.ts)
    let come = false;
    this.clusters?.draws.forEach((d, i) => {
      const key = 'draw ' + i, m = d.tiles && this.#taken.wants(key) ? this.clusters!.rockMean(i) : null, t = d.mat >= 0 ? this.mesh.tex.get(d.mat) : undefined;
      if (m) { come = true; this.#taken.done(key); this.eg.work.write(this.mats, i * 16, new Float32Array([m[0]!, m[1]!, m[2]!, 1])); } else if (t) todo.push({ key, at: i, color: t.color, layer: 0 });
    });
    for (let i = 0; i < G.n; i++) todo.push({ key: 'ground ' + i, at: this.draws + i, color: null, layer: i });
    const now = todo.filter((t) => this.#taken.wants(t.key)); if (now.length) this.#mean(work, now, any, G.view);
    return (come || now.some((t) => t.color) ? 1 : 0) + (now.some((t) => !t.color) ? 2 : 0);
  }
  #mean(work: Commands, now: readonly { key: string; at: number; color: View | null; layer: number }[], any: View, ground: View): void {
    const P = this.kernel, cp = work.compute('gi means').use(P);
    for (const t of now) {
      this.eg.work.write(this.runs, t.at * RUN, new Uint32Array([t.at, t.color ? 0 : 1, t.layer, 0]));
      cp.bind(P.bind({ run: { buffer: this.runs, offset: t.at * RUN, size: 16 }, mats: { buffer: this.mats }, colorTex: t.color ?? any, groundTex: ground, smp: this.smp }, 'gi mean')).over(1);
    }
    cp.end();
    for (const t of now) this.#taken.ask(work, t.key, this.mats, t.at * 16);
  }
}
