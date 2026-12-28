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
const crW = (t: number, o: Float64Array): void => { const t2 = t * t, t3 = t2 * t; o[0] = (-t3 + 2 * t2 - t) / 2; o[1] = (3 * t3 - 5 * t2 + 2) / 2; o[2] = (-3 * t3 + 4 * t2 + t) / 2; o[3] = (t3 - t2) / 2; };
const crS = (t: number, o: Float64Array): void => { const t2 = t * t; o[0] = (-3 * t2 + 4 * t - 1) / 2; o[1] = (9 * t2 - 10 * t) / 2; o[2] = (-9 * t2 + 8 * t + 1) / 2; o[3] = (3 * t2 - 2 * t) / 2; };

/** The ground at (x, z) metres: [height, dh/dx, dh/dz]. A Catmull-Rom (bicubic) surface through the height map's samples,
 *  samples past the map's edge clamped to it; its slope has no step at a cell's edge. The same sum as the GPU's
 *  terrainHeightGrad (shaders/lib-common.shade.ts), clamp included. */
export function groundGrad(h: Uint16Array, scene: Scene, x: number, z: number): [number, number, number] {
  groundInto(h, scene, x, z, OUT); return [OUT[0]!, OUT[1]!, OUT[2]!];
}
const OUT = new Float64Array(3), WX = new Float64Array(4), SX = new Float64Array(4), WZ = new Float64Array(4), SZ = new Float64Array(4);
/** groundGrad, written into `out`: it makes nothing for the collector (units/standing.ts asks for thousands of places) */
export function groundInto(h: Uint16Array, scene: Scene, x: number, z: number, out: Float64Array): void {
  const HN = scene.height.n, m = HN - 1, lo = scene.height.min, d = scene.height.max - lo;
  const u = Math.min(Math.max((x / scene.size + 0.5) * m, 0), HN - 1.001), v = Math.min(Math.max((z / scene.size + 0.5) * m, 0), HN - 1.001), i = Math.floor(u), j = Math.floor(v);
  crW(u - i, WX); crS(u - i, SX); crW(v - j, WZ); crS(v - j, SZ);
  let y = 0, gx = 0, gz = 0;
  for (let b = 0; b < 4; b++) {
    const row = HN * Math.min(Math.max(j - 1 + b, 0), m); let r = 0, rs = 0;
    for (let a = 0; a < 4; a++) { const s = h[Math.min(Math.max(i - 1 + a, 0), m) + row]! / 65535 * d + lo; r += s * WX[a]!; rs += s * SX[a]!; }
    y += r * WZ[b]!; gx += rs * WZ[b]!; gz += r * SZ[b]!;
  }
  const k = m / scene.size; out[0] = y; out[1] = gx * k; out[2] = gz * k;
}

/** The ground height at (x, z) metres (groundGrad). */
export function groundAt(h: Uint16Array, scene: Scene, x: number, z: number): number {
  return groundGrad(h, scene, x, z)[0];
}
