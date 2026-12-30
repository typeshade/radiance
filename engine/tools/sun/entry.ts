// The page of tools/sun: leaves of voxels in the wind over the ground, the near shadow map drawn as the engine draws it, and the light on the ground
// through each filter of shaders/lib-sun.shade.ts. window.result: the change of the light from frame to frame, by place, and pictures.
import { StructData, structOf, type RasterPack } from '../../src/gpu/raster.ts';
import { FRAME_DEFAULTS, SUN, frameValues } from '../../src/frame/uniforms.ts';
import { NEAR_LAYERS, NearMaps } from '../../src/frame/near-maps.ts';
import { basis, cross, norm } from '../../src/scene/math.ts';
import { TILE } from '../../src/units/casters.ts';
import { turnOf } from '../../src/units/contact.ts';
import { WAYS, frames90 } from './over-time.ts';

type Pack = RasterPack & { wgsl: string; bindings: { name: string; group: number; binding: number }[] };
const [pack, casterPack] = await Promise.all(['program.json', 'casters.json'].map(async (f) => await (await fetch(f)).json())) as [Pack, Pack];
const adapter = (await navigator.gpu.requestAdapter())!, d = await adapter.requestDevice(); const errors: string[] = []; d.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
const S = FRAME_DEFAULTS.shadowMap, N = 240, WIDE = 1.8, FRAMES = 240, module = d.createShaderModule({ code: pack.wgsl });
const maps = [2, NEAR_LAYERS].map((n) => d.createTexture({ size: [S, S, n], format: 'depth32float', usage: 16 | 4 })), light = d.createTexture({ size: [N, N], format: 'r32float', usage: 16 | 1 });
const leafPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsLeaf' }, primitive: { cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2.5 } });
const groundPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsGround' }, fragment: { module, entryPoint: 'fsGround', targets: [{ format: 'r32float' }] } });
const frameL = structOf(pack, 'frame'), lookL = structOf(pack, 'look'), frameB = d.createBuffer({ size: frameL.size, usage: 64 | 8 }), lookB = d.createBuffer({ size: lookL.size, usage: 64 | 8 });
const slot = (name: string): number => pack.bindings.find((b) => b.name === name)!.binding, group = (name: string): number => pack.bindings.find((b) => b.name === name)!.group;
const sampler = d.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' }), row = Math.ceil(N * 4 / 256) * 256;
const cam = { pos: [0, 1.7, 0] as [number, number, number], yaw: 0, pitch: 0, fov: 1, aspect: 1, height: N, eye: 1.7 }, sun = norm([...SUN]), right = norm(cross([0, 1, 0], sun)), up = cross(sun, right);

/** the voxels of leaves whose shadow falls near the middle: `n` bricks of 4 x 4 voxels, each turned its own way, between the heights lo and hi (along the light). full: the share of the voxels that are there */
function leaves(n: number, lo: number, hi: number, full = 0.45, seed = 7): Float32Array<ArrayBuffer> {
  let s = seed; const r = (): number => (s = s * 48271 % 2147483647) / 2147483647, out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = (r() - 0.5) * WIDE * 1.4, z = (r() - 0.5) * WIDE * 1.4, h = lo + r() * (hi - lo), phase = r(), turn = r() * Math.PI, edge = 0.023 + r() * 0.023, m = [x + sun[0]! * h, sun[1]! * h, z + sun[2]! * h];
    for (let u = 0; u < 4; u++) for (let v = 0; v < 4; v++) {
      if (r() > full) continue; const a = (u - 1.5) * edge, b = (v - 1.5) * edge, p = a * Math.cos(turn) - b * Math.sin(turn), q = a * Math.sin(turn) + b * Math.cos(turn);
      out.push(...m.map((c, k) => c + right[k]! * p + up[k]! * q), edge / 2, ...m, phase);
    }
  }
  return new Float32Array(out);
}
/** a wall of voxels in the plane y = slope * x, that shades itself at most */
function plane(slope: number): Float32Array<ArrayBuffer> { const out: number[] = [], e = 0.031; for (let i = -45; i < 45; i++) for (let j = -45; j < 45; j++) { const x = i * e / Math.hypot(1, slope), p = [x, x * slope - e / 2, j * e]; out.push(...p, e / 2, ...p, 0); } return new Float32Array(out); }

let casters: GPUBuffer, count = 0; const setCasters = (a: Float32Array<ArrayBuffer>): void => { casters = d.createBuffer({ size: a.byteLength, usage: 128 | 8 }); d.queue.writeBuffer(casters, 0, a); count = a.length / 8; };
// the map of the casters that the cone reads (shaders/casters.shade.ts), all of it, over flat ground
const CONE = 8, READS = 9, T = S / TILE, cellTex = d.createTexture({ size: [S / 2, S / 2], format: 'rgba16float', usage: 8 | 4 }), casterTex = d.createTexture({ size: [T, T, 3], format: 'rgba16float', usage: 8 | 4 }), heightTex = d.createTexture({ size: [2, 2], format: 'r32float', usage: 4 }), partB = d.createBuffer({ size: 16, usage: 64 }), lin = d.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const casterModule = d.createShaderModule({ code: casterPack.wgsl }), steps = (['cells', 'casters'] as const).map((entryPoint) => d.createComputePipeline({ layout: 'auto', compute: { module: casterModule, entryPoint } }));
function castersOf(e: GPUCommandEncoder, depth: GPUTexture): void {
  const all: Record<string, GPUBindingResource> = { frame: { buffer: frameB }, part: { buffer: partB }, depths: depth.createView({ dimension: '2d-array' }), cellW: cellTex.createView(), cellTex: cellTex.createView(), heightTex: heightTex.createView(), casterW: casterTex.createView({ dimension: '2d-array' }) }, p = e.beginComputePass();
  steps.forEach((pipe, k) => { const n = (k ? T : S / 2) / 8; p.setPipeline(pipe); p.setBindGroup(0, d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [['frame', 'part', 'depths', 'cellW'], ['frame', 'part', 'depths', 'cellTex', 'heightTex', 'casterW']][k]!.map((name) => ({ binding: casterPack.bindings.find((b) => b.name === name)!.binding, resource: all[name]! })) })); p.dispatchWorkgroups(n, n); }); p.end();
}
const TRUE = 6;
/** The exact shadow through the narrow reads: the mean of FINE maps of one time, whose grids lie elsewhere (asked: FINE and up) */
const FINE = 10;
/** the light on the picture's places at a time of the wind, by filter. The soft one has the maps of the last frames */
const rings = [new NearMaps(false, S), new NearMaps(false, S), new NearMaps(true, S)];
async function draw(time: number, filters: readonly number[], slope = 0, wind = 1, turn: readonly number[] = [0, 0, 0, 0]): Promise<Float32Array[]> {
  const out: Float32Array[] = [], drawn = new Set<number>();
  for (const asked of filters) {
    // (TRUE: the four reads through one map whose grid lies elsewhere in each picture. So its mean has no error of the grid)
    const grid = asked >= FINE ? asked - FINE : asked === TRUE ? Math.round(time * 60) : -1, filter = grid >= 0 ? 0 : asked, fresh = filter < 2 || !drawn.size; if (filter > 1) drawn.add(filter);   // (the filters of the four maps share them)
    const ring = rings[Math.min(filter, 2)]!, depth = maps[Number(filter > 1)]!, way = basis(cam.yaw, cam.pitch); if (fresh) ring.begin(true);
    const v = frameValues(cam as never, N, N, time, 0, { ...FRAME_DEFAULTS, soft: 1, near: ring.layer, step: grid >= 0 ? [grid * 0.755 % 1, grid * 0.57 % 1] : ring.step }, { size: 100, heightMin: 0, grid: 2, groundDetail: 0 }).sets[0]!; if (fresh) ring.drawn(v['shadow0'] as Float32Array, cam, way.f, way.u, sun, time);
    const F = new StructData(frameL), all: Record<string, ArrayLike<number>> = { ...v, ...ring.values }; for (const f of frameL.fields) if (all[f.name]) F.put(f.name, all[f.name]!); d.queue.writeBuffer(frameB, 0, F.bytes);
    const L = new StructData(lookL); L.put('right', [...right, turn[0]!]); L.put('up', [...up, turn[3]!]); L.put('way', [filter, WIDE, slope, wind]); d.queue.writeBuffer(lookB, 0, L.bytes);
    const e = d.createCommandEncoder(), bind = (p: GPURenderPipeline, r: Record<string, GPUBindingResource>): GPUBindGroup => d.createBindGroup({ layout: p.getBindGroupLayout(group('frame')), entries: Object.entries(r).map(([n, resource]) => ({ binding: slot(n), resource })) });
    if (fresh) { const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView({ dimension: '2d', baseArrayLayer: ring.layer, arrayLayerCount: 1 }), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }); p.setPipeline(leafPipe); p.setBindGroup(group('frame'), bind(leafPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, leaves: { buffer: casters } })); p.draw(6, count); p.end(); if (filter > 1) castersOf(e, depth); }
    const q = e.beginRenderPass({ colorAttachments: [{ view: light.createView(), loadOp: 'clear', storeOp: 'store' }] }); q.setPipeline(groundPipe); q.setBindGroup(group('frame'), bind(groundPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, shadowMap: depth.createView({ dimension: '2d-array' }), shadowSmp: sampler, casterTex: casterTex.createView({ dimension: '2d-array' }), lin })); q.draw(3); q.end();
    const b = d.createBuffer({ size: row * N, usage: 1 | 8 }); e.copyTextureToBuffer({ texture: light }, { buffer: b, bytesPerRow: row }, [N, N]); d.queue.submit([e.finish()]); await b.mapAsync(1);
    const got = new Float32Array(b.getMappedRange()), a = new Float32Array(N * N); for (let y = 0; y < N; y++) a.set(got.subarray(y * row / 4, y * row / 4 + N), y * N); b.destroy(); out.push(a);
  }
  return out;
}
const NAMES = ['four reads', 'spline', 'soft', 'leaf'], FILTERS = [0, 1, 2, 3], q = new URLSearchParams(location.search), frames = Number(q.get('frames') ?? FRAMES);
/** The light of a picture, in the levels of a screen: from the shade to the sun. The steps of the narrow filter in a real forest are as large as with 200 (like) */
const LEVELS = 200, ALL = [...NAMES, 'over time'];
/** the changes from picture to picture, of light that has `levels` levels from the shade to the sun */
class Steps {
  last: Float32Array | null = null; step: Int16Array | null = null; sum = 0; square = 0; light = 0; n = 0; over = [0, 0, 0]; back = 0;
  constructor(readonly levels: number) {}
  add(a: Float32Array): void {
    const step = new Int16Array(a.length), l = this.last, was = this.step, o = this.over;
    for (let i = 0; i < a.length; i++) { this.light += a[i]!; if (!l) continue; const d = step[i] = Math.round(a[i]! * this.levels) - Math.round(l[i]! * this.levels), m = Math.abs(d); this.sum += m; this.square += m * m; this.n++; if (m >= 8) { o[0]!++; if (m >= 16) o[1]!++; if (m >= 32) o[2]!++; if (was && Math.abs(was[i]!) >= 8 && was[i]! * d < 0) this.back++; } }
    this.step = l ? step : null; this.last = a;
  }
}
/** Five places on the ground of a real forest (RTX 2080, msaa, wind, a still camera): of the changes with the narrow filter the share (%) of 8, 16 and 32 levels or more,
 *  and rms, 8 or more, 16 or more of the versions ccf0e1b and ff760d3, as parts of the narrow filter's */
const FOREST = { q: [1.00, 0.66, 0.23, 0.67, 1.38, 0.39, 0.78, 1.17, 0.82], r: [1.08, 0.70, 0.36, 0.41, 0.77, 0.07, 0.61, 1.51, 0.69], j: [1.38, 1.02, 0.62, 0.44, 1.69, 0.28, 0.56, 1.81, 0.81], g: [2.01, 1.53, 1.01, 0.35, 1.24, 0.14, 0.50, 1.99, 0.76], m: [2.32, 1.71, 1.06, 0.37, 1.19, 0.16, 0.52, 1.87, 0.71] };
/** The page held against that forest. Its levels between sun and shade come from the narrow filter alone: those that give as many steps of 32 or more, for each step of 8 or
 *  more, as the place has. draws: how many frames the engine draws while the wind stands (a tool that sets the time and reads when it can lets some go by) */
async function like(frames: number): Promise<string[]> {
  const at = [80, 100, 120, 140, 160, 180, 200, 220, 240], lines = ['against the forest: rms, 8 or more, 16 or more as parts of those of the narrow filter', '  place, levels, frames a step   ccf0e1b            ff760d3            now, on the ground now, on a leaf'], asked = [1, 7, 5, 2, 3];
  setCasters(new Float32Array([...leaves(60, 0.05, 1), ...leaves(20, 2, 5), ...leaves(60, 8, 20)]));
  for (const draws of [1, 2, 4]) {
    const all = at.map((l) => asked.map(() => new Steps(l)));
    for (let f = -4; f < frames; f++) { for (let k = 1; k < draws; k++) await draw(10 + f / 60, [2]); (await draw(10 + f / 60, asked)).forEach((a, k) => { if (f >= 0) for (const s of all) s[k]!.add(a); }); }
    const parts = all.map((s) => s.map((x) => [Math.sqrt(x.square / s[0]!.square), x.over[0]! / s[0]!.over[0]!, x.over[1]! / s[0]!.over[1]!])), hard = all.map((s) => s[0]!.over[2]! / s[0]!.over[0]!), show = (a: readonly number[]): string => a.map((v) => v.toFixed(2)).join(' ').padEnd(18);
    for (const [name, v] of Object.entries(FOREST)) { let b = 0; hard.forEach((h, i) => { if (Math.abs(h - v[2]! / v[0]!) < Math.abs(hard[b]! - v[2]! / v[0]!)) b = i; }); if (draws === 1) lines.push(`  ${name} device`.padEnd(33) + show(v.slice(3, 6)) + ' ' + show(v.slice(6))); lines.push(`  ${name} page, ${at[b]}, ${draws}`.padEnd(33) + parts[b]!.slice(1).map(show).join(' ')); }
  }
  return lines;
}
/** The filters over time (over-time.ts) on each scene: what is left of the steps, and how long a change takes */
const SCENES = (): [string, Float32Array<ArrayBuffer>, number][] => [['like a forest: low plants, branches, crowns', new Float32Array([...leaves(60, 0.05, 1), ...leaves(20, 2, 5), ...leaves(60, 8, 20)]), 1], ['a dense crown, 8 to 20 m', leaves(240, 8, 20), 1], ['a strong wind, 2 to 20 m', leaves(60, 2, 20), 3]];
async function overTime(frames: number): Promise<string[]> {
  const lines: string[] = [], base = ['narrow', 'exact'];
  for (const [name, a, wind] of SCENES()) for (const levels of [200, 240]) {
    setCasters(a); const K = [...base, ...WAYS].map(() => new Steps(levels)), f = WAYS.map((w) => w.make(N * N)), off = WAYS.map(() => 0); let count = 0;
    for (let k = -30; k < frames; k++) {
      const [spline, soft, first, one, ...fine] = await draw(10 + k / 60, [1, 2, 4, TRUE, ...(k < 0 ? [] : Array.from({ length: FINE }, (_, i) => FINE + i))], 0, wind) as [Float32Array, Float32Array, Float32Array, Float32Array, ...Float32Array[]], exact = new Float32Array(N * N).map((_, i) => fine.reduce((s, x) => s + x[i]! / FINE, 0)), got = WAYS.map((w, i) => f[i]!(w.of === 'soft' ? soft : w.of === 'one' ? one : first, levels)); if (k < 0) continue;
      [spline, exact, ...got].forEach((x, i) => K[i]!.add(x.slice())); got.forEach((x, i) => { for (let j = 0; j < x.length; j++) off[i]! += (x[j]! - exact[j]!) ** 2; }); count += exact.length;
    }
    const n = K[0]!, s = K[2]!, pct = (k: Steps, i: number) => (100 * k.over[i]! / k.n).toFixed(2).padStart(6);
    lines.push(`${name}, ${levels} levels`.padEnd(40) + ' 8, 16, 32 or more, %      8 over narrow  soft over 16  frames to 90 %  light  off the exact, rms levels');
    [...base, ...WAYS.map((w) => w.name)].forEach((x, i) => { const k = K[i]!; lines.push('  ' + x.padEnd(26) + [0, 1, 2].map((j) => pct(k, j)).join(' ') + (k.over[0]! / n.over[0]!).toFixed(2).padStart(15) + (s.over[1]! / Math.max(k.over[1]!, 1)).toFixed(1).padStart(14) + (i < 2 ? '' : String(frames90(WAYS[i - 2]!, levels)).padStart(16) + (k.light / n.light).toFixed(4).padStart(9) + (Math.sqrt(off[i - 2]! / count) * levels).toFixed(1).padStart(8))); });
  }
  return lines;
}
/** The share of the sun's disc that the leaves leave free at every EVERYth place, along RAYS ways to points that lie evenly over the disc: with no map. They begin where the shaders ask from (SunSpot at) */
const EVERY = 4, RAYS = 64;
function exact(a: Float32Array): Float32Array {
  const n = N / EVERY, out = new Float32Array(n * n), over = 1.8 * 2 * 1.06 * FRAME_DEFAULTS.split / S, dot = (p: ArrayLike<number>, k: number, q: readonly number[]): number => p[k]! * q[0]! + p[k + 1]! * q[1]! + p[k + 2]! * q[2]!;
  const ways = Array.from({ length: RAYS }, (_, i) => { const r = 0.004625 * Math.sqrt((i + 0.5) / RAYS), t = i * 2.399963; return [r * Math.cos(t), r * Math.sin(t)] as const; }), quads = Array.from({ length: a.length / 8 }, (_, i) => [dot(a, 8 * i, right), dot(a, 8 * i, up), dot(a, 8 * i, sun) + a[8 * i + 3]!, a[8 * i + 3]! * 1.2247] as const);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const p = [((x * EVERY + 0.5) / N - 0.5) * WIDE, over, (0.5 - (y * EVERY + 0.5) / N) * WIDE], u = dot(p, 0, right), v = dot(p, 0, up), h = dot(p, 0, sun), near = quads.filter((c) => Math.max(Math.abs(c[0] - u), Math.abs(c[1] - v)) < c[3] + 0.0047 * (c[2] - h));
    for (const [du, dv] of ways) if (!near.some((c) => Math.abs(c[0] - u - du * (c[2] - h)) < c[3] && Math.abs(c[1] - v - dv * (c[2] - h)) < c[3])) out[y * n + x]! += 1 / RAYS;
  }
  return out;
}
/** The cone, whose reads turn from picture to picture, and the soft filter, against the exact light. The air stands still */
async function cone(): Promise<string[]> {
  const lines = ['the light against that of ' + RAYS + ' ways to the sun, off: rms of ' + LEVELS + ' levels', '  casters'.padEnd(34) + 'exact   cone   off   reads   soft   off'], low = leaves(60, 0.05, 0.3), plants = leaves(60, 0.2, 1, 0.45, 11), crowns = leaves(60, 8, 20), n = N / EVERY;
  for (const [name, a] of [['low grass, 0.05 to 0.3 m', low], ['ground plants, 0.2 to 1 m', plants], ['low branches, 2 to 5 m', leaves(60, 2, 5)], ['crowns, 8 to 20 m', crowns], ['a dense crown, 8 to 20 m', leaves(240, 8, 20)], ['plants under crowns', new Float32Array([...plants, ...crowns])], ['plants, branches and crowns', new Float32Array([...plants, ...leaves(20, 2, 5, 0.45, 13), ...crowns])], ['plants under a dense crown', new Float32Array([...plants, ...leaves(240, 8, 20)])]] as const) {
    setCasters(a); for (let k = 0; k < 4; k++) await draw(10, [2], 0, 0); const true_ = exact(a), turn = [0, 0, 0, 0], sum = new Float32Array(N * N), [soft, reads] = await draw(10, [2, READS], 0, 0) as [Float32Array, Float32Array], TURNS = 18;
    for (let k = 0; k < TURNS; k++) { turnOf(k, turn); const [c] = await draw(10, [CONE], 0, 0, turn) as [Float32Array]; for (let i = 0; i < c.length; i++) sum[i]! += c[i]! / TURNS; }
    const mean = (v: Float32Array): number => v.reduce((s, x) => s + x, 0) / v.length, at = (v: Float32Array): Float32Array => true_.map((_, i) => v[Math.floor(i / n) * EVERY * N + i % n * EVERY]!), off = (v: Float32Array): string => (LEVELS * Math.sqrt(mean(at(v).map((x, i) => (x - true_[i]!) ** 2)))).toFixed(1).padStart(6);
    lines.push('  ' + name.padEnd(30) + mean(true_).toFixed(3).padStart(7) + mean(at(sum)).toFixed(3).padStart(7) + off(sum) + mean(reads).toFixed(1).padStart(8) + mean(at(soft)).toFixed(3).padStart(7) + off(soft));
  }
  return lines;
}
async function run() {
  if (q.has('cone')) return { text: [...await cone(), ...errors].join('\n'), errors, fault: false, pics: {}, line: {}, n: N };
  if (q.has('time')) return { text: (await overTime(frames)).join('\n') + (errors.length ? '\n' + errors.join('\n') : ''), errors, fault: false, pics: {}, line: {}, n: N };
  let fault = false;
  const lines: string[] = ['changes from frame to frame, in levels of 255 (sun and shade are ' + LEVELS + ' apart). back: two changes of 8 or more in a row, one up and one down', '"over time": the spline, a tenth of each new picture, as a temporal filter without its clamp does'], pics: Record<string, number[]> = {}, line: Record<string, number[][]> = {}, at = 100 * N + 120;
  for (const [name, n, lo, hi, wind, full] of [['low grass, 0.05 to 0.3 m', 60, 0.05, 0.3, 1, 0.45], ['closed leaves, 2 to 20 m', 90, 2, 20, 1, 1], ['ground plants, 0.2 to 1 m', 60, 0.2, 1, 1, 0.45], ['low branches, 2 to 5 m', 60, 2, 5, 1, 0.45], ['crowns, 8 to 20 m', 60, 8, 20, 1, 0.45], ['a dense crown, 8 to 20 m', 240, 8, 20, 1, 0.45], ['a strong wind, 2 to 20 m', 60, 2, 20, 3, 0.45]] as const) {
    setCasters(leaves(n, lo, hi, full)); const K = ALL.map(() => new Steps(LEVELS)); line[name] = ALL.map(() => []); let slow: Float32Array | null = null, light = 0;
    for (let f = -4; f < frames; f++) {
      const now = await draw(10 + f / 60, [...FILTERS, TRUE], 0, wind), mean = now.pop()!; slow = slow ? slow.map((v, i) => v * 0.9 + now[1]![i]! * 0.1) : now[1]!; if (f < 0) continue; for (const v of mean) light += v;
      [...now, slow].forEach((a, k) => {
        line[name]![k]!.push(a[at]!); K[k]!.add(a);
      });
    }
    // the four maps hold as much shade as the leaves cast
    for (const s of K.slice(2, NAMES.length)) if (Math.abs(s.light - light) > 0.01 * light) { fault = true; lines.push('the mean light is off by more than 1 %:'); }
    const [first, soft] = await draw(10 + (frames - 1) / 60, [4, 2], 0, wind) as [Float32Array, Float32Array]; let edge = 0; const rim: number[] = [];
    first.forEach((v, i) => { if (v < 0.0005 || v > 0.9995) return; edge++; if (Math.min(v, 1 - v) < 0.02) rim.push(Math.abs(soft[i]! - v) * LEVELS); });
    // where the first reads are all but done the filter gives what they do: no hard line
    rim.sort((a, b) => a - b); const jump = rim[Math.floor(rim.length * 0.95)] ?? 0; if (jump > 4) { fault = true; lines.push('a hard line where the first reads agree:'); }
    lines.push(`${name}: ${(100 * edge / first.length).toFixed(1)} % of the places are an edge, reads a place: ${(4 + 8 * edge / first.length).toFixed(1)}, the line where the first reads agree ${jump.toFixed(1)} levels, mean light ${(light / (N * N * frames)).toFixed(3)}`); ALL.forEach((x, k) => { const s = K[k]!, share = (v: number): string => (100 * v / s.n).toFixed(3).padStart(6); lines.push(`  ${x.padEnd(11)} 8 or more ${share(s.over[0]!)} %  16 ${share(s.over[1]!)} %  32 ${share(s.over[2]!)} %  mean ${(s.sum / s.n).toFixed(3)}  back ${share(s.back)} %  mean light ${(s.light / (N * N * frames)).toFixed(3)}`); pics[`${name.split(',')[0]} ${x}`] = Array.from(s.last!, (v) => Math.round(v * 255)); });
  }
  if (q.has('like')) lines.push(...await like(frames));
  lines.push('a plane of voxels that nothing else shades: the least light on it (1: no acne)');
  for (const slope of [0, 0.5, 1, -0.5, -1, -2]) { setCasters(plane(slope)); for (let k = 0; k < 3; k++) await draw(0, [2], slope, 0); const a = await draw(0, FILTERS, slope, 0), m = a.map((v) => { let l = 1; for (let y = 80; y < 160; y++) for (let x = 80; x < 160; x++) l = Math.min(l, v[y * N + x]!); return l; }); if (Math.min(...m.slice(2)) < Math.min(m[0]!, m[1]!) - 0.01) fault = true; lines.push(`  slope ${slope}: ${m.map((v, k) => `${NAMES[k]} ${v.toFixed(3)}`).join('  ')}`); }
  return { text: lines.join('\n') + (errors.length ? '\n' + errors.join('\n') : ''), errors, fault, pics, line, n: N };
}
(window as unknown as { result: unknown }).result = run();
