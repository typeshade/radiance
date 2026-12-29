// The page of tools/sun: leaves of voxels in the wind over the ground, the near shadow map drawn as the engine draws it, and the light on the ground
// through each filter of shaders/lib-sun.shade.ts. window.result: the change of the light from frame to frame, by place, and pictures.
import { StructData, structOf, type RasterPack } from '../../src/gpu/raster.ts';
import { FRAME_DEFAULTS, SUN, frameValues } from '../../src/frame/uniforms.ts';
import { NEAR_LAYERS, NearMaps } from '../../src/frame/near-maps.ts';
import { basis, cross, norm } from '../../src/scene/math.ts';

const pack = await (await fetch('program.json')).json() as RasterPack & { wgsl: string; bindings: { name: string; group: number; binding: number }[] };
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
function leaves(n: number, lo: number, hi: number, full = 0.45): Float32Array<ArrayBuffer> {
  let s = 7; const r = (): number => (s = s * 48271 % 2147483647) / 2147483647, out: number[] = [];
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
const TRUE = 6;
/** the light on the picture's places at a time of the wind, by filter. The soft one has the maps of the last frames */
const rings = [new NearMaps(false, S), new NearMaps(false, S), new NearMaps(true, S)];
async function draw(time: number, filters: readonly number[], slope = 0, wind = 1): Promise<Float32Array[]> {
  const out: Float32Array[] = [], drawn = new Set<number>();
  for (const asked of filters) {
    // (TRUE: the four reads through one map whose grid lies elsewhere in each picture. So its mean has no error of the grid)
    const filter = asked === TRUE ? 0 : asked, k = Math.round(time * 60), fresh = filter < 2 || !drawn.size; if (filter > 1) drawn.add(filter);   // (the filters of the four maps share them)
    const ring = rings[Math.min(filter, 2)]!, depth = maps[Number(filter > 1)]!, way = basis(cam.yaw, cam.pitch); if (fresh) ring.begin(true);
    const v = frameValues(cam as never, N, N, time, 0, { ...FRAME_DEFAULTS, soft: 1, near: ring.layer, step: asked === TRUE ? [k * 0.755 % 1, k * 0.57 % 1] : ring.step }, { size: 100, heightMin: 0, grid: 2, groundDetail: 0 }).sets[0]!; if (fresh) ring.drawn(v['shadow0'] as Float32Array, cam, way.f, way.u, sun, time);
    const F = new StructData(frameL), all: Record<string, ArrayLike<number>> = { ...v, ...ring.values }; for (const f of frameL.fields) if (all[f.name]) F.put(f.name, all[f.name]!); d.queue.writeBuffer(frameB, 0, F.bytes);
    const L = new StructData(lookL); L.put('right', [...right, 0]); L.put('up', [...up, 0]); L.put('way', [filter, WIDE, slope, wind]); d.queue.writeBuffer(lookB, 0, L.bytes);
    const e = d.createCommandEncoder(), bind = (p: GPURenderPipeline, r: Record<string, GPUBindingResource>): GPUBindGroup => d.createBindGroup({ layout: p.getBindGroupLayout(group('frame')), entries: Object.entries(r).map(([n, resource]) => ({ binding: slot(n), resource })) });
    if (fresh) { const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView({ dimension: '2d', baseArrayLayer: ring.layer, arrayLayerCount: 1 }), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }); p.setPipeline(leafPipe); p.setBindGroup(group('frame'), bind(leafPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, leaves: { buffer: casters } })); p.draw(6, count); p.end(); }
    const q = e.beginRenderPass({ colorAttachments: [{ view: light.createView(), loadOp: 'clear', storeOp: 'store' }] }); q.setPipeline(groundPipe); q.setBindGroup(group('frame'), bind(groundPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, shadowMap: depth.createView({ dimension: '2d-array' }), shadowSmp: sampler })); q.draw(3); q.end();
    const b = d.createBuffer({ size: row * N, usage: 1 | 8 }); e.copyTextureToBuffer({ texture: light }, { buffer: b, bytesPerRow: row }, [N, N]); d.queue.submit([e.finish()]); await b.mapAsync(1);
    const got = new Float32Array(b.getMappedRange()), a = new Float32Array(N * N); for (let y = 0; y < N; y++) a.set(got.subarray(y * row / 4, y * row / 4 + N), y * N); b.destroy(); out.push(a);
  }
  return out;
}
const NAMES = ['four reads', 'spline', 'soft', 'leaf'], FILTERS = [0, 1, 2, 3], q = new URLSearchParams(location.search), frames = Number(q.get('frames') ?? FRAMES);
/** the light of a picture, in the levels of a screen: from the shade to the sun */
const LEVELS = 110, ALL = [...NAMES, 'over time'];
async function run() {
  let fault = false;
  const lines: string[] = ['changes from frame to frame, in levels of 255 (sun and shade are ' + LEVELS + ' apart). back: two changes of 8 or more in a row, one up and one down', '"over time": the spline, a tenth of each new picture, as a temporal filter without its clamp does'], pics: Record<string, number[]> = {}, line: Record<string, number[][]> = {}, at = 100 * N + 120;
  for (const [name, n, lo, hi, wind, full] of [['low grass, 0.05 to 0.3 m', 60, 0.05, 0.3, 1, 0.45], ['closed leaves, 2 to 20 m', 90, 2, 20, 1, 1], ['ground plants, 0.2 to 1 m', 60, 0.2, 1, 1, 0.45], ['low branches, 2 to 5 m', 60, 2, 5, 1, 0.45], ['crowns, 8 to 20 m', 60, 8, 20, 1, 0.45], ['a dense crown, 8 to 20 m', 240, 8, 20, 1, 0.45], ['a strong wind, 2 to 20 m', 60, 2, 20, 3, 0.45]] as const) {
    setCasters(leaves(n, lo, hi, full)); const K = ALL.map(() => ({ last: null as Float32Array | null, step: null as Int16Array | null, sum: 0, light: 0, n: 0, over: [0, 0, 0], back: 0 })); line[name] = ALL.map(() => []); let slow: Float32Array | null = null, light = 0;
    for (let f = -4; f < frames; f++) {
      const now = await draw(10 + f / 60, [...FILTERS, TRUE], 0, wind), mean = now.pop()!; slow = slow ? slow.map((v, i) => v * 0.9 + now[1]![i]! * 0.1) : now[1]!; if (f < 0) continue; for (const v of mean) light += v;
      [...now, slow].forEach((a, k) => {
        const s = K[k]!, step = new Int16Array(a.length); line[name]![k]!.push(a[at]!);
        for (let i = 0; i < a.length; i++) { s.light += a[i]!; if (!s.last) continue; const d = step[i] = Math.round(a[i]! * LEVELS) - Math.round(s.last[i]! * LEVELS), m = Math.abs(d); s.sum += m; s.n++; if (m >= 8) { s.over[0]!++; if (m >= 16) s.over[1]!++; if (m >= 32) s.over[2]!++; if (s.step && Math.abs(s.step[i]!) >= 8 && s.step[i]! * d < 0) s.back++; } }
        s.step = s.last ? step : null; s.last = a;
      });
    }
    // the four maps hold as much shade as the leaves cast
    for (const s of K.slice(2, NAMES.length)) if (Math.abs(s.light - light) > 0.01 * light) { fault = true; lines.push('the mean light is off by more than 1 %:'); }
    const [first, soft] = await draw(10 + (frames - 1) / 60, [4, 2], 0, wind) as [Float32Array, Float32Array]; let edge = 0; const rim: number[] = [];
    first.forEach((v, i) => { if (v < 0.0005 || v > 0.9995) return; edge++; if (Math.min(v, 1 - v) < 0.02) rim.push(Math.abs(soft[i]! - v) * LEVELS); });
    // where the first reads are all but done the filter gives what they do: no hard line
    rim.sort((a, b) => a - b); const jump = rim[Math.floor(rim.length * 0.95)] ?? 0; if (jump > 4) { fault = true; lines.push('a hard line where the first reads agree:'); }
    lines.push(`${name}: ${(100 * edge / first.length).toFixed(1)} % of the places are an edge, reads a place: ${(4 + 4 * edge / first.length).toFixed(1)}, the line where the first reads agree ${jump.toFixed(1)} levels, mean light ${(light / (N * N * frames)).toFixed(3)}`); ALL.forEach((x, k) => { const s = K[k]!, share = (v: number): string => (100 * v / s.n).toFixed(3).padStart(6); lines.push(`  ${x.padEnd(11)} 8 or more ${share(s.over[0]!)} %  16 ${share(s.over[1]!)} %  32 ${share(s.over[2]!)} %  mean ${(s.sum / s.n).toFixed(3)}  back ${share(s.back)} %  mean light ${(s.light / (N * N * frames)).toFixed(3)}`); pics[`${name.split(',')[0]} ${x}`] = Array.from(s.last!, (v) => Math.round(v * 255)); });
  }
  lines.push('a plane of voxels that nothing else shades: the least light on it (1: no acne)');
  for (const slope of [0, 0.5, 1, -0.5, -1, -2]) { setCasters(plane(slope)); for (let k = 0; k < 3; k++) await draw(0, [2], slope, 0); const a = await draw(0, FILTERS, slope, 0), m = a.map((v) => { let l = 1; for (let y = 80; y < 160; y++) for (let x = 80; x < 160; x++) l = Math.min(l, v[y * N + x]!); return l; }); if (Math.min(...m.slice(2)) < Math.min(m[0]!, m[1]!) - 0.01) fault = true; lines.push(`  slope ${slope}: ${m.map((v, k) => `${NAMES[k]} ${v.toFixed(3)}`).join('  ')}`); }
  return { text: lines.join('\n') + (errors.length ? '\n' + errors.join('\n') : ''), errors, fault, pics, line, n: N };
}
(window as unknown as { result: unknown }).result = run();
