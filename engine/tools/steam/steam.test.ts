// The physics of the steam trial (lib-steam.shade.ts) against tables, and a step of its air (sim.shade.ts) on the CPU: what is in the air stays in it, warm air rises, and
// there is steam only where the air holds more water than it can keep as vapour.
// usage (from engine/): bun test tools/steam
import { expect, test } from 'bun:test';
import { shaderFns } from '../shader_cpu.ts';
import { airOnCpu } from './cpu.ts';
import { bodyAt, saturation, SETTINGS, settingsOf, windAt, type Settings, type V3 } from './settings.ts';

const lib = shaderFns('../tools/steam/lib-steam'), num = (f: string, ...a: unknown[]): number => lib[f]!(...a) as number;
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

const small: Settings = { ...SETTINGS, low: [-2, 0, -2], cells: [16, 20, 16], side: 0.25, humidity: 0.8 };
/** a round body of air, `r` metres large at the height y: by the middle's K and g/m3 above the cave */
function parcel(s: Settings, warm: number, wet: number, y = 2, r = 0.6) {
  const a = airOnCpu(s); a.each((p, i) => { const k = Math.exp(-(p[0] ** 2 + (p[1] - y) ** 2 + p[2] ** 2) / (r * r)); if (k > 0.002) { a.wet.data[i] = warm * k; a.wet.data[i + 1] = wet * k; } });
  const sum = (c: number): number => { let t = 0; a.each((_, i) => { t += a.wet.data[i + c]!; }); return t; }, height = (): number => { let t = 0, m = 0; a.each((p, i) => { const w = a.wet.data[i]!; t += w * p[1]; m += w; }); return t / m; };
  const most = (c: number): number => { let t = 0; a.each((_, i) => { t = Math.max(t, a.wet.data[i + c]!); }); return t; };
  return { a, sum, height, most, step: (n: number): void => { for (let i = 0; i < n; i++) a.step(); } };
}
test('a warm parcel rises, about as fast as its lift allows, and keeps its heat and water', () => {
  const p = parcel(small, 6, 0), h0 = p.height(), t0 = p.sum(0); p.step(30); const h1 = p.height(); p.step(30); const h2 = p.height(), speed = h2 - h1;
  // At the start a round parcel has to push as much air again as half its own aside, and the heat meets, by its own weight, 2^-1.5 of the lift of the middle
  const push = 9.81 * 6 / 287.15 * 2 ** -1.5 / 1.5, meant = push * 1.5; console.log(`rise ${speed.toFixed(3)} m/s, meant ${meant.toFixed(3)}, heat ${(p.sum(0) / t0 - 1).toFixed(4)}`);
  expect(h1).toBeGreaterThan(h0); expect(Math.abs(speed / meant - 1)).toBeLessThan(0.25);
  expect(Math.abs(p.sum(0) / t0 - 1)).toBeLessThan(0.03);
}, 120000);
test('water: with no source and none at the border, 40 steps keep the sum to 2 %', () => {
  const p = parcel(small, 3, 6), w0 = p.sum(1); p.step(40); console.log(`water ${(p.sum(1) / w0 - 1).toFixed(4)}`); expect(Math.abs(p.sum(1) / w0 - 1)).toBeLessThan(0.02);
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

test('settings: a query sets a number, a list and a coarser grid over the same box', () => {
  const s = settingsOf(new URLSearchParams('humidity=0.7&wind=1,0,0&cell=0.5&sharp=1')); expect([s.humidity, s.wind, s.cells, s.side, s.sharp]).toEqual([0.7, [1, 0, 0], [48, 28, 48], 0.5, true]);
});
test('wind and walker: the gust comes and goes, and the walker crosses the pool at their speed', () => {
  const s = { ...SETTINGS, gust: 5, walk: 2 }, calm = { ...SETTINGS }, by = (t: number): number => windAt(s, t)[0] - windAt(calm, t)[0]; expect(by(4.9)).toBe(0); expect(by(5 + s.gustLong)).toBe(0); expect(Math.max(...Array.from({ length: 50 }, (_, i) => by(5 + i * s.gustLong / 50)))).toBeCloseTo(s.gustBy[0], 2);
  expect(bodyAt(s, 1)).toBeNull(); const at = (t: number): V3 => bodyAt(s, t)!.a; expect(Math.hypot(at(4)[0] - at(3)[0], at(4)[2] - at(3)[2])).toBeCloseTo(s.walkSpeed, 6);
});
