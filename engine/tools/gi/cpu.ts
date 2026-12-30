// The indirect light of the engine (src/units/gi.ts) on a stand-in for the device that runs the kernels of its plan (shaders/giplan.shade.ts) on the CPU:
// the shader's own code through the compiler, with 32 bits a number. The passes of gi.shade.ts do nothing here.
// One thing differs from a device: `choose` has one thread that does the work of its 128 (threads). The proof on a device (run.cjs) has them all.
import { readFileSync } from 'node:fs';
import type { EngineGpu } from '../../src/gpu/device.ts';
import type { RasterOps } from '../../src/gpu/ext.ts';
import type { RasterPack } from '../../src/gpu/raster.ts';
import { Work } from '../../src/gpu/work.ts';
import type { ClusterRaster } from '../../src/units/clusters.ts';
import { SIZE } from '../../src/units/gi-work.ts';
import type { GiTextures } from '../../src/units/gi-cells.ts';
import { GiLight } from '../../src/units/gi.ts';
import type { MeshRaster } from '../../src/units/meshes.ts';
import { ENGINE, TYPESHADE_SRC } from '../env.ts';
import { buffersOf } from './buffers.ts';
import { didOf, keep, PART, type Did, type Held } from './did.ts';
import { watch } from './rules.ts';
import { HEIGHTS, LAND, sceneOf, type World } from './world.ts';
const { compile, packModule } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');
const { CpuTexture } = await import(TYPESHADE_SRC + '/core/cpu-texture.ts') as { CpuTexture: new (w: number, h: number, format: string) => { readonly texels: Float32Array; load(at: readonly number[], level?: number): number[] } };

// ---- memory
interface Layout { readonly kind: string; readonly type?: 'f32' | 'u32' | 'i32'; readonly size?: number; readonly length?: number | null; readonly stride?: number; readonly element?: Layout; readonly fields?: readonly { readonly name: string; readonly offset: number; readonly layout: Layout }[] }
const VIEW = { f32: Float32Array, u32: Uint32Array, i32: Int32Array };
/** a value of the shader from its bytes: a vector is an array, a struct an object. And into its bytes */
function valueAt(L: Layout, b: ArrayBuffer, at: number): unknown {
  if (L.kind === 'scalar') return new VIEW[L.type!](b, at, 1)[0]; if (L.kind === 'vector') return [...new VIEW[L.type!](b, at, L.size!)];
  if (L.kind === 'array') return Array.from({ length: L.length! }, (_, i) => valueAt(L.element!, b, at + i * L.stride!));
  return Object.fromEntries(L.fields!.map((f) => [f.name, valueAt(f.layout, b, at + f.offset)]));
}
function putAt(L: Layout, b: ArrayBuffer, at: number, v: unknown): void {
  if (L.kind === 'scalar') new VIEW[L.type!](b, at, 1)[0] = v as number; else if (L.kind === 'vector') new VIEW[L.type!](b, at, L.size!).set(v as number[]);
  else if (L.kind === 'array') (v as unknown[]).forEach((x, i) => putAt(L.element!, b, at + i * L.stride!, x)); else for (const f of L.fields!) putAt(f.layout, b, at + f.offset, (v as Record<string, unknown>)[f.name]);
}
/** A buffer: its bytes, and from the first kernel that is bound to it on the values that the kernels work on */
class Memory {
  readonly bytes: ArrayBuffer; #layout: Layout | null = null; #value: unknown = null;
  constructor(size: number, readonly label: string) { this.bytes = new ArrayBuffer(Math.ceil(size / 4) * 4); }
  as(L: Layout): unknown {
    if (this.#layout) return this.#value; this.#layout = L; const E = L.element, one = L.length === null ? E! : L, n = L.length === null ? Math.floor(this.bytes.byteLength / L.stride!) : 1;
    if (L.length !== null) return this.#value = valueAt(L, this.bytes, 0);
    if (one.kind === 'scalar') return this.#value = new VIEW[one.type!](this.bytes);   // (its own bytes)
    return this.#value = Array.from({ length: n }, (_, i) => valueAt(one, this.bytes, i * L.stride!));
  }
  #each(at: number, size: number, fn: (l: unknown[], E: Layout, i: number, at: number) => void): void {
    const L = this.#layout!, l = this.#value as unknown[]; for (let i = Math.floor(at / L.stride!), z = Math.ceil((at + size) / L.stride!); i < z; i++) fn(l, L.element!, i, i * L.stride!);
  }
  write(at: number, data: ArrayBuffer | ArrayBufferView, count?: number): void {
    const from = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, count === undefined ? data.byteLength : count * (data as Uint32Array).BYTES_PER_ELEMENT) : new Uint8Array(data, 0, count);
    if (this.#layout) this.sync(at, from.length); new Uint8Array(this.bytes, at).set(from); const L = this.#layout; if (!L) return;
    if (L.length === null) { if (L.element!.kind !== 'scalar') this.#each(at, from.length, (l, E, i, o) => { l[i] = valueAt(E, this.bytes, o); }); } else Object.assign(this.#value as object, valueAt(L, this.bytes, 0));
  }
  /** what the kernels made of these bytes */
  sync(at: number, size: number): void {
    const L = this.#layout; if (!L) return; if (L.length !== null) { putAt(L, this.bytes, 0, this.#value); return; }
    if (L.element!.kind !== 'scalar') this.#each(at, size, (l, E, i, o) => putAt(E, this.bytes, o, l[i]));
  }
  read(at: number, size: number): ArrayBuffer { this.sync(at, size); return this.bytes.slice(at, at + size); }
}

// ---- the kernels
/** The kernel `choose` as one thread that does the work of its 128, from one barrier to the next. Between two barriers thread 0 comes last. So a thread
 *  that counts on what another one writes there, with no barrier after it, reads what was there before, as it can on a device. `sort` begins and ends with a barrier */
function threads(text: string): string {
  const head = '@compute([128, 1, 1])\nexport function choose(lid: builtin<"local_invocation_index">): void {\n', at = text.indexOf(head), end = text.indexOf('\n}', at); if (at < 0) throw new Error('giplan.shade.ts has no longer such a `choose`');
  const parts = text.slice(at + head.length, end).split(/^ {2}(workgroupBarrier\(\);|sort\(lid\);)$/m), pair = '        swap(lid, by, run);\n        swap(lid + THREADS, by, run);'; if (text.split(pair).length !== 2) throw new Error('giplan.shade.ts has no longer such a `sort`');
  const body = parts.map((s) => (s.startsWith('workgroupBarrier') ? '' : s.startsWith('sort') ? '  sort(0);' : `  for (let t: u32 = THREADS; t > 0; t--) {\n    const lid = t - 1;\n${s}\n  }`)).join('\n');
  return (text.slice(0, at) + '@compute([1, 1, 1])\nexport function choose(): void {\n' + body + text.slice(end)).replace(pair, '        for (let n: u32 = 0; n < ALL / 2; n++) {\n          swap(n, by, run);\n        }');
}
export const SHADER = `${ENGINE}/shaders/giplan.shade.ts`;
type Fn = (...a: unknown[]) => unknown;
/** the kernels of the text of giplan.shade.ts. Each runs over so many groups, with the buffers by the names of the shader */
export function kernelsOf(text = readFileSync(SHADER, 'utf8')) {
  text = threads(text.replaceAll('\r\n', '\n'));
  // (what the threads of a group share is memory like any other here, and starts at zero for each group)
  const shared: string[] = []; text = text.replaceAll('workgroupBarrier();', '').replace(/^let (\w+): workgroup<(.*)>;/gm, (_, name: string, type: string) => { shared.push(name); return `declare const ${name}: storage<${type}, "read_write">;`; });
  const r = compile(text, { fileName: SHADER, readDocument: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } }), bad = r.diagnostics.filter((d) => d.category === 'error'); if (bad.length) throw new Error(bad.map((d) => d.message).join('\n'));
  const pack = packModule(r.module) as unknown as { bindings: { name: string; binding: number; layout?: Layout }[]; entries: { name: string; workgroupSize: [number, number, number]; inputs: { builtin: string }[]; bindings: { name: string }[] }[] };
  const code = compileModuleJs(r.module, { precision: 'f32' }), layouts = new Map(pack.bindings.map((b) => [b.name, b.layout]));
  const zero = (L: Layout): unknown => (L.kind === 'scalar' ? 0 : L.kind === 'vector' ? new Array(L.size).fill(0) : L.kind === 'array' ? Array.from({ length: L.length! }, () => zero(L.element!)) : Object.fromEntries(L.fields!.map((f) => [f.name, zero(f.layout)])));
  // (the names of a group are those of the shader as it is: what the threads share is no binding of it)
  const own = { wgsl: '', bindings: pack.bindings.filter((b) => !shared.includes(b.name)), entries: pack.entries.map((e) => ({ name: e.name, stage: 'compute', bindings: e.bindings.filter((b) => !shared.includes(b.name)) })) } as unknown as RasterPack;
  return { pack: own, layouts, run(entry: string, groups: number, things: ReadonlyMap<string, unknown>): void {
    const E = pack.entries.find((e) => e.name === entry)!, set = code.setBinding as (n: string, v: unknown) => void, fn = code.fns[entry] as unknown as Fn, size = E.workgroupSize[0], mine = E.bindings.filter((b) => shared.includes(b.name));
    for (const [name, x] of things) set(name, x instanceof Memory ? x.as(layouts.get(name)!) : x);
    for (let g = 0; g < groups; g++) {
      for (const b of mine) set(b.name, zero(layouts.get(b.name)!));
      for (let l = 0; l < size; l++) fn(...E.inputs.map((i) => (i.builtin === 'workgroup_id' ? [g, 0, 0] : i.builtin === 'local_invocation_index' ? l : [g * size + l, 0, 0])));
    }
  } };
}
type Kernels = ReturnType<typeof kernelsOf>;
/** the kernels of the shader as it is, once for all test files of a run */
export const kernels = (): Kernels => (globalThis as { giKernels?: Kernels }).giKernels ??= kernelsOf();

// ---- the device
interface Group { readonly things: Map<string, unknown>; readonly at: number }
const COLOUR = new Float32Array([0.2, 0.2, 0.2, 1]);
function standIn(K: Kernels) {
  const mean = [{ name: 'run', group: 0, binding: 0 }, { name: 'mats', group: 0, binding: 1 }], struct = (name: string, size: number, fields: string[]) => ({ name, group: 0, binding: 2, layout: { kind: 'struct', size, fields: fields.map((n, i) => ({ name: n, offset: i * 64, layout: { kind: 'vector', type: 'f32' } })) } });
  const gi = { wgsl: '', bindings: [...mean, struct('u', 512, ['sun', 'sunCol', 'sky', 'shadow', 'map', 'land'])], entries: ['mean', 'splat', 'ground', 'resolve', 'trace', 'relight', 'gather', 'spread', 'wipe', 'empty', 'finer'].map((name) => ({ name, stage: 'compute', bindings: name === 'mean' ? mean : [] })) } as unknown as RasterPack;
  const see = { wgsl: '', bindings: [struct('eye', 80, ['proj', 'near'])], entries: ['see', 'rank', 'level', 'pick'].map((name) => ({ name, stage: 'compute', bindings: [] })) } as unknown as RasterPack;
  const names = { gi: gi.bindings, gisee: see.bindings, giplan: K.pack.bindings } as Record<string, RasterPack['bindings']>, held: Memory[] = []; let use = { of: '', entry: '' }, bound: Group | null = null, passes = 0;
  /** the kernels of gisee.shade.ts find the cells that the picture reads. Here is no picture: a look finds cells until `left` took a set, and a traced block brings 64 */
  const want = { left: 0 };
  const named = (label: string): Memory => [...held].reverse().find((b) => b.label === label)!;
  const go = (n: number): void => {
    if (use.of === 'giplan') K.run(use.entry, n, bound!.things);
    // (the kernel `mean` finds the mean colour of an image. Here each is the same)
    else if (use.entry === 'mean') (bound!.things.get('mats') as Memory).write(16 * new Uint32Array((bound!.things.get('run') as Memory).bytes, bound!.at, 1)[0]!, COLOUR);
  };
  const pass = { setPipeline(p: typeof use) { use = p; }, setBindGroup(_: number, g: Group) { bound = g; }, dispatchWorkgroups: go, end() {},
    dispatchWorkgroupsIndirect(b: Memory, at: number) { if (use.of !== 'giplan' && !['level', 'trace'].includes(use.entry)) return; const [x, y, z] = new Uint32Array(b.read(at, 12)) as unknown as [number, number, number]; if (use.entry === 'trace') { want.left += x ? y * 64 : 0; return; }
      if (use.entry === 'level') { if (!x) return; const asked = named('gi asked'), n = Math.min(new Uint32Array(asked.read(24, 4))[0]!, want.left); asked.write(16, new Uint32Array([n, want.left])); want.left -= n; return; } if (y !== 1 || z !== 1) throw new Error('groups in one row alone'); go(x); } };
  const enc = { beginComputePass() { passes++; return pass; }, copyBufferToBuffer(a: Memory, at: number, b: Memory, to: number, n: number) { b.write(to, a.read(at, n)); }, clearBuffer() {} };
  const raster = {
    module: (_: string, label: string) => label, computeAsync: async (d: { compute: { module: string; entryPoint: string } }) => ({ of: d.compute.module, entry: d.compute.entryPoint, getBindGroupLayout: () => d.compute.module }), querySet: () => null, nativeEncoder: () => enc,
    group: (d: { layout: string; entries: { binding: number; resource: unknown }[] }): Group => ({ at: (d.entries.find((e) => (e.resource as { offset?: number }).offset)?.resource as { offset: number } | undefined)?.offset ?? 0, things: new Map(d.entries.map((e) => [names[d.layout]!.find((b) => b.binding === e.binding)!.name, (e.resource as { buffer?: Memory }).buffer ?? e.resource])) }),
    queue: { writeBuffer(b: Memory, at: number, data: ArrayBufferView | ArrayBuffer, _from = 0, n?: number) { b.write(at, data, n); } } };
  const eg = { raster, work: new Work(raster as unknown as RasterOps), buffer(size: number, _use: number, _a: string, _b: string, label: string) {
    const m = Object.assign(new Memory(label.startsWith('gi ') && gone.has(label) ? 16 : size, label), { mapAsync: async () => {}, getMappedRange: (): ArrayBuffer => m.bytes, unmap() {} }); held.push(m); return m;
  } } as unknown as EngineGpu<'texprep'>;
  return { eg, gi, see, want, passes: () => passes, /** the last buffer of that name */ named };
}
/** what the passes of gi.shade.ts alone use takes no memory here */
const gone = new Set(['gi splats', 'gi voxels', 'gi voxel light', 'gi bricks', 'gi ways', 'gi cells', 'gi cell light', 'gi other ways', 'gi mends', 'gi sets', 'gi reads', 'gi seen']);
/** A light of the engine on that device. own: those of another text (kernelsOf) */
export async function light(w: World, own?: Kernels) {
  const K = own ?? kernels(), { eg, gi, see, want, passes, named } = standIn(K), any = {} as never, S = w.spec;
  const height = new CpuTexture(LAND.n, LAND.n, 'r32float'); height.texels.set(Array.from(HEIGHTS, (h) => h / 65535 * (LAND.max - LAND.min) + LAND.min));
  // (its load works for each format and level: each frame asks some ten thousand times)
  height.load = ([x, y]: readonly number[]) => [height.texels[Math.min(Math.max(y!, 0), LAND.n - 1) * LAND.n + Math.min(Math.max(x!, 0), LAND.n - 1)]!, 0, 0, 1];
  const scene = buffersOf(eg, w, { slots: S.pages.length + 3, plants: 4096 }), at = eg.buffer(SIZE.place, 0, 'images', 'gi', 'gi place'), jobs = 32768;
  const clusters = Object.create(w.clusters, Object.getOwnPropertyDescriptors({ boxes: scene.cbox, slotOf: scene.slots, partInst: { data: S.inst, buf: scene.pinst }, pool: { chunks: [{ buf: scene.pages }] } })) as ClusterRaster;
  const mesh = Object.create(w.mesh, Object.getOwnPropertyDescriptors({ inst: { insts: scene.insts, pool: w.mesh.inst.pool } })) as MeshRaster;
  const g = new GiLight(eg, gi, mesh, clusters, { at, views: {} } as unknown as GiTextures, { scene: sceneOf(w), height: height as never, ground: () => ({ view: any, n: 1 }), shadow: any, shadowSmp: any, smp: any, voxel: 0.25, ratio: 4, texel: 0.19, work: K.pack, see });
  await g.ready; let tick = 0; const held: Held = new Map();
  /** the blocks of the fine volume whose ways were traced last while a block was unknown */
  const guessed = new Set<number>();
  /** what a frame did against the rules (rules.ts). since: the frames since a page was missing, for pages may wait for each other (gi-look.ts CUTS) */
  const faults: string[] = [], look = watch(); let since = 99;
  /** a frame. What its plan did, or null when it gave the device no work */
  const frame = async (x: number, z: number, sun: readonly [number, number, number] = [0, 1, 0], y = 8, view?: ArrayLike<number>): Promise<Did | null> => {
    scene.sync(); since = w.clusters.usable.every((u) => u === 1) ? since + 1 : 0; const before = passes(); g.frame({ eye: [x, y, z], sun, sunCol: [1, 1, 1], sky: [1, 1, 1], ...(view ? { view } : {}) }); g.record({}, { vp: new Float32Array(16), on: true, bias: 0 }); g.read(); tick++;
    for (let i = 0; i < 4; i++) await Promise.resolve(); if (passes() === before) return null;
    const bytes = new Uint8Array(PART.jobs + jobs * 16); for (const [label, to, n] of [['gi state', PART.light, SIZE.light], ['gi asked', PART.asked, 16], ['gi blocks', PART.atWork, SIZE.atWork], ['gi wipes', PART.wipes, 2048]] as const) bytes.set(new Uint8Array(named(label).read(0, n)), to);
    const n = Math.min(new Uint32Array(bytes.buffer, PART.asked, 4)[3]!, jobs) * 16; bytes.set(new Uint8Array(named('gi jobs').read(0, n)), PART.jobs);
    const d = didOf(bytes.buffer, 0, scene.pageIn, jobs); keep(held, d); faults.push(...look(d, [x, y, z], room(), since > 14).map((s) => `frame ${tick}: ${s}`)); for (const c of d.clears) guessed.delete(c); for (const t of d.traces) if (t < 256) { if (d.unseen) guessed.add(t); else guessed.delete(t); }
    return d;
  };
  const room = (): [number, number, number] => { const f = new Float32Array(named('gi ask').bytes); return [f[4]!, f[5]!, f[22]!]; };
  /** the device is so fast that a frame may do the most work that it ever may (gi-pace.ts) */
  const fast = (): void => { g.clock.seen!(0.01, tick, new Map()); };
  return { g, held, guessed, frame, faults, fast, /** the cells that wait for a set */ want, /** where the volumes lie */ org: (): number[][] => { const I = new Int32Array(named('gi state').read(0, 32)); return [[...I.subarray(0, 3)], [...I.subarray(4, 7)]]; }, /** the first number of what the draws read (lib-gi.shade.ts GiPlace) */ shows: (): number => new Float32Array(named('gi place').read(0, 4))[0]!,
    /** until nothing is left to do: what the frames did */
    async rest(x: number, z: number, y = 8, sun: readonly [number, number, number] = [0, 1, 0]): Promise<Did[]> {
      const out: Did[] = []; for (let i = 0, still = 0; still < 13; i++) { if (i > 3000) throw new Error('the light finds no rest'); const d = await frame(x, z, sun, y); fast(); if (d) out.push(d); still = g.atRest ? still + 1 : 0; } return out;
    } };
}
