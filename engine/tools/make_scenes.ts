// Write the scene documents of the contract (store/contract.ts, docs/scene.md) into engine/out/site/scenes:
// - forest.scene.json wraps the live page's scene (site/scenes/forest.json): the same packed placement files,
//   the same height file, the same store. No payload is re-encoded or copied: the document names the files
//   the live store already has. Its bytes are the catalog growth (stated by this tool).
// - patch.scene.json: a scene that is not the forest, built only from assets already in the store: a terrain
//   patch with boulders, rocks and root clusters spread by a placement rule and a few written out, a low
//   evening sun. It proves the engine loads a scene it was not written for.
// usage (from engine/): bun tools/make_scenes.ts
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { checkAgainstStore, checkScene, SCENE_FORMAT, type MeshUse, type SceneDoc } from '../src/store/contract.ts';
import type { Scene } from '../src/store/types.ts';
import { SITE, STORE } from './env.ts';

const OUT = SITE + '/scenes';
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
const live = JSON.parse(readFileSync(STORE + '/scenes/forest.json', 'utf8')) as Scene;
const cat = JSON.parse(readFileSync(STORE + '/assets/catalog.json', 'utf8'));
const norm = (v: number[]) => { const l = Math.hypot(...v); return v.map((x) => x / l) as [number, number, number]; };
// the live scene names its crowns by class; the contract says it by `cover` (the live page's weights: main.js makeCover)
const coverOf = (cls: string) => (cls === 'canopy' ? 0.9 : cls === 'mid' ? 0.5 : 0);

// The forest's ground mix as scene data (stage B2: the terrain shader no longer knows it). The live page's
// terrain.shade.ts laid leaves over the ground by value noise, the floor by a second noise, and stones on steep ground
// and along a stream bed it carved by formula into the height map the builder baked. The noise and slope terms are
// rules; the stream bed is a weight map: one byte a height sample, 1 - smoothstep(3, 9, distance to the bed's line).
const smooth = (a: number, b: number, x: number) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
const MN = live.height.n, bedMap = new Uint8Array(MN * MN);
for (let j = 0; j < MN; j++) for (let i = 0; i < MN; i++) {
  const x = (i / (MN - 1) - 0.5) * live.size, z = (j / (MN - 1) - 0.5) * live.size;
  const bed = Math.abs(z - 18 * Math.sin(x * 0.021) - 9 * Math.sin(x * 0.047 + 1.3));
  bedMap[i + MN * j] = Math.round(255 * (1 - smooth(3, 9, bed)));
}
// Bun's own deflate and hash (types/ declares only what the build uses: the typed view of them here)
const B2 = Bun as unknown as { deflateSync(b: Uint8Array, o: { level: number }): Uint8Array; CryptoHasher: new (a: string) => { update(b: Uint8Array): { digest(e: 'hex'): string } } };
const bedZ = B2.deflateSync(bedMap, { level: 9 }), bedName = `forest/mix.${new B2.CryptoHasher('sha256').update(bedZ).digest('hex').slice(0, 10)}.bin`;
if (!existsSync(OUT + '/forest')) mkdirSync(OUT + '/forest', { recursive: true });
writeFileSync(`${OUT}/${bedName}`, bedZ);
console.log(`${bedName}: ${bedZ.length} B stored (${bedMap.length} B inflated, ${MN} x ${MN} x 1)`);
const NOISE_RULES = [{}, { noise: [0.045, 3.7, 0.52, 0.70] }, { noise: [0.021, 11.1, 0.58, 0.76] }] as const;
const MOSS = { noise: [0.085, 21.3, 0.42, 0.7] as [number, number, number, number], on: [1, 1, 1, 0] };

const forest: SceneDoc = {
  format: SCENE_FORMAT, name: 'forest', store: '../assets/',
  terrain: { size: live.size, height: live.height, grounds: live.ground,
    mix: { layers: [...NOISE_RULES, { slope: [0.6, 0.75], map: 0 }], map: { file: { p: bedName, n: bedZ.length, z: bedMap.length }, n: MN, channels: 1 }, moss: MOSS } },
  meshes: live.models.map((id, i) => ({ id, params: { ...live.modelParams[i]!, cover: coverOf(live.modelParams[i]!.cls) } })),
  instances: [{ kind: 'packed', tiles: live.plants.tiles, near: live.plants.near, files: live.plants.files, perMesh: live.perModel }],
  // the live page's sun (main.js: SUN, sunCol) and fog (main.js: fog 0.0045)
  sun: { dir: norm([0.46, 0.66, 0.36]), color: [2.75, 2.5, 2.05, 0.8] },
  sky: { fog: 0.0045 },
  // (under the crowns there is about 70 times less light than in the glade: more of that is made up for, and the glade stays as it is)
  exposure: { share: 0.7, stops: -0.465, max: 32 },
  views: live.views, firstView: 'deep',
};

// the patch: meshes of the store the forest places too (their parameters as the forest's), and two it does not
const pick = (id: string, o: Partial<MeshUse['params']> = {}): MeshUse => {
  const i = live.models.indexOf(id), P = i >= 0 ? live.modelParams[i]! : { cls: 'ground', smin: 0.8, smax: 1.2, lean: 0.6, sink: 0.05, far: 160, shadow: 60, thin: 0.8, sway: 0, flutter: 0, through: 0 };
  return { id, params: { ...P, cover: coverOf(P.cls), ...o } };
};
const meshes = [pick('boulder_01/boulder_01', { far: 400, shadow: 120 }), pick('root_cluster_01/root_cluster_01'), pick('rock_07/rock_07', { far: 300 }), pick('stone_01/stone_01'), pick('root_cluster_02/root_cluster_02_b'), pick('tree_stump_01/tree_stump_01')];
const patch: SceneDoc = {
  format: SCENE_FORMAT, name: 'patch', store: '../assets/',
  terrain: { size: live.size, height: live.height, grounds: ['rocky_trail', 'forest_floor', 'forest_leaves_04', 'forest_ground_04'], mix: { layers: [...NOISE_RULES, { slope: [0.6, 0.75] }], moss: MOSS } },
  meshes,
  instances: [
    { kind: 'scatter', meshes: [0, 2, 3], count: 600, seed: 7, area: [-60, -60, 60, 60] },
    { kind: 'scatter', meshes: [1, 4], count: 300, seed: 11, area: [-40, -40, 40, 40] },
    { kind: 'list', items: [[0, 0, 0, 0.1, 1, 0.5], [5, 4, 3, 0.6, 0.8, 0.3], [0, -6, 5, 0.4, 0.9, 0.7]] },
  ],
  sun: { dir: norm([-0.55, 0.28, -0.45]), color: [2.6, 1.9, 1.3, 0.6] },
  sky: { fog: 0.006 },
  views: { patch: { pos: [12, 2.5, 18], yaw: -0.6, pitch: -0.12 }, above: { pos: [0, 30, 40], yaw: 0, pitch: -0.55 } },
  firstView: 'patch',
};
for (const d of [forest, patch]) {
  const bad = [...checkScene(d), ...checkAgainstStore(d, cat)];
  if (bad.length) { console.log(`${d.name}: ${bad.join('; ')}`); process.exit(1); }
  const text = JSON.stringify(d);
  writeFileSync(`${OUT}/${d.name}.scene.json`, text);
  console.log(`${d.name}.scene.json ${text.length} B`);
}
console.log(`live scene file site/scenes/forest.json ${readFileSync(STORE + '/scenes/forest.json').length} B; catalog.json unchanged ${readFileSync(STORE + '/assets/catalog.json').length} B`);
