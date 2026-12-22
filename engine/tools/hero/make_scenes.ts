// Hero tree, part 5: the two scene documents of the hero step, next to the hero store's index.
// usage: bun tools/hero/make_scenes.ts [export dir = out/hero/src] [store dir = out/store_hero]
// Writes <store dir>/hero.scene.json (one fir, variant a, on the ground of the b3b comparison scene) and
// <store dir>/hero200.scene.json (the same fir and 199 more of the three variants, scattered). Both name the shipped
// build's store (out/site/assets, served beside out/ by SITE_ROOTS="out/site;out") and geometry.index "geo.json".
// <store dir>/hero_empty.scene.json holds the same views with the fir out of sight.
// Views: tip2 and tip8 look at a branch end of the hero fir from 2 m and 8 m (outward from the trunk, level);
// d25, d80, d300 look at the crown's middle from 25, 80 and 300 m; in200 stands inside the scattered stand.
import { readFileSync, writeFileSync } from 'node:fs';
import { decodeHeight, groundAt } from '../../src/store/plants.ts';
import { inflateRawSync } from 'node:zlib';
import type { SceneDoc } from '../../src/store/contract.ts';
import type { Scene } from '../../src/store/types.ts';

const ENGINE = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SRC = process.argv[2] ?? ENGINE + 'out/hero/src', OUTD = process.argv[3] ?? ENGINE + 'out/store_hero';
const base = JSON.parse(readFileSync(ENGINE + 'out/site/scenes/b3b_cmp.scene.json', 'utf8')) as SceneDoc;
const meta = JSON.parse(readFileSync(SRC + '/meta.json', 'utf8')) as { variants: { node: string; lo: number[]; hi: number[] }[]; twigs: { radius: number }[] };
const terrain = { ...base.terrain, height: { ...base.terrain.height, file: { ...base.terrain.height.file, p: '../site/scenes/' + base.terrain.height.file.p } } };
const hb = new Uint8Array(readFileSync(ENGINE + 'out/site/scenes/' + base.terrain.height.file.p)), hz = base.terrain.height.file.z ? new Uint8Array(inflateRawSync(hb)) : hb;
const H = decodeHeight(hz, base.terrain.height.n);
const sc = { size: base.terrain.size, height: { n: base.terrain.height.n, min: base.terrain.height.min, max: base.terrain.height.max } } as unknown as Scene;
const g = (x: number, z: number) => groundAt(H, sc, x, z);
const params = { cls: 'canopy', smin: 1, smax: 1, lean: 0, sink: 0, far: 3000, shadow: 420, thin: 1, sway: 0, flutter: 0, through: 0.55, cover: 0.9 };
const meshes = meta.variants.map((v) => ({ id: `fir_tree_01/${v.node}`, params }));
const yawTo = (dx: number, dz: number) => Math.atan2(dx, -dz);
// the hero fir at the origin (turn 0, scale 1): its branch end = the twig instance farthest from the trunk's axis in the
// middle of the crown (variant a, model frame = world frame less the ground height)
const v0 = meta.variants[0]!, off = [-(v0.lo[0]! + v0.hi[0]!) / 2, -v0.lo[1]!, -(v0.lo[2]! + v0.hi[2]!) / 2];
const rows = new Float32Array(readFileSync(`${SRC}/${v0.node}_inst.f32`).buffer.slice(0)), n = rows.length / 9, y0 = g(0, 0);
let best = -1, br = 0;
for (let i = 0; i < n; i++) { const x = rows[i * 9 + 6]! + off[0]!, y = rows[i * 9 + 7]! + off[1]!, z = rows[i * 9 + 8]! + off[2]!, r = Math.hypot(x, z); if (y > 5 && y < 9 && z > 0 && r > br) { br = r; best = i; } }
const tw = meta.twigs[rows[best * 9]!]!, tx = rows[best * 9 + 6]! + off[0]!, ty = rows[best * 9 + 7]! + off[1]! + y0, tz = rows[best * 9 + 8]! + off[2]!;
const ux = tx / br, uz = tz / br, tip = [tx + ux * tw.radius * rows[best * 9 + 1]! * 0.6, ty, tz + uz * tw.radius * rows[best * 9 + 1]! * 0.6];
const look = (d: number) => ({ pos: [tip[0]! + ux * d, tip[1]!, tip[2]! + uz * d], yaw: yawTo(-ux, -uz), pitch: 0 });
const crownY = y0 + (v0.hi[1]! - v0.lo[1]!) * 0.5;
const far = (d: number) => { const gy = Math.max(g(0, d), y0) + 1.7; return { pos: [0, gy, d], yaw: 0, pitch: Math.atan2(crownY - gy, d) }; };
const views = { tip2: look(2), tip8: look(8), d25: far(25), d80: far(80), d300: far(300) };
const sun = base.sun, sky = base.sky;
const hero: SceneDoc = { format: 'engine-scene/1', name: 'hero', store: '../site/assets/', terrain, meshes: [meshes[0]!], instances: [{ kind: 'list', items: [[0, 0, 0, 0, 0, 0.5]] }], sun, sky, views, firstView: 'd25', geometry: { index: 'geo.json' } } as unknown as SceneDoc;
const hero200: SceneDoc = { format: 'engine-scene/1', name: 'hero200', store: '../site/assets/', terrain, meshes, instances: [{ kind: 'list', items: [[0, 0, 0, 0, 0, 0.5]] }, { kind: 'scatter', meshes: [0, 1, 2], count: 199, seed: 2024, area: [-110, -110, 110, 110] }], sun, sky,
  views: { ...views, in200: { pos: [12, g(12, 30) + 1.7, 30], yaw: yawTo(-0.4, -1), pitch: 0.15 } }, firstView: 'd25', geometry: { index: 'geo.json' } } as unknown as SceneDoc;
writeFileSync(OUTD + '/hero.scene.json', JSON.stringify(hero, null, 1));
writeFileSync(OUTD + '/hero200.scene.json', JSON.stringify(hero200, null, 1));
// the same views with the fir moved out of sight (190, 190): the background for the silhouette masks (compare.py)
writeFileSync(OUTD + '/hero_empty.scene.json', JSON.stringify({ ...hero, name: 'hero_empty', instances: [{ kind: 'list', items: [[0, 190, 190, 0, 0, 0.5]] }] }, null, 1));
console.log(JSON.stringify({ tip: tip.map((v) => +v.toFixed(3)), twig: rows[best * 9], radial: +br.toFixed(2), ground: +y0.toFixed(3), views }, null, 0));
