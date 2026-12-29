// A small cave with a warm pool, made here from numbers and no file of a store, to see the steam of the engine (docs/steam.md): a rough dome with a hole in its roof, the
// sun through it, stones on the shore and a dark plate for the water. The engine draws no water of its own.
// usage (from engine/): bun tools/steam_scene.ts <folder> [vents]     writes <folder>/steam.scene.json and its files
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexText } from '../src/store/checksum.ts';
import { GEO_FORMAT, STORE_FORMAT, checkScene, toInternal, type GeoAssetRec, type SceneDoc, type SteamDoc, type Vec3 } from '../src/store/contract.ts';
import { encodeHeight, groundAt } from '../src/store/plants.ts';
import type { AssetRec } from '../src/store/types.ts';
import { plainPage } from './cave_scene.ts';
import { concat, modelOf, plain } from './rock_store.ts';

type V3 = [number, number, number];
type Tri = [V3, V3, V3];
const hash = (x: number, y: number, z: number): number => { const v = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453; return v - Math.floor(v); };
/** a smooth noise, -1 to 1 */
function noise(x: number, y: number, z: number): number {
  const i = [x, y, z].map(Math.floor) as V3, f = [x - i[0], y - i[1], z - i[2]].map((t) => t * t * (3 - 2 * t)) as V3; let s = 0;
  for (let k = 0; k < 8; k++) s += hash(i[0] + (k & 1), i[1] + (k >> 1 & 1), i[2] + (k >> 2)) * (k & 1 ? f[0] : 1 - f[0]) * (k >> 1 & 1 ? f[1] : 1 - f[1]) * (k >> 2 ? f[2] : 1 - f[2]);
  return s * 2 - 1;
}
const rough = (x: number, y: number, z: number): number => noise(x, y, z) * 0.6 + noise(x * 2.1, y * 2.1, z * 2.1) * 0.3 + noise(x * 4.3, y * 4.3, z * 4.3) * 0.15 + noise(x * 9, y * 9, z * 9) * 0.07;

const SUN: V3 = [0.33, 0.85, -0.41], HOLE = { at: [3.6, 9, -4.4] as V3, size: [2.6, 2.2] as const };
/** the shore: how far the water goes from the middle on the way a */
const shoreAt = (a: number): number => 5 + 0.7 * Math.sin(a * 2 + 0.6) + 0.4 * Math.sin(a * 3 + 2) + 0.2 * Math.sin(a * 5);
export const OUTLINE = Array.from({ length: 32 }, (_, i) => { const a = i * Math.PI / 16; return [Math.round(shoreAt(a) * Math.cos(a) * 100) / 100, Math.round(shoreAt(a) * Math.sin(a) * 100) / 100] as const; });
/** what the scene says of its steam */
export const POOL: SteamDoc = { pool: { outline: OUTLINE, height: 0 }, outside: { hole: HOLE } };

/** the same pool with two small vents on its shore */
export const VENTED: SteamDoc = { ...POOL, vents: [{ at: [4.4, -3.6], radius: 0.4, speed: 0.6 }, { at: [-1.2, -5.4], radius: 0.3, speed: 0.5 }], churn: 5, thin: 1.5 };

const AROUND = 120, UP = 42;
/** the dome, seen from inside. Its triangles go by patches of 42, so that a cluster is one place */
function dome(): Tri[] {
  const at = (i: number, j: number): V3 => {
    const a = (i % AROUND) / AROUND * 2 * Math.PI, e = -0.22 + j / UP * (Math.PI / 2 + 0.22), d: V3 = [Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)], r = 1 + 0.2 * rough(d[0] * 3.1 + 9, d[1] * 3.1, d[2] * 3.1);
    return [d[0] * 14.5 * r, d[1] * 9.5 * r, d[2] * 13 * r];
  }, out: Tri[] = [];
  for (let b = 0; b < UP; b += 7) for (let c = 0; c < AROUND; c += 3) for (let j = b; j < b + 7; j++) for (let i = c; i < c + 3; i++) {
    const p = at(i, j), q = at(i + 1, j), r = at(i + 1, j + 1), t = at(i, j + 1), m = [0, 1, 2].map((k) => (p[k]! + q[k]! + r[k]! + t[k]!) / 4) as V3;
    if (m[1] > 5 && Math.hypot((m[0] - HOLE.at[0]) / HOLE.size[0], (m[2] - HOLE.at[2]) / HOLE.size[1]) < 1 + 0.25 * noise(m[0], 1, m[2])) continue;
    out.push([p, r, q]); if (j < UP - 1) out.push([p, t, r]);
  }
  return out;
}
/** a plain shell over the dome, so that no sun comes in at the dome's foot. Its hole leaves the way of the sun free */
function shell(): Tri[] {
  const N = 42, M = 14, at = (i: number, j: number): V3 => { const a = (i % N) / N * 2 * Math.PI, e = -0.2 + j / M * (Math.PI / 2 + 0.2); return [Math.cos(a) * Math.cos(e) * 19, Math.sin(e) * 13, Math.sin(a) * Math.cos(e) * 17.5]; }, out: Tri[] = [];
  for (let j = 0; j < M; j++) for (let i = 0; i < N; i++) {
    const p = at(i, j), q = at(i + 1, j), r = at(i + 1, j + 1), t = at(i, j + 1), m = [0, 1, 2].map((k) => (p[k]! + q[k]! + r[k]! + t[k]!) / 4) as V3, back = (m[1] - HOLE.at[1]) / SUN[1];
    if (m[1] > 5 && Math.hypot(m[0] - back * SUN[0] - HOLE.at[0], m[2] - back * SUN[2] - HOLE.at[2]) < 5) continue;
    out.push([p, r, q]); if (j < M - 1) out.push([p, t, r]);
  }
  return out;
}
/** a stone: a ball that the noise has dented */
function stone(x: number, y: number, z: number, r: number, seed: number): Tri[] {
  const N = 14, M = 9, at = (i: number, j: number): V3 => { const a = (i % N) / N * 2 * Math.PI, e = (j / M - 0.5) * Math.PI, d: V3 = [Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)], k = r * (1 + 0.45 * rough(d[0] * 1.4 + seed, d[1] * 1.4, d[2] * 1.4)); return [x + d[0] * k * 1.2, y + d[1] * k * 0.8, z + d[2] * k]; }, out: Tri[] = [];
  for (let j = 0; j < M; j++) for (let i = 0; i < N; i++) { const p = at(i, j), q = at(i + 1, j), s = at(i + 1, j + 1), t = at(i, j + 1); if (j) out.push([p, s, q]); if (j < M - 1) out.push([p, t, s]); }
  return out;
}

/** The triangles as a mesh file too, for a device without the cluster path: two streams of meshoptimizer that pack nothing (its vertex codec 0 with whole bytes, and a triangle of three new
 *  vertices each time). Corners at one place share their normal */
function meshFile(tris: readonly Tri[], lo: V3, size: V3, normals: Map<string, V3>): { bytes: Uint8Array; v: [number, number]; i: [number, number] } {
  const n = tris.length * 3, raw = new Uint8Array(n * 12), dv = new DataView(raw.buffer), byte = (v: number): number => Math.round(Math.min(Math.max(v, -1), 1) * 127) + 128;
  tris.flat().forEach((p, i) => {
    const m = normals.get(p.join())!, l = Math.abs(m[0]) + Math.abs(m[1]) + Math.abs(m[2]) || 1; let x = m[0] / l, y = m[1] / l; if (m[2] < 0) [x, y] = [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
    for (let k = 0; k < 3; k++) dv.setUint16(i * 12 + k * 2, Math.round((p[k]! - lo[k]!) / (size[k]! || 1) * 65535), true);
    raw[i * 12 + 6] = byte(x); raw[i * 12 + 7] = byte(y);
  });
  const out: number[] = [0xa0];
  for (let b = 0; b < n; b += 256) { const c = Math.min(256, n - b), groups = Math.ceil(c / 16); for (let k = 0; k < 12; k++) {
    for (let g = 0; g < groups; g += 4) out.push(0xff >> 2 * Math.max(4 - (groups - g), 0));
    for (let i = 0; i < groups * 16; i++) { const j = b + i, d = i < c ? (raw[j * 12 + k]! - raw[Math.max(j - 1, 0) * 12 + k]!) << 24 >> 24 : 0; out.push((d << 1 ^ d >> 7) & 255); }
  } }
  for (let i = 0; i < 20; i++) out.push(0); out.push(...raw.subarray(0, 12));
  const v: [number, number] = [0, out.length], index = new Uint8Array(1 + tris.length + 16).fill(0xf0, 1, 1 + tris.length); index[0] = 0xe0; return { bytes: concat([Uint8Array.from(out), index]), v, i: [v[1], index.length] };
}
/** the mean of the triangles that meet at each corner */
function normalsOf(tris: readonly Tri[]): Map<string, V3> {
  const m = new Map<string, V3>(); for (const [a, b, c] of tris) { const u = b.map((v, k) => v - a[k]!) as V3, w = c.map((v, k) => v - a[k]!) as V3, n: V3 = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]; for (const p of [a, b, c]) { const o = m.get(p.join()); m.set(p.join(), o ? o.map((v, k) => v + n[k]!) as V3 : n); } }
  return m;
}

/** writes the scene, and gives its document */
export function steamScene(out: string, steam: SteamDoc | null = POOL): SceneDoc {
  mkdirSync(out, { recursive: true });
  const files = new Map<string, Uint8Array>(), put = (p: string, b: Uint8Array): { p: string; n: number } => { files.set(p, b); writeFileSync(`${out}/${p}`, b); return { p, n: b.length }; };
  const N = 257, SIZE = 64, LOW = -1.6, HIGH = 1.6, h = Uint16Array.from({ length: N * N }, (_, i) => {
    const x = (i % N / (N - 1) - 0.5) * SIZE, z = (Math.floor(i / N) / (N - 1) - 0.5) * SIZE, d = Math.hypot(x, z) - shoreAt(Math.atan2(z, x)), y = d < 0 ? Math.max(d * 0.7, -1.2) : Math.min(d * 0.16, 0.7) + 0.08 * rough(x * 0.9, 3, z * 0.9) * Math.min(d, 1);
    return Math.round((y - LOW) / (HIGH - LOW) * 65535);
  }), height = { file: put('height.bin', encodeHeight(h, N)), n: N, min: LOW, max: HIGH };
  const PAGE = 42 * 36, stones = Array.from({ length: 13 }, (_, i) => { const a = i * 0.483 * 1.02 + 0.3 * hash(i, 1, 1), r = 0.35 + 0.65 * hash(i, 2, 1) ** 2, d = shoreAt(a) + 0.35 + r * 0.7; return stone(d * Math.cos(a), r * 0.25, d * Math.sin(a), r, i * 7.3); }).flat();
  const water = OUTLINE.map((p, i): Tri => { const n = OUTLINE[(i + 1) % OUTLINE.length]!; return [[0, 0, 0], [n[0] * 1.06, 0, n[1] * 1.06], [p[0] * 1.06, 0, p[1] * 1.06]]; });
  // (a page holds 64 KiB, and each piece here has one)
  const pieces: Record<string, { tris: Tri[]; paint: string; normals: Map<string, V3> }> = {}, COLOR: Record<string, V3> = { rock: [122, 120, 118], stone: [116, 112, 108], water: [52, 74, 76] };
  for (const [paint, tris] of [['rock', [...dome(), ...shell()]], ['stone', stones], ['water', water]] as const) { const normals = normalsOf(tris); for (let i = 0; i < tris.length; i += PAGE) pieces[`${paint}${i / PAGE}`] = { tris: tris.slice(i, i + PAGE), paint, normals }; }
  const uvo = [0, 0, 1, 1], assets: Record<string, GeoAssetRec> = {}, sand = plain(out, 'sand', [150, 142, 130]), used: Record<string, AssetRec> = { ground: { kind: 'ground', metres: 4, files: sand.files, materials: [sand.material('ground_0')] } as unknown as AssetRec };
  const paints = Object.fromEntries(Object.entries(COLOR).map(([k, rgb]) => [k, plain(out, k, rgb)]));
  for (const [id, { tris, paint: k, normals }] of Object.entries(pieces)) {
    const p = plainPage(tris), paint = paints[k]!, f = put(`${id}.bin`, p.bytes), model = modelOf(id, p.lo, p.hi, [{ mat: 0, uvo }]), mesh = meshFile(tris, p.lo, p.hi.map((v, j) => v - p.lo[j]!) as V3, normals), n = tris.length * 3;
    assets[id] = { id, step: p.step, lo: p.lo, parts: [{ model: id, part: 0, mat: 0, alpha: false, uvo }], pages: [{ ...f, clusters: p.clusters, levels: [0, 0], deps: [] }] } as unknown as GeoAssetRec;
    used[id] = { kind: 'plant', files: [...paint.files, put(`${id}.mesh.bin`, mesh.bytes)], materials: [paint.material(`${id}_0`)], models: [{ ...model, parts: [{ ...model.parts[0]!, lods: [{ nv: n, ni: n, f: 3, v: mesh.v, i: mesh.i }] }] }] } as unknown as AssetRec;
  }
  writeFileSync(`${out}/geo.json`, indexText({ format: GEO_FORMAT, assets }, (p) => files.get(p)!)); writeFileSync(`${out}/catalog.json`, JSON.stringify({ format: STORE_FORMAT, assets: used }));
  const ids = Object.keys(pieces), params = { cls: 'rock', smin: 1, smax: 1, lean: 0, sink: 0, far: 300, shadow: 300, thin: 1, sway: 0, flutter: 0, through: 0, cover: 0 }, look = (pos: V3, to: V3, fov: number) => { const d = to.map((v, k) => v - pos[k]!) as V3, n = Math.hypot(...d); return { pos: pos as Vec3, yaw: Math.atan2(d[0], -d[2]), pitch: Math.asin(d[1] / n), fov }; };
  const doc = {
    format: 'engine-scene/1', name: 'steam', store: './', terrain: { size: SIZE, height, grounds: ['ground'] }, meshes: ids.map((id) => ({ id: `${id}/${id}`, params })), instances: [{ kind: 'list', items: ids.map((_, i) => [i, 0, 0, 0, 1, 0.5]) }],
    sun: { dir: SUN, color: [3.4, 3.1, 2.7, 0.22] }, sky: { fog: 0.00001, air: { density: 0.006, forward: 0.6, uneven: 0.3 } }, exposure: { fixed: 1.9 },
    views: { shore: look([-8.4, 1.9, 6.2], [1.2, 1.1, -1.2], 0.95), low: look([-6.6, 1.05, 2.2], [2, 0.9, -1], 0.8), away: look([-8.4, 1.9, 6.2], [-13, 2, 12], 0.95) }, firstView: 'shore', geometry: { index: 'geo.json', slots: 64 }, ...(steam ? { steam } : {}),
  } as unknown as SceneDoc, sink = groundAt(h, toInternal(doc).scene, 0, 0), last = { ...doc, meshes: doc.meshes.map((m) => ({ ...m, params: { ...m.params, sink } })) } as SceneDoc, bad = checkScene(last);
  if (bad.length) throw new Error(bad.join('\n'));
  writeFileSync(`${out}/steam.scene.json`, JSON.stringify(last)); return last;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2]; if (!out) { console.log('usage: bun tools/steam_scene.ts <folder> [vents]'); process.exit(1); }
  steamScene(out, process.argv[3] === 'vents' ? VENTED : POOL); console.log(`${out}/steam.scene.json`);
}
