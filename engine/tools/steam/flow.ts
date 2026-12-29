// How the air of the steam trial moves, in numbers, from its velocities and droplets on the grid (run.cjs flow and whirl; steam.test.ts).
import type { V3 } from './settings.ts';

export interface Grid { readonly cells: V3; readonly side: number }
/** four numbers a cell (x runs first, then y, then z): the velocity through its low faces, or heat, water and droplets */
export interface State extends Grid { readonly air: Float32Array; readonly wet: Float32Array }
export interface Flow {
  /** by width of the eddies: wider than 2 m, 1 to 2, 0.5 to 1, narrower (m2/s2, about the mean of each level) */ bands: readonly [number, number, number, number];
  /** half the mean square of the curl (1/s2) */ enstrophy: number; /** of the droplets, by their mass (m/s) */ rise: number; /** the largest speed (m/s) */ fastest: number;
  /** what comes in through the four sides below 1.5 m, and what leaves through the top (m3/s) */ inLow: number; outTop: number;
}
const LOW = 1.5, TALL = 5, WIDTHS = [2, 1, 0.5] as const;

/** the velocity in the middles of the cells of three lists, less the mean of each level */
function middles(s: State): Float32Array[] {
  const [nx, ny, nz] = s.cells, step = [1, nx, nx * ny], out = [0, 1, 2].map(() => new Float32Array(nx * ny * nz));
  for (let k = 0; k < 3; k++) {
    const o = out[k]!; for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) { const i = x + nx * (y + ny * z), last = [x, y, z][k]! === s.cells[k]! - 1; o[i] = last ? s.air[i * 4 + k]! : 0.5 * (s.air[i * 4 + k]! + s.air[(i + step[k]!) * 4 + k]!); }
    for (let y = 0; y < ny; y++) { let m = 0; for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) m += o[x + nx * (y + ny * z)]!; m /= nx * nz; for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) o[x + nx * (y + ny * z)]! -= m; }
  }
  return out;
}
/** the mean over a cube so wide round each cell */
function smooth(v: Float32Array, g: Grid, wide: number): Float32Array {
  const r = Math.max(Math.round(wide / g.side / 2 - 0.5), 0), [nx, ny] = g.cells, step = [1, nx, nx * ny]; let a = v; if (!r) return v;
  for (let k = 0; k < 3; k++) { const n = g.cells[k]!, d = step[k]!, b = new Float32Array(a.length), line = new Float64Array(n + 1); for (let i = 0; i < a.length; i++) { if (Math.floor(i / d) % n) continue; for (let j = 0; j < n; j++) line[j + 1] = line[j]! + a[i + j * d]!; for (let j = 0; j < n; j++) { const lo = Math.max(j - r, 0), hi = Math.min(j + r + 1, n); b[i + j * d] = (line[hi]! - line[lo]!) / (hi - lo); } } a = b; }
  return a;
}
export function flowOf(s: State): Flow {
  const [nx, ny, nz] = s.cells, v = middles(s), levels = WIDTHS.map((w) => v.map((x) => smooth(x, s, w))), at = (x: number, y: number, z: number): number => x + nx * (y + ny * z), bands = [0, 0, 0, 0] as [number, number, number, number], area = s.side * s.side;
  let n = 0, curl = 0, mass = 0, up = 0, fastest = 0, inLow = 0, outTop = 0; const d = (l: Float32Array, i: number, j: number): number => (l[i + j]! - l[i - j]!) / (2 * s.side), top = Math.min(Math.round(TALL / s.side), ny - 2);
  for (let z = 2; z < nz - 2; z++) for (let y = 1; y < top; y++) for (let x = 2; x < nx - 2; x++) {
    const i = at(x, y, z); n++;
    for (let k = 0; k < 3; k++) { const a = levels[0]![k]![i]!, b = levels[1]![k]![i]!, c = levels[2]![k]![i]!, all = v[k]![i]!; bands[0] += a * a / 2; bands[1] += (b - a) ** 2 / 2; bands[2] += (c - b) ** 2 / 2; bands[3] += (all - c) ** 2 / 2; }
    curl += ((d(v[2]!, i, nx) - d(v[1]!, i, nx * ny)) ** 2 + (d(v[0]!, i, nx * ny) - d(v[2]!, i, 1)) ** 2 + (d(v[1]!, i, 1) - d(v[0]!, i, nx)) ** 2) / 2;
    mass += s.wet[i * 4 + 2]!; up += s.wet[i * 4 + 2]! * s.air[i * 4 + 1]!; fastest = Math.max(fastest, Math.hypot(s.air[i * 4]!, s.air[i * 4 + 1]!, s.air[i * 4 + 2]!));
  }
  // (the first faces that the pressure moves: between the outer layer and the cells inside)
  for (let y = 0; (y + 0.5) * s.side < LOW; y++) {
    for (let z = 1; z < nz - 1; z++) inLow += Math.max(s.air[at(1, y, z) * 4]!, 0) + Math.max(-s.air[at(nx - 1, y, z) * 4]!, 0);
    for (let x = 1; x < nx - 1; x++) inLow += Math.max(s.air[at(x, y, 1) * 4 + 2]!, 0) + Math.max(-s.air[at(x, y, nz - 1) * 4 + 2]!, 0);
  }
  for (let z = 1; z < nz - 1; z++) for (let x = 1; x < nx - 1; x++) outTop += s.air[at(x, ny - 1, z) * 4 + 1]!;
  return { bands: bands.map((b) => b / n) as unknown as Flow['bands'], enstrophy: curl / n, rise: mass > 0 ? up / mass : 0, fastest, inLow: inLow * area, outTop: outTop * area };
}
/** the droplets over each place of the floor (g/m2) */
export function columns(s: State): Float32Array {
  const [nx, ny, nz] = s.cells, out = new Float32Array(nx * nz); for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) out[x + nx * z]! += s.wet[(x + nx * (y + ny * z)) * 4 + 2]! * s.side; return out;
}
/** How long the steam over a place stays as it is: the time (s) after which the columns are alike by 1/e only. l: columns, `every` seconds apart. Infinity: they never are within the list */
export function stays(l: readonly Float32Array[], every: number, over: (i: number) => boolean): number {
  const at = [...l[0]!.keys()].filter(over), less = l.map((c) => { const v = at.map((i) => c[i]!), m = v.reduce((a, x) => a + x, 0) / v.length; return v.map((x) => x - m); }), dot = (a: readonly number[], b: readonly number[]): number => a.reduce((t, x, i) => t + x * b[i]!, 0);
  let was = 1; for (let lag = 1; lag < l.length - 1; lag++) {
    let same = 0, all = 0; for (let i = 0; i + lag < l.length; i++) { same += dot(less[i]!, less[i + lag]!); all += Math.sqrt(dot(less[i]!, less[i]!) * dot(less[i + lag]!, less[i + lag]!)); }
    const r = all > 0 ? same / all : 0; if (r < Math.exp(-1)) return (lag - 1 + (was - Math.exp(-1)) / (was - r)) * every; was = r;
  }
  return Infinity;
}

/** Whirls that stand still in air without friction (Taylor and Green 1937), so wide (m) and so fast (m/s): what they lose is the loss of the scheme */
export function whirls(g: Grid, wide: number, speed: number): Float32Array {
  const [nx, ny, nz] = g.cells, k = Math.PI / wide * g.side, out = new Float32Array(nx * ny * nz * 4);
  for (let z = 0, i = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++, i += 4) { out[i] = speed * Math.sin(k * x) * Math.cos(k * (z + 0.5)); out[i + 2] = -speed * Math.cos(k * (x + 0.5)) * Math.sin(k * z); }
  return out;
}
/** the energy of the whirls in the middle of the grid (m2/s2) */
export function whirlEnergy(s: State): number {
  const [nx, ny, nz] = s.cells, a = Math.floor(ny * 0.3), b = Math.ceil(ny * 0.7); let t = 0, n = 0; for (let z = Math.floor(nz / 4); z < nz * 0.75; z++) for (let y = a; y < b; y++) for (let x = Math.floor(nx / 4); x < nx * 0.75; x++) { const i = (x + nx * (y + ny * z)) * 4; t += (s.air[i]! ** 2 + s.air[i + 2]! ** 2) / 2; n++; } return t / n;
}
/** the viscosity (m2/s) that would take the energy from e0 to e1 in so many seconds: such whirls lose it as exp(-4 v k2 t) */
export const thickness = (e0: number, e1: number, seconds: number, wide: number): number => Math.log(e0 / e1) / (4 * (Math.PI / wide) ** 2 * seconds);

const HALVES = new Float32Array(65536).map((_, h) => { const e = (h >> 10) & 31, m = h & 1023, s = h & 32768 ? -1 : 1; return e === 0 ? s * m * 2 ** -24 : e === 31 ? NaN : s * (1 + m / 1024) * 2 ** (e - 15); });
export const fromHalves = (l: Uint16Array): Float32Array => Float32Array.from(l, (h) => HALVES[h]!);
/** the nearest half float of a number between 2^-14 and 2^15, else 0 */
export const toHalf = (x: number): number => { const a = Math.abs(x); if (a < 2 ** -14) return 0; const e = Math.floor(Math.log2(a)), m = Math.round((a / 2 ** e - 1) * 1024); return (x < 0 ? 32768 : 0) + ((e + 15) << 10) + m; };
