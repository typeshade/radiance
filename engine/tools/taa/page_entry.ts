// The temporal filter (src/units/post.ts, shaders/post.shade.ts) on a small synthetic wood, measured. The page of tools/taa/build.ts.
// Each variant gets the same frames. The reference of a frame is the same pose, time and wind with many samples a pixel.
// The query:
// - move: rest, slow (0.2 rad/s), pan (0.5), turn (3), fast (6), orbit (map mode: the eye goes round a place in front of it), walk (5 m/s) or stroll (1.4 m/s).
// - v: the variants, split by `;`. One is `name:key=number,...`, numbers of PostChain.tune. A name that begins with `base` runs the filter of the other commit
//   (build.ts). `msaa` is the mean of four samples.
// - w, h: the picture (its pixels are those of a picture of 1080 lines at 60 degrees, so it is a part of that one), fps, scale: the side of the drawn picture over the side of the shown one, s: the samples a pixel of the reference.
// - warm, go, after: the frames at rest, on the move and after the stop. every: the last so many frames on the move are measured.
// - motes, shadow, wind, crowns (0 or 1), only: `floor`, `floor,stems` or all. shots=1: the pictures too.
// window.result.rows: by variant and moment, of 255 in the coded picture (what the screen gets before the tone curve):
// - error: rms from the reference. off: the pixels that are off by more than 16, of 100. trail: the same after a mean of 5 x 5 pixels, which leaves out the noise and the edges.
// - stale: the share of a history that nothing holds back that is still there, where that history is wrong by 8 or more. 1: all of it.
// - sharp: how much of the fine detail of the reference is there. halo: rms of what lies outside the colours of the 5 x 5 pixels round it in the reference.
// - flicker: rms of the change of the error from the frame before.
import { openEngineGpu } from '../../src/gpu/device.ts';
import { openGpu } from '../../src/gpu/ext.ts';
import { BUF, TEX, type Binding, type Tex } from '../../src/gpu/handles.ts';
import type { RasterPack } from '../../src/gpu/raster.ts';
import { Shader, viewOf, type Draw } from '../../src/gpu/work.ts';
import { basis, cross } from '../../src/scene/math.ts';
import { clipOf, PostChain, type Shot } from '../../src/units/post.ts';

const { PostChain: BaseChain } = await import('base-post' as string) as { PostChain: typeof PostChain };
const q = new URLSearchParams(location.search), num = (k: string, d: number): number => Number(q.get(k) ?? d), str = (k: string, d: string): string => q.get(k) ?? d;
const W = num('w', 640), H = num('h', 224), FPS = num('fps', 60), S = num('s', 25), move = str('move', 'turn'), warm = num('warm', 14), go = num('go', 10), after = num('after', 0), every = num('every', 3);
const SW = Math.round(W * num('scale', 1)), SH = Math.round(H * num('scale', 1)); const PER = 1080 / (2 * Math.tan(Math.PI / 6)), fov = 2 * Math.atan(H / 2 / PER);
const errors: string[] = [];

/** the pose of frame n: at rest, on the move for `go` frames, at rest again */
function pose(n: number): { eye: number[]; yaw: number; pitch: number } {
  const t = Math.min(Math.max(n - warm + 1, 0), go) / FPS, rate = ({ slow: 0.2, pan: 0.5, turn: 3, fast: 6 } as Record<string, number>)[move];
  if (rate) return { eye: [0, 1.7, 0], yaw: 0.3 + rate * t, pitch: -0.09 };
  if (move === 'orbit') { const a = 0.4 + 1.5 * t, R = 26; return { eye: [R * Math.sin(a), 13, R * Math.cos(a)], yaw: -a, pitch: -0.42 }; }
  const v = move === 'walk' ? 5 : move === 'stroll' ? 1.4 : 0; return { eye: [0.75 * v * t, 1.7, -0.66 * v * t], yaw: 0.3, pitch: -0.09 };
}
const shotOf = (n: number): Shot => { const p = pose(n), b = basis(p.yaw, p.pitch); return { clip: clipOf(b.r, b.u, b.f, p.eye, fov, W / H), eye: p.eye, dir: b.f, fov, time: 2 + n / FPS, sun: [0, 1, 0], still: false }; };

type Three = [number, number, number];
/** the stems and the leaves: 16 numbers each (world.shade.ts Thing). Sixty leaves are a plant */
function things(): { stems: Float32Array; leaves: Float32Array } {
  let seed = 7; const R = (): number => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const unit = (v: Three): Three => { const l = Math.hypot(...v); return [v[0] / l, v[1] / l, v[2] / l]; }, stems: number[] = [], leaves: number[] = [];
  for (let i = 0; i < 260; i++) { const a = 2 * Math.PI * R(), d = 3 + 60 * R(); stems.push(Math.cos(a) * d, 0, Math.sin(a) * d, 0.6 + 0.8 * R(), 0, 0, 0, 0.05 + 0.2 * R() ** 2, 0, 0, 0, 0, 0, 0, 0, 0); }
  for (let p = 0; p < 700; p++) {
    const a = 2 * Math.PI * R(), d = 3.5 + 80 * R() ** 1.5, tall = 0.4 + 1.8 * R();
    for (let i = 0; i < 60; i++) {
      const l = unit([R() - 0.5, 0.9 * R(), R() - 0.5]), o: Three = [R() - 0.5, 0.4, R() - 0.5], s = unit(cross(l, o)), long = 0.06 + 0.07 * R(), wide = 0.004 + 0.009 * R();
      leaves.push(Math.cos(a) * d + (R() - 0.5) * 1.1, R() * tall + 0.03, Math.sin(a) * d + (R() - 0.5) * 1.1, 0.5 + 1.2 * R(), l[0] * long, l[1] * long, l[2] * long, 0, s[0] * wide, s[1] * wide, s[2] * wide, 0, R(), R(), R(), R());
    }
  }
  // crowns=1: forty trees with crowns of leaves in place of two thirds of the plants
  if (num('crowns', 0)) for (let c = 0; c < 40; c++) {
    const x = stems[c * 16]!, z = stems[c * 16 + 2]!;
    for (let i = 0; i < 700; i++) {
      const l = unit([R() - 0.5, R() - 0.5, R() - 0.5]), s = unit(cross(l, [R() - 0.5, 0.4, R() - 0.5])), long = 0.05 + 0.05 * R(), wide = 0.015 + 0.025 * R(), at = unit([R() - 0.5, R() - 0.5, R() - 0.5]).map((v) => v * 2.2 * R() ** 0.4);
      leaves.splice((c * 700 + i) * 16, 16, x + at[0]!, 6 + at[1]!, z + at[2]!, 0.5 + 1.2 * R(), l[0] * long, l[1] * long, l[2] * long, 0, s[0] * wide, s[1] * wide, s[2] * wide, 0, R(), R(), R(), R());
    }
  }
  return { stems: Float32Array.from(stems), leaves: Float32Array.from(leaves) };
}
/** those of a list that may be in the picture of this clip space, high: how far up they reach (m) */
function inView(list: Float32Array, m: readonly number[], high: number): Float32Array {
  const out = new Float32Array(list.length); let n = 0;
  for (let i = 0; i < list.length; i += 16) {
    const [x, y, z] = [list[i]!, list[i + 1]!, list[i + 2]!], w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!; if (w < 0.1) continue; const e = 0.4 * PER / H * 2;
    const X = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, Y = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!; if (Math.abs(X) > w + e || Y > w + e || Y + m[5]! * high < -w - e) continue; out.set(list.subarray(i, i + 16), n); n += 16;
  }
  return out.subarray(0, n);
}

const HALF = new Float32Array(65536).map((_, i) => { const e = i >> 10 & 31, m = i & 1023; return (i >> 15 ? -1 : 1) * (e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24); });
const N = W * H, coded = (x: number): number => Math.asin(Math.sqrt(Math.min(Math.max(x, 0), 1))) * 0.63661977 * 255;
const luma = (a: Float32Array, i: number): number => 0.25 * a[i]! + 0.5 * a[i + 1]! + 0.25 * a[i + 2]!;
/** the mean of (2 r + 1) x (2 r + 1) pixels */
function mean(a: Float32Array, r: number): Float32Array {
  const pass = (from: Float32Array, n: number, step: number, m: number, next: number): Float32Array => { const o = new Float32Array(N); for (let l = 0; l < m; l++) for (let i = 0; i < n; i++) { let s = 0; for (let k = -r; k <= r; k++) s += from[l * next + Math.min(Math.max(i + k, 0), n - 1) * step]!; o[l * next + i * step] = s / (2 * r + 1); } return o; };
  return pass(pass(a, W, 1, H, W), H, W, W, 1);
}

async function run(): Promise<unknown> {
  const packs = await (await fetch('programs.json')).json() as Record<'world' | 'post' | 'base', RasterPack>;
  const gpu = await openGpu(document.createElement('canvas')), eg = await openEngineGpu(gpu, {}), device = eg.raster;
  const tex = (format: GPUTextureFormat, usage: number, size: readonly [number, number] = [W, H]): Tex => eg.rawTexture({ size: [...size], format, usage }, 0, 'targets', 'taa');
  const shader = new Shader(device, packs.world, 'world'), set = shader.values('world'), buf = eg.buffer(set.layout.size, BUF.UNIFORM | BUF.COPY_DST, 'targets', 'taa');
  const LIGHT = 'rgba16float', both = [{ format: LIGHT }, { format: 'rg16float' }] as const, add = { srcFactor: 'one', dstFactor: 'one' } as const;
  const solid = (vertex: string): Draw => shader.draw({ vertex, fragment: 'fsWorld', targets: [...both], depth: 'less' });
  const D = { floor: solid('vsFloor'), stem: solid('vsStem'), leaf: solid('vsLeaf'), mote: shader.draw({ vertex: 'vsMote', fragment: 'fsMote', targets: [{ format: LIGHT, blend: { color: add, alpha: add } }] }), pressed: shader.draw({ vertex: 'vsAll', fragment: 'fsPressed', targets: [{ format: LIGHT, blend: { color: { srcFactor: 'constant', dstFactor: 'one' }, alpha: add } }] }) };
  await Promise.all(Object.values(D).map((d) => d.ready));
  const only = str('only', 'all'), part = (k: number): readonly [number, number] => (k === 2 ? [W, H] : [SW, SH]), lights = [0, 2].map((k) => tex(LIGHT, TEX.TARGET | TEX.READ, part(k))), light = [lights[0]!, lights[0]!, lights[1]!], depth = [0, 1, 2].map((k) => tex('depth32float', TEX.TARGET | TEX.READ, part(k))), motions = [0, 2].map((k) => tex('rg16float', TEX.TARGET | TEX.READ, part(k))), moved = [motions[0]!, motions[0]!, motions[1]!], sum = tex(LIGHT, TEX.TARGET | TEX.COPY_SRC), shown = tex(LIGHT, TEX.TARGET | TEX.COPY_SRC);
  const all = things(), lists = { stem: eg.buffer(all.stems.byteLength, BUF.STORAGE | BUF.COPY_DST, 'targets', 'taa'), leaf: eg.buffer(all.leaves.byteLength, BUF.STORAGE | BUF.COPY_DST, 'targets', 'taa') };
  const res = { world: { buffer: buf } }, binds = new Map<Draw, Binding>([D.floor, D.stem, D.leaf].map((d) => [d, d.bind({ ...res, things: { buffer: d === D.stem ? lists.stem : lists.leaf } })])), moteBind = depth.map((d) => D.mote.bind({ ...res, depths: viewOf(d) })), pressedBind = D.pressed.bind({ seen: viewOf(light[2]!) });
  let at = -1, stems: Float32Array<ArrayBufferLike> = new Float32Array(0), leaves = stems;
  /** the scene of frame n with this shift, into the depth k and the light and the motion beside it. 2: those of the reference */
  const draw = (n: number, k: number, ndc: readonly number[], texture: number, more?: (e: GPUCommandEncoder) => void): void => {
    const p = pose(n), b = basis(p.yaw, p.pitch), clip = shotOf(n).clip, was = shotOf(n - 1), vp = clip.map((x, i) => (i % 4 === 0 ? x + ndc[0]! * clip[i + 3]! : i % 4 === 1 ? x + ndc[1]! * clip[i + 2]! : x));
    for (const [name, v] of Object.entries({ viewProj: vp, prevProj: was.clip, eye: [...p.eye, 2 + n / FPS], right: [...b.r, 1 / PER], up: [...b.u, 2 + (n - 1) / FPS], fwd: [...b.f, texture], kind: [num('shadow', 1), 3 * num('motes', 0), num('wind', 1), 60] })) set.put(name, v);
    eg.work.write(buf, 0, set.bytes); if (n !== at) { at = n; stems = inView(all.stems, clip, 8); leaves = inView(all.leaves, clip, 0); if (stems.length) eg.work.write(lists.stem, 0, stems); if (leaves.length) eg.work.write(lists.leaf, 0, leaves); }
    const e = device.encoder('world'), pass = e.beginRenderPass({ colorAttachments: [{ view: viewOf(light[k]!) as GPUTextureView, loadOp: 'clear', storeOp: 'store', clearValue: [0.75, 0.85, 1, 1] }, { view: viewOf(moved[k]!) as GPUTextureView, loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: viewOf(depth[k]!) as GPUTextureView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1 } });
    for (const [d, v, c] of [[D.stem, 60, only === 'floor' ? 0 : stems.length / 16], [D.leaf, 6, only === 'all' ? leaves.length / 16 : 0], [D.floor, 6, 1]] as const) if (c) { pass.setPipeline(d.pipe); pass.setBindGroup(0, binds.get(d)! as GPUBindGroup); pass.draw(v, c); }
    pass.end();
    if (num('motes', 0)) { const m = e.beginRenderPass({ colorAttachments: [{ view: viewOf(light[k]!) as GPUTextureView, loadOp: 'load', storeOp: 'store' }] }); m.setPipeline(D.mote.pipe); m.setBindGroup(0, moteBind[k]! as GPUBindGroup); m.draw(6, 6000); m.end(); }
    more?.(e); device.queue.submit([e.finish()]);
  };
  const row = Math.ceil(W * 8 / 256) * 256, back = eg.buffer(row * H, BUF.MAP_READ | BUF.COPY_DST, 'targets', 'taa');
  const read = async (from: Tex, press: boolean): Promise<Float32Array> => {
    const e = device.encoder('read'); e.copyTextureToBuffer({ texture: from as GPUTexture }, { buffer: back, bytesPerRow: row }, [W, H]); device.queue.submit([e.finish()]);
    const rgb = new Float32Array(N * 3); await eg.work.read(back, (x) => { const u = new Uint16Array(x); for (let y = 0; y < H; y++) for (let i = 0; i < W; i++) for (let c = 0; c < 3; c++) { const v = HALF[u[y * row / 2 + i * 4 + c]!]!; rgb[(y * W + i) * 3 + c] = press ? coded(v) : v * 255; } }); return rgb;
  };
  /** the mean of so many shifted pictures of frame n */
  const samples = async (n: number, at: readonly (readonly [number, number])[]): Promise<Float32Array> => {
    at.forEach(([x, y], i) => { draw(n, 2, [2 * x / W, -2 * y / H], 1, (e) => {
      const p = e.beginRenderPass({ colorAttachments: [{ view: viewOf(sum) as GPUTextureView, loadOp: i ? 'load' : 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }), k = 1 / at.length; p.setPipeline(D.pressed.pipe); p.setBindGroup(0, pressedBind as GPUBindGroup); p.setBlendConstant([k, k, k, k]); p.draw(3); p.end(); }); });
    return read(sum, true);
  };
  // (no two samples share a row or a column: on a grid of 4 x 4 a flat edge has five values, and the picture of four samples has the same faults)
  const MANY = Array.from({ length: S }, (_, i): [number, number] => [(i + 0.5) / S - 0.5, (i * 0.6180339887 + 0.25) % 1 - 0.5]), FOUR: [number, number][] = [[-0.125, -0.375], [0.375, -0.125], [-0.375, 0.125], [0.125, 0.375]];

  // `loose` is a history that nothing holds back: what `stale` is a share of
  const loose = 'base loose:box=1000,calm=1000,beside=1000,hide=1e9', asked = str('v', 'msaa;base;new').split(';').filter(Boolean);
  const variants = [loose, ...asked].map((s) => { const [name = '', t = ''] = s.split(':'), tune = Object.fromEntries(t.split(',').filter(Boolean).map((x) => { const [k = '', v] = x.split('='); return [k, Number(v)]; }));
    const chain = name === 'msaa' ? null : new (name.startsWith('base') ? BaseChain : PostChain)(eg as never, name.startsWith('base') ? packs.base : packs.post, { smooth: 'taa', canvas: LIGHT, exposure: { fixed: 1 }, bloom: 0 });
    if (chain) Object.assign(chain.tune, { coded: 1, local: 0 }, tune); if (chain && name.includes('still')) chain.test = 'still'; return { name, chain, before: null as Float32Array | null }; });
  await Promise.all(variants.map((v) => v.chain?.ready));
  const rows: Record<string, unknown>[] = [], shots: Record<string, string> = {}, total = warm + go + after, settle = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32];
  for (let n = 0; n < total; n++) {
    const s = shotOf(n), k = n & 1, stop = n - warm - go + 1, still = n < warm || stop > 0;
    const measured = go === 0 ? n >= warm - every - 1 : !still ? stop > -every : settle.includes(stop), when = go === 0 || n < warm ? 'rest' : stop > 0 ? `stop +${stop}` : 'move';
    const ref = measured ? await samples(n, MANY) : null, rough = measured && variants.some((v) => !v.chain) ? await samples(n, FOUR) : null; let ghost: Float32Array | null = null, shift: ReturnType<PostChain['begin']> | null = null;
    const px = (a: Float32Array): Float32Array => Float32Array.from({ length: N }, (_, i) => luma(a, i * 3)), R = ref && px(ref), fine = R && R.slice(); if (fine && R) { const m = mean(R, 1); fine.forEach((x, i) => { fine[i] = x - m[i]!; }); }
    const order = [...new Set(variants.map((v) => v.chain?.tune.texture ?? 1))];
    for (const texture of order) {
      let drawn = false;
      for (const v of variants) {
        if ((v.chain?.tune.texture ?? 1) !== texture) continue; let out = rough;
        if (v.chain) {
          shift = v.chain.begin([SW, SH], [W, H], s); if (!drawn) draw(n, k, shift.ndc, shift.texture); drawn = true;
          const f = eg.frame(); v.chain.end(f.encoder, { light: light[0]!, depth: depth[k]!, depthWas: depth[k ^ 1]!, moved: moved[0]! }, viewOf(shown), { exposure: 1, toe: 0.03, debug: false, now: n * 1000 / FPS }); await f.submit(); if (ref) out = await read(shown, false);
        }
        if (!ref || !R || !fine || !out) continue;
        const O = px(out), E = O.map((x, i) => x - R[i]!), low = mean(E, 2), m = mean(O, 1); if (v === variants[0]) { ghost = low; continue; }
        // (the side of the picture that a turn has just brought in has no history to judge)
        const from = 4, to = W - (still ? 4 : Math.min(3 * PER * (({ turn: 3, fast: 6, orbit: 1.5 } as Record<string, number>)[move] ?? 0) / FPS + 4, W / 2)); let c = 0, e2 = 0, t2 = 0, ed = 0, dd = 0, of = 0, ff = 0, h2 = 0, f2 = 0, big = 0;
        for (let y = 4; y < H - 4; y++) for (let x = from; x < to; x++) {
          const i = y * W + x, g = ghost![i]!; c++; e2 += E[i]! ** 2; if (Math.abs(E[i]!) > 16) big++; t2 += low[i]! ** 2; if (Math.abs(g) > 8) { ed += low[i]! * g; dd += g * g; } of += (O[i]! - m[i]!) * fine[i]!; ff += fine[i]! ** 2; if (v.before) f2 += (E[i]! - v.before[i]!) ** 2;
          let lo = 255, hi = 0; for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) { const z = R[i + b * W + a]!; lo = Math.min(lo, z); hi = Math.max(hi, z); } h2 += Math.max(O[i]! - hi, lo - O[i]!, 0) ** 2;
        }
        rows.push({ v: v.name, when, n, error: Math.sqrt(e2 / c), off: 100 * big / c, trail: Math.sqrt(t2 / c), stale: ed / Math.max(dd, 1), sharp: of / ff, halo: Math.sqrt(h2 / c), flicker: v.before ? Math.sqrt(f2 / c) : NaN }); v.before = E;
        if (num('shots', 0) && (n === warm + go - 1 || n === total - 1)) for (const [name, a] of [[v.name, out], ['reference', ref]] as const) {
          const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const g = cv.getContext('2d')!, im = g.createImageData(W, H);
          for (let i = 0; i < N; i++) { for (let j = 0; j < 3; j++) { const lin = Math.sin(a[i * 3 + j]! / 255 * 1.5707963) ** 2; im.data[i * 4 + j] = 255 * lin ** (1 / 2.2); } im.data[i * 4 + 3] = 255; } g.putImageData(im, 0, 0); shots[`${move}_${n}_${name.replace(/\W+/g, '_')}`] = cv.toDataURL();
        }
      }
    }
    if (!measured) for (const v of variants) v.before = null;
  }
  errors.push(...gpu.errors.map(String));
  // the frames on the move, or at rest, together
  const table = new Map<string, Record<string, number[]>>();
  for (const r of rows) { const key = `${String(r['v'])}\t${String(r['when'])}`, a = table.get(key) ?? {}; for (const [k, x] of Object.entries(r)) if (typeof x === 'number' && k !== 'n' && !Number.isNaN(x)) (a[k] ??= []).push(x); table.set(key, a); }
  const text = [`${move} ${W} x ${H}`, ...[...table].map(([k, a]) => { const [name = '', when = ''] = k.split('\t'); return `${name.padEnd(22)} ${when.padEnd(9)} ` + Object.entries(a).map(([c, x]) => `${c} ${(x.reduce((p, y) => p + y, 0) / x.length).toFixed(c === 'stale' || c === 'sharp' ? 3 : 2)}`).join('  '); })].join('\n');
  return { text, rows, shots, errors };
}
(window as unknown as { result: Promise<unknown> }).result = run().catch((e: unknown) => ({ text: String((e as Error).stack ?? e), errors: [String(e)], rows: [], shots: {} }));
