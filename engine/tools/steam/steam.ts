// Steam over a hot spring on the GPU (the trial of design record 0116): the air of a box that stands still in the world, a step at a time, and its picture.
// The kernels are shaders/steamair.shade.ts and draw.shade.ts, the cave behind it is scene.shade.ts.
import type { PassClock } from '../../src/gpu/clock.ts';
import type { EngineGpu } from '../../src/gpu/device.ts';
import { BUF, TEX, type Binding, type Buf, type Resource, type Tex, type View } from '../../src/gpu/handles.ts';
import type { RasterPack } from '../../src/gpu/raster.ts';
import { made, Shader, viewOf, type Commands, type Draw, type Kernel, type Timed } from '../../src/gpu/work.ts';
import { fromHalves, toHalf, type State } from './flow.ts';
import { bodyAt, coldDraught, freeConvection, saturation, ventsAt, windAt, type Camera, type Settings, type V3 } from './settings.ts';

export type Eg = EngineGpu<'texprep'>;
export interface Packs { readonly sim: RasterPack; readonly draw: RasterPack; readonly scene: RasterPack }
const SIM = ['noise', 'carry', 'settle', 'split', 'red', 'black', 'project', 'shade'] as const, DRAW = ['march', 'resolve', 'depths'] as const, NOISE = 64, ROWS = 16, /** RAY of draw.shade.ts */ RAY = 3;
type Sim = (typeof SIM)[number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l, a[2] / l]; }, by = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];

export class SteamAir {
  readonly ready: Promise<unknown>; readonly bytes = { grid: 0, picture: 0 };
  /** the steps done, and the seconds that are not a whole step yet */
  steps = 0; rest = 0;
  readonly #sim: Record<Sim, Kernel>; readonly #march: Kernel; readonly #resolve: Kernel; readonly #depths: Kernel; readonly #cave: Kernel; readonly #draw: Draw;
  readonly #set; readonly #setBuf: Buf; readonly #tileBuf: Buf; readonly #things: Record<string, Resource>; readonly #tex: Record<string, View> = {}; readonly #groups = new Map<string, Binding>(); #size: [number, number] = [0, 0];
  readonly #gap: Buf; readonly #volumes: Record<string, Tex> = {};
  constructor(private readonly eg: Eg, packs: Packs, readonly s: Settings, format: 'rgba8unorm' | 'bgra8unorm' = 'rgba8unorm') {
    const sim = new Shader(eg.raster, packs.sim, 'steam sim'), draw = new Shader(eg.raster, packs.draw, 'steam draw'), scene = new Shader(eg.raster, packs.scene, 'steam scene'), [x, y, z] = s.cells;
    this.#sim = Object.fromEntries(SIM.map((n) => [n, sim.kernel(n, 'steam ' + n)])) as Record<Sim, Kernel>; [this.#march, this.#resolve, this.#depths] = DRAW.map((n) => draw.kernel(n, 'steam ' + n)) as [Kernel, Kernel, Kernel];
    this.#cave = scene.kernel('cave'); this.#draw = draw.draw({ label: 'steam picture', vertex: 'vs', fragment: 'fs', targets: [{ format }] });
    this.ready = made(...Object.values(this.#sim), this.#march, this.#resolve, this.#depths, this.#cave, this.#draw);
    this.#set = sim.values('st'); this.#setBuf = eg.buffer(this.#set.bytes.byteLength, BUF.UNIFORM | BUF.COPY_DST, 'images', 'steam', 'steam settings'); this.#tileBuf = eg.buffer(16, BUF.UNIFORM | BUF.COPY_DST, 'images', 'steam', 'steam tile');
    for (const n of ['air0', 'air1', 'air2', 'wet0', 'wet1', 'wet2']) this.#tex[n] = this.#volume(n, [x, y, z], 'rgba16float', 8);
    this.#tex['shade'] = this.#volume('shade', [x / 2, y / 2, z / 2], 'rgba16float', 8); this.#tex['noise'] = this.#volume('noise', [NOISE, NOISE, NOISE], 'rgba8unorm', 4);
    const list = (label: string): Buf => { this.bytes.grid += x * y * z * 4; return eg.buffer(x * y * z * 4, BUF.STORAGE | BUF.COPY_SRC | BUF.COPY_DST, 'images', 'steam', label); };
    this.#gap = list('steam gap');
    this.#things = { st: { buffer: this.#setBuf }, tile: { buffer: this.#tileBuf }, lin: eg.nativeSampler('screen'), around: eg.nativeSampler('volume'), gap: { buffer: this.#gap }, press: { buffer: list('steam pressure') },
      noiseR: this.#tex['noise']!, noiseW: this.#tex['noise']!, shadeR: this.#tex['shade']!, shadeW: this.#tex['shade']! };
  }
  #volume(label: string, size: readonly [number, number, number], format: 'rgba16float' | 'rgba8unorm', one: number): View {
    const n = size[0] * size[1] * size[2] * one; this.bytes.grid += n; const t = this.eg.rawTexture({ size: [...size], dimension: '3d', format, usage: TEX.READ | TEX.STORAGE | TEX.COPY_SRC | TEX.COPY_DST, label: 'steam ' + label }, n, 'images', 'steam'); this.#volumes[label] = t; return viewOf(t);
  }
  get time(): number { return this.steps * this.s.dt; }
  #bind(k: Kernel | Draw, key: string, more: Readonly<Record<string, Resource>>): Binding { let g = this.#groups.get(key); if (!g) this.#groups.set(key, g = k.bind({ ...this.#things, ...more }, 'steam ' + key)); return g; }

  /** the values of the shaders' Steam at the time t, for a camera */
  #put(t: number, cam?: Camera): void {
    const s = this.s, P = this.#set, w = windAt(s, t), later = windAt(s, t + s.dt), body = bodyAt(s, t), size = this.#size, vapour = saturation(s.cave) * s.humidity;
    P.put('box', [...s.low, s.side]); P.put('cells', [...s.cells, s.dt]); P.put('air', [s.cave, vapour, s.water, saturation(s.water)]); P.put('pool', [...s.pool, s.warmer, s.transfer * freeConvection(s).mean]); for (let i = 0; i < 6; i++) P.put('shore', s.shore.slice(i * 4, i * 4 + 4), 0, i);
    P.put('wind', [...w, t]); P.put('push', [...by(sub(later, w), 1 / s.dt), s.eddies]); P.put('tune', [s.relax, s.sharp, s.hole[4], this.rest]);
    const cold = coldDraught(s), k = s.draught; P.put('cold', [-cold.cool * k, -cold.dry * k, cold.speed * k, 0.1]);
    P.put('bodyA', body ? [...body.a, body.r] : [0, 0, 0, 0]); P.put('bodyB', [...(body?.b ?? [0, 0, 0]), 0]); P.put('bodyV', [...(body?.v ?? [0, 0, 0]), 0]);
    const sun = unit(s.sun); P.put('sun', [...sun, s.sunLight]); P.put('hole', s.hole.slice(0, 4)); ventsAt(s, t).forEach((v, i) => { P.put('vents', v, 0, i); }); P.put('vent', [s.ventWarm - s.cave, saturation(s.ventWarm) - vapour, s.many, s.churn]); P.put('above', [s.thin, 0, 0, 0]); P.put('drop', [s.radius, s.uneven, s.noise, s.carried]);
    if (cam) {
      const f = unit(sub(cam.to, cam.eye)), r = unit(cross(f, [0, 1, 0])), k = Math.tan(cam.fov * Math.PI / 360);
      P.put('eye', [...cam.eye, s.step]); P.put('fwd', [...f, s.exposure]); P.put('up', [...by(cross(r, f), k), size[1]]); P.put('right', [...by(r, k * size[0] / size[1]), size[0]]);
    }
    this.eg.work.write(this.#setBuf, 0, P.bytes);
  }
  /** once, before the first step. The air goes as the wind does */
  start(): void { const w = windAt(this.s, 0), n = this.s.cells[0] * this.s.cells[1] * this.s.cells[2], air = new Float32Array(n * 4); for (let i = 0; i < n; i++) air.set(w, i * 4); this.blow(air); this.#put(0); this.eg.work.now('steam noise', (c) => { c.compute().use(this.#sim.noise).run(this.#bind(this.#sim.noise, 'noise', {}), NOISE / 4, NOISE / 4, NOISE / 4).end(); }); }

  /** A step of the air, in a list of its own. each: a clock of the passes */
  step(clock?: PassClock): void {
    this.#put(this.time); const [x, y, z] = this.s.cells.map((n) => Math.ceil(n / 4)) as [number, number, number], T = this.#tex, odd = this.steps & 1, now = T[odd ? 'wet2' : 'wet0']!, next = T[odd ? 'wet0' : 'wet2']!;
    this.eg.work.now('steam step', (c) => {
      clock?.begin(); const timed = (n: string): Timed | undefined => clock ? [clock, n] : undefined;
      const run = (n: Sim, more: Readonly<Record<string, Resource>>): void => { c.compute('steam ' + n, timed(n)).use(this.#sim[n]).run(this.#bind(this.#sim[n], n + odd, more), x, y, z).end(); };
      run('carry', { airR: T['air0']!, wetR: now, airW: T['air1']!, wetW: T['wet1']! });
      run('settle', { airR: T['air0']!, wetR: now, airOne: T['air1']!, wetOne: T['wet1']!, airW: T['air2']!, wetW: next });
      run('split', { airR: T['air2']! });
      const p = c.compute('steam pressure', timed('pressure')), r = this.#bind(this.#sim.red, 'red', {}), b = this.#bind(this.#sim.black, 'black', {}), half = Math.ceil(this.s.cells[0] / 8);
      for (let i = 0; i < this.s.rounds; i++) p.use(this.#sim.red).run(r, half, y, z).use(this.#sim.black).run(b, half, y, z);
      p.end();
      run('project', { airR: T['air2']!, airW: T['air0']! });
      c.compute('steam shade', timed('shade')).use(this.#sim.shade).run(this.#bind(this.#sim.shade, 'shade' + odd, { wetR: next }), Math.ceil(x / 2), Math.ceil(y / 2), Math.ceil(z / 2)).end();
      if (clock) c.time(clock);
    });
    clock?.read(); this.steps++;
  }
  /** Time goes on by so many seconds: whole steps are done, and the picture shows the rest. most: the steps of one call, and what is more is let go */
  advance(seconds: number, most = Infinity): number {
    this.rest += seconds; let n = 0; while (this.rest >= this.s.dt - 1e-6) { if (n < most) { this.step(); n++; } this.rest = Math.max(this.rest - this.s.dt, 0); } return n;
  }

  /** the cave from a camera, for pictures of this size, in runs of a few rows (it is slow) */
  async look(cam: Camera, size: readonly [number, number], tick?: () => Promise<unknown>, clock?: PassClock): Promise<void> {
    if (size[0] !== this.#size[0] || size[1] !== this.#size[1]) {
      this.eg.freeOwner('steam picture'); this.#groups.clear(); this.#size = [size[0], size[1]]; const half: [number, number] = [Math.ceil(size[0] / RAY), Math.ceil(size[1] / RAY)]; this.bytes.picture = 0;
      const flat = (n: string, s: readonly [number, number]): void => { this.bytes.picture += s[0] * s[1] * 8; this.#tex[n] = viewOf(this.eg.rawTexture({ size: [...s], format: 'rgba16float', usage: TEX.READ | TEX.STORAGE, label: 'steam ' + n }, s[0] * s[1] * 8, 'targets', 'steam picture')); };
      flat('scene', size); flat('sunlit', size); flat('ray', half); flat('smooth', half);
    }
    this.#put(this.time, cam); const T = this.#tex, g = this.#bind(this.#cave, 'cave', { sceneW: T['scene']!, sunlitW: T['sunlit']! });
    for (let y = 0; y < size[1]; y += ROWS) { this.eg.work.write(this.#tileBuf, 0, new Uint32Array([0, y, 0, 0])); this.eg.work.now('steam cave', (c) => { clock?.begin(); c.compute('steam cave', clock ? [clock, 'cave'] : undefined).use(this.#cave).run(g, Math.ceil(size[0] / 8), ROWS / 8).end(); if (clock) c.time(clock); }); clock?.read(); await (tick ? tick() : this.eg.work.done()); }
  }
  /** the picture of now into a target of the size of `look` */
  picture(cam: Camera, target: View, clock?: PassClock): void {
    this.#put(this.time + this.rest, cam); const T = this.#tex, k = this.steps & 1, size = this.#size, half = size.map((n) => Math.ceil(Math.ceil(n / RAY) / 8)) as [number, number], timed = (n: string): [Timed] | [] => clock ? [[clock, n]] : [];
    const seen = { sceneR: T['scene']!, sunlitR: T['sunlit']!, airR: T['air0']!, wetR: T[k ? 'wet2' : 'wet0']! };
    this.eg.work.now('steam picture', (c: Commands) => {
      clock?.begin();
      c.compute('steam march', timed('march')[0]).use(this.#march).run(this.#bind(this.#march, 'march' + k, { ...seen, steamW: T['ray']! }), ...half).end();
      c.compute('steam resolve', timed('resolve')[0]).use(this.#resolve).run(this.#bind(this.#resolve, 'resolve', { ...seen, steamR: T['ray']!, steamW: T['smooth']! }), ...half).end();
      const p = c.over('steam picture', target, timed('picture')[0]); p.use(this.#draw).run(this.#bind(this.#draw, 'picture', { ...seen, steamR: T['smooth']! }), 3); p.end();
      if (clock) c.time(clock);
    });
    clock?.read();
  }

  /** The optical depth of the steam along 64 x 36 rays of the camera that `look` saw last, from the left to the right and from the top to the bottom. -1: a ray beside the box */
  async depths(cam: Camera): Promise<Float32Array> {
    this.#put(this.time + this.rest, cam); const T = this.#tex, k = this.steps & 1, n = 64 * 36 * 4, deep = this.eg.buffer(n, BUF.STORAGE | BUF.COPY_SRC, 'images', 'steam', 'steam depths'), back = this.eg.buffer(n, BUF.MAP_READ | BUF.COPY_DST, 'readback', 'steam', 'steam back'); let out = new Float32Array(0);
    const g = this.#depths.bind({ ...this.#things, sceneR: T['scene']!, sunlitR: T['sunlit']!, airR: T['air0']!, wetR: T[k ? 'wet2' : 'wet0']!, deep: { buffer: deep } }, 'steam depths');
    this.eg.work.now('steam depths', (c) => { c.compute().use(this.#depths).run(g, 8, 5).end(); c.copy(deep, 0, back, 0, n); }); await this.eg.work.read(back, (b) => { out = new Float32Array(b.slice(0)); }); this.eg.free(deep); this.eg.free(back); return out;
  }
  /** the air as it is now, for flow.ts */
  async state(): Promise<State> {
    const [x, y, z] = this.s.cells, row = Math.ceil(x * 8 / 256) * 256, n = row * y * z, back = this.eg.buffer(n, BUF.MAP_READ | BUF.COPY_DST, 'readback', 'steam', 'steam back');
    const read = async (name: string): Promise<Float32Array> => {
      const e = this.eg.raster.encoder('steam state'); e.copyTextureToBuffer({ texture: this.#volumes[name] as GPUTexture }, { buffer: back as GPUBuffer, bytesPerRow: row, rowsPerImage: y }, [x, y, z]); this.eg.raster.queue.submit([e.finish()]);
      const l = new Uint16Array(x * y * z * 4); await this.eg.work.read(back, (b) => { for (let i = 0; i < y * z; i++) l.set(new Uint16Array(b, i * row, x * 4), i * x * 4); }); return fromHalves(l);
    };
    const air = await read('air0'), wet = await read(this.steps & 1 ? 'wet2' : 'wet0'); this.eg.free(back); return { cells: this.s.cells, side: this.s.side, air, wet };
  }
  /** puts the velocities of a State in the place of what is there */
  blow(air: Float32Array): void { const [x, y, z] = this.s.cells; this.eg.raster.queue.writeTexture({ texture: this.#volumes['air0'] as GPUTexture }, Uint16Array.from(air, toHalf), { bytesPerRow: x * 8, rowsPerImage: y }, [x, y, z]); }
  /** the gap of each cell (m/s) in the air as it is now: what the pressure left */
  async gaps(): Promise<Float32Array> {
    const n = this.s.cells[0] * this.s.cells[1] * this.s.cells[2] * 4, back = this.eg.buffer(n, BUF.MAP_READ | BUF.COPY_DST, 'readback', 'steam', 'steam back'), g = this.s.cells.map((x) => Math.ceil(x / 4)) as [number, number, number]; let out = new Float32Array(0);
    const before = this.eg.buffer(n, BUF.MAP_READ | BUF.COPY_DST, 'readback', 'steam', 'steam back 2');
    this.eg.work.now('steam gaps', (c) => { c.copy(this.#gap, 0, before, 0, n); c.compute().use(this.#sim.split).run(this.#bind(this.#sim.split, 'after', { airR: this.#tex['air0']! }), ...g).end(); c.copy(this.#gap, 0, back, 0, n); });
    await this.eg.work.read(before, (b) => { this.gapsBefore = new Float32Array(b.slice(0)); }); await this.eg.work.read(back, (b) => { out = new Float32Array(b.slice(0)); }); this.eg.free(back); this.eg.free(before); return out;
  }
  /** the gaps that the last step's pressure had to even out (`gaps` finds them) */
  gapsBefore = new Float32Array(0);
}
export type { Tex };
