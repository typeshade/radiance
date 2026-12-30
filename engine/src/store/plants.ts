// The scene's own files: plants, the height map (port of out/lane_mob/src/app/store.js).
import type { PlantFileRec, Scene } from './types.ts';

// spread the even bits of a Morton code back into a coordinate
const even = (v: number): number => { v &= 0x55555555; v = (v | (v >>> 1)) & 0x33333333; v = (v | (v >>> 2)) & 0x0F0F0F0F; v = (v | (v >>> 4)) & 0x00FF00FF; return (v | (v >>> 8)) & 0xFFFF; };

export const MAP_SPAN = 4 ** 14;

/** A file of plants: runs (model, count), then eight byte planes per plant along a Morton curve.
 *  Returns two 32-bit words a plant (place.shade.ts reads them) and the runs. */
export function decodePlants(bytes: Uint8Array, from = 0, span = MAP_SPAN, name = ''): { words: Uint32Array; runs: [number, number][] } {
  const what = name ? `the file of plants ${name}` : 'a file of plants';
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), nr = bytes.length >= 2 ? dv.getUint16(0, true) : 0, runs: [number, number][] = []; let n = 0;
  if (bytes.length < 2 + 6 * nr) throw new Error(`${what} is shorter than its list of runs`);
  for (let r = 0; r < nr; r++) { const run: [number, number] = [dv.getUint16(2 + 6 * r, true), dv.getUint32(4 + 6 * r, true)]; runs.push(run); n += run[1]; }
  if (bytes.length !== 2 + 6 * nr + n * 8) throw new Error(`${what} is not as long as its runs say`);
  const b = bytes.subarray(2 + 6 * nr), at8 = (i: number) => b[i]!;
  const w = new Uint32Array(n * 2), end = from + span; let i = 0;
  for (const [m, count] of runs) {
    for (let at = from, last = i + count; i < last; i++) {
      at += (at8(i) | (at8(n + i) << 8) | (at8(2 * n + i) << 16) | (at8(3 * n + i) << 24)) >>> 0;
      if (at >= end) throw new Error(`${what} leads plant ${i} off its ${span === MAP_SPAN ? 'map' : 'square'}`);
      w[2 * i] = (even(at) | (even(at >>> 1) << 14) | (at8(7 * n + i) << 28)) >>> 0;
      w[2 * i + 1] = (m | (at8(4 * n + i) << 10) | (at8(5 * n + i) << 18) | (at8(6 * n + i) << 25)) >>> 0;
    }
  }
  return { words: w, runs };
}

/** The inverse of decodePlants: the plants of a map or of a square (from, span), two words each, to the bytes of a file. They are sorted by model, then along the curve. */
export function encodePlants(words: Uint32Array, from = 0, span = MAP_SPAN): Uint8Array {
  const spread = (v: number): number => { let m = 0; for (let i = 0; i < 14; i++) m += ((v >> i) & 1) * 4 ** i; return m; }, n = words.length / 2;
  const all = Array.from({ length: n }, (_, i) => { const a = words[2 * i]!, b = words[2 * i + 1]!; return { m: b & 1023, at: spread(a & 16383) + 2 * spread((a >>> 14) & 16383), a, b }; }).sort((x, y) => x.m - y.m || x.at - y.at);
  const runs: [number, number][] = []; for (const p of all) { const r = runs.at(-1); if (r?.[0] === p.m) r[1]++; else runs.push([p.m, 1]); }
  const out = new Uint8Array(2 + 6 * runs.length + 8 * n), dv = new DataView(out.buffer), b = out.subarray(2 + 6 * runs.length); dv.setUint16(0, runs.length, true);
  runs.forEach(([m, c], r) => { dv.setUint16(2 + 6 * r, m, true); dv.setUint32(4 + 6 * r, c, true); });
  all.forEach((p, i) => {
    if (p.at < from || p.at >= from + span) throw new Error(`plant ${i} of mesh ${p.m} lies off the square`);
    const step = p.at - (i && all[i - 1]!.m === p.m ? all[i - 1]!.at : from);
    [step, step >>> 8, step >>> 16, step >>> 24, p.b >>> 10, (p.b >>> 18) & 127, p.b >>> 25, p.a >>> 28].forEach((v, k) => { b[k * n + i] = v & 255; });
  });
  return out;
}

export interface PlantFile {
  readonly file: PlantFileRec;
  readonly first: number;
  readonly count: number;
  readonly from: number;
  readonly span: number;
  /** the square's rectangle on the map in metres (x, z); the far layer has none */
  readonly lo?: readonly [number, number];
  readonly hi?: readonly [number, number];
}

/** The files of a scene's plants in the order the page keeps them: the far layer, then the squares row by row. */
export function plantFiles(scene: Scene): PlantFile[] {
  const T = scene.plants.tiles, shift = 14 - Math.log2(T), out: PlantFile[] = []; let first = 0;
  const spread = (v: number) => { let m = 0; for (let i = 0; i < 14; i++) m += ((v >> i) & 1) * 4 ** i; return m; };
  if (!Number.isInteger(shift) || shift < 0 || shift > 14 || scene.plants.files.length !== 1 + T * T) throw new Error('the scene\'s squares of plants are not a power of two each way');
  if (scene.perModel.length !== scene.models.length) throw new Error('the scene\'s count of plants per model is not one per model');
  scene.plants.files.forEach((f, k) => {
    if (!f) return;
    if (k) {
      const i = (k - 1) % T, j = Math.floor((k - 1) / T);
      out.push({ file: f, first, count: f.count, from: spread(i << shift) + 2 * spread(j << shift), span: 4 ** shift, lo: [(i / T - 0.5) * scene.size, (j / T - 0.5) * scene.size], hi: [((i + 1) / T - 0.5) * scene.size, ((j + 1) / T - 0.5) * scene.size] });
    } else out.push({ file: f, first, count: f.count, from: 0, span: MAP_SPAN });
    first += f.count;
  });
  if (first + (scene.inline ?? 0) !== scene.count || scene.perModel.reduce((a, b) => a + b, 0) !== scene.count) throw new Error('the files of plants do not add up to the scene\'s count');
  return out;
}

/** The height map: n x n heights of 16 bits, stored as the change of the step along a row from the row before. */
export function decodeHeight(bytes: Uint8Array, n: number): Uint16Array {
  if (bytes.length !== 2 * n * n) throw new Error('the height map is not n x n heights');
  const h = new Uint16Array(n * n);
  for (let i = 0; i < n * n; i++) h[i] = bytes[i]! | (bytes[n * n + i]! << 8);
  for (let j = 1; j < n; j++) for (let i = 0; i < n; i++) h[j * n + i]! += h[(j - 1) * n + i]!;
  for (let j = 0; j < n; j++) for (let i = 1; i < n; i++) h[j * n + i]! += h[j * n + i - 1]!;
  return h;
}

/** The inverse of decodeHeight: n x n heights (row by row, rows along +z) to the stored bytes. Each value becomes its
 *  change from the value before it in its row, then that from the same change one row before (mod 2^16); the low
 *  bytes of all n x n values come first, then the high bytes. */
export function encodeHeight(h: Uint16Array, n: number): Uint8Array {
  if (h.length !== n * n) throw new Error('the heights are not n x n');
  const d = new Uint16Array(h);
  for (let j = 0; j < n; j++) for (let i = n - 1; i > 0; i--) d[j * n + i] = (d[j * n + i]! - d[j * n + i - 1]!) & 0xffff;
  for (let j = n - 1; j > 0; j--) for (let i = 0; i < n; i++) d[j * n + i] = (d[j * n + i]! - d[(j - 1) * n + i]!) & 0xffff;
  const out = new Uint8Array(2 * n * n);
  for (let i = 0; i < n * n; i++) { out[i] = d[i]! & 0xff; out[n * n + i] = d[i]! >> 8; }
  return out;
}

// Catmull-Rom weights of the samples i - 1 .. i + 2 at the fraction t of the cell (i, i + 1), and their derivatives along t.
const crW = (t: number): [number, number, number, number] => { const t2 = t * t, t3 = t2 * t; return [(-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2]; };
const crS = (t: number): [number, number, number, number] => { const t2 = t * t; return [(-3 * t2 + 4 * t - 1) / 2, (9 * t2 - 10 * t) / 2, (-9 * t2 + 8 * t + 1) / 2, (3 * t2 - 2 * t) / 2]; };

/** The ground at (x, z) metres: [height, dh/dx, dh/dz]. A Catmull-Rom (bicubic) surface through the height map's samples,
 *  samples past the map's edge clamped to it; its slope has no step at a cell's edge. The same sum as the GPU's
 *  terrainHeightGrad (shaders/lib-common.shade.ts), clamp included. */
export function groundGrad(h: Uint16Array, scene: Scene, x: number, z: number): [number, number, number] {
  const HN = scene.height.n, m = HN - 1, cl = (v: number) => Math.min(Math.max((v / scene.size + 0.5) * m, 0), HN - 1.001);
  const u = cl(x), v = cl(z), i = Math.floor(u), j = Math.floor(v), wx = crW(u - i), sx = crS(u - i), wz = crW(v - j), sz = crS(v - j);
  const at = (a: number, b: number) => h[Math.min(Math.max(a, 0), m) + HN * Math.min(Math.max(b, 0), m)]! / 65535 * (scene.height.max - scene.height.min) + scene.height.min;
  let y = 0, gx = 0, gz = 0;
  for (let b = 0; b < 4; b++) {
    let r = 0, rs = 0;
    for (let a = 0; a < 4; a++) { const s = at(i - 1 + a, j - 1 + b); r += s * wx[a]!; rs += s * sx[a]!; }
    y += r * wz[b]!; gx += rs * wz[b]!; gz += r * sz[b]!;
  }
  const k = m / scene.size;
  return [y, gx * k, gz * k];
}

/** The ground height at (x, z) metres (groundGrad). */
export function groundAt(h: Uint16Array, scene: Scene, x: number, z: number): number {
  return groundGrad(h, scene, x, z)[0];
}
