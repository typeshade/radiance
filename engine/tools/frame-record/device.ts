// A stand-in for the page, its GPU device and its clock, which writes down each call the engine makes (design record 0113, step 2).
// A number, a string or a name goes in as it is, bytes as their length and a hash. Two runs of one scene give the same text.
export const lines: string[] = []; const frames: (() => void)[] = []; let frameNo = 0, busy = 0;
/** the work of the page that has no turn of its own yet: files, pictures and read-backs on their way */
const during = <T>(p: Promise<T>): Promise<T> => { busy++; return p.finally(() => { busy--; }); };
const turn = (): Promise<void> => new Promise((r) => setTimeout(r, 2));
/** wait until the page is at rest: twenty turns in a row with no work on its way and no new call */
export async function quiet(): Promise<void> { for (let still = 0, n = -1; still < 20;) { await turn(); still = busy === 0 && n === lines.length ? still + 1 : 0; n = lines.length; } }
/** the lines, with each run of like calls (one to six that come again and again and differ in their numbers alone) as its first ones, their count and a hash of them all */
export function folded(l: readonly string[]): string[] {
  const out: string[] = [], shape = l.map((s) => s.replace(/\d+/g, '0'));
  for (let i = 0; i < l.length;) {
    let end = i, each = 1;
    for (let p = 1; p <= 6 && end === i; p++) { let k = i + p; while (k < l.length && shape[k] === shape[k - p]) k++; const whole = i + Math.floor((k - i) / p) * p; if (whole - i >= 4 * p) { end = whole; each = p; } }
    if (end === i) { out.push(l[i++]!); continue; }
    out.push(...l.slice(i, i + each), `   ... ${(end - i) / each} times, with other numbers: ${sha(l.slice(i, end).join('\n'))}`); i = end;
  }
  return out;
}
/** the text of a run: what came before the first frame, the frames of `whole`, and of each other frame the count of its calls and a hash of them */
export function written(l: readonly string[], whole: (frame: number, last: number) => boolean): string {
  const starts = l.flatMap((s, i) => (s.startsWith('-- frame') ? [i] : [])), out = folded(l.slice(0, starts[0]));
  starts.forEach((at, k) => { const f = l.slice(at, starts[k + 1]); if (whole(k + 1, starts.length)) out.push(...folded(f)); else out.push(`${f[0]}: ${f.length - 1} calls ${sha(f.join('\n'))}`); });
  return out.join('\n') + '\n';
}
/** what the GPU would have written, by the label of the buffer that is read back. A buffer without an answer holds zeros */
export const answers = new Map<string, (data: Uint8Array<ArrayBuffer>) => void>();
export function nextFrame(): void { const f = frames.shift(); if (!f) throw new Error('the engine asked for no frame'); f(); }
const G = globalThis as any;
G.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
G.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
G.GPUMapMode = { READ: 1, WRITE: 2 }; G.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }; G.GPUColorWrite = { ALL: 15, RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8 };
const sha = (b: string | Uint8Array): string => Bun.hash(b as Uint8Array<ArrayBuffer>).toString(16).padStart(16, '0').slice(0, 12);
const names = new WeakMap<object, string>(), counts = new Map<string, number>();
/** what lives for one frame: its numbers start again with each frame, so one more pass in a frame leaves the text of the next one as it is */
const SHORT = ['encoder', 'renderPass', 'computePass', 'commands', 'bitmap'];
/** a thing is called by its kind and its label. The second one of a name has a number */
const name = (o: object, kind: string, label = '') => { const own = `${kind}(${label})`, n = (counts.get(own) ?? 0) + 1; counts.set(own, n); names.set(o, n > 1 ? `${own}#${n}` : own); return o; };
const say = (v: any): string => {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'string') return v.length > 80 ? `text ${sha(v)}` : v;
  if (typeof v !== 'object') return String(v);
  if (names.has(v)) return names.get(v)!;
  if (ArrayBuffer.isView(v)) return `${v.byteLength}B ${sha(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))}`;
  if (v instanceof ArrayBuffer) return `${v.byteLength}B ${sha(new Uint8Array(v))}`;
  if (Array.isArray(v)) return `[${v.map(say).join(' ')}]`;
  return `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${k}:${say(x)}`).join(' ')}}`;
};
const rec = (who: object, m: string, a: any[], out?: object) => { lines.push(`${names.get(who)}.${m} ${a.map(say).join(', ')}${out ? ` -> ${names.get(out)}` : ''}`); };
const make = (kind: string, d: any, own: Record<string, any> = {}): any => name({ label: d?.label ?? '', ...own }, kind, d?.label ?? '');
/** an object of `methods` that only record */
const passOf = (kind: string, d: any, more: Record<string, any> = {}): any => {
  const o: any = make(kind, d, more);
  const p = new Proxy(o, { get(t, k) { if (k in t || typeof k !== 'string' || k === 'then') return t[k]; return (...a: any[]) => { rec(t, k, a); }; } }); names.set(p, names.get(o)!); return p;
};
function texture(d: any) {
  const [w, h = 1, n = 1] = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height, d.size.depthOrArrayLayers];
  const t: any = make('texture', d, { width: w, height: h, depthOrArrayLayers: n, format: d.format, mipLevelCount: d.mipLevelCount ?? 1, sampleCount: d.sampleCount ?? 1, dimension: d.dimension ?? '2d', usage: d.usage });
  t.createView = (v: any = {}) => { const o = {}; names.set(o, `view(${names.get(t)} ${say(v)})`); return o; };
  t.destroy = () => rec(t, 'destroy', []); return t;
}
function buffer(d: any) {
  const data = new Uint8Array(d.mappedAtCreation || (d.usage & 1) ? d.size : 0), b: any = make('buffer', d, { size: d.size, usage: d.usage, mapState: 'unmapped' });
  b.getMappedRange = (o = 0, n = d.size - o) => (o === 0 && n === data.byteLength ? data.buffer : data.buffer.slice(o, o + n));
  b.mapAsync = (...a: any[]) => { rec(b, 'mapAsync', a); answers.get(d.label)?.(data); return during(turn()); }; b.unmap = () => rec(b, 'unmap', d.mappedAtCreation ? [data] : []); b.destroy = () => rec(b, 'destroy', []); return b;
}
export function fakeDevice(features: string[]) {
  const dev: any = make('device', {}); const queue: any = make('queue', {});
  for (const m of ['writeBuffer', 'writeTexture', 'copyExternalImageToTexture', 'submit']) queue[m] = (...a: any[]) => { if (m === 'writeBuffer') { const [b, at, src, o = 0, n] = a; const el = ArrayBuffer.isView(src) && !(src instanceof DataView) ? (src as any).BYTES_PER_ELEMENT : 1; const all = ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : new Uint8Array(src); a = [b, at, all.subarray(o * el, n === undefined ? undefined : (o + n) * el)]; } rec(queue, m, a); };
  queue.onSubmittedWorkDone = async () => {};
  const pipe = (kind: string) => (d: any) => { const p: any = name({ label: d.label ?? '' }, kind, d.label || [d.vertex, d.fragment, d.compute].filter(Boolean).map((x: any) => `${names.get(x.module)?.replace(/^module\((.*)\)/, '$1')}.${x.entryPoint}`).join(' ')); p.getBindGroupLayout = (i: number) => { const l = {}; names.set(l, `${names.get(p)}.layout${i}`); return l; }; rec(dev, 'create', [d], p); return p; };
  const enc = (d: any = {}) => { const e: any = passOf('encoder', d); e.beginRenderPass = (x: any) => { const p = passOf('renderPass', x); rec(e, 'beginRenderPass', [x], p); return p; }; e.beginComputePass = (x: any = {}) => { const p = passOf('computePass', x); rec(e, 'beginComputePass', [x], p); return p; }; e.finish = () => { const c = make('commands', {}); rec(e, 'finish', [], c); return c; }; return e; };
  const max: Record<string, number> = { maxBufferSize: 2 ** 31, maxStorageBufferBindingSize: 2 ** 31 - 4, maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048, maxStorageBuffersPerShaderStage: 16, maxComputeWorkgroupStorageSize: 32768, maxComputeInvocationsPerWorkgroup: 1024, maxComputeWorkgroupsPerDimension: 65535, maxColorAttachmentBytesPerSample: 128, maxSampledTexturesPerShaderStage: 48, maxBindGroups: 8, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256, maxUniformBufferBindingSize: 65536, maxBindingsPerBindGroup: 1000, maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupSizeY: 1024, maxComputeWorkgroupSizeZ: 1024, maxTextureDimension3D: 2048, maxSamplersPerShaderStage: 16, maxStorageTexturesPerShaderStage: 8, maxUniformBuffersPerShaderStage: 12, maxVertexBuffers: 8, maxVertexAttributes: 30, maxVertexBufferArrayStride: 2048, maxColorAttachments: 8, maxTextureDimension1D: 16384, maxInterStageShaderVariables: 28 };
  Object.assign(dev, { queue, features: new Set(features), limits: max, lost: new Promise(() => {}), pushErrorScope() {}, popErrorScope: async () => null, addEventListener() {}, removeEventListener() {}, destroy: () => rec(dev, 'destroy', []),
    createBuffer: (d: any) => { const b = buffer(d); rec(dev, 'createBuffer', [d], b); return b; }, createTexture: (d: any) => { const t = texture(d); rec(dev, 'createTexture', [d], t); return t; },
    createSampler: (d: any) => { const s = make('sampler', d); rec(dev, 'createSampler', [d ?? {}], s); return s; }, createShaderModule: (d: any) => { const s = make('module', d); s.getCompilationInfo = async () => ({ messages: [] }); rec(dev, 'createShaderModule', [{ ...d, code: undefined }], s); return s; },
    createCommandEncoder: enc, createRenderBundleEncoder: (d: any) => { const e = passOf('bundleEncoder', d); (e as any).finish = () => { const b = make('bundle', {}); rec(e, 'finish', [], b); return b; }; rec(dev, 'createRenderBundleEncoder', [d], e); return e; } });
  for (const k of ['BindGroup', 'BindGroupLayout', 'PipelineLayout', 'QuerySet']) dev['create' + k] = (d: any) => { const o: any = name({ label: d.label ?? '' }, k[0]!.toLowerCase() + k.slice(1), d.label || (d.layout ? names.get(d.layout) : '')); o.destroy = () => {}; rec(dev, 'create' + k, [d], o); return o; };
  dev.createRenderPipeline = pipe('renderPipeline'); dev.createComputePipeline = pipe('computePipeline'); dev.createRenderPipelineAsync = async (d: any) => dev.createRenderPipeline(d); dev.createComputePipelineAsync = async (d: any) => dev.createComputePipeline(d);
  return { dev, max };
}
/** put the stand-in in the place of the browser: the files that `read` finds answer the engine's fetches */
export function page(read: (path: string) => Uint8Array | undefined, features: string[], w: number, h: number) {
  const { dev, max } = fakeDevice(features);
  const adapter = { features: new Set(features), limits: max, info: { vendor: 'stand-in', architecture: '', description: '' }, requestDevice: async () => dev };
  Object.defineProperty(G, 'navigator', { configurable: true, value: { userAgent: 'stand-in', gpu: { requestAdapter: async () => adapter, getPreferredCanvasFormat: () => 'bgra8unorm' } } });
  const canvas: any = { width: w, height: h, clientWidth: w, clientHeight: h }; let cur: any = null;
  canvas.getContext = () => ({ configure() {}, unconfigure() {}, getCurrentTexture() { if (!cur || cur.width !== canvas.width) cur = texture({ size: [canvas.width, canvas.height], format: 'bgra8unorm', label: 'canvas' }); return cur; } });
  G.location = new URL('http://scene.test/'); G.devicePixelRatio = 1; let clock = 0; performance.now = () => clock; Math.random = () => 0.5; G.requestAnimationFrame = (f: () => void) => { frames.push(() => { clock += 100; lines.push(`-- frame ${++frameNo}`); for (const k of counts.keys()) if (SHORT.some((x) => k.startsWith(x + '('))) counts.delete(k); f(); }); };
  G.createImageBitmap = async (b: Blob, o: any = {}) => { const bytes = new Uint8Array(await b.arrayBuffer()); const [iw, ih] = o.resizeWidth ? [o.resizeWidth, o.resizeHeight] : sizeOf(bytes); return name({ width: iw, height: ih, close() {} }, 'bitmap', sha(bytes)); };
  G.fetch = (u: string) => during((async () => { const b = read(new URL(u).pathname); return b ? new Response(b as unknown as BodyInit) : new Response('', { status: 404 }); })());
  return canvas;
}
function sizeOf(b: Uint8Array): [number, number] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), tag = String.fromCharCode(...b.subarray(12, 16));
  if (tag === 'VP8X') return [1 + (b[24]! | b[25]! << 8 | b[26]! << 16), 1 + (b[27]! | b[28]! << 8 | b[29]! << 16)];
  if (tag === 'VP8L') { const x = v.getUint32(21, true); return [1 + (x & 0x3fff), 1 + ((x >> 14) & 0x3fff)]; }
  if (tag === 'VP8 ') return [v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff];
  if (b[0] === 0x89) return [v.getUint32(16), v.getUint32(20)];
  return [16, 16];
}
