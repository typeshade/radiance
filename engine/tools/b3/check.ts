// Stage B3, offline: the checker of the cluster pages, from the files alone.
// usage: bun engine/tools/b3/check.ts [asset ...] [--cuts N] [--no-neg]
// Reads engine/out/store_b3/geo.json and the pages, decodes every page, rebuilds the hierarchy, and checks:
//   format      header, blocks inside the page, bytesUsed, page size, local indices < vertexCount
//   hierarchy   members of a group share one parent; products found by (childPage, sphere, error); deps cover the
//               pages of the products' groups and point to lower page indices (acyclic); root page holds the roots
//   monotone    parent error >= own error, parent sphere encloses own sphere
//   swap        each mesh group's products have the same open (odd) edges by position as its members (no crack in a swap)
//   cuts        random eyes x random usable residency sets: no drawn cluster with a drawn ancestor (overlap), every
//               level-0 cluster covered (hole), every odd edge of the drawn set is an open edge of the source (crack)
//   likeness    each level's cut against the source (the store's LOD 0): Hausdorff both ways (sampled) and silhouette
//               IoU (orthographic, 8 directions, 256 px)
//   negative    corrupt a parent error, drop a cluster's triangles, drop a dependency: the checks must fail
// Writes engine/out/report/b3/builder/check.json and prints a table.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { OUT, REPORT, NONE, isRootErr, FLAG_VOXEL, PAGE_BYTES, readPage, loadCatalog, decodeLod, TriGrid, rng, type PageCluster, type Sphere } from './lib.ts';

interface GeoPart { model: string; part: number; mat: number; alpha: boolean; voxel: boolean; levels: number }
interface GeoAsset { id: string; step: number; lo: number[]; parts: GeoPart[]; models: { name: string; sphere: number[] }[]; pages: { p: string; n: number; clusters: number; levels: number[]; deps: number[]; voxel?: number }[]; root: number; roots?: number[] }

const K = 1080 / (2 * Math.tan(Math.PI / 6));   // pixels per metre at 1 m: 1080 px over a 60 degree field
const TAU = 1;
const proj = (s: ArrayLike<number>, e: number, eye: number[]) => (isRootErr(e) ? Infinity : e * K / Math.max(Math.hypot(eye[0]! - s[0]!, eye[1]! - s[1]!, eye[2]! - s[2]!) - s[3]!, 1e-4));

interface Asset {
  geo: GeoAsset; cl: PageCluster[]; pages: number;
  /** per cluster: the group it is a member of (index into groups), -1 root */
  memberOf: Int32Array; groups: { members: number[]; products: number[]; page: number }[];
  /** per cluster: decoded positions (metres) of its vertices */
  pos: Float64Array[]; q: Uint32Array[];
  deps: number[][];
}

function decodeAsset(geo: GeoAsset, override?: Map<number, Uint8Array>): { a: Asset; errors: string[] } {
  const errors: string[] = [], cl: PageCluster[] = [];
  geo.pages.forEach((pg, k) => {
    const buf = override?.get(k) ?? new Uint8Array(readFileSync(`${OUT}/${pg.p}`));
    if (buf.length !== pg.n) errors.push(`page ${k}: ${buf.length} B, index names ${pg.n}`);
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
    if (c.childPage === NONE) { if (c.level !== 0) errors.push(`page ${c.page} cluster ${c.index}: level ${c.level} without a child page`); return; }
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
function swaps(a: Asset): { bad: number; free: Uint8Array } {
  let bad = 0; const free = new Uint8Array(a.cl.length);
  const order = a.groups.map((_, i) => i).sort((x, y) => Math.min(...a.groups[x]!.members.map((m) => a.cl[m]!.level)) - Math.min(...a.groups[y]!.members.map((m) => a.cl[m]!.level)));
  for (const gi of order) {
    const g = a.groups[gi]!; if (g.members.some((m) => a.cl[m]!.flags & 1) || g.products.some((m) => a.cl[m]!.flags & 1)) { for (const p of g.products) free[p] = 1; continue; }
    const om = odd(oddEdges(a, g.members)), op = odd(oddEdges(a, g.products));
    const same = om.size === op.size && [...om].every((e) => op.has(e));
    if (!same || g.members.some((m) => free[m])) { if (!same) bad++; for (const p of g.products) free[p] = 1; }
  }
  return { bad, free };
}

interface CutResult { skippedMulti: number; drawnVoxel: number; cuts: number; overlap: number; hole: number; crack: number; skippedFree: number; drawnMean: number; usableMean: number }
function cuts(a: Asset, srcOdd: Set<string>, srcMulti: Set<string>, free: Uint8Array, n: number, seed: number): CutResult {
  const R = rng(seed), res: CutResult = { skippedMulti: 0, drawnVoxel: 0, cuts: 0, overlap: 0, hole: 0, crack: 0, skippedFree: 0, drawnMean: 0, usableMean: 0 };
  const sph = a.geo.models.map((m) => m.sphere); const s0 = sph.reduce((b, s) => (s[3]! > b[3]! ? s : b), sph[0]!);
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
    a.cl.forEach((c, i) => { if (mx[i]! > 1) ov++; if (c.level === 0 && c.childPage === NONE && mn[i]! < 1) { ho++; if (process.env['B3_DEBUG'] && ho === 1) console.log('hole at', c.page, c.index, 'part', c.part, 'eye', eye, 'usable', usable.join(',')); } });
    // cracks: odd edges of the drawn set that are not open edges of the source
    const ids: number[] = []; drawn.forEach((v, i) => { if (v && !(a.cl[i]!.flags & 1) && !a.geo.parts[a.cl[i]!.part]!.voxel) ids.push(i); });
    const em = oddEdges(a, ids), users = new Map<string, boolean>();
    for (const i of ids) { const c = a.cl[i]!, Q = a.q[i]!; for (let t = 0; t < c.nt; t++) for (let kk = 0; kk < 3; kk++) { const e = ekey(c.part, Q, c.tris[t * 3 + kk]!, Q, c.tris[t * 3 + (kk + 1) % 3]!); users.set(e, (users.get(e) ?? true) && !!free[i]); } }
    let cr = 0;
    for (const [e, cnt] of em) if (cnt % 2 && !srcOdd.has(e)) {
      if (srcMulti.has(e)) res.skippedMulti++;
      else if (users.get(e)) res.skippedFree++;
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
const cat = loadCatalog(); mkdirSync(REPORT, { recursive: true });
const reportPath = `${REPORT}/check.json`;
let report: { assets: Record<string, unknown>; negative?: unknown } = { assets: {} };
try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { /* first run */ }

async function sourceOf(geo: GeoAsset, gp: GeoPart): Promise<{ P: Float64Array; T: Uint32Array; odd: Set<string>; multi: Set<string>; partIndex: number } | null> {
  const A = cat.assets[geo.id]!, m = A.models!.find((x) => x.name === gp.model)!, p = m.parts[gp.part]!, l = p.lods[0];
  if (!l || !l.ni) return null;
  const S = await decodeLod(A, m, l), pi = geo.parts.indexOf(gp);
  const Q = new Uint32Array(S.nv * 3); for (let i = 0; i < S.nv * 3; i++) Q[i] = Math.min(65535, Math.max(0, Math.round((S.pos[i]! - geo.lo[i % 3]!) / geo.step)));
  const cnt = new Map<string, number>();
  for (let t = 0; t < S.idx.length; t += 3) {
    const v = [S.idx[t]!, S.idx[t + 1]!, S.idx[t + 2]!], k = v.map((x) => `${Q[x * 3]},${Q[x * 3 + 1]},${Q[x * 3 + 2]}`);
    if (k[0] === k[1] || k[1] === k[2] || k[0] === k[2]) continue;
    for (let j = 0; j < 3; j++) { const a = k[j]!, b = k[(j + 1) % 3]!, e = pi + '|' + (a < b ? a + '|' + b : b + '|' + a); cnt.set(e, (cnt.get(e) ?? 0) + 1); }
  }
  return { P: S.pos, T: S.idx, odd: odd(cnt), multi: new Set([...cnt].filter(([, n]) => n > 2).map(([e]) => e)), partIndex: pi };
}

async function checkAsset(geo: GeoAsset, override?: Map<number, Uint8Array>, mutate?: (a: Asset) => void, quick = false) {
  const t0 = performance.now(), { a, errors } = decodeAsset(geo, override);
  if (mutate) { mutate(a); const e2: string[] = []; const b = rebuild(geo, a.cl, e2); Object.assign(a, b); errors.push(...e2); }
  const mono = monotone(a), sw = swaps(a);
  const srcOdd = new Set<string>(), srcMulti = new Set<string>(); const srcs = new Map<number, Awaited<ReturnType<typeof sourceOf>>>();
  for (const gp of geo.parts) { if (gp.voxel) continue; const s = await sourceOf(geo, gp); if (s) { srcs.set(s.partIndex, s); for (const e of s.odd) srcOdd.add(e); for (const e of s.multi) srcMulti.add(e); } }
  const cr = cuts(a, srcOdd, srcMulti, sw.free, quick ? 32 : nCuts, 11);
  const levels: Record<string, unknown>[] = [];
  if (likeness && !quick) for (const [pi, s] of srcs) {
    const gp = geo.parts[pi]!, sph = geo.models.find((m) => m.name === gp.model)!.sphere;
    const masks = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => silhouette(s!.P, s!.T, d, sph));
    for (let L = 0; L < gp.levels; L++) {
      const ids = levelCut(a, pi, L); if (!ids.length) continue;
      const nVox = ids.filter((i) => a.cl[i]!.flags & 1).length; if (nVox === ids.length) continue;
      const sp = soup(a, ids), h = hausdorff(sp.P, sp.T, s!.P, s!.T, 6000);
      const io = [0, 1, 2, 3, 4, 5, 6, 7].map((d) => iou(silhouette(sp.P, sp.T, d, sph), masks[d]!));
      levels.push({ part: pi, level: L, clusters: ids.length, voxelClusters: nVox, tris: sp.T.length / 3, err_mm: sp.err * 1000, h_cut_to_src_mm: h.ab * 1000, h_src_to_cut_mm: h.ba * 1000, mean_mm: (h.abMean + h.baMean) * 500, iou_min: Math.min(...io), iou_mean: io.reduce((x, y) => x + y, 0) / 8 });
    }
  }
  // voxel parts: the opacity mass of each level's cut (area the voxels stand for: -2 v^2 ln(1 - coverage), summed); a
  // level that thickens with distance would grow it
  const voxLevels: Record<string, unknown>[] = [];
  geo.parts.forEach((gp, pi) => {
    if (!gp.voxel) return;
    for (let L = 0; L < gp.levels; L++) {
      const ids = levelCut(a, pi, L); let area = 0, nVox = 0, nBr = 0, vc = 0;
      for (const i of ids) {
        const c = a.cl[i]!; if (!(c.flags & 1)) continue; vc++; nBr += c.nv; const v = geo.step * 2 ** (c.s ?? 0);
        for (const w of c.vox ?? []) { const cov = Math.min((w >>> 28) / 15, 14.5 / 15); area += -2 * v * v * Math.log(1 - cov); nVox++; }
      }
      if (vc) voxLevels.push({ part: pi, level: L, clusters: ids.length, voxelClusters: vc, bricks: nBr, voxels: nVox, area_m2: +area.toFixed(3) });
    }
  });
  const pass = !errors.length && !mono.length && !cr.overlap && !cr.hole && !cr.crack;
  return { pass, errors: errors.slice(0, 8), nErrors: errors.length, monotone: mono.length, monoFirst: mono.slice(0, 3), swapBad: sw.bad, freeClusters: sw.free.reduce((s, v) => s + v, 0), cuts: cr, levels, voxLevels, clusters: a.cl.length, groups: a.groups.length, pages: a.pages, ms: Math.round(performance.now() - t0) };
}

const rows: string[] = [];
for (const id of list) {
  const geo = geoAll.assets[id]; if (!geo) { console.log(`${id}: not in geo.json`); continue; }
  const r = await checkAsset(geo);
  report.assets[id] = r;
  const lv = r.levels as { level: number; err_mm: number; h_cut_to_src_mm: number; h_src_to_cut_mm: number; iou_min: number }[];
  const worst = lv.length ? `Hmax ${Math.max(...lv.map((l) => Math.max(l.h_cut_to_src_mm, l.h_src_to_cut_mm))).toFixed(1)} mm, IoU min ${Math.min(...lv.map((l) => l.iou_min)).toFixed(3)}` : '';
  rows.push(`| ${id} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.clusters} | ${r.groups} | ${r.pages} | ${r.nErrors} | ${r.monotone} | ${r.swapBad} | ${r.cuts.cuts} | ${r.cuts.overlap} | ${r.cuts.hole} | ${r.cuts.crack} | ${r.cuts.drawnMean.toFixed(1)} | ${worst} |`);
  console.log(rows[rows.length - 1]); if (!r.pass) console.log('  ', r.errors, r.monoFirst);
}
console.log('| asset | result | clusters | groups | pages | format/hierarchy errors | monotone | swap open-edge changes | cuts | overlap | hole | crack | drawn mean | likeness |');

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
