// A small cave with a pool, made here from formulas: no scan and no file of a store (docs/pool.md). A shell of rock with a hole for the sun, a floor of
// sand that goes down into the water, and boulders on the shore and in the water.
// usage (from engine/): bun tools/pool/scene.ts <out dir>      (run.cjs draws it)
// It writes two scenes. `below` is the reference of the mirror: it has no water and nothing under the level of the water, so an eye below that level sees
// what the water mirrors. The floor on the side of the eye is gone too, or its edge would stand in the way.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORE_FORMAT, checkScene, type SceneDoc } from '../../src/store/contract.ts';
import { encodeHeight } from '../../src/store/plants.ts';
import { concat, modelOf, plain } from '../rock_store.ts';

type V3 = [number, number, number];
type Triangle = [V3, V3, V3];
const SUN: V3 = [0.3, 0.86, -0.41], SPOT: V3 = [1.2, 0, -3.4], ROOM: V3 = [11, 7.5, 10];
/** a number in 0..1 for a point of a grid */
const random = (x: number, y: number, z: number): number => { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177); h = Math.imul(h ^ (h >>> 13), 1103515245); return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32; };
function noise(x: number, y: number, z: number): number {
  const i = [x, y, z].map(Math.floor) as V3, f = [x - i[0], y - i[1], z - i[2]].map((t) => t * t * (3 - 2 * t)) as V3; let s = 0;
  for (let c = 0; c < 8; c++) { const d = [c & 1, (c >> 1) & 1, c >> 2] as V3; s += random(i[0] + d[0], i[1] + d[1], i[2] + d[2]) * d.reduce((w, b, k) => w * (b ? f[k]! : 1 - f[k]!), 1); }
  return s * 2 - 1;
}
const rough = (x: number, y: number, z: number): number => { let s = 0, a = 1; for (let k = 0; k < 5; k++, a *= 0.5) s += a * noise(x * 2 ** k + 7 * k, y * 2 ** k, z * 2 ** k); return s; };

/** the floor: a beach at the front, the pool, and the foot of the rock round it. The water stands at 0 */
export function floorAt(x: number, z: number): number {
  const beach = (z - 2.2 + 0.7 * Math.sin(x * 0.45)) * 0.17, deep = -2.1 + 0.25 * noise(x * 0.4, 0, z * 0.4), bank = Math.max(Math.hypot(x / 9.5, (z + 1) / 8.6) - 1, 0) * 6;
  const soft = (a: number, b: number, k: number): number => { const h = Math.min(Math.max(0.5 + 0.5 * (a - b) / k, 0), 1); return b * (1 - h) + a * h + k * h * (1 - h); };
  return Math.min(soft(beach, deep, 0.8) + bank + 0.05 * noise(x * 1.3, 3, z * 1.3), 5);
}
/** a net of `w` x `h` quads as triangles */
function net(w: number, h: number, at: (u: number, v: number) => V3, open: (p: V3) => boolean = () => false): Triangle[] {
  const out: Triangle[] = [];
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const p = at(i / w, j / h), q = at((i + 1) / w, j / h), r = at((i + 1) / w, (j + 1) / h), t = at(i / w, (j + 1) / h);
    if (open(p.map((v, k) => (v + r[k]!) / 2) as V3)) continue;
    out.push([p, r, q], [p, t, r]);
  }
  return out;
}
/** the shell: a dome with ledges, open where the sun comes in. A second one round it stops the light that one layer lets through at its own ledges */
const shell = (w: number, h: number, wide: number): Triangle[] => net(w, h, (u, v) => {
  const a = u * 2 * Math.PI, e = v * Math.PI / 2, d: V3 = [Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)], n = Math.cos(a), m = Math.sin(a);
  const r = wide + 0.16 * rough(n * 2.1 + 5, e * 2.6, m * 2.1) + 0.03 * Math.sin(e * 26 + 3 * noise(n * 3, 2, m * 3)) * Math.cos(e);
  return [d[0] * ROOM[0] * r, d[1] * ROOM[1] * r - 1.2 * (1 - v), d[2] * ROOM[2] * r];
}, (p) => { const k = (p[1] - SPOT[1]) / SUN[1], x = p[0] - SPOT[0] - k * SUN[0], z = p[2] - SPOT[2] - k * SUN[2]; return p[1] > 2 && Math.hypot(x, z) < 1.7 + 0.5 * noise(p[0], p[1], p[2]); });
const boulder = (at: V3, size: V3, seed: number): Triangle[] => net(42, 18, (u, v) => {
  const a = u * 2 * Math.PI, e = (v - 0.5) * Math.PI, d: V3 = [Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e)], r = 1 + 0.35 * rough(d[0] * 1.4 + seed, d[1] * 1.4, d[2] * 1.4);
  return d.map((x, k) => at[k]! + x * size[k]! * r) as V3;
});
export const BOULDERS: readonly (readonly [at: V3, size: V3])[] = [[[-3.4, 0.1, -1.4], [1.1, 0.9, 0.9]], [[-5.2, 0.4, 0.6], [1.5, 1.4, 1.2]], [[3.9, -0.1, 0.4], [0.7, 0.55, 0.8]], [[1.9, -1.3, -1.2], [0.7, 0.6, 0.6]], [[5.6, 0.8, -4.6], [1.5, 2.2, 1.4]], [[0.3, -1.6, -3.1], [0.6, 0.5, 0.7]], [[2.2, 0.25, 2.9], [0.45, 0.35, 0.4]]];

/** The corners as a mesh file holds them (shaders/mesh.shade.ts VIn: x, y, z on the grid, the normal of the flat triangle), as a stream of meshoptimizer that is not
 *  made small: the difference of each byte from the vertex before, by blocks of 256 vertices */
function vertices(tris: readonly Triangle[], lo: V3, hi: V3): Uint8Array {
  const n = tris.length * 3, raw = new Uint8Array(n * 12), v = new DataView(raw.buffer);
  tris.forEach((t, i) => {
    const e = [1, 2].map((j) => t[j]!.map((x, k) => x - t[0][k]!)) as [V3, V3], m = [e[0][1] * e[1][2] - e[0][2] * e[1][1], e[0][2] * e[1][0] - e[0][0] * e[1][2], e[0][0] * e[1][1] - e[0][1] * e[1][0]] as V3, s = m.reduce((a, x) => a + Math.abs(x), 0) || 1;
    let x = m[0] / s, y = m[1] / s; if (m[2] < 0) [x, y] = [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
    t.forEach((p, j) => { const o = (i * 3 + j) * 12; p.forEach((w, k) => { v.setUint16(o + k * 2, Math.round((w - lo[k]!) / (hi[k]! - lo[k]!) * 65535), true); }); raw[o + 6] = Math.round(x * 127) + 128; raw[o + 7] = Math.round(y * 127) + 128; });
  });
  const out: Uint8Array[] = [Uint8Array.of(0xa0)];
  for (let b = 0; b < n; b += 256) {
    const count = Math.min(256, n - b), groups = Math.ceil(count / 16);
    for (let k = 0; k < 12; k++) {
      const plane = new Uint8Array(Math.ceil(groups / 4) + groups * 16); plane.fill(0xff, 0, Math.ceil(groups / 4));
      for (let i = 0; i < count; i++) { const at = (b + i) * 12 + k, d = raw[at]! - (at >= 12 ? raw[at - 12]! : raw[k]!) << 24 >> 24; plane[Math.ceil(groups / 4) + i] = (d << 1) ^ (d >> 7); }
      out.push(plane);
    }
  }
  const tail = new Uint8Array(32); tail.set(raw.subarray(0, 12), 20); return concat([...out, tail]);
}
/** triangles with three new corners each, as a stream of meshoptimizer: a code for each, then the table of the codes */
const triangles = (n: number): Uint8Array => { const b = new Uint8Array(1 + n + 16); b[0] = 0xe0; b.fill(0xf0, 1, 1 + n); return b; };

export function sceneDoc(height: SceneDoc['terrain']['height'], size: number, below: boolean): SceneDoc {
  const params = { cls: 'rock', smin: 1, smax: 1, lean: 0, sink: 0, far: 3000, shadow: 3000, thin: 1, sway: 0, flutter: 0, through: 0, cover: 0 } as const;
  const views = { shore: { pos: [4.6, 1.2, 3.4], yaw: -0.95, pitch: -0.26 }, down: { pos: [-0.6, 2.7, 3.4], yaw: 0.35, pitch: -0.85 }, mirror: { pos: [-1.5, 0.7, 2.7], yaw: 0.18, pitch: -0.05 } };
  return {
    format: 'engine-scene/1', name: below ? 'below' : 'pool', store: './', terrain: { size, height, grounds: ['sand'], sand: { ripples: 0.3, gravel: 1, patches: 0.6, damp: 0.6 } }, meshes: [{ id: 'cave/cave', params }], instances: [{ kind: 'list', items: [[0, 0, 0, 0, 1, 0.5]] }],
    sun: { dir: SUN, color: [6.2, 5.5, 4.5, 0.6] }, sky: { fog: 0.00001, air: { density: 0.012, falloff: 0, uneven: 0.4, size: 2.5, forward: 0.5 } }, exposure: { min: 0.4, max: 5, stops: -0.3 },
    views, firstView: 'shore',
    ...(below ? {} : { pools: [{ at: [0, 0, -1.5], size: [24, 22], absorb: [0.47, 0.06, 0.03], scatter: [0.02, 0.05, 0.05], ripple: { height: 0.0012, length: 0.35 } }] }),
  } as unknown as SceneDoc;
}

function write(out: string, below: boolean): void {
  mkdirSync(out, { recursive: true });
  const N = 257, SIZE = 64, lo = -4, hi = 6, floor = (x: number, z: number): number => { const y = floorAt(x, z); return below && (y < 0 || z > 0) ? lo : Math.min(Math.max(y, lo), hi); };
  const h = Uint16Array.from({ length: N * N }, (_, i) => Math.round((floor((i % N / (N - 1) - 0.5) * SIZE, (Math.floor(i / N) / (N - 1) - 0.5) * SIZE) - lo) / (hi - lo) * 65535)), b = encodeHeight(h, N); writeFileSync(out + '/height.bin', b);
  const sand = plain(out, 'sand', [172, 160, 138]), rock = plain(out, 'cave', [150, 132, 112]), uvo = [0, 0, 1, 1];
  // (an instance stands on the ground under the middle of the map, so the rock is made that much lower)
  const foot = floor(0, 0), tris = [...shell(210, 64, 1), ...shell(70, 24, 1.12), ...BOULDERS.flatMap(([at, size], k) => boulder(at, size, 11 * k))].filter((t) => !below || t.some((p) => p[1] > 0)).map((t) => t.map((p) => [p[0], p[1] - foot, p[2]] as V3) as Triangle);
  const all = tris.flat(), low = [0, 1, 2].map((k) => all.reduce((m, p) => Math.min(m, p[k]!), Infinity)) as V3, high = [0, 1, 2].map((k) => all.reduce((m, p) => Math.max(m, p[k]!), -Infinity)) as V3;
  // the rock is one mesh file and no cluster pages: the software GPU, which draws the pictures where there is no other, has too few storage buffers for those
  const v = vertices(tris, low, high), t = triangles(tris.length); writeFileSync(out + '/cave.bin', concat([v, t]));
  const model = modelOf('cave', low, high, [{ mat: 0, uvo }]), lod = { nv: all.length, ni: all.length, f: 3, v: [0, v.length], i: [v.length, t.length] };
  writeFileSync(out + '/catalog.json', JSON.stringify({ format: STORE_FORMAT, assets: { sand: { kind: 'ground', metres: 4, files: sand.files, materials: [sand.material('sand_0')] }, cave: { kind: 'plant', files: [...rock.files, { p: 'cave.bin', n: v.length + t.length }], materials: [rock.material('cave_0')], models: [{ ...model, parts: [{ ...model.parts[0]!, lods: [lod] }] }] } } }));
  const doc = sceneDoc({ file: { p: 'height.bin', n: b.length }, n: N, min: lo, max: hi } as unknown as SceneDoc['terrain']['height'], SIZE, below), bad = checkScene(doc); if (bad.length) { console.log(bad.join('\n')); process.exit(1); }
  writeFileSync(out + '/scene.json', JSON.stringify(doc)); console.log(`${out}/scene.json: ${tris.length} triangles`);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2]; if (!out) { console.log('usage: bun tools/pool/scene.ts <out dir>'); process.exit(1); }
  write(out + '/pool', false); write(out + '/below', true);
}
