// The page of tools/sun: leaves of voxels in the wind over the ground, the near shadow map drawn as the engine draws it, and the light on the ground
// through each filter of shaders/lib-sun.shade.ts. window.result: the change of the light from frame to frame, by place, and pictures.
import { StructData, structOf, type RasterPack } from '../../src/gpu/raster.ts';
import { FRAME_DEFAULTS, SUN, frameValues } from '../../src/frame/uniforms.ts';
import { NEAR_LAYERS, NearMaps } from '../../src/frame/near-maps.ts';
import { CROWN } from '../../src/units/crowns.ts';
import { basis, cross, norm } from '../../src/scene/math.ts';

type Pack = RasterPack & { wgsl: string; bindings: { name: string; group: number; binding: number }[] };
const pack = await (await fetch('sunproof.json')).json() as Pack, crownPack = await (await fetch('crowns.json')).json() as Pack, casterPack = await (await fetch('casters.json')).json() as Pack;
const adapter = (await navigator.gpu.requestAdapter())!, d = await adapter.requestDevice(); const errors: string[] = []; d.addEventListener('uncapturederror', (e) => errors.push((e as GPUUncapturedErrorEvent).error.message));
const S = Number(new URLSearchParams(location.search).get('map') ?? FRAME_DEFAULTS.shadowMap), N = 240, WIDE = 1.8, FRAMES = 240, module = d.createShaderModule({ code: pack.wgsl });
const maps = [2, NEAR_LAYERS].map((n) => d.createTexture({ size: [S, S, n], format: 'depth32float', usage: 16 | 4 })), light = d.createTexture({ size: [N, N], format: 'r32float', usage: 16 | 1 });
const leafPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsLeaf' }, primitive: { cullMode: 'none' }, depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2.5 } });
const groundPipe = d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vsGround' }, fragment: { module, entryPoint: 'fsGround', targets: [{ format: 'r32float' }] } });
const frameL = structOf(pack, 'frame'), lookL = structOf(pack, 'look'), frameB = d.createBuffer({ size: frameL.size, usage: 64 | 8 }), lookB = d.createBuffer({ size: lookL.size, usage: 64 | 8 }), ruleL = structOf(pack, 'rule'), ruleB = d.createBuffer({ size: ruleL.size, usage: 64 | 8 });
const slot = (name: string): number => pack.bindings.find((b) => b.name === name)!.binding, group = (name: string): number => pack.bindings.find((b) => b.name === name)!.group;
const sampler = d.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' }), row = Math.ceil(N * 4 / 256) * 256;
const cam = { pos: [0, 1.7, 0] as [number, number, number], yaw: 0, pitch: -1.5, fov: 1, aspect: 1, height: N, eye: 1.7 }, sun = norm([...SUN]), right = norm(cross([0, 1, 0], sun)), up = cross(sun, right);

/** the voxels of leaves whose shadow falls near the middle: `n` bricks of 4 x 4 voxels, each turned its own way, between the heights lo and hi (along the light). full: the share of the voxels that are there */
function leaves(n: number, lo: number, hi: number, full = 0.45, side = 0, seed = 7): Float32Array<ArrayBuffer> {
  let s = seed; const r = (): number => (s = s * 48271 % 2147483647) / 2147483647, out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = (r() - 0.5) * WIDE * 1.4, z = (r() - 0.5) * WIDE * 1.4, h = lo + r() * (hi - lo), phase = r(), turn = r() * Math.PI, edge = side || 0.023 + r() * 0.023, m = [x + sun[0]! * h, sun[1]! * h, z + sun[2]! * h];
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
// the crown map over a ground of a slope
const CS = Number(new URLSearchParams(location.search).get('crown') ?? CROWN), crownTex = d.createTexture({ size: [CS, CS, 2], format: 'rgba16float', usage: 8 | 4 }), linear = d.createSampler({ magFilter: 'linear', minFilter: 'linear' }), LAND = 65, landTex = d.createTexture({ size: [LAND, LAND], format: 'r32float', usage: 4 | 2 });
const crownPipe = d.createComputePipeline({ layout: 'auto', compute: { module: d.createShaderModule({ code: crownPack.wgsl }), entryPoint: 'crowns' } }), crownSlot = (name: string): number => crownPack.bindings.find((b) => b.name === name)!.binding;
let wall = false;   // the picture lies on a steep surface over flat ground: a trunk
let drop = 0;   // how far (m) the scene's ground lies below the places of the picture: they are then on a trunk
const setLand = (slope: number): void => { d.queue.writeTexture({ texture: landTex }, Float32Array.from({ length: LAND * LAND }, (_, i) => (wall ? 0 : (i % LAND / (LAND - 1) - 0.5) * 100 * slope) - drop), { bytesPerRow: LAND * 4 }, [LAND, LAND]); };
// the map of the casters that the rays ask (casters.shade.ts)
const RT = S / 4, cellMap = d.createTexture({ size: [S / 2, S / 2], format: 'rgba16float', usage: 8 | 4 }), casterMap = d.createTexture({ size: [RT, RT, 3], format: 'rgba16float', usage: 8 | 4 }), casterModule = d.createShaderModule({ code: casterPack.wgsl });
const casterSteps = ['cells', 'casters'].map((entryPoint) => d.createComputePipeline({ layout: 'auto', compute: { module: casterModule, entryPoint } })), RAYS = 14, tilesB = d.createBuffer({ size: 16, usage: 64 | 8 }), NEARBY = 40; d.queue.writeBuffer(tilesB, 0, new Float32Array([RT / 2 - NEARBY, RT / 2 - NEARBY, RT - 2 * NEARBY, RT - 2 * NEARBY]));
/** the maps of the casters, from the newest near map: the tiles within 5 m, which the picture lies in */
function castersOf(e: GPUCommandEncoder, depth: GPUTexture): void {
  const all: Record<string, GPUBindingResource> = { frame: { buffer: frameB }, part: { buffer: tilesB }, depths: depth.createView({ dimension: '2d-array' }), cellW: cellMap.createView(), cellTex: cellMap.createView(), heightTex: landTex.createView(), casterW: casterMap.createView({ dimension: '2d-array' }) };
  const asks = [['frame', 'part', 'depths', 'cellW'], ['frame', 'part', 'depths', 'cellTex', 'heightTex', 'casterW']], p = e.beginComputePass();
  casterSteps.forEach((pipe, k) => { const n = NEARBY / 4 * (k ? 1 : 2); p.setPipeline(pipe); p.setBindGroup(0, d.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: asks[k]!.map((name) => ({ binding: casterPack.bindings.find((b) => b.name === name)!.binding, resource: all[name]! })) })); p.dispatchWorkgroups(n, n); }); p.end();
}
const partB = d.createBuffer({ size: 16, usage: 64 });
const TRUE = 6;
/** how the rays of the sun go (sunproof.shade.ts Rule) */
const rule = { rays: 1, steps: 4, turn: 0, solid: 0, x: 0, z: 0, top: 34, blur: 0 };
let fault = false;
/** the light on the picture's places at a time of the wind, by filter. The soft one has the maps of the last frames */
const rings = [new NearMaps(false, S), new NearMaps(false, S), new NearMaps(true, S)];
async function draw(time: number, filters: readonly number[], slope = 0, wind = 1, held = false): Promise<Float32Array[]> {
  const out: Float32Array[] = [], drawn = new Set<number>();
  for (const asked of filters) {
    // (TRUE: the four reads through one map whose grid lies elsewhere in each picture. So its mean has no error of the grid)
    const filter = asked === TRUE ? 0 : asked, k = Math.round(time * 60), fresh = !held && (filter < 2 || !drawn.size); if (filter > 1) drawn.add(filter);   // (the filters of the four maps share them)
    const ring = rings[Math.min(filter, 2)]!, depth = maps[Number(filter > 1)]!, way = basis(cam.yaw, cam.pitch); if (fresh) ring.begin(true);
    const v = frameValues(cam as never, N, N, time, 0, { ...FRAME_DEFAULTS, shadowMap: S, soft: 1, near: ring.layer, step: asked === TRUE ? [k * 0.755 % 1, k * 0.57 % 1] : ring.step }, { size: 100, heightMin: 0, grid: 2, groundDetail: 0 }).sets[0]!; if (fresh) ring.drawn(v['shadow0'] as Float32Array, cam, way.f, way.u, sun, time);
    const F = new StructData(frameL), all: Record<string, ArrayLike<number>> = { ...v, ...ring.values }; for (const f of frameL.fields) if (all[f.name]) F.put(f.name, all[f.name]!); d.queue.writeBuffer(frameB, 0, F.bytes);
    const L = new StructData(lookL); L.put('right', [...right, 0]); L.put('up', [...up, 0]); L.put('way', [filter, WIDE, slope, wind]); d.queue.writeBuffer(lookB, 0, L.bytes);
    const R = new StructData(ruleL); R.put('way', [rule.rays, rule.steps, rule.turn, rule.solid]); R.put('from', [rule.x, rule.z, rule.top, rule.blur]); d.queue.writeBuffer(ruleB, 0, R.bytes);
    const e = d.createCommandEncoder(), bind = (p: GPURenderPipeline, r: Record<string, GPUBindingResource>): GPUBindGroup => d.createBindGroup({ layout: p.getBindGroupLayout(group('frame')), entries: Object.entries(r).map(([n, resource]) => ({ binding: slot(n), resource })) });
    if (fresh) { const p = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView({ dimension: '2d', baseArrayLayer: ring.layer, arrayLayerCount: 1 }), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }); p.setPipeline(leafPipe); p.setBindGroup(group('frame'), bind(leafPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, leaves: { buffer: casters } })); p.draw(6, count); p.end(); }
    if (fresh && filter === RAYS) { setLand(slope); castersOf(e, depth); }
    if (fresh && filter > 1 && filter !== RAYS) {
      setLand(slope); const all: Record<string, GPUBindingResource> = { frame: { buffer: frameB }, part: { buffer: partB }, shadowMap: depth.createView({ dimension: '2d-array' }), depths: depth.createView({ dimension: '2d-array' }), shadowSmp: sampler, heightTex: landTex.createView(), crownW: crownTex.createView({ dimension: '2d-array' }) };
      const p = e.beginComputePass(); p.setPipeline(crownPipe); p.setBindGroup(0, d.createBindGroup({ layout: crownPipe.getBindGroupLayout(0), entries: Object.entries(all).map(([n, resource]) => ({ binding: crownSlot(n), resource })) })); p.dispatchWorkgroups(CS / 8, CS / 8); p.end();
    }
    const q = e.beginRenderPass({ colorAttachments: [{ view: light.createView(), loadOp: 'clear', storeOp: 'store' }] }); q.setPipeline(groundPipe); q.setBindGroup(group('frame'), bind(groundPipe, { frame: { buffer: frameB }, look: { buffer: lookB }, rule: { buffer: ruleB }, depths: depth.createView({ dimension: '2d-array' }), shadowMap: depth.createView({ dimension: '2d-array' }), shadowSmp: sampler, crownTex: crownTex.createView({ dimension: '2d-array' }), crownSmp: linear, casterTex: casterMap.createView({ dimension: '2d-array' }) })); q.draw(3); q.end();
    const b = d.createBuffer({ size: row * N, usage: 1 | 8 }); e.copyTextureToBuffer({ texture: light }, { buffer: b, bytesPerRow: row }, [N, N]); d.queue.submit([e.finish()]); await b.mapAsync(1);
    const got = new Float32Array(b.getMappedRange()), a = new Float32Array(N * N); for (let y = 0; y < N; y++) a.set(got.subarray(y * row / 4, y * row / 4 + N), y * N); b.destroy(); out.push(a);
  }
  return out;
}
const NAMES = ['four reads', 'spline', 'soft', 'leaf', 'soft before', 'far pixel', 'no crown map'], FILTERS = [0, 1, 2, 3, 8, 9, 10], q = new URLSearchParams(location.search), frames = Number(q.get('frames') ?? FRAMES);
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
const TURN = 1.2247, SUN_HALF = 0.265 * Math.PI / 180;
/** how a place of the picture lies along the map's axes: [right, up] of its x and z (m), and their inverse */
const LIE = [right[0]!, right[2]!, up[0]!, up[2]!], DET = LIE[0]! * LIE[3]! - LIE[1]! * LIE[2]!;
/** the shaders ask for the shadow so far above the ground (m), against acne: SunSpot.at. So the exact one is that of a ground which lies there */
const LIFT = 1.8 * 2 * 1.06 * FRAME_DEFAULTS.split / S;
/** The shadow with no map: the share of the sun's disc that each place sees past the casters, by `rays` rays. round: each square as a round leaf of its area */
function exact(a: Float32Array, round: boolean, rays = 256, slope = 0): Float32Array {
  const LIE = [right[0]!, right[2]!, up[0]! + slope * up[1]!, up[2]!], DET = LIE[0]! * LIE[3]! - LIE[1]! * LIE[2]!, off = [-slope, 1, 0].map((v) => v * LIFT / Math.hypot(1, slope));
  const seen = new Float32Array(N * N).fill(1), shut = new Int32Array(N * N).fill(-1), cell = WIDE / N, px = (i: number): number => (i + 0.5) * cell - WIDE / 2;
  for (let j = 0; j < rays; j++) {
    const far = Math.sqrt((j + 0.5) / rays) * Math.tan(SUN_HALF), way = j * 2.399963, wr = far * Math.cos(way), wu = far * Math.sin(way);
    for (let i = 0; i < a.length; i += 8) {
      const half = a[i + 3]!, m = [0, 1, 2].map((k) => a[i + k]! + sun[k]! * half - off[k]!), side = half * TURN, reach = round ? side * 2 / Math.sqrt(Math.PI) : side, dot3 = (b: ArrayLike<number>): number => m[0]! * b[0]! + m[1]! * b[1]! + m[2]! * b[2]!, t = dot3(sun); if (t < 0) continue;
      const cr = dot3(right) - wr * t, cu = dot3(up) - wu * t, x = (cr * LIE[3]! - cu * LIE[1]!) / DET, z = (cu * LIE[0]! - cr * LIE[2]!) / DET, ex = reach * (Math.abs(LIE[3]!) + Math.abs(LIE[1]!)) / Math.abs(DET), ez = reach * (Math.abs(LIE[0]!) + Math.abs(LIE[2]!)) / Math.abs(DET);
      for (let u = Math.max(0, Math.ceil((x - ex + WIDE / 2) / cell - 0.5)); u < N && px(u) <= x + ex; u++) for (let v = Math.max(0, Math.ceil((z - ez + WIDE / 2) / cell - 0.5)); v < N && px(v) <= z + ez; v++) {
        const at = (N - 1 - v) * N + u; if (shut[at] === j) continue; const p = px(u) * LIE[0]! + px(v) * LIE[1]! - cr, q = px(u) * LIE[2]! + px(v) * LIE[3]! - cu;
        if (round ? p * p + q * q < reach * reach : Math.max(Math.abs(p), Math.abs(q)) < reach) { shut[at] = j; seen[at]! -= 1 / rays; }
      }
    }
  }
  return seen;
}
/** What the eye takes for squares: the share of the outline that lies along the axes of the map (1: all of it, as of squares, 0: no way more than another, as of round
 *  spots), and the steepest hundredth of the light's changes, in levels a centimetre */
function outline(a: Float32Array): readonly [number, number] {
  let sum = 0, along = 0; const steep: number[] = [], cell = WIDE / N;
  for (let y = 1; y < N - 1; y++) for (let x = 1; x < N - 1; x++) {
    const gx = (a[y * N + x + 1]! - a[y * N + x - 1]!) / (2 * cell), gz = (a[(y - 1) * N + x]! - a[(y + 1) * N + x]!) / (2 * cell), r = (gx * LIE[3]! - gz * LIE[2]!) / DET, u = (gz * LIE[0]! - gx * LIE[1]!) / DET, g = r * r + u * u;
    if (g > 0) { sum += g; along += g * Math.cos(4 * Math.atan2(u, r)); } steep.push(Math.sqrt(g));
  }
  steep.sort((p, q) => q - p); return [along / Math.max(sum, 1e-9), steep.slice(0, steep.length / 100).reduce((p, v) => p + v, 0) / (steep.length / 100) * LEVELS / 100];
}
/** the rims the eye finds: the steepest hundredth of the changes of the light, each as a share of the light there with the light from around (a hundredth of the sun), in % a centimetre */
function rim(a: Float32Array): number {
  const all: number[] = [], cell = 100 * WIDE / N; for (let y = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) { const v = a[y * N + x]!; all.push(Math.hypot(a[y * N + x + 1]! - v, a[(y + 1) * N + x]! - v) / (v + 0.01) / cell * 100); }
  all.sort((p, q) => q - p); return all.slice(0, all.length / 100).reduce((p, v) => p + v, 0) / Math.floor(all.length / 100);
}
/** the borders of squares: the share (%) of the places where the light goes by 6 levels of 255 or more from one place to the next, and the exact one by less than 3 */
function borders(a: Float32Array, truth: Float32Array): number {
  let n = 0; const step = (p: Float32Array, i: number): number => 255 * Math.max(Math.abs(p[i + 1]! - p[i]!), Math.abs(p[i + N]! - p[i]!));
  for (let y = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) if (step(a, y * N + x) >= 6 && step(truth, y * N + x) < 3) n++; return 100 * n / (N - 1) ** 2;
}
/** The most borders (%) in the light of a dim crown: the version da74b41 had 2.1 and 2.9 % in the scenes `ground plants` and `5 to 25 m`, and the eye found the squares */
const BORDERS = 1.5;
const mean = (a: Float32Array): number => a.reduce((s, v) => s + v, 0) / a.length;
const off = (a: Float32Array, b: Float32Array): number => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]!) ** 2, 0) / a.length) * LEVELS;
const readsOf = (soft: Float32Array, leaf: Float32Array): string => `reads a place: soft ${(16 * soft.reduce((s, v) => s + v, 0) / soft.length).toFixed(1)}, a leaf ${(16 * leaf.reduce((s, v) => s + v, 0) / leaf.length).toFixed(1)}`;
/** the scenes of the crowns' squares: their casters, and how far (m) the ground lies below the picture */
const SETS = (): [string, Float32Array<ArrayBuffer>, number?][] => {
  const up = 1 / sun[1]!, high = leaves(130, 15, 33, 0.45, 0.0735), both = (a: Float32Array): Float32Array<ArrayBuffer> => new Float32Array([...high, ...a]);
  return [['branches 1 to 5 m below a dense crown', both(leaves(40, 1, 5, 0.45, 0.0735, 11))], ['the same on a trunk 2 m up', both(leaves(40, 1, 5, 0.45, 0.0735, 11)), 2], ['branches 1 to 5 m on a trunk 2 m up', leaves(40, 1, 5, 0.45, 0.0735, 11), 2], ['ground plants below a dense crown', both(leaves(60, 0.2, 1, 0.45, 0, 11))], ['crown squares, 8 to 20 m', leaves(26, 8 * up, 20 * up, 0.45, 0.0735)], ['crown squares, 8 to 12 m', leaves(20, 8 * up, 12 * up, 0.45, 0.0735)], ['crown squares, 18 to 22 m', leaves(20, 18 * up, 22 * up, 0.45, 0.0735)], ['a dense crown of squares', leaves(130, 8 * up, 20 * up, 0.45, 0.0735)], ['crown 20 m up the light', leaves(20, 19, 21, 0.45, 0.0735)], ['crown 26 m up the light', leaves(20, 25, 27, 0.45, 0.0735)], ['crown 33 m up the light', leaves(20, 32, 34, 0.45, 0.0735)], ['a dense crown, 15 to 33 m up the light', leaves(130, 15, 33, 0.45, 0.0735)], ['a closed crown, 15 to 33 m up the light', leaves(420, 15, 33, 0.45, 0.0735)], ['a dim crown, 3 to 20 m', leaves(300, 3 * up, 20 * up, 0.45, 0.0735)], ['branches 3 to 7 m below a dim crown', new Float32Array([...leaves(200, 9 * up, 20 * up, 0.45, 0.0735), ...leaves(60, 3 * up, 7 * up, 0.45, 0.0735, 11)])], ['ground plants below a dim crown', new Float32Array([...leaves(200, 9 * up, 20 * up, 0.45, 0.0735), ...leaves(60, 0.2, 1, 0.45, 0, 11)])], ['a dim crown, 5 to 25 m', leaves(190, 5, 25, 0.45, 0.0735)], ['a dim crown from below 8 m to above, 5 to 10 m', leaves(260, 5, 10, 0.45, 0.0735)], ['squares 4 to 6 m', leaves(20, 4 * up, 6 * up, 0.45, 0.0735)],
    ['a crown over low grass', new Float32Array([...leaves(20, 8 * up, 20 * up, 0.45, 0.0735), ...leaves(40, 0.05, 0.3, 0.45, 0, 11)])], ['a high crown over low grass', new Float32Array([...leaves(60, 15, 33, 0.45, 0.0735), ...leaves(40, 0.05, 0.3, 0.45, 0, 11)])], ['low grass', leaves(60, 0.05, 0.3)], ['ground plants, 0.2 to 1 m', leaves(60, 0.2, 1)]];
};
/** more scenes for the rays: places far up from the ground, with casters over them and under them */
const UP = (): [string, Float32Array<ArrayBuffer>, number?, number?][] => [...SETS(), ...[1, 0.5, -1, -3].flatMap((s): [string, Float32Array<ArrayBuffer>, number, number][] => [[`trunk ${s}, a crown 15 to 33 m`, leaves(130, 15, 33, 0.45, 0.0735), 4, s], [`trunk ${s}, a crown 5 to 25 m`, leaves(190, 5, 25, 0.45, 0.0735), 4, s]]), ['10 m up: a crown 15 to 33 m over it', leaves(130, 15, 33, 0.45, 0.0735), 10], ['10 m up: casters from 8 m under it to 20 m over it', leaves(130, -8, 20, 0.45, 0.0735), 10], ['30 m up: casters from 8 m under it to 6 m over it', leaves(80, -8, 6, 0.45, 0.0735), 30]];
async function squares(pics: Record<string, number[]>): Promise<string[]> {
  const lines = ['squares: how far the light is off the exact shadow of round leaves, and of the squares themselves (rms, levels); the share of the outline along the map\'s axes; the steepest hundredth (levels a cm); mean light'];
  const sets = SETS();
  for (const [name, a, below = 0] of sets) {
    if (!name.includes(q.get('only') ?? '')) continue;
    setCasters(a); drop = below; const ask = [1, 8, 2, 3, 10, 9, 11, 12]; for (let k = 0; k < 3; k++) await draw(k / 60, [8], 0, 0); const got = await draw(3 / 60, ask, 0, 0), truth = exact(a, true), own = exact(a, false);
    if (/ dim /.test(name) && !name.includes('5 to 10 m') && borders(got[2]!, truth) > BORDERS) { fault = true; lines.push('the squares of the crowns show in a dim light:'); }
    lines.push(`${name}: ${readsOf(got[6]!, got[7]!)}`); [['exact, round', truth], ['exact, squares', own], ['spline', got[0]!], ['soft before', got[1]!], ['soft', got[2]!], ['leaf', got[3]!], ['no crown map', got[4]!], ['far pixel', got[5]!]].forEach(([n, p]) => { const l = p as Float32Array, [along, steep] = outline(l); lines.push(`  ${(n as string).padEnd(15)} off round ${off(l, truth).toFixed(1).padStart(5)}  off squares ${off(l, own).toFixed(1).padStart(5)}  along the axes ${along.toFixed(3)}  steepest ${steep.toFixed(1).padStart(5)}  mean ${(l.reduce((s, v) => s + v, 0) / l.length).toFixed(3)}  rim ${rim(l).toFixed(1).padStart(5)}  borders ${borders(l, truth).toFixed(2)}`); pics[`squares ${name.replaceAll(',', '')} ${(n as string).replace(',', '')}`] = Array.from(l, (v) => Math.round(v * 255)); });
  }
  drop = 0; return lines;
}
/** The next picture of the temporal filter, as post.shade.ts blend: the light of now counts `weight`, and the history is held to the light of the nine pixels round it. Without that hold reads
 *  that are the same in all pixels of a frame look even, and flicker on the page. from: the pixels that the ground went to the left. free: what the history may lie off at least (calm of
 *  blend: 0.25 before a still camera, 0 in a walk). The colours are kept as roots of the light, and the shade has SHADE of the sun's */
const SHADE = 0.03, coded = (v: number): number => Math.sqrt(SHADE + (1 - SHADE) * v);
function blended(slow: Float32Array, one: Float32Array, weight: number, from: number, free: number): Float32Array<ArrayBuffer> {
  const next = new Float32Array(N * N), c = Float32Array.from(one, coded);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = y * N + x; if (x + from >= N) { next[i] = one[i]!; continue; }
    let sum = 0, square = 0, light = 0; for (let k = -1; k < 2; k++) for (let j = -1; j < 2; j++) { const q = Math.min(Math.max(y + k, 0), N - 1) * N + Math.min(Math.max(x + j, 0), N - 1); sum += c[q]!; square += c[q]! ** 2; light += one[q]!; }
    const box = 3 * Math.sqrt(Math.max(square / 9 - (sum / 9) ** 2, 0)) + 0.002 + free, middle = coded(light / 9), was = middle + Math.min(Math.max(coded(slow[i + from]!) - middle, -box), box);
    const v = (was * was - SHADE) / (1 - SHADE); next[i] = v + (one[i]! - v) * weight;
  }
  return next;
}
/** The rays, with a temporal filter (blended) before a still camera. For each scene and each rule: how far the mean over the frames is off the
 *  exact shadow, how far a filtered picture is, the changes from picture to picture, and the reads */
const WEIGHT = 0.07, WARM = 48, KEPT = 8, highest = (a: Float32Array): number => { let h = 0; for (let i = 0; i < a.length; i += 8) h = Math.max(h, a[i]! * sun[0]! + a[i + 1]! * sun[1]! + a[i + 2]! * sun[2]!); return h; };
type Way = { readonly name: string; readonly filter: number; readonly rays?: number; readonly steps?: number; readonly solid?: number; readonly blur?: number };
async function rays(ways: readonly Way[], pics: Record<string, number[]>, pick: string): Promise<string[]> {
  const lines = ['rays: rms off the exact shadow of round leaves of the mean of all frames, of one filtered picture, of one picture alone (levels); mean light less the exact one; steepest; changes of 8 and 16 levels or more (%) of the filtered pictures; reads: mean and most'], sum = new Map<string, number[]>();
  for (const [name, a, below = 0, slope = 0] of UP().filter(([n]) => new RegExp(pick).test(n))) {
    wall = slope !== 0; setCasters(wall ? new Float32Array([...a, ...plane(slope)]) : a); drop = below; const truth = exact(a, true, 128, slope); for (let k = -1; k < 3; k++) await draw(k / 60, [8], slope, 0);
    lines.push(`${name}: exact mean ${mean(truth).toFixed(3)} steepest ${outline(truth)[1].toFixed(1)}`); pics[`rays ${name.replaceAll(',', '')} exact`] = Array.from(truth, (v) => Math.round(v * 255));
    for (const w of ways) {
      Object.assign(rule, { rays: w.rays ?? 1, steps: w.steps ?? 1, solid: w.solid ?? 0, blur: w.blur ?? 0, top: highest(a) });
      const all = new Float32Array(N * N); let slow = new Float32Array(N * N), one: Float32Array = all, reads = 0, most = 0, steps = new Steps(LEVELS); const n = w.filter > 12 ? WARM + KEPT : 1;
      for (let f = 0; f < n; f++) {
        rule.turn = f * 0.61803398875 % 1; one = (await draw(2 / 60, [w.filter], slope, 0, w.filter > 1 && w.filter !== RAYS))[0]!;
        if (w.filter > 12) one.forEach((v, i) => { const r = Math.floor(v / 2 + 1e-6); reads += r; most = Math.max(most, r); one[i] = v - 2 * r; });
        one.forEach((v, i) => { all[i]! += v / n; }); slow = f ? blended(slow, one, Math.max(WEIGHT, 1 / (f + 1)), 0, 0.25) : one.slice(); if (f >= WARM) steps.add(slow.slice());
      }
      const share = (k: number): string => (100 * steps.over[k]! / Math.max(steps.n, 1)).toFixed(2), [, steep] = outline(all), said = [off(all, truth), off(slow, truth), off(one, truth), 100 * (mean(all) / mean(truth) - 1), steep, reads / (n * N * N), most, 100 * steps.over[0]! / Math.max(steps.n, 1), 100 * steps.over[1]! / Math.max(steps.n, 1)]; (sum.get(w.name) ?? sum.set(w.name, said.map(() => 0)).get(w.name)!).forEach((v, k, s) => { s[k] = v + Math.abs(said[k]!); });
      lines.push(`  ${w.name.padEnd(22)} off ${said.slice(0, 3).map((v) => v!.toFixed(1).padStart(5)).join(' ')}  light ${said[3]!.toFixed(1).padStart(5)} %  steepest ${steep.toFixed(1).padStart(5)}  8 ${share(0)}  16 ${share(1)}  reads ${said[5]!.toFixed(1)} ${most}`);
      pics[`rays ${name.replaceAll(',', '')} ${w.name}`] = Array.from(slow, (v) => Math.round(v * 255)); pics[`rays ${name.replaceAll(',', '')} ${w.name} one`] = Array.from(one, (v) => Math.round(v * 255));
    }
  }
  const n = [...sum.values()][0] ? UP().filter(([k]) => new RegExp(pick).test(k)).length : 1; lines.push('the mean of the scenes: off (all, filtered, one), light, steepest, reads, most, 8 or more, 16 or more'); for (const [k, v] of sum) lines.push(`  ${k.padEnd(22)} ${v.map((x) => (x / n).toFixed(2).padStart(6)).join(' ')}`);
  wall = false; drop = 0; lines.push('a plane of voxels that nothing else shades: the least light on it in 8 frames (1: no acne)');
  for (const slope of [0, 0.5, 1, -0.5, -1, -2]) {
    setCasters(plane(slope)); const said = []; for (const w of [{ name: 'narrow', filter: 1 }, ...ways]) { let l = 1; for (let f = 0; f < 8; f++) { Object.assign(rule, { rays: w.rays ?? 1, turn: f * 0.61803398875 % 1 }); const v = (await draw(f / 60, [w.filter], slope, 0))[0]!; if (f > 3) for (let y = 80; y < 160; y++) for (let x = 80; x < 160; x++) { const s = v[y * N + x]!; l = Math.min(l, w.filter > 12 ? s - 2 * Math.floor(s / 2 + 1e-6) : s); } } said.push(`${w.name} ${l.toFixed(3)}`); }
    lines.push(`  slope ${slope}: ${said.join('  ')}`);
  }
  return lines;
}
const cone = (n: number): Way => ({ name: `cone ${n}`, filter: RAYS, rays: n }), PLAIN: Way[] = [{ name: 'crown map', filter: 2 }, cone(16), cone(8)];
/** The changes of the filtered picture from frame to frame, in the wind or in a slow walk (WALK pixels of 7.5 mm a frame: 0.9 m/s). In the walk the history follows the ground */
const WALK = 2;
async function moving(ways: readonly Way[], pick: string, walk: boolean): Promise<string[]> {
  const lines = [`${walk ? 'a slow walk' : 'the wind'}: changes of 8, 16 and 32 levels or more (%) of the filtered pictures, the mean change, and the mean light`], from = walk ? WALK : 0;
  for (const [name, a, below = 0] of SETS().filter(([n]) => new RegExp(pick).test(n))) {
    setCasters(a); drop = below; lines.push(name);
    for (const w of ways) {
      Object.assign(rule, { rays: w.rays ?? 1, top: highest(a) }); for (let k = -4; k < 0; k++) await draw(10 + k / 60, [w.filter], 0, 1);
      let slow = new Float32Array(N * N); const over = [0, 0, 0]; let n = 0, sum = 0, light = 0; const all = WARM + 24;
      for (let f = 0; f < all; f++) {
        rule.turn = f * 0.61803398875 % 1; rule.x = from * (f - all / 2) * WIDE / N; const got = (await draw(walk ? 10 + f % 4 / 6e6 : 10 + f / 60, [w.filter], 0, 1))[0]!, one = w.filter > 12 ? got.map((v) => v - 2 * Math.floor(v / 2 + 1e-6)) : got, next = f ? blended(slow, one, Math.max(WEIGHT, 1 / (f + 1)), from, walk ? 0 : 0.25) : one.slice();
        for (let i = 0; i < one.length; i++) {
          const x = i % N + from, v = one[i]!; if (f < WARM || x >= N - from * 28) continue;
          const was = slow[i + from]!, m = Math.abs(Math.round(next[i]! * LEVELS) - Math.round(was * LEVELS)); n++; sum += m; light += v; [8, 16, 32].forEach((l, k) => { if (m >= l) over[k]!++; });
        }
        slow = next;
      }
      lines.push(`  ${w.name.padEnd(12)} ${over.map((o) => (100 * o / n).toFixed(2).padStart(6)).join(' ')}  mean ${(sum / n).toFixed(3)}  light ${(light / n).toFixed(3)}`);
    }
  }
  Object.assign(rule, { x: 0 }); drop = 0; return lines;
}
async function run() {
  const lines: string[] = ['changes from frame to frame, in levels of 255 (sun and shade are ' + LEVELS + ' apart). back: two changes of 8 or more in a row, one up and one down', '"over time": the spline, a tenth of each new picture, as a temporal filter without its clamp does'], pics: Record<string, number[]> = {}, line: Record<string, number[][]> = {}, at = 100 * N + 120;
  if (q.has('moving')) { const l = await moving([{ name: 'narrow', filter: 1 }, { name: 'crown map', filter: 2 }, cone(16), cone(8)], q.get('moving')!, q.has('walk')); return { text: ['', '', ...l, ...errors].join('\n'), errors, fault, pics, line, n: N }; }
  if (q.has('rays')) { const l = await rays(PLAIN, pics, q.get('rays')!); return { text: l.concat(errors).join('\n'), errors, fault, pics, line, n: N }; }
  lines.push(...await squares(pics)); if (q.has('squares')) return { text: lines.join('\n') + errors.join('\n'), errors, fault, pics, line, n: N };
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
    const [first, soft, softReads, leafReads] = await draw(10 + (frames - 1) / 60, [4, 10, 11, 12], 0, wind) as [Float32Array, Float32Array, Float32Array, Float32Array]; let edge = 0; const rim: number[] = [];
    first.forEach((v, i) => { if (v < 0.0005 || v > 0.9995) return; edge++; if (Math.min(v, 1 - v) < 0.02) rim.push(Math.abs(soft[i]! - v) * LEVELS); });
    // where the first reads are all but done the filter gives what they do: no hard line
    rim.sort((a, b) => a - b); const jump = rim[Math.floor(rim.length * 0.95)] ?? 0; if (jump > 4) { fault = true; lines.push('a hard line where the first reads agree:'); }
    lines.push(`${name}: ${(100 * edge / first.length).toFixed(1)} % of the places are an edge, ${readsOf(softReads, leafReads)}, the line where the first reads agree ${jump.toFixed(1)} levels, mean light ${(light / (N * N * frames)).toFixed(3)}`); ALL.forEach((x, k) => { const s = K[k]!, share = (v: number): string => (100 * v / s.n).toFixed(3).padStart(6); lines.push(`  ${x.padEnd(11)} 8 or more ${share(s.over[0]!)} %  16 ${share(s.over[1]!)} %  32 ${share(s.over[2]!)} %  mean ${(s.sum / s.n).toFixed(3)}  back ${share(s.back)} %  mean light ${(s.light / (N * N * frames)).toFixed(3)}`); pics[`${name.split(',')[0]} ${x}`] = Array.from(s.last!, (v) => Math.round(v * 255)); });
  }
  if (q.has('like')) lines.push(...await like(frames));
  lines.push('a plane of voxels that nothing else shades: the least light on it (1: no acne)');
  for (const slope of [0, 0.5, 1, -0.5, -1, -2]) { setCasters(plane(slope)); for (let k = 0; k < 3; k++) await draw(0, [2], slope, 0); const a = await draw(0, FILTERS, slope, 0), m = a.map((v) => { let l = 1; for (let y = 80; y < 160; y++) for (let x = 80; x < 160; x++) l = Math.min(l, v[y * N + x]!); return l; }); if (Math.min(...m.slice(2)) < Math.min(m[0]!, m[1]!) - 0.01) fault = true; lines.push(`  slope ${slope}: ${m.map((v, k) => `${NAMES[k]} ${v.toFixed(3)}`).join('  ')}`); }
  return { text: lines.join('\n') + (errors.length ? '\n' + errors.join('\n') : ''), errors, fault, pics, line, n: N };
}
(window as unknown as { result: unknown }).result = run();
