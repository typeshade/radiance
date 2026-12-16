// The fourth verifier's broken scenes (out/ver_engine4/site3/scenes, copied to src/store/fixtures): each is caught
// with a message that names the fault, the rules run even when the shape fails, and the scene with three grounds
// (1 to 4 are the contract since B2) holds.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFile, schemaFaults } from '../../tools/check_scene.ts';
import { checkAgainstStore, checkScene, LIMITS, type SceneDoc } from './contract.ts';

const FIX = join(import.meta.dir, 'fixtures');
import { STORE } from '../../tools/env.ts';
import { withStore } from '../../tools/store_guard.ts';

if (withStore('fixtures.test')) {
const CAT = JSON.parse(readFileSync(STORE + '/assets/catalog.json', 'utf8'));
const doc = (n: string) => JSON.parse(readFileSync(join(FIX, n + '.json'), 'utf8')) as SceneDoc;
const all = (n: string) => { const d = doc(n), r = checkScene(d); return [...schemaFaults(d).map((f) => 'schema ' + f), ...r.map((f) => 'contract ' + f), ...(r.length ? [] : checkAgainstStore(d, CAT).map((f) => 'store ' + f))]; };

test('the third scene and the one with three grounds hold', () => {
  expect(all('third.scene')).toEqual([]);
  expect(all('b2_three_grounds')).toEqual([]);
  expect(readFileSync(join(FIX, 'third_h.bin')).length).toBe(2 * 64 * 64);
});

test('each broken scene is caught with its own message', () => {
  expect(all('b1_mesh_oob')).toEqual(["contract instances[0].items[420]: mesh 7 is not one of the scene's 4 meshes (0..3)"]);
  expect(all('b3_unknown_model')).toEqual(['store meshes[1]: the store has no model boulder_01/boulder_99']);
  expect(all('b4_height_bytes')).toEqual(['contract terrain.height.file: 9999 B; 64 x 64 heights of 16 bits are 8192 B']);
  const b5 = all('b5_offterrain_and_hugecount');
  expect(b5).toContain('contract instances[0].items[420]: (x 5000, z -9000) lies off the terrain (|x|, |z| <= 128 m)');
  expect(b5).toContain(`contract instances[1].count: 200000000; at most ${LIMITS.inline} instances written out or by rules in a scene`);
  expect(b5).toContain('contract instances[1].area: [-1000000, -1000000, 1000000, 1000000] reaches off the terrain (|x|, |z| <= 128 m)');
  // the schema fails and the rules still speak: the missing parameter and the view that is not there
  const b6 = all('b6_firstview_missing_param');
  expect(b6).toContain('schema $.meshes[0].params.sway: required');
  expect(b6).toContain('contract meshes[0].params: sway missing or not a number');
  expect(b6).toContain('contract firstView: "nope" is not the name of a view (v1, v2)');
  expect(all('b7_2000_meshes')).toContain(`contract meshes: 1100; at most ${LIMITS.meshes} (an instance names its mesh in 10 bits)`);
});

test('the checker (tools/check_scene.ts checkFile) reports the schema and the rules together', () => {
  const b6 = checkFile(join(FIX, 'b6_firstview_missing_param.json'));
  expect(b6).toContain('schema $.meshes[0].params.sway: required');
  expect(b6).toContain('contract firstView: "nope" is not the name of a view (v1, v2)');
  const b5 = checkFile(join(FIX, 'b5_offterrain_and_hugecount.json'));
  expect(b5).toContain('contract instances[0].items[420]: (x 5000, z -9000) lies off the terrain (|x|, |z| <= 128 m)');
  expect(b5).toContain(`contract instances[1].count: 200000000; at most ${LIMITS.inline} instances written out or by rules in a scene`);
  expect(b5).toContain(`schema $.instances[1]: matches none of the forms; the nearest says: $.instances[1].count: must be <= ${LIMITS.inline}`);
  expect(checkFile(join(FIX, 'b7_2000_meshes.json'))).toContain(`contract meshes: 1100; at most ${LIMITS.meshes} (an instance names its mesh in 10 bits)`);
  // a ground that is no string, beside a count that holds
  const d = doc('third.scene');
  expect(checkScene({ ...d, terrain: { ...d.terrain, grounds: ['a', 3 as unknown as string] } })).toEqual(['terrain.grounds[1]: a ground asset id (a string), not 3']);
});

test('more limits: grounds, the weight map, the height samples', () => {
  const d = doc('third.scene');
  expect(checkScene({ ...d, terrain: { ...d.terrain, grounds: [] } })).toContain(`terrain.grounds: 1 to ${LIMITS.grounds} ground asset ids (has 0)`);
  expect(checkScene({ ...d, terrain: { ...d.terrain, grounds: ['a', 'b', 'c', 'd', 'e'] } })).toContain(`terrain.grounds: 1 to ${LIMITS.grounds} ground asset ids (has 5)`);
  expect(checkScene({ ...d, terrain: { ...d.terrain, mix: { layers: [{}, {}] } } })).toContain('terrain.mix.layers: one rule per ground (4)');
  expect(checkScene({ ...d, terrain: { ...d.terrain, mix: { layers: [{}, { map: 0 }, {}, {}] } } })).toContain('terrain.mix.layers[1].map: a channel of the weight map (it has 0)');
  expect(checkScene({ ...d, terrain: { ...d.terrain, mix: { layers: [{}, {}, {}, {}], map: { file: { p: 'm.bin', n: 10 }, n: 4, channels: 1 } } } })).toContain('terrain.mix.map.file: 10 B; 4 x 4 texels of 1 B are 16 B');
  expect(checkScene({ ...d, terrain: { ...d.terrain, height: { ...d.terrain.height, n: 9000 } } })[0]).toContain('terrain.height: { file, n: a whole number 2..8192');
  // grounds of different sizes cannot share the array texture
  const sizes = Object.entries(CAT.assets as Record<string, { kind: string; materials: { size: number }[] }>).filter(([, a]) => a.kind === 'ground');
  const odd = sizes.find(([, a]) => a.materials[0]!.size !== sizes[0]![1].materials[0]!.size);
  if (odd) expect(checkAgainstStore({ ...d, terrain: { ...d.terrain, grounds: [sizes[0]![0], odd[0]] } }, CAT).join(' ')).toContain('a terrain\'s grounds share one size');
  else expect(checkAgainstStore({ ...d, terrain: { ...d.terrain, grounds: sizes.slice(0, 2).map(([k]) => k) } }, CAT)).toEqual([]);
});
}
