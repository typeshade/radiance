// The four textures of the indirect light, old against new, on this device: `spread` as it writes them itself (shaders/gi.shade.ts), and as it was, a
// buffer and four copies (spread_before.shade.ts). Both work on the same made-up cells and ways. The page of tools/gi/build.ts.
// 1. The texels. Every texel of all 132 layers is read back from both and compared by its bits.
//    Then the filtered reads: a GPU may filter a 16-bit float another way than rgb9e5ufloat, and only that could change a picture.
// 2. The times, by the GPU's clock: `spread` of both volumes with what takes its texels into the textures, the copies alone, and a kernel that reads
//    the four textures as a draw does (the light's texture has twice the bytes a texel now). `relight` and `gather` did not change and are not here.
// Load: one submission holds the work of one frame at most, and the page stops when one takes more than `limit` ms.
// ?limit=10 ?seed=1 ?n=10 bursts of 10 frames each. window.result.text is the report, window.result.fault the texels that differ.
import { nativeDevice } from '../../src/gpu/ext.ts';
import { structOf, StructData, type RasterPack } from '../../src/gpu/raster.ts';
import { giTextures } from '../../src/units/gi.ts';
import { open } from './gpu.ts';
import { random } from './world.ts';

const q = new URLSearchParams(location.search), num = (k: string, d: number): number => Number(q.get(k) ?? d);
const LIMIT = num('limit', 10), BURSTS = num('n', 10);
/** the texels of a texture, and the cells of both volumes */
const SIZE = [64, 32, 132] as const, TEXELS = SIZE[0] * SIZE[1] * SIZE[2], CELLS = 2 * 131072, GROUPS = 2048;
const NAMES = ['light', 'red', 'green', 'blue'] as const;

const READ = `@group(0) @binding(0) var t: texture_3d<f32>;
@group(0) @binding(1) var<storage, read_write> o: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { let i = g.x; o[i] = textureLoad(t, vec3u(i & 63u, (i >> 6u) & 31u, i >> 11u), 0); }`;
const SAMPLE = `@group(0) @binding(0) var a: texture_3d<f32>;
@group(0) @binding(1) var r: texture_3d<f32>;
@group(0) @binding(2) var g: texture_3d<f32>;
@group(0) @binding(3) var b: texture_3d<f32>;
@group(0) @binding(4) var s: sampler;
@group(0) @binding(5) var<storage, read_write> o: array<vec4f>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) i: vec3u) {
  var x = vec4f(0.);
  for (var k = 0u; k < 8u; k++) {
    let p = vec3f(vec2f(i.xy) / 700. + f32(k) * 0.013, (f32(i.x + i.y) / 900. + f32(k) * 0.11) % 1.);
    x += textureSampleLevel(a, s, p, 0.) + textureSampleLevel(r, s, p, 0.) + textureSampleLevel(g, s, p, 0.) + textureSampleLevel(b, s, p, 0.);
  }
  o[i.x + i.y * 512u] = x;
}`;

/** one filtered read of each texture at places spread over the volumes, each between other texels: what a draw gets */
const FILTER = `@group(0) @binding(0) var a: texture_3d<f32>;
@group(0) @binding(1) var r: texture_3d<f32>;
@group(0) @binding(2) var g: texture_3d<f32>;
@group(0) @binding(3) var b: texture_3d<f32>;
@group(0) @binding(4) var s: sampler;
@group(0) @binding(5) var<storage, read_write> o: array<vec4f>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) i: vec3u) {
  let p = fract(vec3f(f32(i.x)) * vec3f(0.8191725, 0.6710436, 0.5497005));
  o[i.x * 4u] = textureSampleLevel(a, s, p, 0.); o[i.x * 4u + 1u] = textureSampleLevel(r, s, p, 0.);
  o[i.x * 4u + 2u] = textureSampleLevel(g, s, p, 0.); o[i.x * 4u + 3u] = textureSampleLevel(b, s, p, 0.);
}`;

/** cells and ways that reach the ends of the formats: the light of a block has one exponent, each of the 32 in turn */
function data(seed: number): { cells: Uint32Array<ArrayBuffer>; raw: Uint32Array<ArrayBuffer> } {
  const R = random(seed), bits = (n: number): number => Math.floor(R() * 2 ** n), cells = new Uint32Array(CELLS), raw = new Uint32Array(CELLS * 4);
  const way = (w: number): number => (bits(24) | w << 24) >>> 0;
  for (let i = 0; i < CELLS; i++) {
    cells[i] = ((R() < 0.9 ? 1 << 31 : 0) | bits(27) | 1 << 13) >>> 0;
    if (R() < 0.05) continue;
    const e = (i >> 9) % 32;
    raw.set([(bits(9) | bits(9) << 9 | bits(9) << 18 | e << 27) >>> 0, way(1 + Math.floor(R() * 127)), way(0), way(bits(7))], i * 4);
  }
  return { cells, raw };
}

(globalThis as unknown as { result: Promise<object> }).result = (async () => {
  const packs = await (await fetch('programs.json')).json() as Record<'gi' | 'spread_before', RasterPack>, { gpu, eg } = await open(), d = nativeDevice(gpu);
  const out: string[] = [], line = (s = ''): void => { out.push(s); }, errors: string[] = [];
  const soft = gpu.info.fallback || /swiftshader|llvmpipe|basic render/i.test(`${gpu.info.architecture} ${gpu.info.description}`), clocked = d.features.has('timestamp-query');
  line(`GPU: ${gpu.info.vendor} ${gpu.info.architecture} ${gpu.info.description}`); line(`Browser: ${navigator.userAgent}`);
  if (soft) line('THIS GPU IS SOFTWARE. ITS TIMES SAY NOTHING OF A REAL GPU.'); if (!clocked) line('No clock of the GPU (timestamp-query): the times are of the page, from submit to done.');

  const buffer = (size: number, usage: number): GPUBuffer => d.createBuffer({ size, usage });
  const STORE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const { cells, raw } = data(num('seed', 1)), cellsB = buffer(cells.byteLength, STORE), rawB = buffer(raw.byteLength, STORE), texels = buffer(TEXELS * 16, STORE | GPUBufferUsage.COPY_SRC);
  d.queue.writeBuffer(cellsB, 0, cells); d.queue.writeBuffer(rawB, 0, raw);
  const uBy = new StructData(structOf(packs.gi, 'u')); uBy.put('land', [0, 0, 0, 0.8]);
  const u = buffer(uBy.bytes.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST); d.queue.writeBuffer(u, 0, uBy.bytes);
  const run = [0, 1].map((lv) => { const b = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST); d.queue.writeBuffer(b, 0, new Uint32Array([lv, 0, 0, 0])); return b; });

  const fresh = giTextures(eg, true).views, newViews = [fresh.giA, fresh.giR, fresh.giG, fresh.giB] as unknown as GPUTextureView[];
  const old = (['rgb9e5ufloat', 'rgba8snorm', 'rgba8snorm', 'rgba8snorm'] as const).map((format) => d.createTexture({ size: [...SIZE], dimension: '3d', format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }));
  const oldViews = old.map((t) => t.createView());

  const pipe = (code: string, entryPoint: string): GPUComputePipeline => d.createComputePipeline({ layout: 'auto', compute: { module: d.createShaderModule({ code }), entryPoint } });
  const spreadOf = (pack: RasterPack, things: Record<string, GPUBindingResource>) => {
    const p = pipe(pack.wgsl, 'spread'), names = pack.entries.find((e) => e.name === 'spread')!.bindings.map((b) => b.name);
    return { p, g: run.map((r) => d.createBindGroup({ layout: p.getBindGroupLayout(0), entries: names.map((n) => ({ binding: pack.bindings.find((b) => b.name === n)!.binding, resource: n === 'run' ? { buffer: r } : things[n]! })) })) };
  };
  const shared = { u: { buffer: u }, cells: { buffer: cellsB }, raw: { buffer: rawB } };
  const now = spreadOf(packs.gi, { ...shared, giAW: newViews[0]!, giRW: newViews[1]!, giGW: newViews[2]!, giBW: newViews[3]! });
  const was = spreadOf(packs.spread_before, { ...shared, texels: { buffer: texels } });
  const spread = (pass: GPUComputePassEncoder, s: typeof now, groups = GROUPS): void => { pass.setPipeline(s.p); for (const g of s.g) { pass.setBindGroup(0, g); pass.dispatchWorkgroups(groups); } };
  const copies = (e: GPUCommandEncoder): void => old.forEach((texture, i) => e.copyBufferToTexture({ buffer: texels, offset: i * TEXELS * 4, bytesPerRow: SIZE[0] * 4, rowsPerImage: SIZE[1] }, { texture }, [...SIZE]));

  // the clock: one submission, its time in ms
  const set = clocked ? d.createQuerySet({ type: 'timestamp', count: 2 }) : null, at = buffer(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC), back = buffer(16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
  class Over extends Error {}
  const submit = async (first: (p: GPUComputePassEncoder) => void, then?: (e: GPUCommandEncoder) => void): Promise<number> => {
    const e = d.createCommandEncoder(), p = e.beginComputePass(set ? { timestampWrites: { querySet: set, beginningOfPassWriteIndex: 0 } } : {}); first(p); p.end(); then?.(e);
    e.beginComputePass(set ? { timestampWrites: { querySet: set, endOfPassWriteIndex: 1 } } : {}).end();
    if (set) { e.resolveQuerySet(set, 0, 2, at, 0); e.copyBufferToBuffer(at, 0, back, 0, 16); }
    const t = performance.now(); d.queue.submit([e.finish()]); await d.queue.onSubmittedWorkDone(); let ms = performance.now() - t;
    if (set) { await back.mapAsync(GPUMapMode.READ); const v = new BigInt64Array(back.getMappedRange()); ms = Number(v[1]! - v[0]!) / 1e6; back.unmap(); }
    if (ms > LIMIT) throw new Over(`a submission took ${ms.toFixed(1)} ms, more than ${LIMIT}: stopped`);
    return ms;
  };

  const smp = d.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });
  let fault = 0;
  try {
    // (a small part first, then more: a slow GPU stops before it holds a whole frame's work)
    for (const groups of [64, 256, 1024, GROUPS]) { await submit((p) => spread(p, was, groups), copies); await submit((p) => spread(p, now, groups)); }

    // the texels
    const read = pipe(READ, 'main'), to = buffer(TEXELS * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC), got = buffer(TEXELS * 16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const texture = async (view: GPUTextureView): Promise<Uint32Array> => {
      const g = d.createBindGroup({ layout: read.getBindGroupLayout(0), entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer: to } }] });
      await submit((p) => { p.setPipeline(read); p.setBindGroup(0, g); p.dispatchWorkgroups(TEXELS / 64); });
      const e = d.createCommandEncoder(); e.copyBufferToBuffer(to, 0, got, 0, TEXELS * 16); d.queue.submit([e.finish()]);
      await got.mapAsync(GPUMapMode.READ); const a = new Uint32Array(got.getMappedRange().slice(0)); got.unmap(); return a;
    };
    line(); line(`Texels: ${TEXELS} a texture, all of its ${SIZE[2]} layers, old against new`);
    for (let k = 0; k < 4; k++) {
      const a = await texture(oldViews[k]!), b = await texture(newViews[k]!), fa = new Float32Array(a.buffer), fb = new Float32Array(b.buffer);
      let differ = 0, most = 0, lit = 0, small = 0, top = 0;
      for (let i = 0; i < a.length; i += 4) {
        let same = true;
        for (let c = 0; c < 4; c++) if (a[i + c] !== b[i + c]) { same = false; most = Math.max(most, Math.abs(fa[i + c]! - fb[i + c]!) / (k ? 1 : Math.max(Math.abs(fa[i + c]!), 1e-30))); }
        if (!same) differ++;
        if (fa[i] || fa[i + 1] || fa[i + 2]) lit++;
        if (!k) for (let c = 0; c < 3; c++) { if (fa[i + c]! > 0 && fa[i + c]! < 2 ** -14) small++; top = Math.max(top, fa[i + c]!); }
      }
      fault += differ;
      line(`  ${NAMES[k]!.padEnd(6)} ${differ} differ${differ ? `, by ${most} at most${k ? '' : ' of the old number'}` : ''}. ${lit} are not black${k ? '' : `, ${small} numbers below 2^-14, the largest ${top}`}`);
    }

    // the filtered reads
    const POINTS = 65536, filter = pipe(FILTER, 'main'), sampled = buffer(POINTS * 64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC), seen = buffer(POINTS * 64, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const filtered = async (views: GPUTextureView[]): Promise<Float32Array> => {
      const g = d.createBindGroup({ layout: filter.getBindGroupLayout(0), entries: [...views, smp, { buffer: sampled }].map((resource, binding) => ({ binding, resource })) });
      await submit((p) => { p.setPipeline(filter); p.setBindGroup(0, g); p.dispatchWorkgroups(POINTS / 64); });
      const e = d.createCommandEncoder(); e.copyBufferToBuffer(sampled, 0, seen, 0, POINTS * 64); d.queue.submit([e.finish()]);
      await seen.mapAsync(GPUMapMode.READ); const a = new Float32Array(seen.getMappedRange().slice(0)); seen.unmap(); return a;
    };
    const a = await filtered(oldViews), b = await filtered(newViews);
    line(); line(`Filtered reads at ${POINTS} places, old against new (the largest difference, as a part of the old number)`);
    for (let k = 0; k < 4; k++) {
      let differ = 0, most = 0;
      for (let i = k * 4; i < a.length; i += 16) {
        let same = true;
        for (let c = 0; c < 3; c++) if (a[i + c] !== b[i + c]) { same = false; most = Math.max(most, Math.abs(a[i + c]! - b[i + c]!) / Math.max(Math.abs(a[i + c]!), 1e-30)); }
        if (!same) differ++;
      }
      line(`  ${NAMES[k]!.padEnd(6)} ${differ} reads differ${differ ? `, by ${most.toExponential(2)} at most` : ''}`);
    }

    // the times
    const sample = pipe(SAMPLE, 'main'), sum = buffer(512 * 512 * 16, GPUBufferUsage.STORAGE);
    const reads = (views: GPUTextureView[]) => { const g = d.createBindGroup({ layout: sample.getBindGroupLayout(0), entries: [...views, smp, { buffer: sum }].map((resource, binding) => ({ binding, resource })) }); return (p: GPUComputePassEncoder): void => { p.setPipeline(sample); p.setBindGroup(0, g); p.dispatchWorkgroups(64, 64); }; };
    const readOld = reads(oldViews), readNew = reads(newViews);
    const kinds: [string, () => Promise<number>][] = [
      ['old: spread into the buffer, 4 copies', () => submit((p) => spread(p, was), copies)],
      ['new: spread into the textures', () => submit((p) => spread(p, now))],
      ['old: the 4 copies alone', () => submit(() => {}, copies)],
      ['old: 8 reads x 4 textures, 512 x 512', () => submit(readOld)],
      ['new: 8 reads x 4 textures, 512 x 512', () => submit(readNew)],
    ];
    const times = kinds.map(() => [] as number[]);
    for (let n = 0; n < BURSTS; n++) { for (let f = 0; f < 10; f++) for (const [k, [, go]] of kinds.entries()) times[k]!.push(await go()); await new Promise((ok) => setTimeout(ok, 200)); }
    line(); line(`Times in ms, ${BURSTS * 10} of each.                  mean   median      95%      max`);
    kinds.forEach(([name], k) => { const s = times[k]!.sort((a, b) => a - b), pick = (f: number): number => s[Math.min(Math.floor(f * s.length), s.length - 1)]!; line(`  ${name.padEnd(38)}${[s.reduce((a, b) => a + b, 0) / s.length, pick(0.5), pick(0.95), pick(1)].map((x) => x.toFixed(3).padStart(9)).join('')}`); });
  } catch (e) { if (e instanceof Over) line(e.message); else errors.push(String((e as Error).stack ?? e)); }
  errors.push(...gpu.errors); await eg.dispose();
  return { text: out.join('\n') + (errors.length ? '\nERRORS\n' + errors.join('\n') : ''), errors, fault };
})();
