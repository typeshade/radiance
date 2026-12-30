// The kernels of the indirect light (shaders/gi.shade.ts) and the read of the draws (lib-gi.shade.ts) on the CPU, over voxels that a test makes: the
// shader's own code through the compiler. The two volumes lie with their middle over (0, 0), and the ground is at height 0.
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../env.ts';
const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => object };

export type V3 = readonly [number, number, number];
/** the lowest voxel of each volume, and the side of a voxel (m) */
export const LOW: V3 = [-64, -16, -64], SIDE = [0.25, 1] as const;
const CELLS = 131072, SKY = 8388608, FILE = `${ENGINE}/shaders/gi.shade.ts`;

/** a 3D texture of the light, 64 * 32 * 132 texels. The CPU has no linear read of three axes: `tri` makes it of eight texels */
class Texels extends (CpuTexture as new (w: number, h: number, format: string) => object) {
  readonly data = new Float32Array(64 * 32 * 132 * 4);
  constructor() { super(1, 1, 'rgba8unorm'); }
  dark = true;
  store(p: readonly number[], v: readonly number[]): void { this.dark = false; this.data.set(v, 4 * (p[0]! + 64 * (p[1]! + 32 * p[2]!))); }
  tri(uv: readonly number[]): number[] {
    const s = [0, 0, 0, 0]; if (this.dark) return s; const x = uv[0]! * 64 - 0.5, y = uv[1]! * 32 - 0.5, z = uv[2]! * 132 - 0.5, i = Math.floor(x), j = Math.floor(y), l = Math.floor(z);
    for (let k = 0; k < 8; k++) { const a = k & 1, b = k >> 1 & 1, c = k >> 2, w = (a ? x - i : 1 - x + i) * (b ? y - j : 1 - y + j) * (c ? z - l : 1 - z + l), o = 4 * ((i + a & 63) + 64 * ((j + b & 31) + 32 * Math.max(0, Math.min(131, l + c)))); for (let q = 0; q < 4; q++) s[q]! += this.data[o + q]! * w; }
    return s;
  }
}
/** the depth of a picture as contact.shade.ts packs it (lib-gi.shade.ts nearCode), with nothing close by */
class Depths extends (CpuTexture as new (w: number, h: number, format: string) => object) {
  constructor(readonly away: (x: number, y: number) => number) { super(1, 1, 'r32float'); }
  load(p: readonly number[]): number[] { return [Math.floor((Math.log2(Math.max(this.away(p[0]!, p[1]!), 0.13)) + 3) / 15 * 65535 + 0.5) * 256 + 255, 0, 0, 1]; }
}
/** The kernel `finer` as one thread that does the work of its 64, from one barrier to the next. What they share is memory like any other here */
function inTurn(text: string): string {
  const head = '@compute([64, 1, 1])\nexport function finer(wid: builtin<"workgroup_id">, lid: builtin<"local_invocation_index">): void {\n', at = text.indexOf(head), end = text.indexOf('\n}', at); if (at < 0) return text;
  const steps = text.slice(at + head.length, end).split('  workgroupBarrier();\n').map((s) => `  for (let t: u32 = 64; t > 0; t--) {\n    const lid = t - 1;\n${s}\n  }`);
  return (text.slice(0, at) + '@compute([1, 1, 1])\nexport function finer(wid: builtin<"workgroup_id">): void {\n' + steps.join('\n') + text.slice(end)).replace(/^let (\w+): workgroup<(.*)>;/gm, 'declare const $1: storage<$2, "read_write">;');
}
const TRI = `function tri(t: texture_3d<f32>, uv: vec3): vec4 {
  return textureLoad(t, vec3i(uv), 0);
}
`, HEAD = '/** cells of a volume */';
/** MANY times as many ways: the share u.map.w of them stands in for the 32 of a cell. The mean over all shares is the light that more ways would find */
export const MANY = 32;
const SHARE = [['evenly(k * 27 + dealtTo(c), 864)', `evenly((k * ${MANY} + u32(u.map.w)) * 27 + dealtTo(c), 864 * ${MANY})`], ['onSpiral(spin, k * 27 + dealt, 864)', 'wayOf(c, k)']] as const;
/** The programs, for all test files of a run. One light at a time works with a program */
const programs = (globalThis as { giPrograms?: Map<string, ReturnType<typeof compiled>> }).giPrograms ??= new Map();
function programOf(file: string, share: readonly (readonly [string, string])[]): ReturnType<typeof compiled> { let p = programs.get(file); if (!p) programs.set(file, p = compiled(file, share)); return p; }
function compiled(file: string, share: readonly (readonly [string, string])[]) {
  const read = (p: string): string | undefined => { try { const t = readFileSync(p, 'utf8'); return p.endsWith('lib-gi.shade.ts') ? t.replace(/textureSampleLevel\((\w+), smp, ([^;]*?), 0\.\)/g, 'tri($1, $2)').replace(HEAD, TRI + HEAD) : t; } catch { return undefined; } };
  let text = inTurn(readFileSync(file, 'utf8').replaceAll('\r\n', '\n')); for (const [a, b] of share) { if (text.split(a).length !== 2) throw new Error(`gi.shade.ts has no longer one: ${a}`); text = text.replace(a, `select(${a}, ${b}, u.map.w >= 0.)`); }
  const r = compile(text, { fileName: file, readDocument: read }), bad = r.diagnostics.filter((d) => d.category === 'error'); if (bad.length) throw new Error(bad.map((d) => d.message).join('\n'));
  const M = compileModuleJs(r.module); return { set: M.setBinding as (n: string, v: unknown) => void, fns: M.fns as unknown as Record<string, (...a: unknown[]) => unknown> };
}
export const moduleOf = (): ReturnType<typeof programOf> => programOf(FILE, SHARE);
/** The picture of an eye at `at` that looks at `to`: SIZE texels, as units/contact.ts gives its depth to the draws. far: metres to the first surface along a way */
export const SIZE = [320, 180] as const;
export function pictureOf(at: V3, to: V3, far: (p: V3, d: V3) => number, fov = 0.9) {
  const f = to.map((x, i) => x - at[i]!), l = Math.hypot(...f), w = f.map((x) => x / l) as unknown as V3, h = Math.hypot(w[0], w[2]), r: V3 = [-w[2] / h, 0, w[0] / h], u: V3 = [r[1] * w[2] - r[2] * w[1], r[2] * w[0] - r[0] * w[2], r[0] * w[1] - r[1] * w[0]], t = Math.tan(fov / 2), a = SIZE[0] / SIZE[1];
  // (by columns: clip x, y, z and w of a place in the world. The depth buffer is not asked for)
  const dot = (v: V3): number => -(v[0] * at[0] + v[1] * at[1] + v[2] * at[2]), row = (v: V3, k: number): number[] => [...v, dot(v)].map((x) => x * k), R = [row(r, 1 / (t * a)), row(u, 1 / t), [0, 0, 0, 1], row(w, 1)], proj = [0, 1, 2, 3].flatMap((c) => R.map((q) => q[c]!));
  const known = new Map<number, number>();
  /** the way of a texel, and the distance along the axis to what it shows */
  const way = (x: number, y: number): V3 => { const i = (2 * (x + 0.5) / SIZE[0] - 1) * t * a, j = (1 - 2 * (y + 0.5) / SIZE[1]) * t; return [0, 1, 2].map((k) => w[k]! + r[k]! * i + u[k]! * j) as unknown as V3; };
  const away = (x: number, y: number): number => { const k = y * SIZE[0] + x; let z = known.get(k); if (z === undefined) known.set(k, z = Math.min(far(at, way(x, y)), 3000)); return z; };
  return { at, proj, away, way, near: [...SIZE, 0.5, 0.5] };
}
const oct = ([x, y, z]: V3): number => { const s = Math.abs(x) + Math.abs(y) + Math.abs(z); let a = x / s, b = y / s; if (z < 0) [a, b] = [(1 - Math.abs(b)) * (a < 0 ? -1 : 1), (1 - Math.abs(a)) * (b < 0 ? -1 : 1)]; return Math.round((a * 0.5 + 0.5) * 31) | Math.round((b * 0.5 + 0.5) * 31) << 5; };
const colour = (c: V3): number => Math.round(Math.sqrt(c[0]) * 31) << 11 | Math.round(Math.sqrt(c[1]) * 63) << 5 | Math.round(Math.sqrt(c[2]) * 31);
/** the word of a voxel with a wall through its middle that looks along n, and of one full of leaves of that optical depth */
export const wall = (n: V3, c: V3, off = 0): number => (colour(c) | oct(n) << 16 | (Math.max(0, Math.min(15, Math.round(off / 0.11 + 7.5))) | 32) << 26) >>> 0;
/** a wall seen from all its sides */
export const plate = (c: V3): number => (colour(c) | 3 << 30) >>> 0;
export const leaves = (depth: number, c: V3): number => (colour(c) | Math.max(1, Math.min(31, Math.round(Math.sqrt(depth / 4) * 31))) << 26) >>> 0;

export type Light = ReturnType<typeof lightOf>;
/** The light of the voxels of `at` (volume, the voxel) -> its word, 0: air. blocks: those whose cells are of use (volume * 256 + the place), and so many layers of cells from their lowest one on */
export function lightOf(at: (lv: number, x: number, y: number, z: number) => number, blocks: readonly number[], layers = 3) {
  const { set, fns } = moduleOf(), N = 512 * 512, vol = new Uint32Array(512 * 4096), full = new Uint32Array(512 * 128), lamp = new Uint32Array(512 * 4096), cells = new Uint32Array(N), rays = new Uint32Array(N * 24), four = (): number[][] => Array.from({ length: N }, () => [0, 0, 0, 0]);
  const two = (): number[][] => Array.from({ length: N }, () => [0, 0]), raw = four(), more = two(), mend = two(), done = new Uint32Array(N), list = new Uint32Array(73728), T = Array.from({ length: 4 }, () => new Texels());
  for (let lv = 0; lv < 2; lv++) for (let x = LOW[0]; x < LOW[0] + 128; x++) for (let y = LOW[1]; y < LOW[1] + 64; y++) for (let z = LOW[2], brick = 0; z < LOW[2] + 128; z++) { if (!(z & 3)) brick = fns['voxelAt']!(lv, [x, y, z]) as number; const w = at(lv, x, y, z); if (!w) continue; const i = brick + (z & 3) * 16; vol[i] = w; full[(i >> 6) * 2 + (i >> 5 & 1)]! |= 1 << (i & 31); }
  // (the blocks below them have their upper layer of cells: there is the ground)
  const work = [...blocks, ...blocks.map((i) => i & ~24 | (i & 24) - 8 & 24)].map((i) => { const o = LOW.map((x) => x / 16), p = [i & 7, i >> 3 & 3, (i & 255) >> 5], w = [7, 3, 7]; return [...o.map((x, k) => (x + (p[k]! - x & w[k]!)) * 16), i]; });
  const place = { gi: [1, 0.5, 2, 0.6], mid0: [0, 4, 0, 0], mid1: [0, 16, 0, 0], lo: SIDE.map((v) => [...LOW, v]), known: Array.from({ length: 4 }, () => new Array<number>(4).fill(0xffffffff)), dark: [0, 0, 0, 0] };
  const u = { sun: [0.47, 0.83, 0.31, 0], sunCol: [2.6, 2.3, 1.9, 0], sky: [0.3, 0.38, 0.5, 0], shadow: new Array(16).fill(0), map: [0, 0, 1, -1], land: [1, 1, 0.92, 0.8] };
  for (const [n, v] of Object.entries({ vol, volW: vol, full, fullW: full, lamp, lampW: lamp, cells, cellW: cells, rays, raysW: rays, raw, rawW: raw, more, moreW: more, mendW: mend, doneW: done, seen: list, heightTex: new CpuTexture(4, 4, 'r32float'), giA: T[0], giR: T[1], giG: T[2], giB: T[3], giAW: T[0], giRW: T[1], giGW: T[2], giBW: T[3], giAt: place, u, cellIs: [0, 0], setIs: [0, 0], fromIs: [[0, 0, 0, 0], [0, 0, 0, 0]], skyIs: four().slice(0, 64), ownIs: four().slice(0, 64),
    blocks: work })) set(n, v);
  // (the shadow map: a way through the voxels toward the sun)
  fns['tri'] = ((t: Texels, uv: number[]) => t.tri(uv)) as never;
  fns['sunOver'] = ((p: number[]) => +(fns['cast']!(0, p, u.sun.slice(0, 3), Math.abs(Math.floor(p[0]! * 977 + p[2]! * 3571 + p[1]! * 131)) >>> 0) === SKY)) as never;
  const each = (kernel: string): void => { for (let b = 0; b < blocks.length; b++) { set('run', { a: [b, 0, 0, 0] }); for (let g = 0; g < 8; g++) for (let l = 0; l < 64; l++) if (l >> 3 < layers) fns[kernel]!([g, 0, 0], l); }
    for (let b = blocks.length; b < work.length; b++) { set('run', { a: [b, 0, 0, 0] }); for (let g = 0; g < 8; g++) for (let l = 56; l < 64; l++) fns[kernel]!([g, 0, 0], l); } };
  const volumes = [0, 1].filter((v) => blocks.some((b) => b >> 8 === v)), own = blocks.flatMap((b) => Array.from({ length: 512 }, (_, k) => b * 512 + k)).filter((i) => (i >> 3 & 7) < layers);
  const gather = (which: readonly number[] = own): void => { for (const v of volumes) { set('run', { a: [v, 0, 0, 0] }); for (const i of which) if (i >> 17 === v) fns['gather']!([i - v * CELLS, 0, 0]); } };
  const see = programOf(`${ENGINE}/shaders/gisee.shade.ts`, []), asked = new Uint32Array(57), reads = new Uint32Array(N), groups = blocks.flatMap((b) => Array.from({ length: 8 }, (_, g) => b * 8 + g));
  for (const [n, v] of Object.entries({ giAt: place, cells, readsW: reads, reads, readsR: reads, doneW: done, asked, seenW: list })) see.set(n, v);
  return { fns, see: see.fns, lamp, cells, done, list, asked, reads, more, mend, raw, place, u,
    trace: () => each('trace'), gather, own,
    /** the light of the voxels, or that of another run over the same voxels */ lamps(of?: Uint32Array): void { if (of) { lamp.set(of); return; } for (let v = 0; v < 2; v++) { set('run', { a: [v, 0, 0, 0] }); for (let x = 0; x < 32; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 32; z++) { const k = (fns['voxelAt']!(v, [x * 4, y * 4, z * 4]) as number) >> 6; if (full[k * 2]! | full[k * 2 + 1]!) for (let l = 0; l < 64; l++) if (full[k * 2 + (l >> 5)]! >>> (l & 31) & 1) fns['relight']!([x, y, z], l); } } },
    /** A look (gisee.shade.ts) at a picture: the cells on the list, `room` of them at most. at: which part of the room of a sample it takes */ look(p: ReturnType<typeof pictureOf>, room: number, at: readonly [number, number] = [0.5, 0.5]): number {
      asked.fill(0); asked[6] = room; see.set('eye', { proj: p.proj, near: [...SIZE, ...at] }); see.set('nearTex', new Depths(p.away)); for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) see.fns['see']!([x, y, 0]);
      for (const g of groups) for (let l = 0; l < 64; l++) see.fns['rank']!([g, 0, 0], l); see.fns['level']!(); for (const g of groups) for (let l = 0; l < 64; l++) see.fns['pick']!([g, 0, 0], l); return asked[4]!;
    },
    /** one more set of other ways for n cells of the list, from the first on */ finer(n: number, from = 0): void { place.dark = [0, 1 << 8, 0, n]; const l = list.slice(0, n); list.copyWithin(0, from, from + n); for (let g = 0; g < n / 2; g++) fns['finer']!([g, 0, 0]); list.set(l); place.dark = [0, 0, 0, 0]; },
    /** a step of the light of the cells: the share z of the way to what the sets say */ step(z: number, which: readonly number[] = own): void { place.dark = [0, 0, z, 0]; gather(which); place.dark = [0, 0, 0, 0]; },
    /** The light of the cells `which` by MANY times 32 ways alone, under each of these lights of the voxels: what `raw` holds then. What the sets said is gone after it */ truth(lit: readonly Uint32Array[], which: readonly number[] = own): number[][][] {
      for (const i of which) mend[i] = [0, 0]; const run = new Map(blocks.map((b, k) => [b, { a: [k, 0, 0, 0] }])), volume = [0, 1].map((v) => ({ a: [v, 0, 0, 0] })), old = lamp.slice();
      const sums = lit.map(() => new Float64Array(13 * which.length)), byte = (w: number, k: number): number => (w << 24 - 8 * k >> 24) / 127;
      for (let s = 0; s < MANY; s++) {
        u.map[3] = s; for (const i of which) { set('run', run.get(i >> 9)); fns['trace']!([i >> 6 & 7, 0, 0], i & 63); }
        lit.forEach((of, n) => { lamp.set(of); const sum = sums[n]!; which.forEach((i, q) => { set('run', volume[i >> 17]); fns['gather']!([i & CELLS - 1, 0, 0]); const r = raw[i]!; if (!r[1]) return; const o = 13 * q; sum[o + 12]!++; for (let c = 0; c < 3; c++) { const l = (r[0]! >>> 9 * c & 511) * 2 ** ((r[0]! >>> 27) - 24); sum[o + c]! += l; for (let k = 0; k < 3; k++) sum[o + 3 + 3 * c + k]! += l * byte(r[1 + c]!, k); } }); });
      }
      u.map[3] = -1; lamp.set(old);
      return sums.map((sum) => which.map((_, q) => { const a = sum.subarray(13 * q, 13 * q + 13); if (!a[12]) return [0, 0, 0, 0]; const word = (c: number, w: number): number => ([0, 1, 2].reduce((o, k) => o | (Math.round(a[3 + 3 * c + k]! / Math.max(a[c]!, 1e-9) * 127) & 255) << 8 * k, Math.round(w * 127) << 24) >>> 0), l = [0, 1, 2].map((c) => a[c]! / a[12]!), e = Math.ceil(Math.log2(Math.max(...l, 1e-5) * 512 / 511)); return [(l.reduce((o, x, c) => o | Math.round(x * 2 ** (9 - e)) << 9 * c, 0) | e + 15 << 27) >>> 0, word(0, 1), word(1, 0), word(2, 0)]; }));
    },
    /** these words into `raw` */ set(words: readonly (readonly number[])[], which: readonly number[] = own): void { which.forEach((i, q) => { raw[i] = [...words[q]!]; }); },
    /** the textures of the draws. tight: how little of the cells round it a cell takes that has its 32 ways alone */
    spread(tight = 0.8, which: readonly number[] = own): void { u.land[3] = tight; for (const i of which) { const v = i >> 17, b = i >> 9 & 255, k = i & 511, x = (b & 7) * 8 + (k & 7), y = (b >> 3 & 3) * 8 + (k >> 3 & 7), z = (b >> 5) * 8 + (k >> 6); set('run', { a: [v, 0, 0, 0] }); fns['spread']!([x + 64 * (y + 32 * z), 0, 0]); } },
    /** what the draws read at p with the normal n: the light that a white surface there gets */
    read(lv: number, p: V3, n: V3 = [0, 1, 0]): number { const gi = lv ? [1, 1e-6, 2, 0.6] : [1, 0.5, 2, 0.6], a = [p, n, gi, place.mid0.slice(0, 3), place.mid1.slice(0, 3), ...T, null], f = fns['giFacing']!(fns['giRead']!(...a), n) as number[]; return 0.2126 * f[0]! + 0.7152 * f[1]! + 0.0722 * f[2]!; } };
}
