// For pictures of the ETC2 path on a GPU without those textures: a page that runs this first (playwright addInitScript) has a device with
// ETC2 and EAC and without BC. A texture of those formats is an rgba8 one, and a copy of blocks into it runs an own decoder in compute. (The memory and
// the time are then not a phone's: rgba8 takes 4 to 8 times the bytes.)
(() => {
  const F = { 'etc2-rgb8unorm': 0, 'etc2-rgba8unorm': 1, 'eac-rg11unorm': 2 }, map = new WeakMap(), pipes = new WeakMap(), fake = new WeakSet(); window.__etc = { copies: 0 };
  const g = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'features').get;
  Object.defineProperty(GPUAdapter.prototype, 'features', { get() { const s = new Set(g.call(this)); for (const k of [...s]) if (k.startsWith('texture-compression')) s.delete(k); s.add('texture-compression-etc2'); return s; } });
  const rd = GPUAdapter.prototype.requestDevice; GPUAdapter.prototype.requestDevice = function (d) { return rd.call(this, { ...d, requiredFeatures: [...(d?.requiredFeatures ?? [])].filter((x) => x !== 'texture-compression-etc2') }); };
  const code = `
  struct P { p: vec4u, q: vec4u }  // first byte, bytes a row, blocks across, blocks down; kind
  @group(0) @binding(0) var<storage, read> b: array<u32>; @group(0) @binding(1) var<uniform> u: P; @group(0) @binding(2) var o: texture_storage_2d<rgba8unorm, write>;
  const ST = array<vec2i, 8>(vec2i(2, 8), vec2i(5, 17), vec2i(9, 29), vec2i(13, 42), vec2i(18, 60), vec2i(24, 80), vec2i(33, 106), vec2i(47, 183));
  const EA = array<vec4i, 16>(vec4i(3, 6, 9, 15), vec4i(3, 7, 10, 13), vec4i(2, 5, 8, 13), vec4i(2, 4, 6, 13), vec4i(3, 6, 8, 12), vec4i(3, 7, 9, 11), vec4i(4, 7, 8, 11), vec4i(3, 5, 8, 11), vec4i(2, 6, 8, 10), vec4i(2, 5, 8, 10), vec4i(2, 4, 8, 10), vec4i(2, 5, 7, 10), vec4i(3, 4, 7, 10), vec4i(1, 2, 3, 10), vec4i(4, 6, 8, 9), vec4i(3, 5, 7, 9));
  fn be(i: u32) -> u32 { let w = b[i]; return (w << 24) | ((w & 0xff00) << 8) | ((w >> 8) & 0xff00) | (w >> 24); }
  fn e6(v: u32) -> i32 { return i32((v << 2) | (v >> 4)); } fn e7(v: u32) -> i32 { return i32((v << 1) | (v >> 6)); }
  fn rgb(w0: u32, w1: u32, x: u32, y: u32) -> vec3i {
    let hi = (vec3u(w0) >> vec3u(27, 19, 11)) & vec3u(31); let d = (bitcast<vec3i>(vec3u(w0) << vec3u(5, 13, 21))) >> vec3u(29); let q = vec3i(hi) + d; var c1: vec3i; var c2: vec3i;
    if ((w0 & 2) == 0) { c1 = vec3i(((vec3u(w0) >> vec3u(28, 20, 12)) & vec3u(15)) * 17); c2 = vec3i(((vec3u(w0) >> vec3u(24, 16, 8)) & vec3u(15)) * 17); }
    else if (q.z < 0 || q.z > 31) {
      let O = vec3i(e6((w0 >> 25) & 63), e7((((w0 >> 24) & 1) << 6) | ((w0 >> 17) & 63)), e6((((w0 >> 16) & 1) << 5) | (((w0 >> 11) & 3) << 3) | ((w0 >> 7) & 7)));
      let H = vec3i(e6((((w0 >> 2) & 31) << 1) | (w0 & 1)), e7(w1 >> 25), e6((w1 >> 19) & 63)); let V = vec3i(e6((w1 >> 13) & 63), e7((w1 >> 6) & 127), e6(w1 & 63));
      return clamp((i32(x) * (H - O) + i32(y) * (V - O) + 4 * O + 2) >> vec3u(2), vec3i(0), vec3i(255)); }
    else { let z = vec3u(q); c1 = vec3i((hi << vec3u(3)) | (hi >> vec3u(2))); c2 = vec3i((z << vec3u(3)) | (z >> vec3u(2))); }
    let second = select(x > 1, y > 1, (w0 & 1) == 1); let k = x * 4 + y; let s = ST[select((w0 >> 5) & 7, (w0 >> 2) & 7, second)]; var m = select(s.x, s.y, ((w1 >> k) & 1) == 1); if (((w1 >> (16 + k)) & 1) == 1) { m = -m; }
    return clamp(select(c1, c2, second) + m, vec3i(0), vec3i(255)); }
  fn eac(w0: u32, w1: u32, x: u32, y: u32, fine: bool) -> f32 {
    let k = x * 4 + y; var i: u32; if (k < 5) { i = (w0 >> (13 - 3 * k)) & 7; } else if (k == 5) { i = ((w0 & 1) << 2) | (w1 >> 30); } else { i = (w1 >> (45 - 3 * k)) & 7; }
    let t = EA[(w0 >> 16) & 15]; let m = select(-t[i & 3], t[i & 3] - 1, i > 3); let n = i32((w0 >> 20) & 15); let base = i32(w0 >> 24);
    if (fine) { return f32(clamp(base * 8 + 4 + select(m * n * 8, m, n == 0), 0, 2047)) / 2047.; } return f32(clamp(base + m * n, 0, 255)) / 255.; }
  @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) g: vec3u) {
    let c = g.xy / 4; if (c.x >= u.p.z || c.y >= u.p.w) { return; } let k = u.q.x; let at = u.p.x / 4 + c.y * (u.p.y / 4) + c.x * select(4u, 2u, k == 0); let x = g.x & 3; let y = g.y & 3; let w0 = be(at); let w1 = be(at + 1); var v = vec4f(0., 0., 0., 1.);
    if (k == 0) { v = vec4f(vec3f(rgb(w0, w1, x, y)) / 255., 1.); } else { let z0 = be(at + 2); let z1 = be(at + 3); if (k == 1) { v = vec4f(vec3f(rgb(z0, z1, x, y)) / 255., eac(w0, w1, x, y, false)); } else { v = vec4f(eac(w0, w1, x, y, true), eac(z0, z1, x, y, true), 0., 1.); } }
    textureStore(o, g.xy, v); }`;
  const ct = GPUDevice.prototype.createTexture; GPUDevice.prototype.createTexture = function (d) { if (!(d.format in F)) return ct.call(this, d); const t = ct.call(this, { ...d, format: 'rgba8unorm', usage: d.usage | 8 }); map.set(t, { kind: F[d.format], dev: this }); return t; };
  const cp = GPUCommandEncoder.prototype.copyBufferToTexture; GPUCommandEncoder.prototype.copyBufferToTexture = function (s, d, z) {
    const m = map.get(d.texture); if (!m) return cp.call(this, s, d, z); const { dev, kind } = m; window.__etc.copies++;
    let pipe = pipes.get(dev); if (!pipe) pipes.set(dev, (pipe = dev.createComputePipeline({ layout: 'auto', compute: { module: dev.createShaderModule({ code }), entryPoint: 'main' } })));
    const u = dev.createBuffer({ size: 32, usage: 64, mappedAtCreation: true }), [w, h] = z; new Uint32Array(u.getMappedRange()).set([s.offset ?? 0, s.bytesPerRow, w / 4, h / 4, kind]); u.unmap();
    const p = this.beginComputePass(); p.setPipeline(pipe); p.setBindGroup(0, dev.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: s.buffer } }, { binding: 1, resource: { buffer: u } }, { binding: 2, resource: d.texture.createView({ dimension: '2d', baseMipLevel: d.mipLevel ?? 0, mipLevelCount: 1, baseArrayLayer: d.origin?.[2] ?? 0, arrayLayerCount: 1 }) }] })); p.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8)); p.end(); };
})();
