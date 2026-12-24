// The page of tools/blocks/check.cjs: the block encoders (bcenc, etcenc) on the finest tiles of a store. For each tile: ms of each encoder
// on level 0 (timestamps), the error of its blocks against the pictures (PSNR of the colour, of the fourth channel and of the normal, the
// normal's angle: mean and 95 %), and how the adapter's own ETC2 textures differ from decode.js, where it has them.
import { openTile, readTileIndex, tilePath } from '../../src/store/tiles.ts';
const get = async (u: string) => new Uint8Array(await (await fetch(u)).arrayBuffer());
(window as any).run = async (list: [string, number, number, number][], times: number) => {
  const ad = (await navigator.gpu.requestAdapter())!, hw = ad.features.has('texture-compression-etc2' as any);
  const dev = await ad.requestDevice({ requiredFeatures: ['texture-compression-bc', 'timestamp-query', ...(hw ? ['texture-compression-etc2'] : [])] as any }), errs: string[] = [];
  dev.onuncapturederror = (e) => { if (errs.length < 9 && !errs.some((x) => x.slice(0, 40) === e.error.message.slice(0, 40))) errs.push(e.error.message.slice(0, 300)); };
  const packs = await (await fetch('/programs.json')).json(), S = 528, bw = S / 4, stride = Math.ceil(bw * 16 / 256) * 256;
  const pipes: Record<string, GPUComputePipeline> = {}, make: Record<string, number> = {};
  for (const [m, es] of [['bcenc', ['bc1', 'bc3', 'bc5']], ['etcenc', ['etc2rgb', 'etc2rgba', 'eac']]] as const) {
    const mod = dev.createShaderModule({ code: packs[m].wgsl }); const inf = await mod.getCompilationInfo(); for (const x of inf.messages) errs.push(x.message); for (const e of es) { const t = performance.now(); pipes[e] = await dev.createComputePipelineAsync({ layout: 'auto', compute: { module: mod, entryPoint: e } }); make[e] = +(performance.now() - t).toFixed(1); } }
  const uni = dev.createBuffer({ size: 768, usage: 64 | 8 }); dev.queue.writeBuffer(uni, 0, new Uint32Array([bw, bw, stride / 4, 0])); dev.queue.writeBuffer(uni, 512, new Uint32Array([bw, bw, 1280 / 4, 0]));
  const blocks = dev.createBuffer({ size: stride * bw, usage: 128 | 4 }), px = dev.createBuffer({ size: S * S * 4, usage: 128 | 4 | 8 }), qs = dev.createQuerySet({ type: 'timestamp', count: 2 }), qb = dev.createBuffer({ size: 256, usage: 512 | 4 });
  const read = async (b: GPUBuffer, n: number) => { const r = dev.createBuffer({ size: n, usage: 1 | 8 }), e = dev.createCommandEncoder(); e.copyBufferToBuffer(b, 0, r, 0, n); dev.queue.submit([e.finish()]); await r.mapAsync(1); const o = r.getMappedRange().slice(0); r.destroy(); return o; };
  const run = async (entry: string, src: GPUTextureView, out: GPUBuffer, uo: number, n = 1): Promise<number> => {
    const e = dev.createCommandEncoder(), p = e.beginComputePass({ timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }); p.setPipeline(pipes[entry]!);
    const used = packs[entry.startsWith('bc') ? 'bcenc' : 'etcenc']; const ent: GPUBindGroupEntry[] = used.bindings.map((b: any) => ({ binding: b.binding, resource: b.name === 'enc' ? { buffer: uni, offset: uo, size: 16 } : b.name === 'src' ? src : { buffer: out } }));
    p.setBindGroup(0, dev.createBindGroup({ layout: pipes[entry]!.getBindGroupLayout(0), entries: ent })); for (let i = 0; i < n; i++) p.dispatchWorkgroups(Math.ceil(bw * bw / 64)); p.end();
    e.resolveQuerySet(qs, 0, 2, qb, 0); dev.queue.submit([e.finish()]); const t = new BigUint64Array(await read(qb, 16)); return Number(t[1]! - t[0]!) / 1e6 / n;
  };
  const rm = dev.createShaderModule({ code: `@group(0) @binding(0) var t: texture_2d<f32>; @group(0) @binding(1) var s: sampler; @vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i % 2) * 4. - 1., f32(i / 2) * 4. - 1., 0., 1.); } @fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureSampleLevel(t, s, p.xy / 528., 0.); }` });
  const rp = await dev.createRenderPipelineAsync({ layout: 'auto', vertex: { module: rm }, fragment: { module: rm, targets: [{ format: 'rgba8unorm' }] } }), smp = dev.createSampler();
  const rd = async (t: GPUTexture) => { const o = dev.createTexture({ size: [S, S], format: 'rgba8unorm', usage: 16 | 1 }), b = dev.createBuffer({ size: 2304 * S, usage: 8 | 4 }), e = dev.createCommandEncoder(), p = e.beginRenderPass({ colorAttachments: [{ view: o.createView(), loadOp: 'clear', storeOp: 'store' }] }); p.setPipeline(rp); p.setBindGroup(0, dev.createBindGroup({ layout: rp.getBindGroupLayout(0), entries: [{ binding: 0, resource: t.createView() }, { binding: 1, resource: smp }] })); p.draw(3); p.end(); e.copyTextureToBuffer({ texture: o }, { buffer: b, bytesPerRow: 2304 }, [S, S]); dev.queue.submit([e.finish()]); const r = new Uint8Array(await read(b, 2304 * S)), z = new Uint8Array(S * S * 4); for (let y = 0; y < S; y++) z.set(r.subarray(y * 2304, y * 2304 + S * 4), y * S * 4); dev.queue.writeBuffer(px, 0, z); o.destroy(); b.destroy(); };
  const idx = readTileIndex(await get('/tiles/tex.json'), 'tex.json'), res: any[] = [];
  for (const [id, l, y, x] of list) {
    const b = await get('/tiles/' + tilePath(id, idx.assets[id]!, l, y, x)); const f = openTile(b, idx, id);
    const im = async (d: Uint8Array, w: number) => { const bm = await createImageBitmap(new Blob([d as any]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none', resizeWidth: w, resizeHeight: w, resizeQuality: 'medium' }); const c = new OffscreenCanvas(w, w), g = c.getContext('2d', { willReadFrequently: true })!; g.drawImage(bm, 0, 0); return g.getImageData(0, 0, w, w).data; };
    const c = await im(f.color, S), n = await im(f.normal, S), A = new Uint8Array(S * S * 4), B = new Uint8Array(S * S * 4);
    for (let i = 0; i < S * S; i++) { A[i * 4] = c[i * 4]!; A[i * 4 + 1] = c[i * 4 + 1]!; A[i * 4 + 2] = c[i * 4 + 2]!; A[i * 4 + 3] = n[i * 4 + 2]!; B[i * 4] = n[i * 4]!; B[i * 4 + 1] = n[i * 4 + 1]!; B[i * 4 + 3] = 255; }
    const tex = (d: Uint8Array) => { const t = dev.createTexture({ size: [S, S], format: 'rgba8unorm', usage: 4 | 2 }); dev.queue.writeTexture({ texture: t }, d as any, { bytesPerRow: S * 4 }, [S, S]); return t; }; const tA = tex(A), tB = tex(B);
    const o: any = { id, l }, got: any = {};
    for (const [e, src, fmt, bytes] of [['bc3', tA, 'bc3-rgba-unorm', 16], ['bc1', tA, 'bc1-rgba-unorm', 8], ['bc5', tB, 'bc5-rg-unorm', 16], ['etc2rgba', tA, 'etc2-rgba8unorm', 16], ['etc2rgb', tA, 'etc2-rgb8unorm', 8], ['eac', tB, 'eac-rg11unorm', 16]] as const) {
      const uo = bytes === 8 ? 512 : 0; if (res.length === 0) await run(e, src.createView(), blocks, uo, times);
      o['ms_' + e] = +(await run(e, src.createView(), blocks, uo, times)).toFixed(3);
      const raw = await read(blocks, stride * bw);
      if (!e.startsWith('bc') && !hw) { got[e] = (window as any).decode(e, new Uint8Array(raw), bw, bytes === 8 ? 1280 : stride); continue; }
      const t = dev.createTexture({ size: [S, S], format: fmt as any, usage: 4 | 2 }), en = dev.createCommandEncoder(); en.copyBufferToTexture({ buffer: blocks, bytesPerRow: bytes === 8 ? 1280 : stride }, { texture: t }, [S, S]); dev.queue.submit([en.finish()]);
      await rd(t); got[e] = new Uint8Array(await read(px, S * S * 4)); t.destroy();
      if (!e.startsWith('bc') ) { const d = (window as any).decode(e, new Uint8Array(raw), bw, bytes === 8 ? 1280 : stride) as Uint8Array; let bad = 0, most = 0; const ch = e === 'eac' ? 2 : 4; for (let i = 0; i < S * S; i++) for (let k = 0; k < ch; k++) { const q = Math.abs(d[i * 4 + k]! - got[e][i * 4 + k]!); if (q) bad++; most = Math.max(most, q); } o['dec_' + e] = [bad, most]; }
    }
    const psnr = (a: Uint8Array, b: Uint8Array, ch: number[]) => { let s = 0; for (let i = 0; i < S * S; i++) for (const k of ch) { const d = a[i * 4 + k]! - b[i * 4 + k]!; s += d * d; } return +(10 * Math.log10(65025 / (s / (S * S * ch.length)))).toFixed(2); };
    const angle = (a: Uint8Array, b: Uint8Array) => { let s = 0; const all: number[] = []; for (let i = 0; i < S * S; i++) { const v = (p: Uint8Array, q: Uint8Array) => { const w = [q[i * 4]! - 128, q[i * 4 + 1]! - 128, l === 0 ? 127.5 : p[i * 4 + 3]! - 128], m = Math.hypot(w[0]!, w[1]!, w[2]!) || 1; return w.map((x) => x / m); }; const u = v(A, B), z = v(a, b), d = Math.acos(Math.min(1, u[0]! * z[0]! + u[1]! * z[1]! + u[2]! * z[2]!)) * 57.2958; s += d; all.push(d); } all.sort((p, q) => p - q); return [+(s / all.length).toFixed(2), +all[Math.floor(all.length * 0.95)]!.toFixed(2)]; };
    o.col_bc = psnr(A, got.bc3, [0, 1, 2]); o.a_bc = psnr(A, got.bc3, [3]); o.n_bc = psnr(B, got.bc5, [0, 1]); o.ang_bc = angle(got.bc3, got.bc5);
    if (got.etc2rgba) { o.col_etc = psnr(A, got.etc2rgba, [0, 1, 2]); o.col_etc8 = psnr(A, got.etc2rgb, [0, 1, 2]); o.a_etc = psnr(A, got.etc2rgba, [3]); o.n_etc = psnr(B, got.eac, [0, 1]); o.ang_etc = angle(got.etc2rgba, got.eac); }
    res.push(o); tA.destroy(); tB.destroy();
  }
  return { hw, make, res, errs: errs.slice(0, 5) };
};
