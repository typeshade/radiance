// The page of the steam trial (build.ts). By its query: mode=live draws on the canvas, mode=time measures (window.result.text is the table), mode=held waits for
// run.cjs, which moves the clock and takes the pictures. Every number of settings.ts can be set too, and view, w, h.
import { PassClock } from '../../src/gpu/clock.ts';
import { openEngineGpu } from '../../src/gpu/device.ts';
import { canvasView, openGpu } from '../../src/gpu/ext.ts';
import { viewOf } from '../../src/gpu/work.ts';
import { settingsOf, VIEWS, type Camera } from './settings.ts';
import { SteamAir, type Eg, type Packs } from './steam.ts';

const q = new URLSearchParams(location.search), num = (k: string, d: number): number => Number(q.get(k) ?? d);
const mode = q.get('mode') ?? 'live', size: [number, number] = [num('w', mode === 'time' ? 1920 : 1280), num('h', mode === 'time' ? 1080 : 720)], view = q.get('view') ?? 'passage';
/** a submission of the timing mode may not take longer (ms) */
const MOST = 10;

async function open() {
  const canvas = document.querySelector('canvas')!; canvas.width = size[0]; canvas.height = size[1];
  const gpu = await openGpu(canvas), eg = await openEngineGpu(gpu, {}) as unknown as Eg, packs = await (await fetch('programs.json')).json() as Packs;
  const s = settingsOf(q), air = new SteamAir(eg, packs, s, mode === 'live' ? gpu.format as 'bgra8unorm' : 'rgba8unorm'); await air.ready; air.start();
  return { gpu, eg, air, s };
}
type Open = Awaited<ReturnType<typeof open>>;
const camera = (name: string): Camera => { const e = q.get('eye'), t = q.get('to'), c = VIEWS[name] ?? VIEWS['passage']!, v = (x: string) => x.split(',').map(Number) as unknown as Camera['eye']; return { eye: e ? v(e) : c.eye, to: t ? v(t) : c.to, fov: num('fov', c.fov) }; };

/** for run.cjs: go(t) brings the air to the time t (s), take(view) gives the picture in base 64 (RGBA, 8 bits each) */
async function held({ gpu, eg, air }: Open) {
  const target = eg.rawTexture({ size, format: 'rgba8unorm', usage: 16 | 1 }, size[0] * size[1] * 4, 'targets', 'steam shot'), row = Math.ceil(size[0] * 4 / 256) * 256, back = eg.buffer(row * size[1], 1 | 8, 'readback', 'steam', 'steam shot'); let seen = '';
  return { size, errors: gpu.errors, bytes: air.bytes,
    async go(t: number): Promise<number> { const goal = Math.round(t / air.s.dt * 1e4) / 1e4; while (air.steps < Math.floor(goal)) { air.step(); await eg.work.done(); } air.rest = (goal - Math.floor(goal)) * air.s.dt; return air.steps; },
    async take(name = view): Promise<string> {
      const cam = camera(name); if (seen !== name) { await air.look(cam, size); seen = name; } air.picture(cam, viewOf(target));
      const e = eg.raster.encoder('steam shot'); e.copyTextureToBuffer({ texture: target }, { buffer: back, bytesPerRow: row }, size); eg.raster.queue.submit([e.finish()]);
      const out = new Uint8Array(size[0] * size[1] * 4); await eg.work.read(back, (b) => { for (let y = 0; y < size[1]; y++) out.set(new Uint8Array(b, y * row, size[0] * 4), y * size[0] * 4); });
      let text = ''; for (let i = 0; i < out.length; i += 32768) text += String.fromCharCode(...out.subarray(i, i + 32768)); return btoa(text);
    },
    /** the root of the mean square of the gaps before and after the pressure, and the largest one after (1/s) */
    async gaps(): Promise<{ before: number; after: number; most: number }> {
      const after = await air.gaps(), rms = (l: Float32Array): number => Math.sqrt(l.reduce((a, x) => a + x * x, 0) / l.length) / air.s.side; return { before: rms(air.gapsBefore), after: rms(after), most: after.reduce((a, x) => Math.max(a, Math.abs(x)), 0) / air.s.side };
    } };
}

async function live({ eg, air }: Open): Promise<void> {
  const cam = camera(view); await air.look(cam, size); let was = performance.now(); const speed = num('speed', 1);
  const frame = (now: number): void => { air.advance(Math.min(now - was, 100) / 1000 * speed, 3); was = now; air.picture(cam, canvasView(eg.gpu)); requestAnimationFrame(frame); }; requestAnimationFrame(frame);
}

/** Each pass by the GPU's clock. A step and a picture are two submissions, one at a time. It stops when one of them takes longer than MOST */
async function time({ gpu, eg, air, s }: Open) {
  const lines = [`${gpu.info.vendor} ${gpu.info.architecture} ${gpu.info.description}, ${size.join(' x ')}, grid ${s.cells.join(' x ')}, ${s.rounds} rounds`, `memory: grid ${(air.bytes.grid / 1e6).toFixed(1)} MB`], errors = gpu.errors;
  if (!gpu.caps.timestamp) return { text: 'this device has no timestamp-query', errors: ['no clock'] };
  const steps = new PassClock(eg, 8, 'steam step'), pics = new PassClock(eg, 4, 'steam picture'), target = viewOf(eg.rawTexture({ size, format: 'rgba8unorm', usage: 16 }, size[0] * size[1] * 4, 'targets', 'steam shot')); let over = '';
  for (const c of [steps, pics]) c.seen = (ms) => { if (ms > MOST && !over) over = `a submission took ${ms.toFixed(1)} ms: stopped`; };
  const settle = async (): Promise<void> => { await eg.work.done(); await new Promise((r) => setTimeout(r, 4)); };
  // (a small one first: it says whether the grid fits below MOST)
  const warm = num('warm', 300), n = num('n', 200); for (let i = 0; i < warm && !over; i++) { air.step(steps); await settle(); }
  for (const l of Object.values(steps.ms)) l.length = 0;
  const mid = (l: number[]): string => { const a = [...l].sort((x, y) => x - y); return a.length ? `${a[a.length >> 1]!.toFixed(3)} (95 %: ${a[Math.floor(a.length * 0.95)]!.toFixed(3)})` : '-'; };
  const table = (c: PassClock, of: string): void => { for (const [k, l] of Object.entries(c.ms)) lines.push(`  ${of} ${k.padEnd(10)} ${mid(l)} ms`); };
  for (const name of q.get('view') ? [view] : Object.keys(VIEWS)) {
    if (over) break; const cam = camera(name); await air.look(cam, size, settle); for (const l of Object.values(pics.ms)) l.length = 0;
    for (let i = 0; i < n && !over; i++) { if (i % 2 === 0) { air.step(steps); await settle(); } air.picture(cam, target, pics); await settle(); }
    lines.push(name); table(pics, 'picture');
  }
  lines.push(`a step (one for two frames of 60 a second)`); table(steps, 'step'); if (over) lines.push(over);
  return { text: lines.join('\n'), errors };
}

const w = window as unknown as { result: Promise<unknown>; steam: unknown };
w.result = open().then(async (o) => { if (mode === 'time') return time(o); if (mode === 'live') { await live(o); return { text: 'live', errors: o.gpu.errors }; } w.steam = await held(o); return { text: 'held', errors: o.gpu.errors }; });
