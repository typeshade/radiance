// The scene contract: both shipped scene documents hold (schema, rules, store, own files), and broken copies
// are caught by the layer that should catch them.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFile, schemaFaults } from '../../tools/check_scene.ts';
import { checkScene } from './contract.ts';

import { siteScenes } from '../../tools/env.ts';
import { withStore } from '../../tools/store_guard.ts';

// the scene documents tools/make_scenes.ts writes into engine/out/site/scenes (made here when not there)
if (withStore('contract.test')) {
const s = siteScenes(), SCENES = 'dir' in s ? s.dir : '';

test('the forest and the patch scene hold', () => {
  expect(checkFile(join(SCENES, 'forest.scene.json'))).toEqual([]);
  expect(checkFile(join(SCENES, 'patch.scene.json'))).toEqual([]);
});

test('broken documents are caught', () => {
  const d = JSON.parse(readFileSync(join(SCENES, 'patch.scene.json'), 'utf8'));
  expect(schemaFaults({ ...d, format: 'engine-scene/2' }).length).toBeGreaterThan(0);
  expect(schemaFaults({ ...d, extra: 1 })).toEqual(['$.extra: not in the contract']);
  expect(schemaFaults({ ...d, instances: [{ kind: 'scatter', meshes: [0], count: 1.5, seed: 1, area: [0, 0, 1, 1] }] }).length).toBeGreaterThan(0);
  // rules the schema cannot say
  expect(checkScene({ ...d, firstView: 'nowhere' })).toContain('firstView: "nowhere" is not the name of a view (patch, above)');
  expect(checkScene({ ...d, exposure: { fixed: 1.5 } })).toEqual([]); expect(checkScene({ ...d, exposure: { min: 1, max: 4, stops: -0.5, share: 0.7, local: { shade: 0.5, detail: 1 } } })).toEqual([]);
  expect(checkScene({ ...d, geometry: { index: 'geo.json', slots: 1536 } })).toEqual([]);
  for (const slots of [0, 1.5, 5000]) expect(checkScene({ ...d, geometry: { index: 'geo.json', slots } }).join()).toContain('geometry.slots');
  for (const exposure of [{ fixed: 0 }, { min: 4, max: 1 }, { stops: Number.NaN }, { share: 1.1 }, { local: { shade: 1 } }, { local: { dark: 1 } }]) expect(checkScene({ ...d, exposure }).join()).toContain('exposure');
  expect(checkScene({ ...d, instances: [{ kind: 'list', items: [[9, 0, 0, 0, 0, 0]] }] }).length).toBeGreaterThan(0);
});
}
