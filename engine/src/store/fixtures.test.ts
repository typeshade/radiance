// The fourth verifier's broken scenes (out/ver_engine4/site3/scenes, copied to src/store/fixtures): each is caught
// with a message that names the fault, the rules run even when the shape fails, and the scene with three grounds
// (1 to 4 are the contract since B2) holds.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFile, checkHeightFile, limitSlack, schemaFaults } from '../../tools/check_scene.ts';
import { checkAgainstStore, checkHeightField, checkScene, LIMITS, lodFileBytes, TIER_NAMES, type SceneDoc } from './contract.ts';
import { decodeHeight, encodeHeight } from './plants.ts';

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

// B2.1 item 5: the size limits of a unit (LIMITS.meshFileBytes, LIMITS.imageSide by tier). The store's figures, the
// limits, and the slack each tier's limits allow: the largest allowed unit and its load scratch (ground.ts
// loadScratch), the bound's "one upload" (README "Resource model", Budget).
test('size limits: the store holds on every tier, a mesh file or an image over the limit is refused with the figures', () => {
  type Cat = { assets: Record<string, { kind: string; files: { p: string }[]; materials?: { size: number }[]; models?: { name: string; parts: { mat: number; lods: ({ nv: number; ni: number; f: number } | null)[] }[] }[] }> };
  const cat = CAT as Cat, files: number[] = [], sides: number[] = [];
  for (const a of Object.values(cat.assets)) {
    const per = new Map<number, number>();
    for (const m of a.models ?? []) for (const p of m.parts) for (const l of p.lods) if (l) per.set(l.f, (per.get(l.f) ?? 0) + lodFileBytes(l.nv, l.ni));
    files.push(...per.values()); for (const m of a.materials ?? []) sides.push(m.size);
  }
  const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))]!;
  console.log(`store: mesh LOD files ${files.length}, GPU bytes max ${Math.max(...files)} p99 ${q(files, 0.99)} median ${q(files, 0.5)}; images ${sides.length}, side max ${Math.max(...sides)} p99 ${q(sides, 0.99)} median ${q(sides, 0.5)}`);
  expect(Math.max(...files)).toBeLessThanOrEqual(LIMITS.meshFileBytes);
  for (const t of TIER_NAMES) expect(Math.max(...sides)).toBeLessThanOrEqual(LIMITS.imageSide[t]);
  // the slack the limits allow, per tier (tools/check_scene.ts limitSlack): 4 B a texel (rgba8) or 1 B (block compression)
  const mb = (b: number) => (b / 1e6).toFixed(1);
  for (const t of TIER_NAMES) {
    const rgba = limitSlack(t, 4), bc = limitSlack(t, 1);
    console.log(`tier ${t}: image side <= ${rgba.side}; slack (largest unit + its scratch): rgba8 ${mb(rgba.slack)} MB (image ${mb(rgba.image)}, ground ${mb(rgba.ground)}), block compressed ${mb(bc.slack)} MB (image ${mb(bc.image)}, ground ${mb(bc.ground)}); mesh file ${mb(rgba.mesh)} MB`);
    expect(bc.slack).toBeLessThanOrEqual(rgba.slack); expect(rgba.slack).toBeGreaterThanOrEqual(LIMITS.meshFileBytes);
  }
  // the third scene holds on every tier; a store with a mesh file over the limit and a 2048 image is refused
  const d = doc('third.scene');
  for (const t of TIER_NAMES) expect(checkAgainstStore(d, CAT, t)).toEqual([]);
  const [a0, n0] = d.meshes[0]!.id.split('/'), big = JSON.parse(JSON.stringify(CAT)) as Cat, A = big.assets[a0!]!, model = A.models!.find((m) => m.name === n0)!;
  const l0 = model.parts[0]!.lods[0]!; l0.nv = 200000; A.materials![model.parts[0]!.mat]!.size = 2048;
  const file = A.files[l0.f]!.p, all3 = checkAgainstStore(d, big as never);
  expect(all3.find((f) => f.includes('the LOD file'))).toMatch(new RegExp(`^meshes\\[0\\] \\(${d.meshes[0]!.id}\\): the LOD file ${file.replace(/\./g, '\\.')} holds [0-9,]+ GPU bytes \\(vertices 12 B, indices 4 B\\); a mesh LOD file holds at most 2,097,152 B$`));
  expect(all3.find((f) => f.includes('texels a side'))).toMatch(/^meshes\[0\] \(.+\): the image .+ is 2,048 texels a side; laptop takes at most 1,024, phone takes at most 1,024$/);
  expect(checkAgainstStore(d, big as never, 'desktop').filter((f) => f.includes('texels a side'))).toEqual([]);
  expect(checkAgainstStore(d, big as never, 'phone').filter((f) => f.includes('texels a side'))).toHaveLength(1);
});
}

// B2.1 item 6: the checker decodes the height file. The fourth verifier's third_h.bin (plain little-endian heights,
// out/ver_engine4/site3/scenes, copied to fixtures/third_h_le.bin) passed the checker and drew random spikes; decoded
// as the contract says, it is a field of random jumps and is refused with the figures. No store is read.
test('a height file in another encoding is refused by its decoded field; the file in the contract\'s encoding holds', () => {
  const d = JSON.parse(readFileSync(join(FIX, 'third.scene.json'), 'utf8')) as SceneDoc;
  const le = { ...d, terrain: { ...d.terrain, height: { ...d.terrain.height, file: { p: 'third_h_le.bin', n: 8192 } } } };
  const f = checkHeightFile(le, FIX);
  expect(f).toHaveLength(1);
  expect(f[0]).toContain('file third_h_le.bin: decoded as docs/scene.md "Terrain data" says, the heights are random jumps, not ground');
  expect(f[0]).toContain('the mean step between neighbours is 4.02 m, 33.5 % of the range 12.00 m (at most 5 %), the mean second difference is 1.75 x the mean step (at most 1.2)');
  expect(checkHeightFile(d, FIX)).toEqual([]);
  // a smooth field written as plain u16le is refused; the same field in the contract's encoding holds
  const n = 64, h = new Uint16Array(n * n).map((_, i) => Math.round(32767 + 30000 * Math.sin((i % n) / 9) * Math.cos(Math.floor(i / n) / 7)));
  expect(checkHeightField(decodeHeight(new Uint8Array(h.buffer.slice(0)), n), n, 256, 0, 12)).toHaveLength(1);
  expect(checkHeightField(decodeHeight(encodeHeight(h, n), n), n, 256, 0, 12)).toEqual([]);
  // a flat field and a field too small to judge hold
  expect(checkHeightField(new Uint16Array(n * n).fill(500), n, 256, 0, 12)).toEqual([]);
  expect(checkHeightField(new Uint16Array([0, 65535, 65535, 0]), 2, 256, 0, 12)).toEqual([]);
});
