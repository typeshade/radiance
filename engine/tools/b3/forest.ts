// The forest's store of one geometry path, offline: every asset that is not a tree built from parts (those:
// tools/b3/export_parts.py, forest_trees.json and tools/hero/build.ts), from its LOD 0 in the store.
// usage: bun tools/b3/forest.ts <out dir> [asset ...]     (writes <out>/<asset>/p<k>.bin and <out>/<asset>.json)
// - solid parts (rock, wood, bark): the hierarchy of build.ts with a level at a quarter of the triangles, voxels above it
// - leaves (materials with alpha): the piece levels of tools/hero/pieces.ts, then voxel levels from the size where they
//   cost half of the triangles. Their coverage is fitted to the outline of the alpha-tested source (tools/hero/cover.ts)
// - a voxel level's error is one voxel edge (record flag 32)
// - the grid's step is a power of two of a metre near the store's own quantisation (tools/bake_geo.py STEP), not the box over
//   65,536: finer bits hold nothing and cost bytes. The page codec stores what is left (src/store/page-codec.ts)
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildPart, clusterBytes, extraFlags, Mesh, packAsset, uniqueKey, type Cluster, type Group, type PartOpts } from './build.ts';
import { enclose, setStoreAssets, texture, voxelContext, voxelize, type VoxCluster, type VoxCtx } from './voxel.ts';
import { decodeLod, HEADER, loadCatalog, morton3, PAGE_BYTES, ROOT_ERR, STORE, type AssetRec, type Catalog, type MaterialRec, type PartRec } from './lib.ts';
import { pieceLevels } from '../hero/pieces.ts';
import { fitLevel, trueCover } from '../hero/cover.ts';

/** metres a grid step by the model's kind: about half of the store's own */
const STEP: Record<string, number> = { tree: 2 ** -11, small: 2 ** -11, plant: 2 ** -12, grass: 2 ** -12, rock: 2 ** -11, wood: 2 ** -11 };
const SOLID: PartOpts = { group: 8, keep: 0.25, stall: 0.6, voxelErr: 1, share: true };
/** the errors of a leaf's triangle levels, metres */
const LEAF = (process.env['F_LEAF'] ?? '4').split(',').map((x) => Number(x) / 1000);
const FLAG_EDGE_ERR = 32, GROUP_BYTES = PAGE_BYTES - HEADER - 2048;

/** the voxel levels over the clusters `cur` of a leaf part, until one cluster is left. Each group takes the smallest edge over
 *  its members' error whose voxels cost at most half of them. Returns the voxel clusters by level edge (grid steps, log 2) */
function voxelTop(M: Mesh, ctx: VoxCtx, part: number, C: Cluster[], G: Group[], groups0: number[][], level0: number): Map<number, VoxCluster[]> {
  const by = new Map<number, VoxCluster[]>(); let groups = groups0, level = level0, fine = -1;
  for (;;) {
    const next: number[] = [];
    for (const mem of groups) {
      const all = new Set<number>(); for (const c of mem) for (const i of C[c]!.smp ?? []) all.add(i); if (!all.size) { next.push(...mem); continue; }
      const idx = Int32Array.from(all), e0 = Math.max(...mem.map((c) => C[c]!.ownErr)), bytes = mem.reduce((s, c) => s + clusterBytes(C[c]!), 0);
      let s = Math.max(0, Math.floor(Math.log2(Math.max(e0, 1e-9) / M.step)) + 1), made = false;
      for (; s < 15 && !made; s++) {
        const pv = voxelize(ctx.S, idx, s, M, false, fine < 0 ? s : Math.min(fine, s)), b = pv.reduce((x, p) => x + 64 + p.vox.bytes.length, 0); if (!pv.length) break;
        if (b > 0.5 * bytes && !(pv.length === 1 && pv[0]!.vox.nBricks <= 2)) continue;
        const edge = M.step * 2 ** s, gs = enclose(mem.map((c) => C[c]!.own), edge * Math.sqrt(3)), err = uniqueKey(G, gs, Math.max(edge, e0 * 1.0001)), gid = G.length, prods: number[] = [];
        for (const p of pv) { const c: Cluster = { tris: new Int32Array(0), level: level + 1, own: gs, ownErr: err, par: null, parErr: ROOT_ERR, memberOf: -1, src: gid, part, voxel: p.vox, smp: p.smp }; extraFlags.set(c, FLAG_EDGE_ERR); prods.push(C.length); C.push(c); let l = by.get(s); if (!l) by.set(s, l = []); l.push(p.vox); }
        for (const c of mem) { C[c]!.par = gs; C[c]!.parErr = err; C[c]!.memberOf = gid; }
        G.push({ members: mem, products: prods, sphere: gs, err, level, how: 'voxel', part }); next.push(...prods); made = true;
      }
      if (!made) next.push(...mem);
    }
    if (fine < 0 && by.size) fine = Math.min(...by.keys());
    if (next.length <= 1 || next.length === groups.flat().length && next.every((c) => groups.some((g) => g.includes(c)))) return by;
    // the next groups: the clusters along the Morton order, at most eight and a page
    const cen = next.map((c) => C[c]!.own), lo = [0, 1, 2].map((a) => Math.min(...cen.map((s) => s[a]!))), ext = Math.max(1e-9, ...[0, 1, 2].map((a) => Math.max(...cen.map((s) => s[a]!)) - lo[a]!));
    const order = next.map((c) => [c, morton3(...([0, 1, 2].map((a) => Math.floor((C[c]!.own[a]! - lo[a]!) / ext * 1023)) as [number, number, number]))] as const).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    groups = []; let bytes = 0; for (const [c] of order) { const b = clusterBytes(C[c]!), l = groups[groups.length - 1]; if (l && l.length < 8 && bytes + b <= GROUP_BYTES) { l.push(c); bytes += b; } else { groups.push([c]); bytes = b; } }
    level++;
  }
}

/** the triangles of a part that its texture leaves: cut into pieces of at most `size` metres, without those whose middle is
 *  under the material's cutoff (nine numbers each) */
function solidTriangles(M: Mesh, T: Int32Array, p: PartRec, mat: MaterialRec, A: AssetRec, size: number): Float32Array {
  const tex = texture(`${STORE}/assets/${A.files[mat.c]!.p}`), out: number[] = [], cut = (mat.cutoff ?? 0.5) * 255;
  for (let t = 0; t < T.length; t += 3) {
    const v = [T[t]!, T[t + 1]!, T[t + 2]!], P = v.map((x) => [0, 1, 2].map((a) => M.pidP[M.vpid[x]! * 3 + a]!)), U = v.map((x) => [0, 1].map((a) => p.uvo[a]! + M.vuv[x * 2 + a]! / p.umax * p.uvo[a + 2]!));
    const L = Math.max(...[0, 1, 2].map((k) => Math.hypot(...[0, 1, 2].map((a) => P[k]![a]! - P[(k + 1) % 3]![a]!)))), n = Math.min(64, Math.max(1, Math.ceil(L / size)));
    const at = (Q: number[][], i: number, j: number) => Q[0]!.map((x, a) => x + (Q[1]![a]! - x) * i / n + (Q[2]![a]! - x) * j / n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n - i; j++) for (const c of j < n - i - 1 ? [[[i, j], [i + 1, j], [i, j + 1]], [[i + 1, j], [i + 1, j + 1], [i, j + 1]]] : [[[i, j], [i + 1, j], [i, j + 1]]]) {
      const [mu, mv] = [0, 1].map((a) => c.reduce((s, [x, y]) => s + at(U, x!, y!)[a]!, 0) / 3) as [number, number];
      const x = Math.min(tex.w - 1, Math.floor((mu - Math.floor(mu)) * tex.w)), y = Math.min(tex.h - 1, Math.floor((mv - Math.floor(mv)) * tex.h));
      if (tex.px[(y * tex.w + x) * 4 + 3]! >= cut) for (const [a, b] of c) out.push(...at(P, a!, b!));
    }
  }
  return Float32Array.from(out);
}

export async function buildForest(cat: Catalog, id: string, outDir: string, over: { solid?: PartOpts; leaf?: number[]; step?: number } = {}) {
  const A = cat.assets[id]!, models = A.models ?? [], t0 = performance.now(); setStoreAssets(STORE + '/assets');
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const m of models) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a]!, m.lo[a]!); hi[a] = Math.max(hi[a]!, m.lo[a]! + m.size[a]!); }
  const kind = (models[0] as unknown as { kind: string }).kind, step = Math.max(over.step ?? STEP[kind]!, Math.max(...lo.map((l, a) => hi[a]! - l)) / 65535);
  const C: Cluster[] = [], G: Group[] = [], meshes: Mesh[] = [], parts: Record<string, unknown>[] = [], figs: Record<string, unknown>[] = [];
  for (const m of models) for (const [pi, p] of m.parts.entries()) {
    const mat = A.materials[p.mat]!, l0 = p.lods[0]; if (!l0?.ni) continue; if (p.cards) throw new Error(`${id} ${m.name}: leaf cards are for a tree built from parts`);
    const M = new Mesh(lo, step), part = parts.length; meshes[part] = M;
    const S = await decodeLod(A, m, l0), vmap = new Int32Array(S.nv), out: number[] = [], seen = new Set<string>();
    for (let i = 0; i < S.nv; i++) { const q = [0, 1, 2].map((a) => Math.min(65535, Math.max(0, Math.round((S.pos[i * 3 + a]! - lo[a]!) / step)))); vmap[i] = M.vertex(M.pidOf(q[0]!, q[1]!, q[2]!), S.oct[i]!, S.uv[i * 2]!, S.uv[i * 2 + 1]!); }
    for (let t = 0; t < S.idx.length; t += 3) {
      const v = [vmap[S.idx[t]!]!, vmap[S.idx[t + 1]!]!, vmap[S.idx[t + 2]!]!], q = v.map((x) => M.vpid[x]!); if (q[0] === q[1] || q[1] === q[2] || q[0] === q[2]) continue;
      const r = q.indexOf(Math.min(...q)), key = [q[r], q[(r + 1) % 3], q[(r + 2) % 3]].join(','); if (seen.has(key)) continue; seen.add(key); out.push(...v);
    }
    const T = Int32Array.from(out), ctx = await voxelContext(cat, id, m, p, mat, M, T, part), c0 = C.length, note: Record<string, unknown> = {};
    if (mat.alpha) {
      const leaf = over.leaf ?? LEAF, pc = pieceLevels(M, T, part, C, G, { errs: leaf, floor: 0, double: true, groupBytes: GROUP_BYTES });
      for (const b of pc.blocks) { const l: number[] = []; for (const k of b.pieces) { const s = pc.pieces[k]!; for (let i = 0; i < s.length; i += 3) l.push(...(ctx.triSamples.get(`${s[i]},${s[i + 1]},${s[i + 2]}`) ?? [])); } b.clusters.forEach((c, i) => { C[c]!.smp = Int32Array.from(i ? [] : l); }); }
      const by = voxelTop(M, ctx, part, C, G, pc.blocks.map((b) => b.clusters), leaf.length), truth = trueCover(solidTriangles(M, T, p, mat, A, 0.004), 0.003);
      note['levels'] = pc.levels; note['cover'] = [...by].sort((a, b) => a[0] - b[0]).map(([s, v]) => { const f = fitLevel(v, lo, step, truth, undefined, 4); return { mm: step * 2 ** s * 1000, voxels: v.reduce((x, c) => x + (c.bytes.length - c.brickBytes) / 4, 0), before: f.before, after: f.after, gain: f.gain }; });
    } else { const r = buildPart(M, T, part, C, G, ctx, false, over.solid ?? SOLID); note['levels'] = r.levels; note['roots'] = r.roots.length; }
    parts.push({ model: m.name, part: pi, mat: p.mat, alpha: !!mat.alpha, voxel: !!mat.alpha, uvo: [p.uvo[0]!, p.uvo[1]!, p.uvo[2]! * 65535 / p.umax, p.uvo[3]! * 65535 / p.umax] });
    const mine = C.slice(c0), sum = (f: (c: Cluster) => boolean) => mine.reduce((s, c) => s + (f(c) ? clusterBytes(c) : 0), 0);
    figs.push({ model: m.name, part: pi, triangles: T.length / 3, finest: sum((c) => c.level === 0), coarser: sum((c) => c.level > 0 && !c.voxel), voxels: sum((c) => !!c.voxel), roots: mine.filter((c) => c.memberOf < 0).length, ...note });
  }
  const pk = packAsset(id, C, G, meshes, lo, step, outDir, true);
  return { rec: { id, step, lo, parts, pages: pk.pagesJson, root: pk.rootPage, roots: pk.rootPages }, figures: { id, step, parts: figs, clusters: C.length, pages: pk.slots, raw: pk.raw, stored: pk.stored, ms: Math.round(performance.now() - t0) } };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('tools/b3/forest.ts')) {
  const [out = 'out/f1/t', ...ids] = process.argv.slice(2), cat = loadCatalog(); mkdirSync(out, { recursive: true });
  const all = ids.length ? ids : Object.keys(cat.assets).filter((k) => { const m = cat.assets[k]!.models ?? []; return m.length && !m.some((x) => x.parts.some((p) => p.cards)); });
  let raw = 0, stored = 0;
  for (const id of all) {
    const r = await buildForest(cat, id, out); writeFileSync(`${out}/${id}.json`, JSON.stringify(r)); raw += r.figures.raw; stored += r.figures.stored;
    const s = (k: string) => r.figures.parts.reduce((x, p) => x + (p[k] as number), 0);
    console.log(`${id}: ${s('triangles')} triangles, ${r.figures.clusters} clusters, finest ${s('finest')} B, coarser ${s('coarser')} B, voxels ${s('voxels')} B, roots ${s('roots')}, ${r.figures.pages} pages, ${r.figures.raw} B, stored ${r.figures.stored} B, ${r.figures.ms} ms`);
  }
  console.log(`all: ${raw} B, stored ${stored} B`);
}
