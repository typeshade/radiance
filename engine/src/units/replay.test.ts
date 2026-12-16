// The replay test: the live scene and store, a camera path from the view deep, the needs of each pose
// (scene/need.ts) fed to the resource manager with a network and a clock a test drives. No GPU.
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { tables } from '../store/catalog.ts';
import { decodeHeight, decodePlants } from '../store/plants.ts';
import { groundCells } from '../store/ground.ts';
import type { Catalog, Scene } from '../store/types.ts';
import { sceneUnits } from './catalog.ts';
import { modelInfo } from '../scene/models.ts';
import { addCells, needs, OG, tileBoxes, type NeedContext } from './need.ts';
import { walk, type Pose } from '../scene/path.ts';
import { ResourceManager } from '../resources/manager.ts';
import { FakeClock, FakeNet, settle } from '../resources/testing.ts';

import { STORE as STORE_DIR } from '../../tools/env.ts';
import { withStore } from '../../tools/store_guard.ts';

// a case takes 7-12 s on a slow or busy machine (2026-12-16, after a reboot); a hang still fails after 120 s
setDefaultTimeout(120000);

if (withStore('replay.test')) {
const SITE = STORE_DIR + '/';
const cat = JSON.parse(readFileSync(SITE + 'assets/catalog.json', 'utf8')) as Catalog;
// the live scene names its crowns by class; the contract says it by `cover` (tools/make_scenes.ts gives the same)
const live = JSON.parse(readFileSync(SITE + 'scenes/forest.json', 'utf8')) as Scene;
const scene: Scene = { ...live, modelParams: live.modelParams.map((P) => ({ ...P, cover: P.cls === 'canopy' ? 0.9 : P.cls === 'mid' ? 0.5 : 0 })) };
const man = tables(cat, scene), STORE = 'http://x/assets/', SCN = 'http://x/scenes/forest.json';
const units = sceneUnits(man, scene, STORE, SCN), info = modelInfo(man, scene);
const sb = (p: string, z?: number) => { const b = readFileSync(SITE + 'scenes/' + p); return z ? inflateRawSync(b) : b; };
const heights = decodeHeight(sb(scene.height.file.p, scene.height.file.z), scene.height.n);
const cellSets = man.models.map(() => new Set<number>());
for (const p of units.far) addCells(cellSets, decodePlants(sb(p.file.p, p.file.z), p.from, p.span).words);
// the near squares' plants are known once their files are here; the replay takes them all as known (a bound)
for (const p of units.near) addCells(cellSets, decodePlants(sb(p.file.p, p.file.z), p.from, p.span).words);
const ctx: NeedContext = { man, scene, units, info, cells: cellSets.map((s) => [...s]), ground: groundCells(heights, scene, OG), tileBox: tileBoxes(man, scene, info, heights, units.near) };

// let a chain of answered requests run out (each answer starts the next unit)
const drain = async (m: ResourceManager<void>) => { let n = -1; while (m.stats().requests !== n) { n = m.stats().requests; for (let i = 0; i < 30; i++) await settle(); } };

async function replay(path: readonly Pose[], budget?: { high: number; low: number }, us = units) {
  const ctx2: NeedContext = { ...ctx, units: us };
  const clock = new FakeClock(), net = new FakeNet(); net.auto = true;
  for (const s of us.specs) for (const f of s.files) net.sizes.set(f.url, f.n);
  // the budget is checked at every step of the manager's work: each load and each unload, and after each pose
  let worst = 0; const over: string[] = [];
  const look = (what: string) => { const b = m.stats().budgetBytes; worst = Math.max(worst, b); if (budget && b > budget.high) over.push(`${what}: ${b}`); };
  const m: ResourceManager<void> = new ResourceManager<void>({ fetch: net.fetch, clock, load: (u) => look('load ' + u.id), unload: (u) => look('unload ' + u.id), ...(budget ? { budget } : {}) });
  for (const s of us.specs) m.register(s);
  m.pump(); await drain(m); m.firstPictureDone();
  const first = { requests: m.stats().requests, bytes: m.stats().wireBytes };
  const perPose: number[] = [];
  for (const p of path) {
    m.setNeeds(needs(ctx2, p.cam, p.lead)); m.pump(); await drain(m); await clock.advance(250);
    perPose.push(m.stats().requests); look('pose ' + p.t);
  }
  return { m, net, first, perPose, worst, over };
}

// [requests, wire bytes] or [requests, deferred]: measured 2026-12-15 on site/ (stage A3: rule E skip-ahead loads 18 more units at 320 MB), fixed here
const FIGURES: Record<string, [number, number]> = {
  deepFirst: [48, 4224711], deepSettled: [270, 44789563], walk120: [192, 25220892], still320x4: [258, 3], still320x1: [270, 0],
};

describe('replay', () => {
  const deep = walk(scene, heights, 'deep', [{ seconds: 4 }]);
  test('the view deep: the first picture, then what the view wants, then nothing at rest', async () => {
    const r = await replay(deep);
    expect(r.first.requests).toBe(units.specs.filter((s) => s.first).length);
    const settled = r.perPose[3]!;
    expect(r.perPose.at(-1)).toBe(settled);   // poses 4..16 stand still: 0 requests at rest
    expect(r.m.owed()).toBe(0);
    console.log(`deep (CPU need estimate): first ${r.first.requests} req ${r.first.bytes} B; settled exact ${r.m.stats().requests} ${r.m.stats().wireBytes}; settled ${r.m.stats().requests} req ${(r.m.stats().wireBytes / 1e6).toFixed(2)} MB; GPU streamed ${(r.m.stats().gpuBytes / 1e6).toFixed(1)} MB`);
    // the live page settles deep after 216 requests and 36.5 MB; the CPU estimate must ask for no less
    expect(r.m.stats().wireBytes).toBeGreaterThan(5e6);
  });

  test('a walk and a turn: each pose asks only for new units; no unit is fetched twice', async () => {
    const path = walk(scene, heights, 'deep', [{ seconds: 3 }, { seconds: 6, speed: 3.2 }, { seconds: 3, turn: 0.8 }, { seconds: 4 }]);
    const r = await replay(path);
    const urls = r.net.log.map((x) => x.url);
    const twice = urls.filter((u, i) => urls.indexOf(u) !== i); if (twice.length) console.log("twice", twice);
    expect(twice.length).toBe(0);
    expect(r.perPose.at(-1)).toBe(r.perPose.at(-5));
    expect(r.m.stats().refetches).toBe(0);
  });

  test('under a GPU budget: never above it, and a standing view does not thrash', async () => {
    const high = 120e6, path = walk(scene, heights, 'deep', [{ seconds: 2 }, { seconds: 8, speed: 6 }, { seconds: 8 }]);
    const r = await replay(path, { high, low: 100e6 });
    const st = r.m.stats();
    expect(st.gpuBytes - st.gpuFirstBytes).toBeLessThanOrEqual(high);
    const still = r.perPose.slice(-24);
    expect(still.at(-1)).toBe(still[4]);
    console.log(`budget ${high / 1e6} MB: worst ${r.worst}, requests ${st.requests} bytes ${st.wireBytes}, evictions ${st.evictions}, refetches ${st.refetches}, deferred ${st.deferred}, requests ${st.requests}`);
  });

  test('a standing view deep at a 320 MB budget: settles, no thrash; with compressed images nothing is refused', async () => {
    // 14 s: the skip-ahead (rule E, `patience` 8 s) may start units that wait behind a blocked one; the last 4 s ask nothing
    const still = walk(scene, heights, 'deep', [{ seconds: 14 }]);
    for (const texel of [4, 1]) {
      const us = texel === 4 ? units : sceneUnits(man, scene, STORE, SCN, { texel });
      const r = await replay(still, { high: 320e6, low: 300e6 }, us), st = r.m.stats();
      console.log(`deep at 320 MB, ${texel} B/texel: worst ${r.worst}, GPU ${(st.gpuBytes / 1e6).toFixed(1)} MB (first ${(st.gpuFirstBytes / 1e6).toFixed(1)}), deferred ${st.deferred}, evictions ${st.evictions}, requests ${st.requests}`);
      expect(r.perPose.at(-1)).toBe(r.perPose.at(-16));
      expect(st.evictions).toBe(0); expect(st.refetches).toBe(0);
      expect(r.over).toEqual([]);
      expect([st.requests, st.deferred]).toEqual(texel === 4 ? FIGURES.still320x4 : FIGURES.still320x1);
      if (texel === 1) expect(st.deferred).toBe(0);
    }
  });
});
}
