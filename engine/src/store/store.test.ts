// The store layer against the live page's own code (store.js in the store folder, ENGINE_STORE: the live page's
// copy, the same file as out/lane_mob/src/app/store.js) on the live store. Runs only with the store (tools/store_guard.ts).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { tables, StoreError } from './catalog.ts';
import { decodeHeight, decodePlants, groundAt, plantFiles } from './plants.ts';
import { groundCells, nearestBound } from './ground.ts';
import { fileKind, isHashed, type KindRule } from './kinds.ts';
import type { Catalog, Scene } from './types.ts';
import { STORE } from '../../tools/env.ts';
import { withStore } from '../../tools/store_guard.ts';

if (withStore('store.test')) {
const SITE = STORE + '/';
// the live page's store.js has no types: a module of functions
const OLD = (await import(SITE + 'store.js')) as Record<string, unknown>;
const cat = JSON.parse(readFileSync(SITE + 'assets/catalog.json', 'utf8')) as Catalog;
const scene = JSON.parse(readFileSync(SITE + 'scenes/forest.json', 'utf8')) as Scene;
const old = OLD as unknown as { tables: Function; plantFiles: Function; decodePlants: Function; decodeHeight: Function; groundCells: Function; nearestBound: Function };
const sceneBytes = (p: string, z?: number) => { const b = readFileSync(SITE + 'scenes/' + p); return z ? inflateRawSync(b) : b; };

describe('tables', () => {
  test('equal to the live page tables on the live store', () => {
    const a = tables(cat, scene), b = old.tables(cat, scene);
    expect(JSON.parse(JSON.stringify(a))).toEqual(JSON.parse(JSON.stringify(b)));
    expect(a.files.length).toBeGreaterThan(100);
  });
  test('refuses another format and a missing model', () => {
    expect(() => tables({ ...cat, format: 1 }, scene)).toThrow(StoreError);
    expect(() => tables(cat, { ...scene, models: [...scene.models.slice(0, -1), 'nope/nope'] })).toThrow('no model');
  });
});

describe('scene files', () => {
  const pf = plantFiles(scene);
  test('plant files equal the live page', () => {
    expect(JSON.parse(JSON.stringify(pf))).toEqual(JSON.parse(JSON.stringify(old.plantFiles(scene))));
  });
  test('the far plants and one square decode as the live page decodes them', () => {
    for (const f of [pf[0]!, pf[9]!]) {
      const b = sceneBytes(f.file.p, f.file.z);
      const a = decodePlants(b, f.from, f.span, f.file.p), o = old.decodePlants(b, f.from, f.span, f.file.p);
      expect(a.words.length).toBe(f.count * 2);
      expect(Buffer.from(a.words.buffer).equals(Buffer.from(o.words.buffer))).toBe(true);
      expect(a.runs).toEqual(o.runs);
    }
  });
  test('a square file whose steps lead off it is refused', () => {
    const f = pf[9]!, b = sceneBytes(f.file.p, f.file.z);
    expect(() => decodePlants(b, f.from, 4, 'x')).toThrow('off its square');
  });
  const hb = sceneBytes(scene.height.file.p, scene.height.file.z), h = decodeHeight(hb, scene.height.n);
  test('height map and the ground the camera walks on', () => {
    expect(Buffer.from(h.buffer).equals(Buffer.from(old.decodeHeight(hb, scene.height.n).buffer))).toBe(true);
    const v = scene.views['deep']!, g = groundAt(h, scene, v.pos[0], v.pos[2]);
    expect(g).toBeGreaterThan(scene.height.min); expect(g).toBeLessThan(scene.height.max);
  });
  test('ground cells and the nearest bound equal the live page', () => {
    const a = groundCells(h, scene, 32), o = old.groundCells(h, scene, 32);
    expect(Array.from(a)).toEqual(Array.from(o));
    const P = scene.modelParams[0]!, cyl = [1, 0, 2], cells = [5, 37, 500], eye = [-130, 3, -130];
    expect(nearestBound(cyl, P, cells, a, 32, scene.size, eye)).toBe(old.nearestBound(cyl, P, cells, o, 32, scene.size, eye));
  });
});

}

describe('kinds', () => {
  test('file kinds as the HUD counts them, and hashed names', () => {
    // the live page's naming (main.js kindOf) is the host's rule set, no longer the engine's
    const LIVE: KindRule[] = [[/\.l[01]\.\w+\.bin$/, 'near LODs'], [/^base\./, 'base'], [/^mid\./, 'mid LODs'], [/_d\.\w+\.bin$/, 'detail'], [/^near\./, 'near plants']];
    expect(fileKind('a/shrub_03/base.b6e00ba626.bin', LIVE)).toBe('base');
    expect(fileKind('x/fir.l0.0123456789.bin', LIVE)).toBe('near LODs');
    expect(fileKind('x/fir_c.0123456789.webp', LIVE)).toBe('textures');
    expect(fileKind('x/fir_c.0123456789.webp')).toBe('textures');
    expect(fileKind('a/shrub_03/base.b6e00ba626.bin')).toBe('base.bin');
    expect(isHashed('forest/near.0.0.3b2fd49cc4.bin')).toBe(true);
    expect(isHashed('catalog.json')).toBe(false);
  });
});
