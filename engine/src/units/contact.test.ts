// What stands close by (shaders/contact.shade.ts), by the shader's own code on the CPU: the way that the open part of a corner lies, and what the
// draws make of it with the light of a cell.
// Verifies: Design 0113.10
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../../tools/env.ts';
import { shaderFns } from '../../tools/shader_cpu.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts' as string) as { CpuTexture: new (w: number, h: number, format: string) => object };
const file = `${ENGINE}/shaders/contact.shade.ts`, r = compile(readFileSync(file, 'utf8'), { fileName: file, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } });
const M = compileModuleJs(r.module), run = M.fns as unknown as Record<string, (...a: unknown[]) => unknown>, G = shaderFns('lib-gi');
type V3 = readonly number[];
const dot = (a: V3, b: V3): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!, unit = (a: V3): number[] => { const l = Math.hypot(...a); return a.map((x) => x / l); };

/** a picture of two numbers a texel */
class Kept extends CpuTexture { readonly at = new Map<string, number[]>(); constructor() { super(W, H, 'rgba8unorm'); }
  store(p: readonly number[], v: readonly number[]): void { this.at.set(p.join(), [...v]); } load(p: readonly number[]): number[] { return this.at.get(p.join()) ?? [0, 0, 0, 1]; } }
const W = 96, H = 64, T = Math.tan(0.5);
/** The eye looks from (0, 1, 3) down at a floor (y = 0) with a wall (z = 0) behind it. What the kernels say of each texel: how open, which way */
function corner(high: number): { open: number; tilt: number[]; p: number[]; n: number[] }[] {
  const eye = [0, 1.2, 1.6], back = unit([0, 0.55, 0.8]), right = [1, 0, 0], up = [0, back[2]!, -back[1]!], ax = T * W / H, a = new Kept(), b = new Kept(), at: { p: number[]; n: number[] }[] = [];
  const near = 0.15, far = 3000, k = far / (near - far), rows = [right.map((x) => x / ax), up.map((x) => x / T), back.map((x) => x * k), back.map((x) => -x)], shift = rows.map((v, i) => -dot(v, eye) + (i === 2 ? near * k : 0));
  M.setBinding('near', { size: [W, H, W, H], lens: [ax, T, near, far], look: [0.5, 48, 0, 0], proj: [0, 1, 2].map((c) => rows.map((v) => v[c]!)).concat([shift]).flat() } as never);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = ((x + 0.5) / W * 2 - 1) * ax, v = (1 - (y + 0.5) / H * 2) * T, d = [0, 1, 2].map((i) => right[i]! * u + up[i]! * v - back[i]!), floor = d[1]! < 0 ? -eye[1]! / d[1]! : 1e4, wall = d[2]! < 0 ? -eye[2]! / d[2]! : 1e4, behind = eye[1]! + d[1]! * wall > high, t = Math.min(floor, behind ? 1e4 : wall, 2000);
    a.store([x, y], [G['nearCode']!(1, t) as number, 0, 0, 1]); at.push({ p: d.map((q, i) => eye[i]! + q * t), n: t === floor ? [0, 1, 0] : [0, 0, 1] });
  }
  const go = (kernel: string, src: Kept, dst: Kept): void => { M.setBinding('src', src as never); M.setBinding('dst', dst as never); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) run[kernel]!([x, y, 0]); };
  go('search', a, b); go('soften', b, a);
  return at.map((o, i) => { const c = a.load([i % W, Math.floor(i / W)]); return { ...o, open: G['nearOpen']!(c[0]) as number, tilt: G['tiltOf']!(c[1]) as number[] }; }).filter((_, i) => { const x = i % W, y = Math.floor(i / W); return x > 12 && x < W - 12 && y > 12 && y < H - 12; });
}
/** what a surface at p (normal n) gets of the light 1 + 0.9 * dot(way, d) over the ways that the corner leaves open within 0.5 m, over that of all of its ways */
function real(p: V3, n: V3, d: V3, high: number): number {
  let some = 0, all = 0; const N = 48;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { const s = Math.sqrt((i + 0.5) / N), f = (j + 0.5) / N * 2 * Math.PI, c = Math.sqrt(1 - s * s), t = n[1] ? [1, 0, 0] : [1, 0, 0], o = n[1] ? [0, 0, 1] : [0, 1, 0], w = [0, 1, 2].map((a) => n[a]! * c + t[a]! * s * Math.cos(f) + o[a]! * s * Math.sin(f)), l = 1 + 0.9 * dot(w, d);
    const k = n[1] ? -p[2]! / w[2]! : -p[1]! / w[1]!, meets = k > 0 && (n[1] ? p[1]! + k * w[1]! < high : p[2]! + k * w[2]! > 0), q = meets ? Math.min(1, Math.max(0, k / 0.5 * 2.5 - 1.5)) : 1; all += l; some += l * q; }
  return some / all;
}

test('the closed form is the integral that it stands for', () => {
  const C = shaderFns('contact');
  for (const g of [-1.2, -0.4, 0, 0.7]) for (const h of [-1.1, -0.3, 0.2, 0.9, 1.4]) { let x = 0, y = 0; const N = 4000; for (let i = 0; i < N; i++) { const a = (i + 0.5) / N * h, w = Math.cos(a - g) * Math.abs(Math.sin(a)) * Math.abs(h) / N; x += Math.cos(a) * w; y += Math.sin(a) * w; }
    const [cx, cy] = C['partOf']!(h, g) as [number, number]; expect(Math.abs(cx - x)).toBeLessThan(1e-4); expect(Math.abs(cy - y)).toBeLessThan(1e-4); }
  expect(C['shareOf']!(Math.PI / 2, 0) as number).toBeCloseTo(0.5, 6);
});

test('a surface with nothing close by takes its light from its normal alone', () => {
  for (const o of corner(0)) if (Math.abs(o.p[2]!) > 0.7 && o.p[1]! < 0.01 && o.p[2]! > 0) { expect(Math.hypot(...o.tilt)).toBeLessThan(0.02); expect(o.open).toBeGreaterThan(0.95); }
});

test('beside a wall the light comes from the open side, and that is nearer to the truth than the share alone', () => {
  const spots = corner(0.6).filter((o) => o.p[1]! < 0.5 && o.p[2]! < 0.5 && Math.max(o.p[1]!, o.p[2]!) > 0.05 && Math.max(o.p[1]!, o.p[2]!) < 0.35 && Math.abs(o.p[0]!) < 0.6); expect(spots.length).toBeGreaterThan(200);
  // the share of the kernel has an error of its own (it takes three steps on each side): it is not what is measured here, so the true share takes its place
  const open = spots.map((o) => real(o.p, o.n, [0, 0, 0], 0.6)), error = (d: V3, bent: boolean): number => Math.sqrt(spots.reduce((s, o, k) => { const e = (v: V3): number => 1 + 0.6 * dot(v, d), w = bent ? o.n.map((x, i) => x + o.tilt[i]!) : o.n; return s + Math.log2(open[k]! * e(w) / e(o.n) / real(o.p, o.n, d, 0.6)) ** 2; }, 0) / spots.length);
  const ways = [[0, 0.2, 1], [0, 0.2, -1], [0, 1, 0], [0.7, 0.7, 0]].map(unit), share = ways.map((d) => error(d, false)), both = ways.map((d) => error(d, true)); if (process.env['SHOW']) console.log('stops of error, by the share alone', share.map((x) => x.toFixed(2)).join(' '), 'and with the way', both.map((x) => x.toFixed(2)).join(' '));
  share.forEach((x, i) => expect(both[i]!).toBeLessThan(x * 0.75));
});
