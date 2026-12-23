// What a view asks of a cluster store, per asset, without a GPU: the camera's cut of shaders/clusters.shade.ts on the CPU
// over every plant of a scene (auto mode, tau 1, the voxels' bound --vtau, no page missing, no occlusion).
// usage (from engine/): bun tools/b3/cost.ts <store folder> [scene.json] [view ...] [--top N] [--vtau 1.5] [--json file]
// Per asset: the plants in view, the clusters, triangles, cards and voxels the cut draws, the pages it wants (with every
// page they depend on), the files that hold them, their stored bytes, and the bytes of those files that no wanted page uses.
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { tables } from '../../src/store/catalog.ts';
import { decodeHeight, decodePlants, groundGrad, plantFiles } from '../../src/store/plants.ts';
import { decodeInstances, geoAssetList, readGeoIndex, sliceOf, toInternal, type GeoAssetRec, type SceneDoc } from '../../src/store/contract.ts';
import { unfilterPage } from '../../src/store/page-codec.ts';
import { modelInfo } from '../../src/scene/models.ts';
import { basis, mul, perspective, planesOf, viewMatrix } from '../../src/scene/math.ts';
import type { Catalog } from '../../src/store/types.ts';
import { STORE } from './lib.ts';

const argv = process.argv.slice(2), opt = (n: string) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv.splice(i, 2)[1]; };
const TOP = Number(opt('--top') ?? 12), VTAU = Number(opt('--vtau') ?? 1.5), JSON_OUT = opt('--json'), [dir = 'out/store_b3b', scenePath = 'out/site/scenes/forest.scene.json', ...views] = argv;
const read = (p: string) => new Uint8Array(readFileSync(p));
const doc = JSON.parse(readFileSync(scenePath, 'utf8')) as SceneDoc, sceneDir = scenePath.replace(/[^/\\]*$/, '');
const scene = toInternal(doc).scene, man = tables(JSON.parse(readFileSync(STORE + '/assets/catalog.json', 'utf8')) as Catalog, scene);
const info = modelInfo(man, scene, { imp: false });
const maybe = (f: { p: string; z?: number }) => { const b = read(sceneDir + f.p); return f.z ? new Uint8Array(inflateRawSync(b)) : b; };
const H = decodeHeight(maybe(scene.height.file), scene.height.n);

// ---- the store
interface Lib { sph: Float32Array; meta: Int32Array; n: number }   // per cluster: own (x, y, z, r, e), parent (x, y, z, r, e); page, child, count, kind (1 voxel, 2 voxel parent, 8 card, 16 instance children)
interface Asset { rec: GeoAssetRec; parts: Map<number, Lib> }
const geo = readGeoIndex(read(dir + '/geo.json'), dir), assets = new Map<string, Asset>();
const pageBytes = (a: GeoAssetRec, k: number): Uint8Array => {
  const P = a.pages[k]!, b = sliceOf(read(`${dir}/${P.p}`), P);
  return P.z ? unfilterPage(new Uint8Array(inflateRawSync(b))) : b;
};
for (const a of geoAssetList(geo)) {
  const by = new Map<number, { s: number[]; m: number[] }>();
  a.pages.forEach((_, k) => {
    const b = pageBytes(a, k), dv = new DataView(b.buffer, b.byteOffset, b.length), n = dv.getUint32(4, true);
    for (let c = 0; c < n; c++) {
      const o = 16 + c * 64, f = (w: number) => dv.getFloat32(o + w * 4, true), w13 = dv.getUint32(o + 52, true), part = (w13 >>> 16) & 255, fl = w13 >>> 24;
      let l = by.get(part); if (!l) by.set(part, l = { s: [], m: [] });
      for (let w = 0; w < 10; w++) l.s.push(f(w));
      let cnt = (w13 >>> 8) & 255; if (fl & 8) cnt = w13 & 255;
      if (fl & 1) { const at = dv.getUint32(o + 44, true) + ((w13 & 255) - 1) * 16, pc = (x: number) => { let r = 0; for (; x; x &= x - 1) r++; return r; }; cnt = (dv.getUint32(at + 4, true) >>> 16) + pc(dv.getUint32(at + 8, true)) + pc(dv.getUint32(at + 12, true)); }
      l.m.push(k, dv.getInt32(o + 40, true), cnt, fl);
    }
  });
  assets.set(a.id, { rec: a, parts: new Map([...by].map(([p, l]) => [p, { sph: Float32Array.from(l.s), meta: Int32Array.from(l.m), n: l.m.length / 4 }])) });
}

// ---- the plants, stood on the ground as the placement kernel does
const N = scene.count, X = new Float32Array(N * 9); let at = 0;
for (const f of plantFiles(scene)) {
  const w = decodePlants(maybe(f.file), f.from, f.span).words;
  for (let i = 0; i < f.count; i++) {
    const a = w[2 * i]!, b = w[2 * i + 1]!, x = ((a & 0x3fff) / 16383 - 0.5) * scene.size, z = (((a >>> 14) & 0x3fff) / 16383 - 0.5) * scene.size, mi = b & 1023, yaw = ((b >>> 10) & 255) / 256 * 6.2831853, P = scene.modelParams[mi]!;
    const sc = P.smin + (P.smax - P.smin) * (((b >>> 18) & 127) / 127), [gy, gx, gz] = groundGrad(H, scene, x, z), l = Math.hypot(gx, 1, gz), nn = [-gx / l, 1 / l, -gz / l];
    let up = [nn[0]! * P.lean, 1 + (nn[1]! - 1) * P.lean, nn[2]! * P.lean]; const ul = Math.hypot(...up); up = up.map((v) => v / ul);
    let q = [up[2]!, 0, -up[0]!, 1 + up[1]!]; const ql = Math.hypot(...q); q = q.map((v) => v / ql);
    const t = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], o = at++ * 9;
    X.set([x, gy - P.sink * sc, z, sc, q[3]! * t[0]! + t[3]! * q[0]! + q[1]! * t[2]! - q[2]! * t[1]!, q[3]! * t[1]! + t[3]! * q[1]! + q[2]! * t[0]! - q[0]! * t[2]!, q[3]! * t[2]! + t[3]! * q[2]! + q[0]! * t[1]! - q[1]! * t[0]!, q[3]! * t[3]! - q[0]! * t[0]! - q[1]! * t[1]! - q[2]! * t[2]!, mi + ((b >>> 25) / 128)], o);
  }
}
const rot = (qx: number, qy: number, qz: number, qw: number, x: number, y: number, z: number): [number, number, number] => { const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x); return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx]; };

interface Tally { plants: number; clusters: number; tris: number; cards: number; voxels: number; triClusters: number; voxClusters: number; want: Map<number, number>; pairs: number }
const inst = new Map<string, ReturnType<typeof decodeInstances>>();
function run(view: string) {
  const V = doc.views[view]!, fov = Math.PI / 3, K = 1080 / (2 * Math.tan(fov / 2)), eye = V.pos, pl = planesOf(mul(perspective(fov, 1920 / 1080, 0.15, 3000), viewMatrix(eye, basis(V.yaw, V.pitch))));
  const out = new Map<string, Tally>();
  for (let i = 0; i < N; i++) {
    const o = i * 9, mi = Math.floor(X[o + 8]!), rnd = (X[o + 8]! - mi) * 128 / 127, m = man.models[mi]!, I = info[mi]!, P = scene.modelParams[mi]!, A = assets.get(m.asset); if (!A) continue;
    const s = X[o + 3]!, q = [X[o + 4]!, X[o + 5]!, X[o + 6]!, X[o + 7]!] as const, px = X[o]!, py = X[o + 1]!, pz = X[o + 2]!;
    const wp = (x: number, y: number, z: number): [number, number, number] => { const r = rot(...q, x * s, y * s, z * s); return [px + r[0], py + r[1], pz + r[2]]; };
    const inv = (r: number, c: readonly number[]) => pl.every((p) => p[0] * c[0]! + p[1] * c[1]! + p[2] * c[2]! + p[3] >= -r);
    const d = Math.max(Math.hypot(eye[0] - px, eye[2] - pz) - I.cyl[0] * s, 0), dy = Math.max(py + I.cyl[1] * s - eye[1], eye[1] - (py + I.cyl[2] * s), 0), dist = Math.hypot(d, dy);
    if (dist > P.far || (dist > P.far * P.thin && rnd > 1 - (dist - P.far * P.thin) / Math.max(P.far * (1 - P.thin), 1e-3))) continue;
    if (!inv(I.sphere[3] * s, wp(I.sphere[0], I.sphere[1], I.sphere[2]))) continue;
    // the box, as the culling kernel does (its half sides about its middle)
    let T = out.get(m.asset); if (!T) out.set(m.asset, T = { plants: 0, clusters: 0, tris: 0, cards: 0, voxels: 0, triClusters: 0, voxClusters: 0, want: new Map(), pairs: 0 }); T.plants++;
    const cut = (L: Lib, tp: (x: number, y: number, z: number) => [number, number, number], sc: number) => {
      const S = L.sph, M = L.meta;
      for (let c = 0; c < L.n; c++) {
        const a = c * 10, e = S[a + 4]!, pe = S[a + 9]!;
        if (pe < 1e30) { const pc = tp(S[a + 5]!, S[a + 6]!, S[a + 7]!); if (pe * sc * K / Math.max(Math.hypot(pc[0] - eye[0], pc[1] - eye[1], pc[2] - eye[2]) - S[a + 8]! * sc, 1e-4) <= (M[c * 4 + 3]! & 3 ? VTAU : 1)) continue; }
        const oc = tp(S[a]!, S[a + 1]!, S[a + 2]!), po = e > 0 ? e * sc * K / Math.max(Math.hypot(oc[0] - eye[0], oc[1] - eye[1], oc[2] - eye[2]) - S[a + 3]! * sc, 1e-4) : 0, fl = M[c * 4 + 3]!;
        if (po > (fl & 1 ? VTAU : 1)) { if (!(fl & 16) && inv(S[a + 3]! * sc + e * sc, oc)) { const ch = M[c * 4 + 1]!; T!.want.set(ch, Math.max(T!.want.get(ch) ?? 0, po)); } continue; }
        if (!inv(S[a + 3]! * sc, oc)) continue;
        T!.clusters++; if (fl & 1) { T!.voxels += M[c * 4 + 2]!; T!.voxClusters++; } else if (fl & 8) T!.cards += M[c * 4 + 2]!; else { T!.tris += M[c * 4 + 2]!; T!.triClusters++; }
      }
    };
    A.rec.parts.forEach((p, k) => { if (p.model === m.name && !p.lib) { const L = A.parts.get(k); if (L) cut(L, wp, s); } });
    const asm = A.rec.assembly?.models.find((x) => x.model === m.name);
    if (asm) {
      let D = inst.get(asm.model); if (!D) inst.set(asm.model, D = decodeInstances(sliceOf(read(`${dir}/${asm.inst.p}`), asm.inst), asm.inst, A.rec.parts, (b) => unfilterPage(new Uint8Array(inflateRawSync(b)))));
      const open = D.cells.map((c) => { const w = wp(...(c.sphere.slice(0, 3) as [number, number, number])); return inv(c.sphere[3] * s, w) && c.err * s * K / Math.max(Math.hypot(w[0] - eye[0], w[1] - eye[1], w[2] - eye[2]) - c.sphere[3] * s, 1e-4) > VTAU; });
      for (const x of D.inst) if (x.cell === 0xffffff || open[x.cell]) { T.pairs++; const L = A.parts.get(x.part); if (L) cut(L, (a, b, c) => { const r = rot(...x.q, a * x.s, b * x.s, c * x.s); return wp(x.p[0] + r[0], x.p[1] + r[1], x.p[2] + r[2]); }, s * x.s); }
    }
  }
  return [...out].map(([id, T]) => {
    const rec = assets.get(id)!.rec, need = new Set<number>(), add = (k: number) => { if (!need.has(k)) { need.add(k); rec.pages[k]!.deps.forEach(add); } };
    rec.pages.forEach((p, k) => { if (!p.deps.length) add(k); }); for (const k of T.want.keys()) add(k);
    const files = new Map<string, number>(); let bytes = 0, slots = need.size;
    for (const k of need) { const P = rec.pages[k]! as typeof rec.pages[number] & { at?: number }; bytes += P.n; files.set(P.p, P.at === undefined ? P.n : readFileSync(`${dir}/${P.p}`).length); }
    const fileBytes = [...files.values()].reduce((a, b) => a + b, 0) + (rec.assembly?.models.filter((x) => man.models.some((m) => m.name === x.model)).reduce((a, x) => a + x.inst.n, 0) ?? 0);
    return { id, plants: T.plants, clusters: T.clusters, triClusters: T.triClusters, tris: T.tris, cards: T.cards, voxels: T.voxels, voxClusters: T.voxClusters, pairs: T.pairs, pages: slots, all: rec.pages.length, files: files.size, bytes: Math.round(bytes), fileBytes: Math.round(fileBytes) };
  }).sort((a, b) => b.fileBytes - a.fileBytes);
}
const result: Record<string, unknown> = {};
for (const v of views.length ? views : ['deep', 'glade', 'aerial', 'stream']) {
  const rows = run(v), sum = (k: keyof (typeof rows)[number]) => rows.reduce((s, r) => s + (r[k] as number), 0); result[v] = rows;
  console.log(`\n${v}: plants ${sum('plants')}, clusters ${sum('clusters')} (triangles ${sum('triClusters')}, voxels ${sum('voxClusters')}), triangles ${sum('tris')}, cards ${sum('cards')}, voxels ${sum('voxels')}, instance pairs ${sum('pairs')}, pages ${sum('pages')} of ${sum('all')}, files ${sum('files')}, page bytes ${sum('bytes')}, file bytes ${sum('fileBytes')}`);
  console.log('asset plants clusters triClusters tris cards voxClusters voxels pairs pages/all files pageBytes fileBytes');
  for (const r of rows.slice(0, TOP)) console.log(r.id, r.plants, r.clusters, r.triClusters, r.tris, r.cards, r.voxClusters, r.voxels, r.pairs, `${r.pages}/${r.all}`, r.files, r.bytes, r.fileBytes);
}
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(result, null, 1));
