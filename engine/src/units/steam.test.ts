// The steam over warm water (units/steam.ts): its grid, its clock, what a frame with it and without it asks of the GPU (tools/frame-record), and what a document may say of it.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { checkScene, middleOf, reachOf, type SceneDoc, type SteamDoc } from '../store/contract.ts';
import { SCENES } from '../../tools/frame-record/scene.ts';
import { steamScene } from '../../tools/steam_scene.ts';
import { PRESETS, SETTINGS } from '../../tools/steam/settings.ts';
import { airBytesOf, Beat, boxSeen, gridOf, PARTS, rayBytes, RISE, STEAM, STEP, TUNE, VENTED } from './steam.ts';

const around = (a: number, b: number, x = 0, z = 0): [number, number][] => Array.from({ length: 24 }, (_, i) => [x + a * Math.cos(i * Math.PI / 12), z + b * Math.sin(i * Math.PI / 12)]);
const pool = (a: number, b: number, x = 0, z = 0): SteamDoc['pool'] => ({ outline: around(a, b, x, z), height: 0.4 });

describe('the grid', () => {
  test('it covers the pool, the vents and air round them, stands on the water, and has whole workgroups', () => {
    for (const [a, b, vents] of [[3, 2, []], [8.2, 5.6, []], [28, 20, []], [4, 4, [{ at: [9, 1], radius: 0.5, speed: 1 }]]] as const) for (const most of [460_800, 163_840, 65_536]) {
      const g = gridOf({ pool: pool(a, b, 5, -7), vents: vents.map((v) => ({ ...v, at: [v.at[0] + 5, v.at[1] - 7] as const })) }, most), [x, y, z] = g.cells;
      expect(x * y * z).toBeLessThanOrEqual(most); expect([x % 8, y % 8, z % 8]).toEqual([0, 0, 0]); expect(g.low[1]).toBe(0.4); expect(g.side).toBeGreaterThanOrEqual(0.175); expect(y * g.side).toBeGreaterThanOrEqual(7);
      expect(g.low[0]).toBeLessThanOrEqual(5 - a - 2.29); expect(g.low[0] + x * g.side).toBeGreaterThanOrEqual(5 + a + 2.29); expect(g.low[2] + z * g.side).toBeGreaterThanOrEqual(-7 + b + 2.29);
      if (vents.length) expect(g.low[0] + x * g.side).toBeGreaterThanOrEqual(5 + 9.5 + 2.29);
    }
  });
  test('a desktop at 1920 x 1080 holds it all in 32 MB', () => {
    for (const [a, b] of [[3, 2], [8.2, 5.6], [28, 20]] as const) expect(airBytesOf(gridOf({ pool: pool(a, b) }, 460_800)) + rayBytes(1920, 1080)).toBeLessThan(32e6);
  });
  test('the shore of a pool that is no circle', () => {
    const l: [number, number][] = [[1, 1], [5, 1], [5, 3], [1, 3]], m = middleOf(l); expect(m.at[0]).toBeCloseTo(3, 9); expect(m.at[1]).toBeCloseTo(2, 9); expect(m.area).toBe(8);
    expect(reachOf(l, m.at, 1, 0)).toBeCloseTo(2, 9); expect(reachOf(l, m.at, 0, -1)).toBeCloseTo(1, 9); expect(reachOf(l, m.at, Math.SQRT1_2, Math.SQRT1_2)).toBeCloseTo(Math.SQRT2, 9);
  });
  test('the numbers of the noise and of the pressure are those of the trial', () => {
    for (const k of ['warmer', 'swing', 'eddies', 'relax', 'rounds', 'sharp', 'radius', 'uneven', 'noise', 'carried', 'step', 'puffs'] as const) expect([k, TUNE[k]]).toEqual([k, SETTINGS[k]]);
  });
  test('a scene that names its pool alone has the bath of the trial', () => {
    const b = PRESETS['bath']!; expect([STEAM.water, STEAM.air, STEAM.humidity, STEAM.outside.air, STEAM.wind, TUNE.many]).toEqual([b.water!, b.cave!, b.humidity!, b.outside!, b.wind!, b.many!]);
    const j = PRESETS['jigoku']!; expect([VENTED.warm, VENTED.radius, VENTED.uneven]).toEqual([j.ventWarm!, j.radius!, j.uneven!]);
  });
});

test('the box is in the picture where a camera looks at it, and not where it looks away', () => {
  const g = gridOf({ pool: pool(4, 4) }, 460_800), up = [0, 0.6, 0], see = (eye: number[], yaw: number): boolean => boxSeen(g, eye, [Math.sin(yaw), 0, -Math.cos(yaw)], [Math.cos(yaw), 0, Math.sin(yaw)], up);
  expect(see([0, 2, 12], 0)).toBe(true); expect(see([0, 2, 12], Math.PI)).toBe(false); expect(see([0, 2, 12], Math.PI / 2 + 0.4)).toBe(false); expect(see([0, 2, 0], Math.PI)).toBe(true); expect(see([0, 2, 12], 0.7)).toBe(true);
});

describe('the clock of the steam', () => {
  const risen = (): Beat => { const b = new Beat(); while (!b.risen) for (let n = b.next(7.5, false); n > 0; n--) b.did(); return b; }, turn = (b: Beat, t: number, seen = true): number => { const n = b.next(t, seen); for (let i = 0; i < n; i++) b.did(); return n; };
  test('it rises with a step a frame, also with a held clock and out of the picture, and then a held clock holds it', () => {
    const b = risen(); expect(b.steps).toBe(Math.round(RISE / STEP)); for (let i = 0; i < 9; i++) expect(turn(b, 7.5)).toBe(0); expect([b.parts, b.rest]).toEqual([0, 0]);
  });
  test('at 60 pictures a second no picture has more than a part of a step, and the steam keeps the time', () => {
    const b = risen(), from = b.steps; let most = 0; for (let i = 1; i <= 600; i++) most = Math.max(most, turn(b, 7.5 + i / 60)); expect(most).toBe(1); expect(Math.abs((b.steps - from) * STEP + b.rest - 10)).toBeLessThan(1e-6);
  });
  for (const fps of [24, 30, 144]) test(`at ${fps} it keeps the time, with a step a picture at most`, () => {
    const b = risen(), from = b.steps; for (let i = 1; i <= fps * 5; i++) expect(turn(b, 7.5 + i / fps)).toBeLessThanOrEqual(PARTS); expect(Math.abs((b.steps - from) * STEP + b.rest - 5)).toBeLessThan(1e-6);
  });
  test('out of the picture it stops, and a clock that jumps or goes back moves it by a step at most', () => {
    const b = risen(), s = b.steps; for (let i = 1; i < 100; i++) expect(turn(b, 7.5 + i / 60, false)).toBe(0); expect(b.steps).toBe(s);
    turn(b, 500); expect(b.steps - s).toBeLessThanOrEqual(1); const n = b.steps; expect(turn(b, 3)).toBe(0); expect(b.steps).toBe(n); for (let i = 1; i < 60; i++) { turn(b, 3 + i * 0.5); expect(b.rest).toBeLessThanOrEqual(2 * STEP); }
  });
});

describe('what a document may say of the steam', () => {
  const base = JSON.parse(new TextDecoder().decode(SCENES.off.files().get('/scene.json')!)) as SceneDoc, says = (steam: unknown): string[] => checkScene({ ...base, steam } as SceneDoc);
  const P = pool(3, 2);
  test('a pool alone is enough, and each field is taken', () => {
    expect(says({ pool: P })).toEqual([]); expect(checkScene(base)).toEqual([]);
    expect(says({ pool: P, water: 98, air: 12, humidity: 0.4, wind: [0.7, 0, -0.3], churn: 5, thin: 1.5, vents: [{ at: [4, 1], radius: 0.7, speed: 0.6 }], outside: { air: -5, humidity: 0.8, hole: { at: [0, 9, 0], size: [2, 2] } } })).toEqual([]);
  });
  test('a fault is named with its place', () => {
    const one = (steam: unknown, words: string): void => { const l = says(steam); expect(l.length).toBe(1); expect(l[0]).toContain(words); }, vent = { at: [4, 1], radius: 0.5, speed: 1 };
    one(null, 'steam: an object'); one({}, 'steam.pool: {'); one({ pool: { outline: [[0, 0], [1, 1]], height: 0 } }, 'steam.pool: {'); one({ pool: { ...P, depth: 1 } }, 'steam.pool: {');
    one({ pool: { outline: [[0, 0], [0.1, 0], [0, 0.1]], height: 0 } }, 'steam.pool.outline: a surface from'); one({ pool: pool(3, 3, 31, 0) }, 'reaches off the terrain');
    one({ pool: { outline: [[0, 0], [10, 0], [10, 10], [9, 10], [9, 1], [0, 1]], height: 0 } }, 'has to lie in the water');
    one({ pool: P, water: 120 }, 'steam.water: 0 to 100 C, not 120'); one({ pool: P, humidity: '1' }, 'steam.humidity: 0 to 1'); one({ pool: P, wind: [0, 11, 0] }, 'steam.wind'); one({ pool: P, colour: 1 }, 'steam.colour: not a field');
    one({ pool: P, outside: { rain: 1 } }, 'steam.outside.rain: not a field'); one({ pool: P, outside: { hole: { at: [0, 0.5, 0], size: [2, 2] } } }, 'steam.outside.hole');
    one({ pool: P, vents: [vent, vent, vent, vent] }, 'at most 3'); one({ pool: P, vents: [{ ...vent, at: [20, 1] }] }, 'steam.vents[0]: at most 10 m'); one({ pool: P, vents: [vent, { ...vent, radius: 0 }] }, 'steam.vents[1]: {');
  });
});

test('the small scene of tools/steam_scene.ts is a valid document, and its files are there', () => {
  const dir = 'out/steam-scene-test'; try { const d = steamScene(dir); expect(checkScene(d)).toEqual([]); expect(d.steam!.pool.outline.length).toBe(32); for (const f of ['steam.scene.json', d.terrain.height.file.p, 'catalog.json', d.geometry!.index]) expect(existsSync(`${dir}/${f}`)).toBe(true); } finally { rmSync(dir, { recursive: true }); }
}, 60000);

describe('the frame', () => {
  const PROGRAMS = 'out/site/programs.json', absent = !existsSync(PROGRAMS); if (absent && !process.env['CI']) console.log(`programs absent: no engine/${PROGRAMS}, so the frame with steam is not looked at`);
  test('a scene without steam has nothing of it: no buffer, texture, pipeline or pass', () => { for (const s of ['on', 'off']) expect(readFileSync(`tools/frame-record/golden/${s}.txt`, 'utf8').toLowerCase()).not.toContain('steam'); });
  if (!absent || process.env['CI']) test('with steam: its step, then its rays, and its picture after the light in the air and before the picture chain', () => {
    const out = 'out/frame-record/steam.txt'; mkdirSync('out/frame-record', { recursive: true }); rmSync(out, { force: true });
    const r = Bun.spawnSync([process.execPath, 'tools/frame-record/run.ts', 'steam', out, '6', '--all'], { stdout: 'pipe', stderr: 'pipe' }); if (r.exitCode !== 0) throw new Error(`the run failed: ${r.stdout.toString()}${r.stderr.toString()}`);
    const last = readFileSync(out, 'utf8').split('-- frame').at(-1)!, order = ['steam carry', 'steam settle', 'steam split', 'steam red', 'steam black', 'steam project', 'steam shade', 'steam march', 'steam resolve', 'steam first'], at = order.map((n) => last.indexOf(`Pipeline(${n}`));
    expect(at.every((i) => i > 0)).toBe(true); expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(last.lastIndexOf('Pipeline(air ')).toBeGreaterThan(0); expect(last.lastIndexOf('Pipeline(air ')).toBeLessThan(at[0]!); expect(last.indexOf('Pipeline(post ')).toBeGreaterThan(at.at(-1)!);
  }, 60000);
});
