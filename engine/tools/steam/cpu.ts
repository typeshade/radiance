// The kernels of shaders/steamair.shade.ts on the CPU, for a test: the shader's own code through the compiler, over grids in memory that are stored as half floats and read as a device
// reads a 3D texture. The compiler's CPU tier has no 3D texture (each of its texture builtins gives a fixed value there), so this puts one in its place.
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from '../env.ts';
import { saturation, type Settings, type V3 } from './settings.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { GPU_STUBS } = await import(TYPESHADE_SRC + '/core/cpu-runtime.ts') as { GPU_STUBS: Record<string, (...a: never[]) => unknown> };

type Vec = readonly number[];
const HALF = new DataView(new ArrayBuffer(2)) as DataView & { setFloat16(at: number, v: number): void; getFloat16(at: number): number };
const half = (v: number): number => { HALF.setFloat16(0, v); return HALF.getFloat16(0); };
export class Volume {
  readonly data: Float32Array;
  constructor(readonly size: V3, readonly wraps = false) { this.data = new Float32Array(size[0] * size[1] * size[2] * 4); }
  #at(axis: 0 | 1 | 2, i: number): number { const n = this.size[axis]; return this.wraps ? ((i % n) + n) % n : Math.min(Math.max(i, 0), n - 1); }
  index(x: number, y: number, z: number): number { return (this.#at(0, x) + this.size[0] * (this.#at(1, y) + this.size[1] * this.#at(2, z))) * 4; }
  load(c: Vec): number[] { const i = this.index(c[0]!, c[1]!, c[2]!); return [...this.data.subarray(i, i + 4)]; }
  store(c: Vec, v: Vec): void { const i = this.index(c[0]!, c[1]!, c[2]!); for (let k = 0; k < 4; k++) this.data[i + k] = half(v[k]!); }
  sample(uvw: Vec): number[] {
    const p = uvw.map((u, k) => u * this.size[k as 0 | 1 | 2] - 0.5), lo = p.map(Math.floor), f = p.map((v, k) => v - lo[k]!), out = [0, 0, 0, 0];
    for (let n = 0; n < 8; n++) {
      const b = [n & 1, (n >> 1) & 1, n >> 2], w = b.reduce((a, bit, k) => a * (bit ? f[k]! : 1 - f[k]!), 1), i = this.index(lo[0]! + b[0]!, lo[1]! + b[1]!, lo[2]! + b[2]!);
      for (let k = 0; k < 4; k++) out[k]! += w * this.data[i + k]!;
    }
    return out;
  }
}
/** the builtin does this where its first thing is a Volume, and what it did before elsewhere */
const over = (name: string, fn: (v: Volume, a: readonly unknown[]) => unknown): void => { const was = GPU_STUBS[name]! as (...a: unknown[]) => unknown; GPU_STUBS[name] = ((...a: unknown[]) => a[0] instanceof Volume ? fn(a[0], a.slice(1)) : was(...a)) as never; };
over('textureLoad', (v, [c]) => v.load(c as Vec)); over('textureStore', (v, [c, x]) => { v.store(c as Vec, x as Vec); return 0; }); over('textureSampleLevel', (v, [, uvw]) => v.sample(uvw as Vec));

const FILE = `${ENGINE}/shaders/steamair.shade.ts`;
/** the air of these settings, at rest, with no pool, wind or body but what `st` is told (the fields of the shader's Steam) */
export function airOnCpu(s: Settings, more: Readonly<Record<string, Vec>> = {}) {
  const r = compile(readFileSync(FILE, 'utf8'), { fileName: FILE, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error'); if (bad.length) throw new Error(bad.map((d) => d.message).join('\n'));
  const code = compileModuleJs(r.module, { precision: 'f32', gpuStubs: true }), put = code.setBinding as (n: string, v: unknown) => void, sizes = new Map((packModule(r.module) as unknown as { entries: { name: string; workgroupSize: V3 }[] }).entries.map((e) => [e.name, e.workgroupSize]));
  const cells = s.cells, n = cells[0] * cells[1] * cells[2], none = [0, 0, 0, 0], vol = (): Volume => new Volume(cells), noise = new Volume([4, 4, 4], true); noise.data.fill(0.5);
  let air = vol(), wet = vol(); const air1 = vol(), wet1 = vol(), air2 = vol(); let wet2 = vol(); const gap = new Float32Array(n), press = new Float32Array(n);
  const st: Record<string, Vec> = { box: [...s.low, s.side], cells: [...cells, s.dt], air: [s.cave, saturation(s.cave) * s.humidity, s.water, saturation(s.water)], pool: [1e4, 1e4, s.warmer, 0], shore: Array.from({ length: 6 }, () => [1, 1, 1, 1]) as unknown as Vec, wind: none, push: none, cold: none, vents: [none, none, none] as unknown as Vec, vent: none, above: none, bodyA: none, bodyB: none, bodyV: none, tune: [s.relax, s.sharp, 0, 0],
    sun: [0, 1, 0, 1], hole: [0, 1e4, 0, 1], drop: [s.radius, s.uneven, s.noise, s.carried], eye: none, right: none, up: none, fwd: none, ...more };
  for (const [k, v] of Object.entries({ st, lin: {}, around: {}, noiseR: noise, gap, press })) put(k, v);
  const run = (entry: string, things: Readonly<Record<string, Volume>>): void => {
    for (const [k, v] of Object.entries(things)) put(k, v); const fn = code.fns[entry] as unknown as (gid: number[]) => void, x1 = entry === 'red' || entry === 'black' ? cells[0] / 2 : cells[0]; if (!sizes.has(entry)) throw new Error(`no kernel ${entry}`);
    for (let z = 0; z < cells[2]; z++) for (let y = 0; y < cells[1]; y++) for (let x = 0; x < x1; x++) fn([x, y, z]);
  };
  const rms = (): number => Math.sqrt(gap.reduce((a, g) => a + g * g, 0) / n) / s.side;
  return { get air() { return air; }, get wet() { return wet; }, press, st, noise,
    /** every cell by the place of its middle (m) */
    each(fn: (p: V3, i: number) => void): void { for (let z = 0, i = 0; z < cells[2]; z++) for (let y = 0; y < cells[1]; y++) for (let x = 0; x < cells[0]; x++, i += 4) fn([s.low[0] + (x + 0.5) * s.side, s.low[1] + (y + 0.5) * s.side, s.low[2] + (z + 0.5) * s.side], i); },
    /** a step as steam.ts gives it to the device. The mean gap (1/s) before and after its pressure */
    step(): [before: number, after: number] {
      run('carry', { airR: air, wetR: wet, airW: air1, wetW: wet1 }); run('settle', { airR: air, wetR: wet, airOne: air1, wetOne: wet1, airW: air2, wetW: wet2 }); run('split', { airR: air2 }); const before = rms();
      for (let i = 0; i < s.rounds; i++) { run('red', {}); run('black', {}); }
      run('project', { airR: air2, airW: air }); [wet, wet2] = [wet2, wet]; run('split', { airR: air }); return [before, rms()];
    } };
}
