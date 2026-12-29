// The small scenes of the frame record (design record 0113, step 2), made here in memory: no file of a store, and no picture.
// `on` has each feature of the renderer but still water, `pool` is `on` with a pool, and `off` has the ground and one model of mesh files, and nothing else.
import { GEO_FORMAT, INST_MAGIC, PAGE_MAGIC, STORE_FORMAT } from '../../src/store/contract.ts';
import { TILE_FORMAT, TILE_MAGIC } from '../../src/store/tiles.ts';
import { xxh32 } from '../../src/store/checksum.ts';
import { encodeHeight } from '../../src/store/plants.ts';
import { NW } from '../../src/units/meshes.ts';
import { placeTable, plainPage } from '../cave_scene.ts';
import { concat, modelOf } from '../rock_store.ts';

type V3 = [number, number, number];
export type Files = Map<string, Uint8Array>;
const text = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

/** the head of a PNG file: the stand-in reads its two sizes and no more */
function picture(w: number, h: number, mark: number): Uint8Array {
  const b = new Uint8Array(40), v = new DataView(b.buffer);
  b.set([137, 80, 78, 71, 13, 10, 26, 10]); v.setUint32(8, 13); b.set(new TextEncoder().encode('IHDR'), 12); v.setUint32(16, w); v.setUint32(20, h); v.setUint32(36, mark); return b;
}
/** the triangles of a box, `n` strips a side */
function box(lo: V3, hi: V3, n: number): [V3, V3, V3][] {
  const out: [V3, V3, V3][] = [];
  for (let a = 0; a < 3; a++) for (const s of [0, 1]) for (let i = 0; i < n; i++) {
    const u = (a + 1) % 3, w = (a + 2) % 3, at = (x: number, y: number): V3 => { const p: V3 = [0, 0, 0]; p[a] = s ? hi[a]! : lo[a]!; p[u] = lo[u]! + (hi[u]! - lo[u]!) * x; p[w] = lo[w]! + (hi[w]! - lo[w]!) * y; return p; };
    const p = at(i / n, 0), q = at((i + 1) / n, 0), r = at((i + 1) / n, 1), t = at(i / n, 1);
    out.push(s ? [p, q, r] : [p, r, q], s ? [p, r, t] : [p, t, r]);
  }
  return out;
}
/** a coarse page over a fine one: the coarse clusters stand for the fine ones up to `err` metres. `voxel`: the coarse page is one cluster of one brick */
function pages(id: string, lo: V3, hi: V3, err: number, voxel: boolean, files: Files) {
  const coarse = plainPage(box(lo, hi, 1)), fine = plainPage(box(lo, hi, 8)), c = new DataView(coarse.bytes.buffer), f = new DataView(fine.bytes.buffer), mid = lo.map((v, k) => (v + hi[k]!) / 2), r = Math.hypot(...lo.map((v, k) => hi[k]! - v)) / 2;
  for (let k = 0; k < coarse.clusters; k++) { c.setFloat32(16 + k * 64 + 16, err, true); c.setUint32(16 + k * 64 + 40, 1, true); }
  for (let k = 0; k < fine.clusters; k++) { [...mid, r, err].forEach((v, i) => f.setFloat32(16 + k * 64 + 20 + i * 4, v, true)); }
  let root = coarse.bytes, n = coarse.clusters;
  if (voxel) {
    n = 1; root = new Uint8Array(16 + 64 + 16 + 64 * 4); const v = new DataView(root.buffer), at = 80;
    v.setUint32(0, PAGE_MAGIC, true); v.setUint32(4, 1, true); v.setUint32(8, 1, true); v.setUint32(12, root.length, true);
    [...mid, r, err, ...mid, r, 3.4e38].forEach((x, k) => v.setFloat32(16 + k * 4, x, true));
    [1, at, at + 16, 1 | (1 << 24)].forEach((x, k) => v.setUint32(16 + 40 + k * 4, x, true));
    v.setUint32(at + 8, 0xffffffff, true); v.setUint32(at + 12, 0xffffffff, true); for (let k = 0; k < 64; k++) v.setUint32(at + 16 + k * 4, 0x8080 + k, true);
  }
  files.set(`/store/${id}/root.bin`, root); files.set(`/store/${id}/0.bin`, fine.bytes);
  return { step: fine.step, lo: fine.lo, pages: [{ p: `${id}/root.bin`, n: root.length, clusters: n, levels: [1, 1], deps: [] }, { p: `${id}/0.bin`, n: fine.bytes.length, clusters: fine.clusters, levels: [0, 0], deps: [0] }] };
}
/** an asset of the catalog: its two pictures at two sizes */
function material(id: string, files: Files, alpha: boolean, more: object = {}) {
  const S = 1024, F = 128, first = [picture(F, F, 1), picture(2 * F, F * 1.5, 2)], c = picture(S, S, 3), n = picture(2 * S, S * 1.5, 4);
  files.set(`/store/${id}/first.bin`, concat(first)); files.set(`/store/${id}/c.png`, c); files.set(`/store/${id}/n.png`, n);
  return { files: [{ p: `${id}/first.bin`, n: 80 }, { p: `${id}/c.png`, n: 40 }, { p: `${id}/n.png`, n: 40 }], materials: [{ name: `${id}_0`, size: S, alpha, double: alpha, texel_mm: 4, cutoff: alpha ? 0.5 : 0, first: { f: 0, size: F, c: [0, 40], n: [40, 40] }, c: 1, n: 2, d: -1, ...more }] };
}
const UVO = [0, 0, 1, 1], N = 33, SIZE = 64;
/** `n` vertices of 12 bytes, at most 256 and each of them zero, as a stream of meshoptimizer: two bits for each sixteen of a byte's plane, then the first vertex */
const vertices = (n: number): Uint8Array => { const b = new Uint8Array(1 + 12 * Math.ceil(Math.ceil(n / 16) / 4) + 32); b[0] = 0xa0; return b; };
/** `n` triangles with three new vertices each, as a stream of meshoptimizer: a code for each, then the table of the codes */
const triangles = (n: number): Uint8Array => { const b = new Uint8Array(1 + n + 16); b[0] = 0xe0; b.fill(0xf0, 1, 1 + n); return b; };
/** a model of two mesh files, one for each level of detail */
function stone(files: Files) {
  const m = material('stone', files, false), lods = [48, 12].map((n, k) => {
    const v = vertices(n * 3), t = triangles(n), b = concat([v, t]); files.set(`/store/stone/${k}.bin`, b); m.files.push({ p: `stone/${k}.bin`, n: b.length }); return { nv: n * 3, ni: n * 3, f: 3 + k, v: [0, v.length], i: [v.length, t.length] };
  });
  const model = modelOf('stone', [-0.5, 0, -0.5], [0.5, 1, 0.5], [{ mat: 0, uvo: UVO }]); return { kind: 'plant', ...m, models: [{ ...model, nlod: 2, parts: [{ ...model.parts[0]!, lods }] }] };
}
function heights(files: Files) {
  const h = Uint16Array.from({ length: N * N }, (_, i) => 20000 + Math.round(4000 * Math.sin((i % N) / 5) * Math.cos(Math.floor(i / N) / 6))), b = encodeHeight(h, N); files.set('/height.bin', b);
  return { file: { p: 'height.bin', n: b.length }, n: N, min: 0, max: 6 };
}
const params = { cls: 'rock', smin: 1, smax: 1, lean: 0, sink: 0, far: 300, shadow: 100, thin: 1, sway: 0, flutter: 0, through: 0, cover: 0 };
const base = (files: Files) => ({ format: 'engine-scene/1' as const, store: './store', terrain: { size: SIZE, height: heights(files), grounds: ['ground'] }, sun: { dir: [0.5, 0.7, 0.3] as V3, color: [2.6, 2.3, 1.9, 0.6] as const }, views: { front: { pos: [0, 5, 16] as V3, yaw: 0, pitch: -0.1 } }, firstView: 'front' });
const ground = (files: Files) => ({ kind: 'ground', metres: 2, tall: 0.02, ...material('ground', files, false) });
const catalog = (files: Files, assets: object) => files.set('/store/catalog.json', text({ format: STORE_FORMAT, assets }));

function off(): Files {
  const files: Files = new Map(); catalog(files, { ground: ground(files), stone: stone(files) });
  const doc = { ...base(files), name: 'off', meshes: [{ id: 'stone/stone', params }], instances: [{ kind: 'list', items: [[0, 2, 0, 0, 1, 0.5], [0, -2, 1, 0.3, 1, 0.2]] }], sky: { fog: 0.0001 }, exposure: { fixed: 1 } };
  files.set('/scene.json', text(doc)); return files;
}
function on(more: object = {}): Files {
  const files: Files = new Map(), lo: V3 = [-1, 0, -1], hi: V3 = [1, 3, 1], rock = pages('rock', lo, hi, 0.05, false, files), bush = pages('bush', lo, hi, 0.2, true, files);
  const at = placeTable([[0, 0, 0, 1], [3, 0.5, -2, 0.6]].map(([x, y, z, s]) => ({ piece: 'rock', p: [x!, y!, z!], q: [0, 0.6, 0, 0.8], s: s! })), 1, lo, hi); files.set('/store/rock/places.bin', at.bytes);
  if (new DataView(at.bytes.buffer).getUint32(0, true) !== INST_MAGIC) throw new Error('the table of places has another head');
  const part = (model: string, alpha = false) => ({ model, part: 0, mat: 0, alpha, uvo: UVO });
  files.set('/store/geo.json', text({ format: GEO_FORMAT, assets: {
    rock: { id: 'rock', ...rock, parts: [{ ...part(''), lib: 1, matPart: 0 }, part('rock')], assembly: { models: [{ model: 'rock', part: 0, inst: { p: 'rock/places.bin', n: at.bytes.length, count: at.count, cells: 0, lo: at.lo, size: at.size } }] } },
    bush: { id: 'bush', ...bush, parts: [part('bush', true)] },
  } }));
  const big: [V3, V3] = [[-2, 0, -4], [5, 4, 2]];
  catalog(files, { ground: ground(files), stone: stone(files), rock: { kind: 'plant', ...material('rock', files, false), models: [modelOf('rock', ...big, [{ mat: 0, uvo: UVO }])] }, bush: { kind: 'plant', ...material('bush', files, true), models: [modelOf('bush', lo, hi, [{ mat: 0, uvo: UVO }])] } });
  // the tiles: a piece of two levels, and one of one tile that repeats
  const head = (mark: number, side: number) => ({ b: btoa(String.fromCharCode(...picture(side, side, mark))), at: [24, 28] }), tile = (id: string, p: string) => { const b = new Uint8Array(24), v = new DataView(b.buffer); v.setUint32(0, TILE_MAGIC, true); v.setUint32(8, 4, true); v.setUint32(12, (1 << 28 | 4) >>> 0, true); v.setUint32(16, xxh32(new TextEncoder().encode(id + p)), true); v.setUint32(4, xxh32(b.subarray(8)), true); files.set(`/tiles/${id}/t/${p}.bin`, b); return b.length; };
  const four = ['0/0_0', '0/0_1', '0/1_0', '0/1_1'].map((p) => tile('rock', p)), look = { metres: 4, rough: 0.8, mean: [0.3, 0.2, 0.1] };
  files.set('/tiles/tex.json', text({ format: TILE_FORMAT, tile: 512, edge: 8, heads: [head(5, 528), head(6, 528), head(7, 264)], assets: { rock: { size: 1024, ...look, bytes: [four, [tile('rock', 'root')]] }, fine: { size: 512, ...look, bytes: [[tile('fine', 'root')]] } } }));
  const paint = picture(64, 64, 8); files.set('/paint.png', paint);
  const b = base(files), doc = { ...b, name: 'on', ...more, terrain: { ...b.terrain, sand: { seed: 11, ripples: 1, gravel: 1, grain: 1, crust: 0.5, patches: 1, damp: 0.5, relief: 1 } },
    meshes: ['rock', 'bush', 'stone'].map((m) => ({ id: `${m}/${m}`, params: m === 'bush' ? { ...params, sway: 0.2, flutter: 0.02, through: 0.3, cover: 0.5 } : params })),
    instances: [{ kind: 'list', items: [[0, 0, 0, 0, 1, 0.5], [1, -5, 0, 0, 1, 0.5], [2, -2, 6, 0.3, 1, 0.2]] }, { kind: 'scatter', meshes: [1, 2], count: 40, seed: 3, area: [-30, -30, 30, 0] }],
    sky: { fog: 0.001, air: { density: 0.02, uneven: 0.5, motes: 1, drift: [0.1, 0, 0], bodies: [{ at: [0, 3, 0], size: [4, 2, 4], density: 0.05 }] } }, geometry: { index: 'store/geo.json', slots: 64 }, exposure: { min: 0.5, max: 4, local: { contrast: 0.5, shade: 0.5, light: 0.5, detail: 1 } },
    textures: { index: 'tiles/tex.json', slots: 16, tint: { rock: [1.1, 1, 0.9, 1] }, detail: { piece: 'fine', metres: 1, assets: { rock: 1 } } },
    weather: { dust: { amount: 0.5 }, foot: { height: 0.5 }, drips: { amount: 0.5, color: [0.1, 0.1, 0.1] }, relief: { rock: [1, 1, 1] }, painting: { file: { p: 'paint.png', n: paint.length }, at: [0, 2, 1], yaw: 0, size: [1, 1], depth: 0.5 } }, ...more };
  files.set('/scene.json', text(doc)); return files;
}
export const SCENES: Readonly<Record<'on' | 'off' | 'steam' | 'pool' | 'both', { readonly files: () => Files; readonly render: object }>> = {
  on: { files: () => on(), render: { gi: 1, smooth: 'taa', bloom: 0.1 } }, steam: { files: () => on({ steam: { pool: { outline: [[-3, 4], [3, 4], [3, 9], [-3, 9]], height: 3 } } }), render: { gi: 1, smooth: 'msaa', bloom: 0.1 } }, both: { files: () => on({ pools: [{ at: [0, 3, 6.5], size: [8, 7] }], steam: { pool: { outline: [[-3, 4], [3, 4], [3, 9], [-3, 9]], height: 3 } } }), render: { gi: 1, smooth: 'taa', bloom: 0.1 } }, off: { files: off, render: { gi: 0, smooth: 'none', shadows: 0, bloom: 0, air: 0, adapt: -1 } },
  pool: { files: () => on({ name: 'pool', pools: [{ at: [0, 2.2, -2], size: [12, 9], absorb: [0.47, 0.06, 0.03], scatter: [0.02, 0.05, 0.05], ripple: { height: 0.002, length: 0.4 } }] }), render: { gi: 1, smooth: 'taa', bloom: 0.1 } },
};
const float = (v: number): number => new Uint32Array(Float32Array.of(v).buffer)[0]!;
const pagesOf = (d: Uint8Array<ArrayBuffer>): void => { new Float32Array(d.buffer).fill(4, 0, (d.length - 59 * 4) / 4); };
const tilesOf = (d: Uint8Array<ArrayBuffer>): void => { new Uint32Array(d.buffer).fill(16 * 160000, 0, 3); };
const meshesOf = (d: Uint8Array<ArrayBuffer>): void => { const w = new Uint32Array(d.buffer), near = ~float(5) >>> 0; for (let i = 0; i < w.length; i += NW) w.set([8, near, near, 8, near, near], i); };
/** what the GPU writes for the small scenes: the camera asks for each page of clusters, three fine tiles and the finest mesh files, from five metres away */
export const ANSWERS: readonly (readonly [string, (data: Uint8Array<ArrayBuffer>) => void])[] = [0, 1].flatMap((k) => [['wanted back ' + k, pagesOf] as const, ['tile wishes back ' + k, tilesOf] as const, ['needs back ' + k, meshesOf] as const]);
