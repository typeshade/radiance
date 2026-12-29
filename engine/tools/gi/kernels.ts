// The kernels of the indirect light (shaders/gi.shade.ts) and the read of the draws (lib-gi.shade.ts) on the CPU, over voxels that a test makes: the
// shader's own code through the compiler. The two volumes lie with their middle over (0, 0), and the ground is at height 0.
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../env.ts';
import { SETS } from './rules.ts';
const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => object };

type V3 = readonly [number, number, number];
/** the lowest voxel of each volume, and the side of a voxel (m) */
export const LOW: V3 = [-64, -16, -64], SIDE = [0.25, 1] as const;
const CELLS = 131072, SKY = 8388608, FILE = `${ENGINE}/shaders/gi.shade.ts`;

/** a 3D texture of the light, 64 * 32 * 132 texels. The CPU has no linear read of three axes: `tri` below makes it of eight texels */
class Texels extends (CpuTexture as new (w: number, h: number, format: string) => object) {
  readonly data = new Float32Array(64 * 32 * 132 * 4);
  constructor() { super(1, 1, 'rgba8unorm'); }
  store(p: readonly number[], v: readonly number[]): void { this.data.set(v, 4 * (p[0]! + 64 * (p[1]! + 32 * p[2]!))); }
  load(p: readonly number[]): number[] { const o = 4 * ((p[0]! & 63) + 64 * ((p[1]! & 31) + 32 * Math.max(0, Math.min(131, p[2]!)))); return [...this.data.subarray(o, o + 4)]; }
}
const TRI = `function tri(t: texture_3d<f32>, uv: vec3): vec4 {
  const p = uv * vec3(64., 32., 132.) - 0.5;
  const i = floor(p);
  const f = p - i;
  let s = vec4(0.);
  for (let k: u32 = 0; k < 8; k++) {
    const o = vec3(f32(k & 1), f32((k >> 1) & 1), f32(k >> 2));
    const w = mix(1. - f, f, o);
    s = s + textureLoad(t, vec3i(i + o), 0) * (w.x * w.y * w.z);
  }
  return s;
}
`, HEAD = '/** cells of a volume */';
/** MANY times as many ways: the share u.map.w of them stands in for the 32 of a cell. The mean over all shares is the light that more ways would find */
export const MANY = 32;
const SHARE = [['evenly(k * 27 + dealtTo(c), 864)', `evenly((k * ${MANY} + u32(u.map.w)) * 27 + dealtTo(c), 864 * ${MANY})`], ['onSpiral(spin, k * 27 + dealt, 864)', 'wayOf(c, k)']] as const;
function moduleOf() {
  const read = (p: string): string | undefined => { try { const t = readFileSync(p, 'utf8'); return p.endsWith('lib-gi.shade.ts') ? t.replace(/textureSampleLevel\((\w+), smp, ([^;]*?), 0\.\)/g, 'tri($1, $2)').replace(HEAD, TRI + HEAD) : t; } catch { return undefined; } };
  let text = readFileSync(FILE, 'utf8'); for (const [a, b] of SHARE) { if (text.split(a).length !== 2) throw new Error(`gi.shade.ts has no longer one: ${a}`); text = text.replace(a, `select(${a}, ${b}, u.map.w >= 0.)`); }
  const r = compile(text, { fileName: FILE, readDocument: read }), bad = r.diagnostics.filter((d) => d.category === 'error'); if (bad.length) throw new Error(bad.map((d) => d.message).join('\n'));
  const M = compileModuleJs(r.module); return { set: M.setBinding as (n: string, v: unknown) => void, fns: M.fns as unknown as Record<string, (...a: unknown[]) => unknown> };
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
  const two = (): number[][] => Array.from({ length: N }, () => [0, 0]), raw = four(), more = two(), mend = two(), sets = new Uint32Array(512), T = Array.from({ length: 4 }, () => new Texels());
  for (let lv = 0; lv < 2; lv++) for (let x = LOW[0]; x < LOW[0] + 128; x++) for (let y = LOW[1]; y < LOW[1] + 64; y++) for (let z = LOW[2]; z < LOW[2] + 128; z++) { const w = at(lv, x, y, z); if (!w) continue; const i = fns['voxelAt']!(lv, [x, y, z]) as number; vol[i] = w; full[(i >> 6) * 2 + (i >> 5 & 1)]! |= 1 << (i & 31); }
  // (the blocks below them have their upper layer of cells: there is the ground)
  const work = [...blocks, ...blocks.map((i) => i & ~24 | (i & 24) - 8 & 24)].map((i) => { const o = LOW.map((x) => x / 16), p = [i & 7, i >> 3 & 3, (i & 255) >> 5], w = [7, 3, 7]; return [...o.map((x, k) => (x + (p[k]! - x & w[k]!)) * 16), i]; });
  const place = { gi: [1, 0.5, 2, 0.6], mid0: [0, 4, 0, 0], mid1: [0, 16, 0, 0], lo: SIDE.map((v) => [...LOW, v]), known: Array.from({ length: 4 }, () => new Array<number>(4).fill(0xffffffff)), dark: [0, 0, 0, 0] };
  const u = { sun: [0.47, 0.83, 0.31, 0], sunCol: [2.6, 2.3, 1.9, 0], sky: [0.3, 0.38, 0.5, 0], shadow: new Array(16).fill(0), map: [0, 0, 1, -1], land: [1, 1, 0.92, 0.8] };
  for (const [n, v] of Object.entries({ vol, volW: vol, full, fullW: full, lamp, lampW: lamp, cells, cellW: cells, rays, raysW: rays, raw, rawW: raw, more, moreW: more, mendW: mend, setsW: sets, heightTex: new CpuTexture(4, 4, 'r32float'), giA: T[0], giR: T[1], giG: T[2], giB: T[3], giAW: T[0], giRW: T[1], giGW: T[2], giBW: T[3], giAt: place, u,
    blocks: work })) set(n, v);
  // (the shadow map: a way through the voxels toward the sun)
  fns['sunOver'] = ((p: number[]) => +(fns['cast']!(0, p, u.sun.slice(0, 3), Math.abs(Math.floor(p[0]! * 977 + p[2]! * 3571 + p[1]! * 131)) >>> 0) === SKY)) as never;
  const each = (kernel: string): void => { for (let b = 0; b < blocks.length; b++) { set('run', { a: [b, 0, 0, 0] }); for (let g = 0; g < 8; g++) for (let l = 0; l < 64; l++) if ((kernel === 'finer' ? g : l >> 3) < layers) fns[kernel]!([g, 0, 0], l); }
    if (kernel === 'trace') for (let b = blocks.length; b < work.length; b++) { set('run', { a: [b, 0, 0, 0] }); for (let g = 0; g < 8; g++) for (let l = 56; l < 64; l++) fns[kernel]!([g, 0, 0], l); } };
  const volumes = [0, 1].filter((v) => blocks.some((b) => b >> 8 === v)), own = blocks.flatMap((b) => Array.from({ length: 512 }, (_, k) => b * 512 + k)).filter((i) => (i >> 3 & 7) < layers);
  const gather = (): void => { for (const v of volumes) { set('run', { a: [v, 0, 0, 0] }); for (const i of own) if (i >> 17 === v) fns['gather']!([i - v * CELLS, 0, 0]); } };
  return { fns, lamp, cells, sets, more, mend, raw, place, u,
    trace: () => each('trace'), gather, own,
    /** the light of the voxels, or that of another run over the same voxels */ lamps(of?: Uint32Array): void { if (of) { lamp.set(of); return; } for (let v = 0; v < 2; v++) { set('run', { a: [v, 0, 0, 0] }); for (let x = 0; x < 32; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 32; z++) for (let l = 0; l < 64; l++) fns['relight']!([x, y, z], l); } },
    /** The next sets of other ways of these blocks, or first the count of their cells. True: some took one */ other(which: readonly number[] = blocks): boolean {
      let some = false; for (const b of which) { const w = sets[b]!, what = w >>> 31 ? +((w >> 8 & 1023) > 0 && (w >> 20 & 15) < SETS[b >> 8]!) : 2, i = blocks.indexOf(b); if (!what) continue; some = true; work[i]![3] = b | (what === 2 ? 15 : w >> 20 & 15) << 10 | (w & 255) << 16; if (what === 2) sets[b] = 0x80000000; else sets[b]! += 1 << 20;
        set('run', { a: [i, 0, 0, 0] }); for (let g = 0; g < layers; g++) for (let l = 0; l < 64; l++) fns['finer']!([g, 0, 0], l); work[i]![3] = b; } return some;
    },
    /** a step of the light of the cells: the share z of the way to what the sets say */ step(z: number): void { place.dark = [0, 0, z, 0]; gather(); place.dark = [0, 0, 0, 0]; },
    /** the light of the cells by MANY times 32 ways alone. What the sets said is gone after it */ truth(): void {
      for (const i of own) mend[i] = [0, 0];
      const sum = new Map(own.map((i) => [i, new Float64Array(13)])), byte = (w: number, k: number): number => (w << 24 - 8 * k >> 24) / 127;
      for (let s = 0; s < MANY; s++) { u.map[3] = s; each('trace'); gather(); for (const i of own) { const r = raw[i]!; if (!r[1]) continue; const a = sum.get(i)!, l = [0, 9, 18].map((k) => (r[0]! >>> k & 511) * 2 ** ((r[0]! >>> 27) - 24)); a[12]!++; for (let c = 0; c < 3; c++) { a[c]! += l[c]!; for (let k = 0; k < 3; k++) a[3 + 3 * c + k]! += l[c]! * byte(r[1 + c]!, k); } } }
      u.map[3] = -1; for (const [i, a] of sum) { if (!a[12]) { raw[i] = [0, 0, 0, 0]; continue; } const word = (c: number, w: number): number => ([0, 1, 2].reduce((o, k) => o | (Math.round(a[3 + 3 * c + k]! / Math.max(a[c]!, 1e-9) * 127) & 255) << 8 * k, Math.round(w * 127) << 24) >>> 0); const l = [0, 1, 2].map((c) => a[c]! / a[12]!), e = Math.ceil(Math.log2(Math.max(...l, 1e-5) * 512 / 511)); raw[i] = [(l.reduce((o, x, c) => o | Math.round(x * 2 ** (9 - e)) << 9 * c, 0) | e + 15 << 27) >>> 0, word(0, 1), word(1, 0), word(2, 0)]; }
    },
    /** the textures of the draws. tight: how little of the cells round it a cell takes that has its 32 ways alone */
    spread(tight = 0.8): void { u.land[3] = tight; for (const i of own) { const v = i >> 17, b = i >> 9 & 255, k = i & 511, x = (b & 7) * 8 + (k & 7), y = (b >> 3 & 3) * 8 + (k >> 3 & 7), z = (b >> 5) * 8 + (k >> 6); set('run', { a: [v, 0, 0, 0] }); fns['spread']!([x + 64 * (y + 32 * z), 0, 0]); } },
    /** what the draws read at p with the normal n: the light that a white surface there gets */
    read(lv: number, p: V3, n: V3 = [0, 1, 0]): number { const gi = lv ? [1, 1e-6, 2, 0.6] : [1, 0.5, 2, 0.6], a = [p, n, gi, place.mid0.slice(0, 3), place.mid1.slice(0, 3), ...T, null], f = fns['giFacing']!(fns['giRead']!(...a), n) as number[]; return 0.2126 * f[0]! + 0.7152 * f[1]! + 0.0722 * f[2]!; } };
}
