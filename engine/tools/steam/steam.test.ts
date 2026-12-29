// The physics of the steam trial (lib-steam.shade.ts) against tables, and a step of its air (shaders/steamair.shade.ts) on the CPU: what is in the air stays in it, warm air rises, and
// there is steam only where the air holds more water than it can keep as vapour.
// usage (from engine/): bun test tools/steam
import { expect, test } from 'bun:test';
import { shaderFns } from '../shader_cpu.ts';
import { airOnCpu } from './cpu.ts';
import { flowOf, thickness, whirlEnergy, whirls } from './flow.ts';
import { bodyAt, coldDraught, freeConvection, saturation, SETTINGS, settingsOf, ventsAt, windAt, type Settings, type V3 } from './settings.ts';

const lib = shaderFns('lib-steam'), num = (f: string, ...a: unknown[]): number => lib[f]!(...a) as number;
const LATENT = 2.073;

test('saturation: the vapour that air can hold is that of the tables, to 1.5 %', () => {
  // (g/m3; CRC Handbook of Chemistry and Physics, density of saturated water vapour)
  for (const [t, g] of [[0, 4.85], [10, 9.41], [14, 12.08], [20, 17.3], [30, 30.4], [40, 51.2], [50, 83.0], [60, 130.2], [70, 198.1], [80, 293.3]] as const) {
    expect(Math.abs(num('saturation', t) / g - 1)).toBeLessThan(0.015); expect(saturation(t)).toBeCloseTo(num('saturation', t), 9);
  }
});
test('droplets: what condenses warms the air to just the vapour that is left', () => {
  for (const t of [5, 14, 30, 60]) for (const more of [-3, -0.01, 0.01, 0.5, 3, 20, 80]) {
    const w = saturation(t) + more, l = num('droplets', t, w); if (more <= 0) { expect(l).toBe(0); continue; }
    expect(l).toBeGreaterThan(0); expect(l).toBeLessThan(more); expect(Math.abs(w - l - saturation(t + LATENT * l))).toBeLessThan(0.02 + 0.005 * more);
  }
});
test('mixing: air of the water in air of the cave gives steam, more of the cave takes it away again', () => {
  const of = (share: number): number => { const v = saturation(14) * 0.8; return num('droplets', 14 + share * 58, v + share * (saturation(72) - v)); };
  expect(of(0)).toBe(0); expect(of(0.05)).toBeGreaterThan(1); expect(of(0.005)).toBe(0);
});
test('light: the phase of a droplet adds up to 1 over all directions', () => {
  for (const soften of [1, 0.5, 0.2]) { let sum = 0; const n = 20000; for (let i = 0; i < n; i++) sum += num('dropPhase', -1 + (i + 0.5) * 2 / n, soften) * 2 * Math.PI * 2 / n; expect(sum).toBeCloseTo(1, 3); }
  // (cloud water of 0.3 g/m3 in droplets of 10 um: a cloud whose visibility, 3.9 over the extinction, is about 90 m)
  expect(3.912 / num('extinction', 0.3, 10)).toBeCloseTo(87, 0);
});

const own = SETTINGS, st = { shore: Array.from({ length: 6 }, (_, i) => own.shore.slice(i * 4, i * 4 + 4)), pool: [...own.pool, 0, 0], hole: own.hole.slice(0, 4), tune: [0, 0, own.hole[4], 0], sun: [...own.sun.map((x) => x / Math.hypot(...own.sun)), 1] };
test('the pool: its shore goes through the points of the outline, inside is less than 0', () => {
  for (const [x, z] of [[6.1, -9.6], [-2.4, -4.75], [-10.27, -9.6], [-2.4, -14.82], [6.2, -7.3], [4.67, -11.49]]) expect(Math.abs(num('toShore', [x, z], st))).toBeLessThan(0.05);
  expect(num('toShore', [-2.4, -9.6], st)).toBeLessThan(-4); expect(num('toShore', [8, -9.6], st)).toBeCloseTo(1.9, 1);
});
test('the beam: it goes from the hole down to the pool, and most of the pool lies in it', () => {
  expect(num('outOfBeam', [3, 25, -24], st)).toBeLessThan(-4); expect(num('outOfBeam', [-2, 0, -11.5], st)).toBeLessThan(-4); expect(num('outOfBeam', [6, 0, -9.6], st)).toBeGreaterThan(1);
  let all = 0, lit = 0; for (let x = -11; x < 7; x += 0.5) for (let z = -16; z < -4; z += 0.5) if (num('toShore', [x, z], st) < 0) { all++; if (num('outOfBeam', [x, 0, z], st) < 0) lit++; }
  console.log(`the pool is ${(all / 4).toFixed(0)} m2, ${(100 * lit / all).toFixed(0)} % of it in the beam`); expect(lit / all).toBeGreaterThan(0.5);
});

const small: Settings = { ...SETTINGS, low: [-2, 0, -2], cells: [16, 20, 16], side: 0.25, humidity: 0.8 };
/** a round body of air, `r` metres large at the height y: by the middle's K and g/m3 above the cave */
function parcel(s: Settings, warm: number, wet: number, y = 2, r = 0.6) {
  const a = airOnCpu(s); a.each((p, i) => { const k = Math.exp(-(p[0] ** 2 + (p[1] - y) ** 2 + p[2] ** 2) / (r * r)); if (k > 0.002) { a.wet.data[i] = warm * k; a.wet.data[i + 1] = wet * k; } });
  const sum = (c: number): number => { let t = 0; a.each((_, i) => { t += a.wet.data[i + c]!; }); return t; }, height = (): number => { let t = 0, m = 0; a.each((p, i) => { const w = a.wet.data[i]!; t += w * p[1]; m += w; }); return t / m; };
  const most = (c: number): number => { let t = 0; a.each((_, i) => { t = Math.max(t, a.wet.data[i + c]!); }); return t; };
  return { a, sum, height, most, step: (n: number): void => { for (let i = 0; i < n; i++) a.step(); } };
}
test('a warm parcel rises, about as fast as its lift allows, and keeps its heat and water', () => {
  const p = parcel(small, 6, 0), h0 = p.height(), t0 = p.sum(0); const second = Math.round(1 / small.dt); p.step(second); const h1 = p.height(); p.step(second); const h2 = p.height(), speed = h2 - h1;
  // At the start a round parcel has to push as much air again as half its own aside, and the heat meets, by its own weight, 2^-1.5 of the lift of the middle
  const push = 9.81 * 6 / 287.15 * 2 ** -1.5 / 1.5, meant = push * 1.5; console.log(`rise ${speed.toFixed(3)} m/s, meant ${meant.toFixed(3)}, heat ${(p.sum(0) / t0 - 1).toFixed(4)}`);
  expect(h1).toBeGreaterThan(h0); expect(Math.abs(speed / meant - 1)).toBeLessThan(0.25);
  expect(Math.abs(p.sum(0) / t0 - 1)).toBeLessThan(0.03);
}, 120000);
test('still air that is warmer above holds a parcel back', () => {
  const free = parcel(small, 10, 0), held = parcel({ ...small, warmer: 5 }, 10, 0), n = Math.round(3 / small.dt), way = [free, held].map((p) => { const top = (): number => { let h = 0, m = 0; p.a.each((q, i) => { const w = Math.max(p.a.wet.data[i]!, 0); h += w * q[1]; m += w; }); return h / m; }, was = top(); p.step(n); return top() - was; });
  console.log(`rise ${way.map((x) => x.toFixed(2)).join(' and ')} m`); expect(way[1]!).toBeGreaterThan(0); expect(way[1]!).toBeLessThan(0.95 * way[0]!);
}, 120000);
test('the sides are open: a warm parcel near the ground draws air in from the sides, and as much leaves', () => {
  const p = parcel(small, 6, 0, 1); p.step(Math.round(2 / small.dt)); const f = flowOf({ cells: small.cells, side: small.side, air: p.a.air.data, wet: p.a.wet.data }); const [nx, ny, nz] = small.cells; let come = 0, go = 0;
  const through = (x: number, y: number, z: number, k: number, inward: number): void => { const v = p.a.air.data[(x + nx * (y + ny * z)) * 4 + k]! * inward; if (v > 0) come += v; else go -= v; };
  for (let y = 0; y < ny - 1; y++) { for (let z = 1; z < nz - 1; z++) { through(1, y, z, 0, 1); through(nx - 1, y, z, 0, -1); } for (let x = 1; x < nx - 1; x++) { through(x, y, 1, 2, 1); through(x, y, nz - 1, 2, -1); } } for (let z = 1; z < nz - 1; z++) for (let x = 1; x < nx - 1; x++) through(x, ny - 1, z, 1, -1);
  const face = small.side ** 2; console.log(`in below 1.5 m ${f.inLow.toFixed(3)} m3/s; in ${(come * face).toFixed(3)}, out ${(go * face).toFixed(3)} m3/s`); expect(f.inLow).toBeGreaterThan(0.1); expect(Math.abs(come / go - 1)).toBeLessThan(0.02);
}, 120000);
test('friction: the way there and back takes at most a fifth of what the plain look back takes from standing whirls', () => {
  const of = (sharp: number): number => { const s = { ...SETTINGS, low: [-2.1, 0, -2.1] as V3, cells: [24, 10, 24] as V3, humidity: 0.5, sharp }, a = airOnCpu(s), now = (): number => whirlEnergy({ cells: s.cells, side: s.side, air: a.air.data, wet: a.wet.data }); a.air.data.set(whirls(s, 1.05, 0.4)); a.step(); const e = now(), n = 6; for (let i = 0; i < n; i++) a.step(); return thickness(e, now(), n * s.dt, 1.05); };
  const plain = of(0), own = of(1); console.log(`viscosity ${plain.toExponential(2)} without the way back, ${own.toExponential(2)} m2/s with it`); expect(plain).toBeGreaterThan(0.005); expect(own).toBeLessThan(plain / 5);
}, 120000);
test('water: with no source and none at the border, 1.3 s keep the sum to 2 %', () => {
  const p = parcel(small, 3, 6), w0 = p.sum(1); p.step(Math.round(1.33 / small.dt)); console.log(`water ${(p.sum(1) / w0 - 1).toFixed(4)}`); expect(Math.abs(p.sum(1) / w0 - 1)).toBeLessThan(0.02);
}, 120000);
test('steam: none in warm dry air, some in warm wet air', () => {
  const dry = parcel({ ...small, humidity: 0.4 }, 8, 2), wet = parcel(small, 8, 14); dry.step(10); wet.step(10); expect(dry.most(2)).toBe(0); expect(wet.most(2)).toBeGreaterThan(0.5);
}, 120000);
test('pressure: the rounds of a step take most of the gaps out, and still air stays still', () => {
  const p = parcel(small, 6, 4); let last: [number, number] = [0, 0]; for (let i = 0; i < 20; i++) last = p.a.step(); console.log(`gaps ${last.map((g) => g.toExponential(2)).join(' -> ')} 1/s`); expect(last[1]).toBeLessThan(0.25 * last[0]);
  const still = airOnCpu(small); still.step(); expect(still.air.data.every((v) => v === 0)).toBe(true); expect(still.wet.data.every((v) => v === 0)).toBe(true);
}, 120000);
test('a wind that is the same everywhere goes on as it is', () => {
  const w = [0.6, 0, -0.3], a = airOnCpu({ ...small, cells: [12, 12, 12], low: [-1.5, 0, -1.5] }, { wind: [...w, 0] }); a.each((_, i) => { a.air.data[i] = w[0]!; a.air.data[i + 2] = w[2]!; }); for (let i = 0; i < 6; i++) a.step();
  a.each((p, i) => { if (p[1] < 0.6) return; expect(Math.abs(a.air.data[i]! - w[0]!)).toBeLessThan(0.03); expect(Math.abs(a.air.data[i + 1]!)).toBeLessThan(0.03); expect(Math.abs(a.air.data[i + 2]! - w[2]!)).toBeLessThan(0.03); });
}, 120000);

test('the supply and the draught come from laws: free convection over warm water, and cold air that sinks through a hole', () => {
  // (by hand for 47 C under 14 C: the air at the water is 0.14 lighter, Ra / L^3 is 3.8e9 for heat, so Nu / L = 0.14 * 1566 and the speed is that times 2.25e-5)
  expect(freeConvection({ cave: 14, humidity: 0.93, water: 47 }).heat).toBeCloseTo(0.0049, 4); expect(freeConvection({ cave: 14, humidity: 0.9, water: 10 }).mean).toBe(0);
  const d = coldDraught(SETTINGS); expect(d.through).toBeGreaterThan(5); expect(d.falls).toBeGreaterThan(1); expect(d.falls).toBeLessThan(5); expect(coldDraught({ ...SETTINGS, outside: SETTINGS.cave, outsideHumidity: SETTINGS.humidity }).falls).toBe(0);
});
test('settings: a query sets a number, a list and a coarser grid over the same box', () => {
  const s = settingsOf(new URLSearchParams('humidity=0.7&wind=1,0,0&cell=0.35&sharp=1')); expect([s.humidity, s.wind, s.cells, s.side, s.sharp]).toEqual([0.7, [1, 0, 0], [60, 20, 48], 0.35, 1]);
});
test('wind and walker: the gust comes and goes, and the walker crosses the pool at their speed', () => {
  const s = { ...SETTINGS, gust: 5, walk: 2 }, calm = { ...SETTINGS }, by = (t: number): number => windAt(s, t)[0] - windAt(calm, t)[0]; expect(by(4.9)).toBe(0); expect(by(5 + s.gustLong)).toBe(0); expect(Math.max(...Array.from({ length: 50 }, (_, i) => by(5 + i * s.gustLong / 50)))).toBeCloseTo(s.gustBy[0], 2);
  expect(bodyAt(s, 1)).toBeNull(); const at = (t: number): V3 => bodyAt(s, t)!.a; expect(Math.hypot(at(4)[0] - at(3)[0], at(4)[2] - at(3)[2])).toBeCloseTo(s.walkSpeed, 6);
});
test('presets: a query takes one and sets numbers over it, and an unknown name is refused', () => {
  const s = settingsOf(new URLSearchParams('preset=jigoku&humidity=0.7')); expect([s.water, s.humidity, s.vents.length]).toEqual([98, 0.7, 12]); expect(settingsOf(new URLSearchParams('')).vents.length).toBe(0);
  expect(settingsOf(new URLSearchParams('preset=jigoku&vents=')).vents).toEqual([]); expect(() => settingsOf(new URLSearchParams('preset=lake'))).toThrow("no preset 'lake': there are spring, bath, jigoku");
});
test('vents: they blow unevenly about the speed they are given, never inward, and none blows without one', () => {
  const s = settingsOf(new URLSearchParams('preset=jigoku')), l = Array.from({ length: 2000 }, (_, i) => ventsAt(s, i * 0.1)[0]![3]), mean = l.reduce((a, b) => a + b) / l.length;
  expect(Math.min(...l)).toBeGreaterThanOrEqual(-1e-9 - s.vents[3]! * 0.2); expect(Math.abs(mean / s.vents[3]! - 1)).toBeLessThan(0.15); expect(ventsAt(SETTINGS, 3)).toEqual([[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]);
});
test('boiling steam: mixed with the cave\'s air in any share, what condenses leaves just the vapour that the warmed air holds', () => {
  for (const share of [0.03, 0.1, 0.3, 0.6]) { const v = saturation(12) * 0.5, w = v + share * (saturation(99) - v), t = 12 + share * 87, l = num('droplets', t, w); expect(l).toBeGreaterThan(0); expect(Math.abs(w - l - saturation(t + LATENT * l)) / w).toBeLessThan(0.02); }
});
test('a vent: its steam rises, and the air stays finite and slow enough for the step', () => {
  const s: Settings = { ...small, cave: 12, humidity: 0.5 }, a = airOnCpu(s, { vents: [[0, 0, 0.5, 1.2], [0, 0, 0, 0], [0, 0, 0, 0]] as unknown as readonly number[], vent: [87, saturation(99) - 0.5 * saturation(12), 1, 0] }); a.noise.data.fill(0.7); for (let i = 0; i < 20; i++) a.step();
  let fastest = 0, high = 0; a.each((p, i) => { const v = Math.hypot(a.air.data[i]!, a.air.data[i + 1]!, a.air.data[i + 2]!); expect(Number.isFinite(v)).toBe(true); fastest = Math.max(fastest, v); if (a.wet.data[i + 2]! > 0.1) high = Math.max(high, p[1]); }); console.log(`vent: steam up to ${high.toFixed(2)} m, fastest ${fastest.toFixed(2)} m/s`); expect(high).toBeGreaterThan(1.5); expect(fastest).toBeLessThan(12);
}, 120000);
