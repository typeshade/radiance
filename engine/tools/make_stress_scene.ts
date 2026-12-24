// A synthetic scene for the budget (stage B2, step 2): every mesh of the forest's document scattered over the whole
// terrain by rules, so a flight over it wants every model's geometry (the store's 41.9 MB of vertices and indices)
// and its images. Run at a budget whose streamed room is a quarter of that geometry, it shows the bound holds when
// the geometry the view could want is 4x what fits. Writes <dir>/scenes/stress.scene.json (default engine/out/site).
// usage (from engine/): bun tools/make_stress_scene.ts [site dir] [instances a mesh, default 200]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { checkScene, type SceneDoc } from '../src/store/contract.ts';
import { SITE, siteScenes } from './env.ts';

const s = siteScenes(); if ('absent' in s) { console.log(s.absent); process.exit(1); }
const dir = (process.argv[2] ?? SITE).replace(/\\/g, '/'), per = Number(process.argv[3] ?? 200);
const forest = JSON.parse(readFileSync(s.dir + '/forest.scene.json', 'utf8')) as SceneDoc;
const half = forest.terrain.size / 2 - 2;
const doc = {
  ...forest, name: 'stress',
  // the forest's own files (height, weight map) are named relative to scenes/: the same folder here
  instances: forest.meshes.map((_m, i) => ({ kind: 'scatter' as const, meshes: [i], count: per, seed: 1000 + i, area: [-half, -half, half, half] as [number, number, number, number] })),
} as unknown as SceneDoc;
const faults = checkScene(doc);
if (faults.length) { console.log(faults.join('\n')); process.exit(1); }
mkdirSync(dir + '/scenes', { recursive: true });
const text = JSON.stringify(doc);
writeFileSync(dir + '/scenes/stress.scene.json', text);
console.log(`stress.scene.json: ${forest.meshes.length} meshes x ${per} instances by rules, ${text.length} B`);
