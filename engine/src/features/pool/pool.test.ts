// Still water (docs/pool.md): the field of a scene, the ripples, when a pool is in view, and which depth each pass reads.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkScene, LIMITS } from '../../store/contract.ts';
import { order, type PassDecl } from '../../frame/graph.ts';
import { inView, LOOKS, poolBytes } from './pool.ts';
import { phaseAt, speedOf, wavesOf } from './waves.ts';

// Verifies: Design 0115.1
describe('the field `pools` of a scene', () => {
  const faults = (pools: unknown): string => checkScene({ pools }).filter((x) => x.startsWith('pools')).join('; ');
  const POOL = { at: [-2.4, 0, -9.6], size: [20.8, 15.6], absorb: [0.47, 0.06, 0.03], scatter: [0.02, 0.05, 0.05], ripple: { height: 0.002, length: 0.4 } };
  test('takes the example of the record, and a pool of a place and a size alone', () => {
    expect(faults([POOL])).toBe(''); expect(faults([{ at: [0, -3, 0], size: [1, 1] }])).toBe(''); expect(faults([POOL, POOL, POOL, POOL])).toBe(''); expect(faults([{ ...POOL, ripple: { height: 0 } }])).toBe('');
  });
  test('refuses each wrong form with the name of the field', () => {
    const wrong = (more: object): string => faults([{ ...POOL, ...more }]);
    expect(faults({})).toBe('pools: a list of at most 4 pools'); expect(faults([POOL, POOL, POOL, POOL, POOL])).toBe('pools: a list of at most 4 pools'); expect(faults([3])).toBe('pools[0]: an object');
    expect(wrong({ at: [0, 0] })).toBe('pools[0].at: [x, y, z] in metres, the middle of the surface');
    for (const size of [[0, 4], [4, -1], [4], undefined]) expect(wrong({ size })).toBe('pools[0].size: [x, z] in metres, each over 0');
    expect(wrong({ absorb: [0.4, -0.1, 0] })).toBe('pools[0].absorb: [r, g, b] a metre, each 0 or more'); expect(wrong({ scatter: 0.1 })).toBe('pools[0].scatter: [r, g, b] a metre, each 0 or more');
    expect(wrong({ ripple: { height: -0.001 } })).toBe('pools[0].ripple.height: metres, 0 or more, not -0.001'); expect(wrong({ ripple: { length: 0 } })).toBe('pools[0].ripple.length: metres, over 0, not 0');
    expect(wrong({ ripple: 1 })).toBe('pools[0].ripple: { height, length } in metres'); expect(wrong({ ripple: { speed: 1 } })).toBe('pools[0].ripple.speed: not a field of it (height, length)');
    expect(wrong({ foam: 1 })).toBe('pools[0].foam: not a field of a pool (at, size, absorb, scatter, ripple)');
  });
  test('has the same fields and the same most in the JSON schema', () => {
    const s = (JSON.parse(readFileSync(join(import.meta.dir, '../../../docs/scene.schema.json'), 'utf8')) as { properties: { pools: { maxItems: number; items: { required: string[]; properties: Record<string, { properties?: object }> } } } }).properties.pools;
    expect(s.maxItems).toBe(LIMITS.pools); expect(Object.keys(s.items.properties)).toEqual(Object.keys(POOL)); expect(s.items.required).toEqual(['at', 'size']); expect(Object.keys(s.items.properties['ripple']!.properties!)).toEqual(['height', 'length']);
  });
});

// Verifies: Design 0115.2
describe('the ripples', () => {
  test('have the standard deviation of height that the scene asks for, and the longest its length', () => {
    for (const n of [3, 4, 6]) {
      const w = wavesOf(0.002, 0.4, n, 1); expect(w.length).toBe(n); expect(Math.sqrt(w.reduce((s, x) => s + x.crest ** 2 / 2, 0))).toBeCloseTo(0.002, 9);
      expect(2 * Math.PI / Math.hypot(w[0]!.kx, w[0]!.kz)).toBeCloseTo(0.4, 9); expect(wavesOf(0, 0.4, n, 1).every((x) => x.crest === 0)).toBe(true);
    }
  });
  test('go with the speed of a wave of their length: the least of all is 23 cm/s, at 17 mm', () => {
    const pace = (length: number): number => { const k = 2 * Math.PI / length; return speedOf(k) / k; };
    expect(pace(0.0171)).toBeCloseTo(0.231, 2); expect(pace(0.012)).toBeGreaterThan(pace(0.0171)); expect(pace(0.03)).toBeGreaterThan(pace(0.0171)); expect(pace(1)).toBeCloseTo(Math.sqrt(9.81 / (2 * Math.PI)), 2);
    const w = wavesOf(0.002, 0.4, 6, 1)[2]!; expect(phaseAt(w, 0)).toBe(w.phase); const late = phaseAt(w, 3 * 86400); expect(late).toBeGreaterThanOrEqual(0); expect(late).toBeLessThan(2 * Math.PI);
  });
});

// Verifies: Design 0115.6
test('a phone walks over no picture, and each lesser tier has fewer steps and waves', () => {
  expect(LOOKS.phone.steps).toBe(0); expect(LOOKS.desktop.steps).toBeGreaterThan(LOOKS.laptop.steps); expect(LOOKS.desktop.waves).toBeGreaterThan(LOOKS.laptop.waves); expect(LOOKS.laptop.waves).toBeGreaterThan(LOOKS.phone.waves);
});
test('its targets take at most 32 MB at 1920 x 1080 with the temporal filter', () => { expect(poolBytes(1920 * 1080, 1, 4, true)).toBeLessThan(32e6); });

// Verifies: Design 0115.3
test('a pool is in view when a part of its rectangle may be, also with each corner outside', () => {
  // an eye at 0 that looks along -z, 45 degrees to each side, depth 0..1 from 0.15 m on
  const vp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -0.15, 0], flat = (x: number, y: number, z: number, h: number): number[] => [-h, -h, h, -h, h, h, -h, h].flatMap((v, i, l) => (i % 2 ? [] : [x + v, y, z + l[i + 1]!]));
  expect(inView(flat(0, -1, -5, 1), 1, vp)).toBe(true); expect(inView(flat(0, -1, 5, 1), 1, vp)).toBe(false); expect(inView(flat(9, -1, -5, 1), 1, vp)).toBe(false); expect(inView(flat(0, -1, 0, 200), 1, vp)).toBe(true);
  expect(inView([...flat(9, -1, -5, 1), ...flat(0, -1, -5, 1)], 2, vp)).toBe(true); expect(inView([...flat(9, -1, -5, 1), ...flat(0, -1, -5, 1)], 1, vp)).toBe(false);
});
describe('the passes', () => {
  const P = (name: string, reads: string[], writes: string[]): PassDecl => ({ name, kind: 'render', reads, writes, optional: true });
  test('that draw over one picture keep the order they are declared in', () => {
    const l = [P('show', ['light'], ['canvas']), P('main', [], ['light', 'depth']), P('late', ['depth'], ['light']), P('body', ['light', 'depth'], ['light', 'surface']), P('air', ['light', 'surface'], ['light']), P('mirror', ['light', 'surface'], ['light'])];
    expect(order(l)).toEqual(['main', 'late', 'body', 'air', 'mirror', 'show']); expect(order(l, new Set(['air']))).toEqual(['main', 'late', 'body', 'mirror', 'show']);
    expect(() => order([P('a', ['x'], ['y']), P('b', ['y'], ['x'])])).toThrow('cycle');
  });

  const record = (scene: string): string => readFileSync(join(import.meta.dir, `../../../tools/frame-record/golden/${scene}.txt`), 'utf8');
  // The golden record of a scene with a pool: in each frame, which depth the draws of the scene wrote, which one got the water, and who reads which
  const text = record('pool').split('\n'), starts = text.flatMap((l, i) => (l.startsWith('-- frame') ? [i] : [])), frames = starts.map((at, k) => text.slice(at, starts[k + 1])).filter((f) => f.length > 20).map((lines) => {
    const main = /depthStencilAttachment:\{view:view\((texture\([^)]*\)(?:#\d+)?) \{\}\) depthLoadOp:clear/.exec(lines.find((l) => l.includes('clearValue:[0 0 0 1]} {view:') && l.includes('depthLoadOp:clear')) ?? '')?.[1];
    return { lines, main, surface: lines.map((l) => /copyTextureToTexture \{texture:([^}]+)\}, \{texture:([^}]+)\}/.exec(l)).find((m) => m?.[1] === main)?.[2] };
  }).filter((f) => f.main !== undefined);
  /** in each frame: whether what a pass is bound with holds the depth without the water, and the one with it */
  const depths = (pass: RegExp): string[] => frames.flatMap(({ lines, main, surface }) => {
    const group = lines.map((l) => (pass.test(l) ? /setBindGroup 0, (bindGroup\(.*\)(?:#\d+)?)$/.exec(l)?.[1] : undefined)).find((g) => g !== undefined); if (!group) return [];
    const made = text.filter((l) => l.startsWith('device().createBindGroup') && l.endsWith(`-> ${group}`)).at(-1), has = (t: string): boolean => made!.includes(`view(${t} `); if (!made) return [];   // (one of a run of like calls, which the record folds)
    return [`${has(main!) ? 'depth' : ''}${has(surface!) ? 'surface' : ''}`];
  });
  test('draw the water into a depth of its own, which the air and the picture chain read', () => {
    expect(frames.length).toBeGreaterThan(4); for (const f of frames) { expect(f.surface).toBeDefined(); expect(f.surface).not.toBe(f.main); }
    const last = frames.at(-1)!; expect(last.lines.some((l) => l.includes('label:pool body') && l.includes(`depthStencilAttachment:{view:view(${last.surface} `))).toBe(true);
    for (const pass of [/bindGroup\(air one\)/, /renderPass\(filter\)\.setBindGroup/]) { const d = depths(pass); expect(d.length).toBeGreaterThan(0); expect(d.at(-1)).toBe('surface'); }
  });
  test('leave the culling and `contact` the depth without the water', () => {
    for (const pass of [/bindGroup\(contact first\)/, /bindGroup\(pyramid (?:keep|level 0)\)/, /bindGroup\(pool\)/]) { const d = depths(pass); expect(d.length).toBeGreaterThan(0); expect(new Set(d)).toEqual(new Set(['depth'])); }
  });
  test('put the mirror over the picture with the air in it, against the water', () => {
    const { lines, surface } = frames.at(-1)!, at = (part: string): number => lines.findIndex((l) => l.includes(part)), body = at('label:pool body'), air = at('label:air picture'), mirror = at('label:pool mirror');
    expect(body).toBeGreaterThan(0); expect(air).toBeGreaterThan(body); expect(mirror).toBeGreaterThan(air); expect(at('label:filter')).toBeGreaterThan(mirror); expect(lines[mirror]).toContain(`depthStencilAttachment:{view:view(${surface} `);
    expect(lines.slice(air, mirror).some((l) => l.includes('copyTextureToTexture'))).toBe(true);
  });
  test('of a scene without a pool are not there, and nothing is made for them', () => {
    for (const scene of ['on', 'off']) expect(/pool (body|mirror|level|values)|module\(pool\)/.test(record(scene))).toBe(false);
  });
});
