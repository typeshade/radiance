// Stage B3, offline: the checker of the cluster pages, from the files alone.
// usage: bun engine/tools/b3/check.ts [asset ...] [--cuts N] [--no-neg]
// Reads engine/out/store_b3/geo.json and the pages, decodes every page, rebuilds the hierarchy, and checks:
//   format      header, blocks inside the page, bytesUsed, page size, local indices < vertexCount
//   hierarchy   members of a group share one parent; products found by (childPage, sphere, error); deps cover the
//               pages of the products' groups and point to lower page indices (acyclic); root page holds the roots
//   monotone    parent error >= own error, parent sphere encloses own sphere
//   swap        each mesh group's products have the same open (odd) edges by position as its members (no crack in a swap)
//   cuts        random eyes x random usable residency sets: no drawn cluster with a drawn ancestor (overlap), every
//               level-0 cluster covered (hole), every odd edge of the drawn set is an open edge of the finest cut (crack)
//   spheres     a cluster's sphere, with its error, holds its triangles or its voxels' middles
//   instances   each part instance names a library part and lies in its cell's sphere
//   likeness    each level's cut against the finest cut: Hausdorff both ways (sampled) and silhouette
//               IoU (orthographic, 8 directions, 256 px)
//   negative    corrupt a parent error, drop a cluster's triangles, drop a dependency: the checks must fail
// Writes engine/out/report/b3/builder/check.json and prints a table.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { unfilterPage } from '../../src/store/page-codec.ts';
import { sumOf } from '../../src/store/checksum.ts';
import { decodeInstances, sliceOf, type GeoAssetRec, type GeoPageRec } from '../../src/store/contract.ts';
import { OUT, REPORT, NONE, isRootErr, FLAG_VOXEL, PAGE_BYTES, readPage, TriGrid, rng, type PageCluster, type Sphere } from './lib.ts';

interface GeoPart { model: string; part: number; mat: number; alpha: boolean; voxel?: boolean; levels?: number; lib?: 1 }
interface GeoAsset { id: string; step: number; lo: number[]; parts: GeoPart[]; pages: (GeoPageRec & { clusters: number; levels: number[]; voxel?: number })[]; root: number; roots?: number[]; assembly?: GeoAssetRec['assembly'] }

const K = 1080 / (2 * Math.tan(Math.PI / 6));   // pixels per metre at 1 m: 1080 px over a 60 degree field
const TAU = 1;
const proj = (s: ArrayLike<number>, e: number, eye: number[]) => (isRootErr(e) ? Infinity : e * K / Math.max(Math.hypot(eye[0]! - s[0]!, eye[1]! - s[1]!, eye[2]! - s[2]!) - s[3]!, 1e-4));

interface Asset {
  geo: GeoAsset; cl: PageCluster[]; pages: number;
  /** per cluster: the group it is a member of (index into groups), -1 root */
  memberOf: Int32Array; groups: { members: number[]; products: number[]; page: number }[];
  /** per cluster: decoded positions (metres) of its vertices */
  pos: Float64Array[]; q: Uint32Array[];
  deps: readonly (readonly number[])[];
}

const files = new Map<string, Uint8Array>();
const file = (p: string) => { let b = files.get(p); if (!b) files.set(p, b = new Uint8Array(readFileSync(`${OUT}/${p}`))); return b; };
/** a page as the engine reads it: its slice of the file, its checksum, inflated and unfiltered */
function pageOf(pg: GeoPageRec, k: number, errors: string[]): Uint8Array {
  const b = sliceOf(file(pg.p), pg);
  if (b.length !== pg.n) errors.push(`page ${k}: ${b.length} B, index names ${pg.n}`);
  if (pg.h !== undefined && sumOf(b) !== pg.h) errors.push(`page ${k}: checksum ${sumOf(b)}, index names ${pg.h}`);
  const o = pg.z ? unfilterPage(new Uint8Array(inflateRawSync(b))) : b;
  if (pg.z && o.length !== pg.raw) errors.push(`page ${k}: ${o.length} B inflated, index names ${pg.raw}`);
  return o;
}

function decodeAsset(geo: GeoAsset, override?: Map<number, Uint8Array>): { a: Asset; errors: string[] } {
  const errors: string[] = [], cl: PageCluster[] = [];
  geo.pages.forEach((pg, k) => {
    const buf = override?.get(k) ?? pageOf(pg, k, errors);
    if (buf.length > PAGE_BYTES) errors.push(`page ${k}: over 64 KiB`);
    try {
      const r = readPage(buf, k);
      if (r.count !== pg.clusters) errors.push(`page ${k}: ${r.count} clusters, index names ${pg.clusters}`);
      if (!!(r.flags & FLAG_VOXEL) !== !!pg.voxel) errors.push(`page ${k}: voxel flag differs from the index`);
      for (const c of r.clusters) { for (const t of c.tris) if (t >= c.nv && !(c.flags & 1)) { errors.push(`page ${k} cluster ${c.index}: index ${t} >= ${c.nv}`); break; } cl.push(c); }
    } catch (e) { errors.push((e as Error).message); }
  });
  return { a: rebuild(geo, cl, errors), errors };
}

const key4 = (s: ArrayLike<number>, e: number) => `${s[0]},${s[1]},${s[2]},${s[3]},${e}`;

function rebuild(geo: GeoAsset, cl: PageCluster[], errors: string[]): Asset {
  // groups: clusters that are members of the same group id (word 15) and have a parent
  const byGid = new Map<number, number[]>(), memberOf = new Int32Array(cl.length).fill(-1);
  cl.forEach((c, i) => { if (!isRootErr(c.parErr)) { let l = byGid.get(c.group); if (!l) byGid.set(c.group, l = []); l.push(i); } });
  const groups: Asset['groups'] = [], prodKey = new Map<string, number>();
  for (const [, mem] of byGid) {
    const c0 = cl[mem[0]!]!, gi = groups.length;
    for (const m of mem) {
      const c = cl[m]!;
      if (key4(c.par, c.parErr) !== key4(c0.par, c0.parErr)) errors.push(`group ${c0.group}: members differ in parent sphere or error`);
      if (c.page !== c0.page) errors.push(`group ${c0.group}: split across pages ${c0.page} and ${c.page}`);
      memberOf[m] = gi;
    }
    groups.push({ members: mem, products: [], page: c0.page });
    prodKey.set(c0.page + '|' + key4(c0.par, c0.parErr), gi);
  }
  cl.forEach((c, i) => {
    if (c.childPage === NONE) { if (c.ownErr !== 0 && !(c.flags & 16)) errors.push(`page ${c.page} cluster ${c.index}: error ${c.ownErr} without a child page`); return; }
    const g = prodKey.get(c.childPage + '|' + key4(c.own, c.ownErr));
    if (g === undefined) errors.push(`page ${c.page} cluster ${c.index}: no group in page ${c.childPage} with its own sphere and error`);
    else groups[g]!.products.push(i);
  });
  groups.forEach((g, gi) => { if (!g.products.length) errors.push(`group ${gi} (page ${g.page}): no products`); });
  const pos: Float64Array[] = [], q: Uint32Array[] = [];
  for (const c of cl) {
    const P = new Float64Array(c.nv * 3), Q = new Uint32Array(c.nv * 3);
    if (!(c.flags & 1)) for (let v = 0; v < c.nv; v++) {
      const w0 = c.verts[v * 3]!, w1 = c.verts[v * 3 + 1]!, qq = [w0 & 0xffff, w0 >>> 16, w1 & 0xffff];
      for (let a = 0; a < 3; a++) { Q[v * 3 + a] = qq[a]!; P[v * 3 + a] = geo.lo[a]! + qq[a]! * geo.step; }
    }
    pos.push(P); q.push(Q);
  }
  // dependencies: the pages of the groups that the products of my groups are members of
  const need: Set<number>[] = geo.pages.map(() => new Set());
  for (const g of groups) for (const p of g.products) { const h = memberOf[p]!, pp = h >= 0 ? groups[h]!.page : cl[p]!.page; if (pp !== g.page) need[g.page]!.add(pp); }
  geo.pages.forEach((pg, k) => {
    for (const d of need[k]!) if (!pg.deps.includes(d)) errors.push(`page ${k}: needs page ${d}, deps ${JSON.stringify(pg.deps)}`);
    for (const d of pg.deps) if (d >= k) errors.push(`page ${k}: depends on page ${d} (not lower: a cycle is possible)`);
  });
  cl.forEach((c, i) => { if (memberOf[i]! < 0 && c.page !== geo.root && !(c.flags & 1)) { /* roots may sit in any page; the root page must hold at least one */ } });
  if (!cl.some((c, i) => memberOf[i]! < 0 && c.page === geo.root)) errors.push(`root page ${geo.root} holds no root`);
  return { geo, cl, pages: geo.pages.length, memberOf, groups, pos, q, deps: geo.pages.map((p) => p.deps) };
}

function monotone(a: Asset): string[] {
  const out: string[] = [];
  a.cl.forEach((c) => {
    if (c.parErr < c.ownErr) out.push(`page ${c.page} cluster ${c.index}: parent error ${c.parErr} < own ${c.ownErr}`);
    if (!isRootErr(c.parErr)) {
      const d = Math.hypot(c.par[0] - c.own[0], c.par[1] - c.own[1], c.par[2] - c.own[2]) + c.own[3];
      if (d > c.par[3] * (1 + 1e-5) + 1e-6) out.push(`page ${c.page} cluster ${c.index}: parent sphere does not enclose own (${d} > ${c.par[3]})`);
    }
  });
  return out;
}

const ekey = (part: number, A: Uint32Array, i: number, B: Uint32Array, j: number) => {
  const a = `${A[i * 3]},${A[i * 3 + 1]},${A[i * 3 + 2]}`, b = `${B[j * 3]},${B[j * 3 + 1]},${B[j * 3 + 2]}`;
  return part + '|' + (a < b ? a + '|' + b : b + '|' + a);
};
function oddEdges(a: Asset, ids: Iterable<number>, into = new Map<string, number>()): Map<string, number> {
  for (const i of ids) {
    const c = a.cl[i]!, Q = a.q[i]!;
    for (let t = 0; t < c.nt; t++) for (let k = 0; k < 3; k++) {
      const e = ekey(c.part, Q, c.tris[t * 3 + k]!, Q, c.tris[t * 3 + (k + 1) % 3]!); into.set(e, (into.get(e) ?? 0) + 1);
    }
  }
  return into;
}
const odd = (m: Map<string, number>) => new Set([...m].filter(([, n]) => n % 2).map(([e]) => e));

/** groups whose products keep their members' open edges; the others (vertex clustering of an isolated group) free their descendants' borders */
function swaps(a: Asset): { bad: number; free: Uint8Array; beside: Set<string> } {
  let bad = 0; const free = new Uint8Array(a.cl.length), beside = new Set<string>();
  // the open edges that a group gives up when it goes on as voxels or by vertex clustering: the triangles beside it keep them
  const gives = (g: Asset['groups'][number], op: Set<string>) => { for (const e of odd(oddEdges(a, g.members.filter((m) => !(a.cl[m]!.flags & 9))))) if (!op.has(e)) beside.add(e); };
  const order = a.groups.map((_, i) => i).sort((x, y) => Math.min(...a.groups[x]!.members.map((m) => a.cl[m]!.level)) - Math.min(...a.groups[y]!.members.map((m) => a.cl[m]!.level)));
  for (const gi of order) {
    const g = a.groups[gi]!; if (g.members.some((m) => a.cl[m]!.flags & 1) || g.products.some((m) => a.cl[m]!.flags & 1)) { gives(g, new Set()); for (const p of g.products) free[p] = 1; continue; }
    const om = odd(oddEdges(a, g.members)), op = odd(oddEdges(a, g.products));
    const same = om.size === op.size && [...om].every((e) => op.has(e));
    if (!same || g.members.some((m) => free[m])) { if (!same) { bad++; gives(g, op); } for (const p of g.products) free[p] = 1; }
  }
  return { bad, free, beside };
}

interface CutResult { /** open edges beside a group that is drawn as voxels or was simplified by vertex clustering */ beside: number; skippedMulti: number; drawnVoxel: number; cuts: number; overlap: number; hole: number; crack: number; skippedFree: number; drawnMean: number; usableMean: number }
function cuts(a: Asset, srcOdd: Set<string>, srcMulti: Set<string>, free: Uint8Array, beside: Set<string>, n: number, seed: number): CutResult {
  const R = rng(seed), res: CutResult = { beside: 0, skippedMulti: 0, drawnVoxel: 0, cuts: 0, overlap: 0, hole: 0, crack: 0, skippedFree: 0, drawnMean: 0, usableMean: 0 };
  // the largest root's sphere stands for the plant's
  const s0 = a.cl.filter((_, i) => a.memberOf[i]! < 0).map((c) => c.own).reduce((b, s) => (s[3] > b[3] ? s : b));
  const order = a.cl.map((_, i) => i).sort((x, y) => a.cl[y]!.level - a.cl[x]!.level);
  for (let k = 0; k < n; k++) {
    // an eye: a random direction, at 0.3 to 300 radii from the largest model's sphere (log uniform)
    const u = R() * 2 - 1, ph = R() * Math.PI * 2, d = s0[3]! * Math.exp(Math.log(0.3) + R() * Math.log(1000)), sq = Math.sqrt(1 - u * u);
    const eye = [s0[0]! + d * sq * Math.cos(ph), s0[1]! + d * u, s0[2]! + d * sq * Math.sin(ph)];
    // residency: a random set (the root always), usable = resident with every dependency usable
    const keep = [0.2, 0.5, 0.8, 1][k % 4]!, resident = a.geo.pages.map((_, p) => p === a.geo.root || (a.geo.roots ?? []).includes(p) || R() < keep), usable = new Array<boolean>(a.pages).fill(false);
    for (let p = 0; p < a.pages; p++) usable[p] = resident[p]! && a.deps[p]!.every((dd) => usable[dd]);
    const drawn = new Uint8Array(a.cl.length);
    a.cl.forEach((c, i) => {
      if (!usable[c.page]) return;
      if (!(proj(c.par, c.parErr, eye) > TAU)) return;
      if (c.childPage === NONE || proj(c.own, c.ownErr, eye) <= TAU || !usable[c.childPage]) drawn[i] = 1;
    });
    // overlap and hole: drawn counts along every upward path (min, max)
    const mn = new Float64Array(a.cl.length), mx = new Float64Array(a.cl.length);
    for (const i of order) {
      const g = a.memberOf[i]!; let lo = 0, hi = 0;
      if (g >= 0) { lo = Infinity; hi = -Infinity; for (const p of a.groups[g]!.products) { lo = Math.min(lo, mn[p]!); hi = Math.max(hi, mx[p]!); } if (!a.groups[g]!.products.length) { lo = 0; hi = 0; } }
      mn[i] = lo + drawn[i]!; mx[i] = hi + drawn[i]!;
    }
    let ov = 0, ho = 0;
    a.cl.forEach((c, i) => { if (mx[i]! > 1) ov++; if (c.childPage === NONE && mn[i]! < 1) { ho++; if (process.env['B3_DEBUG'] && ho === 1) console.log('hole at', c.page, c.index, 'part', c.part, 'eye', eye, 'usable', usable.join(',')); } });
    // cracks: odd edges of the drawn set that are not open edges of the source
    const ids: number[] = []; drawn.forEach((v, i) => { if (v && !(a.cl[i]!.flags & 1) && !(a.cl[i]!.flags & 8)) ids.push(i); });
    const em = oddEdges(a, ids), users = new Map<string, boolean>();
    for (const i of ids) { const c = a.cl[i]!, Q = a.q[i]!; for (let t = 0; t < c.nt; t++) for (let kk = 0; kk < 3; kk++) { const e = ekey(c.part, Q, c.tris[t * 3 + kk]!, Q, c.tris[t * 3 + (kk + 1) % 3]!); users.set(e, (users.get(e) ?? true) && !!free[i]); } }
    let cr = 0;
    for (const [e, cnt] of em) if (cnt % 2 && !srcOdd.has(e)) {
      if (srcMulti.has(e)) res.skippedMulti++;
      else if (users.get(e)) res.skippedFree++;
      else if (beside.has(e)) res.beside++;
      else {
        cr++;
        if (process.env['B3_DEBUG'] && cr === 1) {
          const who = ids.filter((i) => { const c = a.cl[i]!, Q = a.q[i]!; for (let t = 0; t < c.nt; t++) for (let kk = 0; kk < 3; kk++) if (ekey(c.part, Q, c.tris[t * 3 + kk]!, Q, c.tris[t * 3 + (kk + 1) % 3]!) === e) return true; return false; });
          console.log('crack edge', e, 'count', cnt, who.map((i) => { const c = a.cl[i]!; return `p${c.page}#${c.index} L${c.level} g${c.group} free${free[i]} own${c.ownErr.toFixed(4)}`; }));
        }
      }
    }
    res.cuts++; res.drawnVoxel += drawn.reduce((x, v, i) => x + (v && a.cl[i]!.flags & 1 ? 1 : 0), 0) / n; if (ov) res.overlap++; if (ho) res.hole++; if (cr) res.crack++;
    res.drawnMean += ids.length / n; res.usableMean += usable.filter(Boolean).length / n;
  }
  return res;
}

// ---- likeness of each level against the source
function sampleTris(P: Float64Array, T: ArrayLike<number>, n: number, R: () => number): Float64Array {
  const nt = T.length / 3, cum = new Float64Array(nt); let s = 0;
  for (let t = 0; t < nt; t++) {
    const a = T[t * 3]! * 3, b = T[t * 3 + 1]! * 3, c = T[t * 3 + 2]! * 3;
    const ux = P[b]! - P[a]!, uy = P[b + 1]! - P[a + 1]!, uz = P[b + 2]! - P[a + 2]!, vx = P[c]! - P[a]!, vy = P[c + 1]! - P[a + 1]!, vz = P[c + 2]! - P[a + 2]!;
    s += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2; cum[t] = s;
  }
  const out = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = R() * s; let lo = 0, hi = nt - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m]! < x) lo = m + 1; else hi = m; }
    let r1 = R(), r2 = R(); if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; }
    const a = T[lo * 3]! * 3, b = T[lo * 3 + 1]! * 3, c = T[lo * 3 + 2]! * 3;
    for (let k = 0; k < 3; k++) out[i * 3 + k] = P[a + k]! + r1 * (P[b + k]! - P[a + k]!) + r2 * (P[c + k]! - P[a + k]!);
  }
  return out;
}
function hausdorff(PA: Float64Array, TA: ArrayLike<number>, PB: Float64Array, TB: ArrayLike<number>, n: number): { ab: number; ba: number; abMean: number; baMean: number } {
  const R = rng(7), side = (P1: Float64Array, T1: ArrayLike<number>, P2: Float64Array, T2: ArrayLike<number>) => {
    const g = new TriGrid(P2, T2), S = sampleTris(P1, T1, n, R); let m = 0, s = 0;
    for (let i = 0; i < n; i++) { const d = g.dist(S[i * 3]!, S[i * 3 + 1]!, S[i * 3 + 2]!); m = Math.max(m, d); s += d; }
    return [m, s / n] as const;
  };
  const [ab, abMean] = side(PA, TA, PB, TB), [ba, baMean] = side(PB, TB, PA, TA);
  return { ab, ba, abMean, baMean };
}
function silhouette(P: Float64Array, T: ArrayLike<number>, dir: number, box: number[], N = 256): Uint8Array {
  const az = dir * Math.PI / 4, el = 0.35, f = [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
  const r = [-Math.sin(az), 0, Math.cos(az)], up = [f[1]! * r[2]! - f[2]! * r[1]!, f[2]! * r[0]! - f[0]! * r[2]!, f[0]! * r[1]! - f[1]! * r[0]!];
  const img = new Uint8Array(N * N), cx = box[0]!, cy = box[1]!, cz = box[2]!, rad = box[3]!;
  const px = (i: number) => (((P[i * 3]! - cx) * r[0]! + (P[i * 3 + 1]! - cy) * r[1]! + (P[i * 3 + 2]! - cz) * r[2]!) / rad * 0.5 + 0.5) * N;
  const py = (i: number) => (((P[i * 3]! - cx) * up[0]! + (P[i * 3 + 1]! - cy) * up[1]! + (P[i * 3 + 2]! - cz) * up[2]!) / rad * 0.5 + 0.5) * N;
  for (let t = 0; t < T.length; t += 3) {
    const x = [px(T[t]!), px(T[t + 1]!), px(T[t + 2]!)], y = [py(T[t]!), py(T[t + 1]!), py(T[t + 2]!)];
    const x0 = Math.max(0, Math.floor(Math.min(...x))), x1 = Math.min(N - 1, Math.ceil(Math.max(...x))), y0 = Math.max(0, Math.floor(Math.min(...y))), y1 = Math.min(N - 1, Math.ceil(Math.max(...y)));
    const area = (x[1]! - x[0]!) * (y[2]! - y[0]!) - (x[2]! - x[0]!) * (y[1]! - y[0]!); if (area === 0) continue; const sg = area > 0 ? 1 : -1;
    for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) {
      const sx = xx + 0.5, sy = yy + 0.5;
      const w0 = ((x[1]! - sx) * (y[2]! - sy) - (x[2]! - sx) * (y[1]! - sy)) * sg, w1 = ((x[2]! - sx) * (y[0]! - sy) - (x[0]! - sx) * (y[2]! - sy)) * sg, w2 = ((x[0]! - sx) * (y[1]! - sy) - (x[1]! - sx) * (y[0]! - sy)) * sg;
      if (w0 >= 0 && w1 >= 0 && w2 >= 0) img[yy * N + xx] = 1;
    }
  }
  return img;
}
const iou = (a: Uint8Array, b: Uint8Array) => { let i = 0, u = 0; for (let k = 0; k < a.length; k++) { if (a[k]! & b[k]!) i++; if (a[k]! | b[k]!) u++; } return u ? i / u : 1; };

/** the cut at level L: clusters of level <= L whose group's products are above L (or roots) */
function levelCut(a: Asset, part: number, L: number): number[] {
  const out: number[] = [];
  a.cl.forEach((c, i) => {
    if (c.part !== part || c.level > L) return;
    const g = a.memberOf[i]!; const above = g < 0 || a.groups[g]!.products.every((p) => a.cl[p]!.level > L);
    if (above) out.push(i);
  });
  return out;
}
function soup(a: Asset, all: number[]): { P: Float64Array; T: Uint32Array; err: number } {
  const ids = all.filter((i) => !(a.cl[i]!.flags & 1));   // triangles only: voxel clusters are measured by voxLevels
  let nv = 0, nt = 0; for (const i of ids) { nv += a.cl[i]!.nv; nt += a.cl[i]!.nt; }
  const P = new Float64Array(nv * 3), T = new Uint32Array(nt * 3); let vo = 0, to = 0, err = 0;
  for (const i of ids) { const c = a.cl[i]!; P.set(a.pos[i]!, vo * 3); for (let k = 0; k < c.nt * 3; k++) T[to * 3 + k] = vo + c.tris[k]!; vo += c.nv; to += c.nt; err = Math.max(err, c.ownErr); }
  return { P, T, err };
}

// ---------------------------------------------------------------- entry
const args = process.argv.slice(2), nCuts = Number(args[args.indexOf('--cuts') + 1] ?? 0) || 64, neg = !args.includes('--no-neg'), likeness = !args.includes('--no-likeness');
const geoAll = JSON.parse(readFileSync(`${OUT}/geo.json`, 'utf8')) as { assets: Record<string, GeoAsset> };
const ids = args.filter((x, i) => !x.startsWith('--') && args[i - 1] !== '--cuts');
const list = ids.length ? ids : Object.keys(geoAll.assets);
mkdirSync(REPORT, { recursive: true });
const reportPath = `${REPORT}/check.json`;
let report: { assets: Record<string, unknown>; negative?: unknown } = { assets: {} };
try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { /* first run */ }

/** The finest cut of a part: every triangle cluster that has nothing finer. It is the source of the levels above it: its open
 *  edges are the only ones that a cut may show. The builder's floor is the distance from it to the asset's own mesh. */
function finest(a: Asset): { odd: Set<string>; multi: Set<string>; ids: number[] } {
  const ids: number[] = []; a.cl.forEach((c, i) => { if (c.childPage === NONE && !(c.flags & 9)) ids.push(i); });
  const cnt = oddEdges(a, ids);
  return { ids, odd: odd(cnt), multi: new Set([...cnt].filter(([, n]) => n > 2).map(([e]) => e)) };
}

/** Spheres hold what they stand for: a cluster's own sphere (with its error) its triangles and voxels. The count of those that do
 *  not, and the largest reach outside, in metres. The cut and the culling both trust this sphere. */
function spheres(a: Asset): { out: number; by: number } {
  let n = 0, by = 0;
  a.cl.forEach((c, i) => {
    let d = 0; const o = c.own, far = (x: number, y: number, z: number) => { d = Math.max(d, Math.hypot(x - o[0], y - o[1], z - o[2]) - o[3]); };
    if (c.flags & 1) {
      const e = a.geo.step * 2 ** (c.s ?? 0);
      for (let b = 0; b < c.nv; b++) {
        const w0 = c.verts[b * 4]!, w1 = c.verts[b * 4 + 1]!, m = [c.verts[b * 4 + 2]!, c.verts[b * 4 + 3]!], q = [w0 & 0xffff, w0 >>> 16, w1 & 0xffff];
        for (let k = 0; k < 64; k++) if ((m[k >> 5]! >>> (k & 31)) & 1) { const p = [k & 3, (k >> 2) & 3, k >> 4].map((v, x) => a.geo.lo[x]! + (q[x]!) * a.geo.step + (v + 0.5) * e); far(p[0]!, p[1]!, p[2]!); }
      }
    } else { const P = a.pos[i]!; for (const v of new Set(c.tris)) far(P[v * 3]!, P[v * 3 + 1]!, P[v * 3 + 2]!); }   // the vertex window is shared: only what its triangles name
    if (d > c.ownErr + 1e-6) { n++; by = Math.max(by, d - c.ownErr); }
  });
  return { out: n, by };
}

/** The part instances: each names a library part and a cell, and its part's roots lie in its cell's sphere. */
function instances(a: Asset): { errors: string[]; out: number; by: number; count: number } {
  const errors: string[] = []; let out = 0, by = 0, count = 0;
  // a library part's own sphere: about the box of its finest clusters' vertices
  const box = new Map<number, number[]>(), hold = new Map<number, Sphere>();
  const finest = (f: (part: number, x: number, y: number, z: number) => void): void => a.cl.forEach((c, i) => { if (!a.geo.parts[c.part]!.lib || c.childPage !== NONE) return; const P = a.pos[i]!; for (const v of new Set(c.tris)) f(c.part, P[v * 3]!, P[v * 3 + 1]!, P[v * 3 + 2]!); });
  finest((k, x, y, z) => { let b = box.get(k); if (!b) box.set(k, b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]); [x, y, z].forEach((v, t) => { b![t] = Math.min(b![t]!, v); b![t + 3] = Math.max(b![t + 3]!, v); }); });
  for (const [k, b] of box) hold.set(k, [(b[0]! + b[3]!) / 2, (b[1]! + b[4]!) / 2, (b[2]! + b[5]!) / 2, 0]);
  finest((k, x, y, z) => { const h = hold.get(k)!; h[3] = Math.max(h[3], Math.hypot(x - h[0], y - h[1], z - h[2])); });
  const turn = (q: readonly number[], v: readonly number[]) => { const t = [2 * (q[1]! * v[2]! - q[2]! * v[1]!), 2 * (q[2]! * v[0]! - q[0]! * v[2]!), 2 * (q[0]! * v[1]! - q[1]! * v[0]!)]; return [v[0]! + q[3]! * t[0]! + (q[1]! * t[2]! - q[2]! * t[1]!), v[1]! + q[3]! * t[1]! + (q[2]! * t[0]! - q[0]! * t[2]!), v[2]! + q[3]! * t[2]! + (q[0]! * t[1]! - q[1]! * t[0]!)]; };
  for (const m of a.geo.assembly?.models ?? []) {
    const b = sliceOf(file(m.inst.p), m.inst); if (m.inst.h !== undefined && sumOf(b) !== m.inst.h) errors.push(`${m.model}: instance checksum`);
    const D = decodeInstances(b, m.inst, a.geo.parts as unknown as Parameters<typeof decodeInstances>[2], (b) => unfilterPage(new Uint8Array(inflateRawSync(b))));
    if (D.inst.length !== m.inst.count) errors.push(`${m.model}: ${D.inst.length} instances, index names ${m.inst.count}`);
    for (const x of D.inst) {
      count++; if (!a.geo.parts[x.part]?.lib) { errors.push(`${m.model}: an instance of part ${x.part}, which is no library part`); break; }
      const c = D.cells[x.cell]; if (!c) continue;
      for (const s of [hold.get(x.part)!]) { const r = turn(x.q, [s[0] * x.s, s[1] * x.s, s[2] * x.s]), d = Math.hypot(x.p[0]! + r[0]! - c.sphere[0]!, x.p[1]! + r[1]! - c.sphere[1]!, x.p[2]! + r[2]! - c.sphere[2]!) + s[3] * x.s - c.sphere[3]!; if (d <= 1e-3) continue;
        // the part's sphere reaches out: its vertices decide
        let e = -Infinity; finest((k, vx, vy, vz) => { if (k !== x.part) return; const v = turn(x.q, [vx * x.s, vy * x.s, vz * x.s]); e = Math.max(e, Math.hypot(x.p[0]! + v[0]! - c.sphere[0]!, x.p[1]! + v[1]! - c.sphere[1]!, x.p[2]! + v[2]! - c.sphere[2]!) - c.sphere[3]!); });
        if (e > 1e-3) { out++; by = Math.max(by, e); } }
    }
  }
  return { errors, out, by, count };
}

async function checkAsset(geo: GeoAsset, override?: Map<number, Uint8Array>, mutate?: (a: Asset) => void, quick = false) {
  const t0 = performance.now(), { a, errors } = decodeAsset(geo, override);
  if (mutate) { mutate(a); const e2: string[] = []; const b = rebuild(geo, a.cl, e2); Object.assign(a, b); errors.push(...e2); }
  const mono = monotone(a), sw = swaps(a), src = finest(a), sph = spheres(a), ins = instances(a); errors.push(...ins.errors);
  const cr = cuts(a, mutate || override ? finest(decodeAsset(geo).a).odd : src.odd, src.multi, sw.free, sw.beside, quick ? 32 : nCuts, 11);
  const levels: Record<string, unknown>[] = [], parts = [...new Set(a.cl.map((c) => c.part))].sort((x, y) => x - y);
  if (likeness && !quick) for (const pi of parts) {
    const base = soup(a, src.ids.filter((i) => a.cl[i]!.part === pi)); if (!base.T.length) continue;
    const s0 = a.cl.filter((c, i) => c.part === pi && a.memberOf[i]! < 0).map((c) => c.own).reduce((b, s) => (s[3] > b[3] ? s : b)), top = Math.max(...a.cl.filter((c) => c.part === pi).map((c) => c.level));
    const masks = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => silhouette(base.P, base.T, d, s0));
    for (let L = 1; L <= top; L++) {
      const ids = levelCut(a, pi, L); if (!ids.length) continue;
      const nVox = ids.filter((i) => a.cl[i]!.flags & 1).length; if (nVox) continue;
      const sp = soup(a, ids), h = hausdorff(sp.P, sp.T, base.P, base.T, 3000);
      const io = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => iou(silhouette(sp.P, sp.T, d, s0), masks[d]!));
      levels.push({ part: pi, level: L, clusters: ids.length, tris: sp.T.length / 3, err_mm: sp.err * 1000, h_cut_to_src_mm: h.ab * 1000, h_src_to_cut_mm: h.ba * 1000, mean_mm: (h.abMean + h.baMean) * 500, iou_min: Math.min(...io), iou_mean: io.reduce((x, y) => x + y, 0) / 8 });
    }
  }
  // voxels: the opacity mass of each level's cut (the area the voxels stand for: -2 v^2 ln(1 - coverage), summed); a level that
  // thickens with distance would grow it
  const voxLevels: Record<string, unknown>[] = [];
  for (const pi of parts) for (let L = 0; L <= Math.max(...a.cl.filter((c) => c.part === pi).map((c) => c.level)); L++) {
    const ids = levelCut(a, pi, L); let area = 0, nVox = 0, nBr = 0, vc = 0;
    for (const i of ids) {
      const c = a.cl[i]!; if (!(c.flags & 1)) continue; vc++; nBr += c.nv; const v = geo.step * 2 ** (c.s ?? 0);
      for (const w of c.vox ?? []) { const cov = Math.min((w >>> 28) / 15, 14.5 / 15); area += -2 * v * v * Math.log(1 - cov); nVox++; }
    }
    if (vc) voxLevels.push({ part: pi, level: L, clusters: ids.length, voxelClusters: vc, bricks: nBr, voxels: nVox, area_m2: +area.toFixed(3) });
  }
  const pass = !errors.length && !mono.length && !cr.overlap && !cr.hole && !cr.crack && !sph.out && !ins.out;
  return { pass, errors: errors.slice(0, 8), nErrors: errors.length, monotone: mono.length, monoFirst: mono.slice(0, 3), spheres: sph, instances: { count: ins.count, out: ins.out, by: ins.by }, swapBad: sw.bad, freeClusters: sw.free.reduce((s, v) => s + v, 0), cuts: cr, levels, voxLevels, clusters: a.cl.length, groups: a.groups.length, pages: a.pages, ms: Math.round(performance.now() - t0) };
}

const rows: string[] = [];
for (const id of list) {
  const geo = geoAll.assets[id]; if (!geo) { console.log(`${id}: not in geo.json`); continue; }
  const r = await checkAsset(geo);
  report.assets[id] = r;
  const lv = r.levels as { level: number; err_mm: number; h_cut_to_src_mm: number; h_src_to_cut_mm: number; iou_min: number }[];
  const worst = lv.length ? `Hmax ${Math.max(...lv.map((l) => Math.max(l.h_cut_to_src_mm, l.h_src_to_cut_mm))).toFixed(1)} mm, IoU min ${Math.min(...lv.map((l) => l.iou_min)).toFixed(3)}` : '';
  rows.push(`| ${id} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.clusters} | ${r.groups} | ${r.pages} | ${r.nErrors} | ${r.monotone} | ${r.swapBad} | ${r.cuts.cuts} | ${r.cuts.overlap} | ${r.cuts.hole} | ${r.cuts.crack} | ${r.spheres.out} (${(r.spheres.by * 1000).toFixed(2)} mm) | ${r.instances.count} / ${r.instances.out} (${(r.instances.by * 1000).toFixed(1)} mm) | ${r.cuts.drawnMean.toFixed(1)} | ${worst} |`);
  console.log(rows[rows.length - 1]); if (!r.pass) console.log('  ', r.errors, r.monoFirst);
}
console.log('| asset | result | clusters | groups | pages | format/hierarchy errors | monotone | swap open-edge changes | cuts | overlap | hole | crack | spheres that do not hold | instances / outside their cell | drawn mean | likeness |');

if (neg) {
  // negative tests on the first asset of the list: each must fail
  const id = list[0]!, geo = geoAll.assets[id]!, out: Record<string, unknown> = {};
  const r1 = await checkAsset(geo, undefined, (a) => { const i = a.cl.findIndex((c) => !isRootErr(c.parErr) && c.ownErr > 0); a.cl[i]!.parErr = a.cl[i]!.ownErr * 0.5; }, true);
  out['parent error halved (one cluster)'] = { pass: r1.pass, monotone: r1.monotone, errors: r1.nErrors };
  const r2 = await checkAsset(geo, undefined, (a) => { const i = a.cl.findIndex((c) => c.level === 0); a.cl[i]!.nt = 0; a.cl[i]!.tris = new Uint8Array(0); }, true);
  out['level-0 cluster triangles dropped'] = { pass: r2.pass, crackCuts: r2.cuts.crack, swapBad: r2.swapBad };
  const r3 = await checkAsset({ ...geo, pages: geo.pages.map((p, k) => (p.deps.length && k === geo.pages.findIndex((x) => x.deps.length) ? { ...p, deps: p.deps.slice(1) } : p)) }, undefined, undefined, true);
  out['one dependency dropped from the index'] = { pass: r3.pass, errors: r3.nErrors, overlapCuts: r3.cuts.overlap, holeCuts: r3.cuts.hole };
  const r4 = await checkAsset(geo, undefined, (a) => { const i = a.cl.findIndex((c) => c.childPage !== NONE); a.cl[i]!.childPage = NONE; }, true);
  out['child page cleared (one cluster)'] = { pass: r4.pass, errors: r4.nErrors, overlapCuts: r4.cuts.overlap };
  report.negative = { asset: id, tests: out, allFailed: Object.values(out).every((v) => !(v as { pass: boolean }).pass) };
  console.log('negative tests on', id, JSON.stringify(out));
}
writeFileSync(reportPath, JSON.stringify(report, null, 1));
void (0 as unknown as Sphere);
