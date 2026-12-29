// The page of tools/sun: leaves of voxels in the wind over the ground, the near shadow map drawn as the engine draws it, and the light on the ground
// through each filter of shaders/lib-sun.shade.ts. window.result: the change of the light from frame to frame, by place, and pictures.
import { StructData, structOf, type RasterPack } from '../../src/gpu/raster.ts';
import { FRAME_DEFAULTS, SUN, frameValues } from '../../src/frame/uniforms.ts';
import { cross, norm } from '../../src/scene/math.ts';

const pack = await (await fetch('program.json')).json() as RasterPack & { wgsl: string; bindings: { name: string; group: number; binding: number }[] };
const adapter = (await navigator.gpu.requestAdapter())!, d = await adapter.requestDevice(); const errors: string[] = []; d.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
const S = FRAME_DEFAULTS.shadowMap, N = 240, WIDE = 1.8, FRAMES = 240, module = d.createShaderModule({ code: pack.wgsl });
const depth = d.createTexture({ size: [S, S, 2], format: 'depth32float', usage: 16 | 4 }), light = d.createTexture({ size: [N, N], format: 'r32float', usage: 16 | 1 });
const leafPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsLeaf' }, primitive: { cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2.5 } });
const groundPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsGround' }, fragment: { module, entryPoint: 'fsGround', targets: [{ format: 'r32float' }] } });
const frameL = structOf(pack, 'frame'), lookL = structOf(pack, 'look'), frameB = d.createBuffer({ size: frameL.size, usage: 64 | 8 }), lookB = d.createBuffer({ size: lookL.size, usage: 64 | 8 });
const slot = (name: string): number => pack.bindings.find((b) => b.name === name)!.binding, group = (name: string): number => pack.bindings.find((b) => b.name === name)!.group;
const sampler = d.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' }), row = Math.ceil(N * 4 / 256) * 256;
const cam = { pos: [0, 1.7, 0] as [number, number, number], yaw: 0, pitch: 0, fov: 1, aspect: 1, height: N, eye: 1.7 }, sun = norm([...SUN]), right = norm(cross([0, 1, 0], sun)), up = cross(sun, right);

/** the voxels of leaves whose shadow falls near the middle: `n` bricks of 4 x 4 voxels, each turned its own way, between the heights lo and hi (along the light) */
function leaves(n: number, lo: number, hi: number): Float32Array<ArrayBuffer> {
  let s = 7; const r = (): number => (s = s * 48271 % 2147483647) / 2147483647, out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = (r() - 0.5) * WIDE * 1.4, z = (r() - 0.5) * WIDE * 1.4, h = lo + r() * (hi - lo), phase = r(), turn = r() * Math.PI, edge = 0.023 + r() * 0.023, m = [x + sun[0]! * h, sun[1]! * h, z + sun[2]! * h];
    for (let u = 0; u < 4; u++) for (let v = 0; v < 4; v++) {
      if (r() > 0.45) continue; const a = (u - 1.5) * edge, b = (v - 1.5) * edge, p = a * Math.cos(turn) - b * Math.sin(turn), q = a * Math.sin(turn) + b * Math.cos(turn);
      out.push(...m.map((c, k) => c + right[k]! * p + up[k]! * q), edge / 2, ...m, phase);
    }
  }
  return new Float32Array(out);
}
/** a wall of voxels in the plane y = slope * x, that shades itself at most */
function plane(slope: number): Float32Array<ArrayBuffer> { const out: number[] = [], e = 0.031; for (let i = -45; i < 45; i++) for (let j = -45; j < 45; j++) { const x = i * e / Math.hypot(1, slope), p = [x, x * slope - e / 2, j * e]; out.push(...p, e / 2, ...p, 0); } return new Float32Array(out); }

let casters: GPUBuffer, count = 0; const setCasters = (a: Float32Array<ArrayBuffer>): void => { casters = d.createBuffer({ size: a.byteLength, usage: 128 | 8 }); d.queue.writeBuffer(casters, 0, a); count = a.length / 8; };
/** the light on the picture's places at a time of the wind, by filter */
async function draw(time: number, filters: readonly number[], slope = 0, wind = 1): Promise<Float32Array[]> {
  const v = frameValues(cam as never, N, N, time, 0, { ...FRAME_DEFAULTS, soft: 1 }, { size: 100, heightMin: 0, grid: 2, groundDetail: 0 }).sets[0]!, F = new StructData(frameL); for (const f of frameL.fields) if (v[f.name]) F.put(f.name, v[f.name]!); d.queue.writeBuffer(frameB, 0, F.bytes);
  const out: Float32Array[] = [];
  for (const [k, filter] of filters.entries()) {
    const L = new StructData(lookL); L.put('right', [...right, 0]); L.put('up', [...up, 0]); L.put('way', [filter, WIDE, slope, wind]); d.queue.writeBuffer(lookB, 0, L.bytes);
    const e = d.createCommandEncoder(), bind = (p: GPURenderPipeline, r: Record<string, GPUBindingResource>): GPUBindGroup => d.createBindGroup({ layout: p.getBindGroupLayout(group('frame')), entries: Object.entries(r).map(([n, resource]) => ({ binding: slot(n), resource })) });
    if (!k) { const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView({ dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }); p.setPipeline(leafPipe); p.setBindGroup(group('frame'), bind(leafPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, leaves: { buffer: casters } })); p.draw(6, count); p.end(); }
    const q = e.beginRenderPass({ colorAttachments: [{ view: light.createView(), loadOp: 'clear', storeOp: 'store' }] }); q.setPipeline(groundPipe); q.setBindGroup(group('frame'), bind(groundPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, shadowMap: depth.createView({ dimension: '2d-array' }), shadowSmp: sampler })); q.draw(3); q.end();
    const b = d.createBuffer({ size: row * N, usage: 1 | 8 }); e.copyTextureToBuffer({ texture: light }, { buffer: b, bytesPerRow: row }, [N, N]); d.queue.submit([e.finish()]); await b.mapAsync(1);
    const all = new Float32Array(b.getMappedRange()), a = new Float32Array(N * N); for (let y = 0; y < N; y++) a.set(all.subarray(y * row / 4, y * row / 4 + N), y * N); b.destroy(); out.push(a);
  }
  return out;
}
const NAMES = ['four reads', 'spline', 'soft'], q = new URLSearchParams(location.search), frames = Number(q.get('frames') ?? FRAMES);
async function run() {
  const lines: string[] = [], pics: Record<string, number[]> = {}, line: Record<string, number[][]> = {}, at = 100 * N + 120;
  for (const [name, n, lo, hi] of [['ground plants, 0.2 to 1 m', 60, 0.2, 1], ['low branches, 2 to 5 m', 60, 2, 5], ['crowns, 8 to 20 m', 60, 8, 20], ['both, 0.2 to 20 m', 60, 0.2, 20]] as const) {
    setCasters(leaves(n, lo, hi)); let last: Float32Array[] | null = null; const sum = [0, 0, 0], most = [0, 0, 0], big = [0, 0, 0], mean = [0, 0, 0]; line[name] = [[], [], []]; let cells = 0;
    for (let f = 0; f < frames; f++) {
      const now = await draw(10 + f / 60, [0, 1, 2]);
      now.forEach((a, k) => { line[name]![k]!.push(a[at]!); if (last) for (let i = 0; i < a.length; i += 7) { const s = Math.abs(a[i]! - last[k]![i]!); sum[k]! += s * s; mean[k]! += a[i]!; if (s > most[k]!) most[k] = s; if (s > 0.1) big[k]!++; } });
      if (last) cells += Math.ceil(now[0]!.length / 7); last = now;
    }
    lines.push(name); NAMES.forEach((x, k) => { lines.push(`  ${x.padEnd(11)} mean light ${(mean[k]! / cells).toFixed(3)}  change a frame: rms ${Math.sqrt(sum[k]! / cells).toFixed(4)}  largest ${most[k]!.toFixed(2)}  over 0.1 in ${(100 * big[k]! / cells).toFixed(3)} % of the places`); pics[`${name.split(',')[0]} ${x}`] = Array.from(last![k]!, (v) => Math.round(v * 255)); });
  }
  let fault = false; lines.push('a plane of voxels that nothing else shades: the least light on it (1: no acne)');
  for (const slope of [0, 0.5, 1, -0.5, -1, -2]) { setCasters(plane(slope)); const a = await draw(0, [0, 1, 2], slope, 0), m = a.map((v) => { let l = 1; for (let y = 80; y < 160; y++) for (let x = 80; x < 160; x++) l = Math.min(l, v[y * N + x]!); return l; }); if (m[2]! < Math.min(m[0]!, m[1]!) - 0.02) fault = true; lines.push(`  slope ${slope}: ${m.map((v, k) => `${NAMES[k]} ${v.toFixed(3)}`).join('  ')}`); }
  return { text: lines.join('\n') + (errors.length ? '\n' + errors.join('\n') : ''), errors, fault, pics, line, n: N };
}
(window as unknown as { result: unknown }).result = run();
