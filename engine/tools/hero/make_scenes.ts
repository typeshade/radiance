// Hero tree, part 5: the two scene documents of the hero step, next to the hero store's index.
// usage: bun tools/hero/make_scenes.ts [export dir = out/hero/src] [store dir = out/store_hero] [tree of trees.json = fir]
//        [fir's store dir = out/store_hero_sum]
// Another tree than the fir takes its materials from its own catalog (standins.py: <store dir>/assets/) and gets a scene
// more, <store dir>/mixed.scene.json: that tree at the origin, 99 more of it and 100 firs, with mixed.geo.json, the one
// index of both assets, their files named where they lie.
// Writes <store dir>/hero.scene.json (one fir, variant a, on the ground of the b3b comparison scene) and
// <store dir>/hero200.scene.json (the same fir and 199 more of the three variants, scattered). Both name the shipped
// build's store (out/site/assets, served beside out/ by SITE_ROOTS="out/site;out") and geometry.index "geo.json".
// <store dir>/hero_empty.scene.json holds the same views with the fir out of sight.
// Views: tip2 and tip8 look at a branch end of the hero fir from 2 m and 8 m (from the side, a little above);
// d25, d80, d300 (and s9 .. s553, the switch distances) look at the crown's middle from that many metres; in200 stands inside the scattered stand.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { decodeHeight, groundAt } from '../../src/store/plants.ts';
import { inflateRawSync } from 'node:zlib';
import { geoAssetList, type GeoIndexDoc, type SceneDoc } from '../../src/store/contract.ts';
import { indexText } from '../../src/store/checksum.ts';
import type { Scene } from '../../src/store/types.ts';

const ENGINE = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SRC = process.argv[2] ?? ENGINE + 'out/hero/src', OUTD = process.argv[3] ?? ENGINE + 'out/store_hero', TREE = process.argv[4] ?? 'fir', FIR = process.argv[5] ?? ENGINE + 'out/store_hero_sum';
const conf = (JSON.parse(readFileSync(ENGINE + 'tools/hero/trees.json', 'utf8')) as Record<string, { id: string; crown: string; models: Record<string, unknown> }>), C = conf[TREE]!, store = TREE === 'fir' ? '../site/assets/' : 'assets/';
// the ground, the sun and the sky: the b3b comparison scene, or, where a new site build has removed it, the fir's own scene
const cmp = ENGINE + 'out/site/scenes/b3b_cmp.scene.json', base = JSON.parse(readFileSync(existsSync(cmp) ? cmp : FIR + '/hero.scene.json', 'utf8').replace('../site/scenes/', '')) as SceneDoc;
const meta = JSON.parse(readFileSync(SRC + '/meta.json', 'utf8')) as { variants: { node: string; lo: number[]; hi: number[] }[]; twigs: { id: number; mat?: string }[] };
const terrain = { ...base.terrain, height: { ...base.terrain.height, file: { ...base.terrain.height.file, p: '../site/scenes/' + base.terrain.height.file.p } } };
const hb = new Uint8Array(readFileSync(ENGINE + 'out/site/scenes/' + base.terrain.height.file.p)), hz = base.terrain.height.file.z ? new Uint8Array(inflateRawSync(hb)) : hb;
const H = decodeHeight(hz, base.terrain.height.n);
const sc = { size: base.terrain.size, height: { n: base.terrain.height.n, min: base.terrain.height.min, max: base.terrain.height.max } } as unknown as Scene;
const g = (x: number, z: number) => groundAt(H, sc, x, z);
const params = { cls: 'canopy', smin: 1, smax: 1, lean: 0, sink: 0, far: 3000, shadow: 420, thin: 1, sway: 0, flutter: 0, through: 0.55, cover: 0.9 };
const meshes = meta.variants.map((v) => ({ id: `${C.id}/${v.node}`, params }));
const yawTo = (dx: number, dz: number) => Math.atan2(dx, -dz);
// the hero fir at the origin (turn 0, scale 1): its branch end = the twig instance farthest from the trunk's axis in the
// middle of the crown (variant a, model frame = world frame less the ground height)
const v0 = meta.variants[0]!, off = [-(v0.lo[0]! + v0.hi[0]!) / 2, -v0.lo[1]!, -(v0.lo[2]! + v0.hi[2]!) / 2];
const rows = new Float32Array(readFileSync(`${SRC}/${v0.node}_inst.f32`).buffer.slice(0)), n = rows.length / 9, y0 = g(0, 0);
let best = -1, br = 0;
for (let i = 0; i < n; i++) { const x = rows[i * 9 + 6]! + off[0]!, y = rows[i * 9 + 7]! + off[1]!, z = rows[i * 9 + 8]! + off[2]!, r = Math.hypot(x, z); if (y > 5 && y < 9 && z > 0 && r > br && (meta.twigs[rows[i * 9]!]!.mat ?? C.crown) === C.crown) { br = r; best = i; } }
// its outermost vertex: the branch end the tip views look at (0.3 m inside it, from the side, a little above)
const tp = new Float32Array(readFileSync(`${SRC}/twig${meta.twigs[rows[best * 9]!]!.id}.pos`).buffer.slice(0)), R9 = rows.subarray(best * 9, best * 9 + 9);
let end = [0, 0, 0], er = 0;
for (let i = 0; i < tp.length; i += 3) {
  const p = [tp[i]! * R9[1]!, tp[i + 1]! * R9[1]!, tp[i + 2]! * R9[1]!], q = [R9[2]!, R9[3]!, R9[4]!], w = R9[5]!;
  const t = [2 * (q[1]! * p[2]! - q[2]! * p[1]!), 2 * (q[2]! * p[0]! - q[0]! * p[2]!), 2 * (q[0]! * p[1]! - q[1]! * p[0]!)];
  const x = p[0]! + w * t[0]! + q[1]! * t[2]! - q[2]! * t[1]! + R9[6]! + off[0]!, y = p[1]! + w * t[1]! + q[2]! * t[0]! - q[0]! * t[2]! + R9[7]! + off[1]! + y0, z = p[2]! + w * t[2]! + q[0]! * t[1]! - q[1]! * t[0]! + R9[8]! + off[2]!;
  if (Math.hypot(x, z) > er) { er = Math.hypot(x, z); end = [x, y, z]; }
}
const ux = end[0]! / er, uz = end[2]! / er, tip = [end[0]! - ux * 0.3, end[1]!, end[2]! - uz * 0.3];
// a direction from the tip to the camera: half outward, half to the side, 10 degrees up
const vd = [(ux - uz) * Math.SQRT1_2 * 0.985, 0.174, (uz + ux) * Math.SQRT1_2 * 0.985];
const look = (d: number) => ({ pos: [tip[0]! + vd[0]! * d, tip[1]! + vd[1]! * d, tip[2]! + vd[2]! * d], yaw: yawTo(-vd[0]!, -vd[2]!), pitch: -Math.asin(0.174) });
const crownY = y0 + (v0.hi[1]! - v0.lo[1]!) * 0.5;
const far = (d: number) => { const gy = Math.max(g(0, d), y0) + 1.7; return { pos: [0, gy, d], yaw: 0, pitch: Math.atan2(crownY - gy, d) }; };
const views = { tip2: look(2), tip8: look(8), d25: far(25), d80: far(80), d300: far(300),
  // the distances where the crown changes its form by the rule (error of the finer form = 1 px at 1080 lines, 60 degrees)
  s9: far(9), s17: far(17), s35: far(35), s69: far(69), s138: far(138), s277: far(277), s553: far(553) };
const sun = base.sun, sky = base.sky;
const hero: SceneDoc = { format: 'engine-scene/1', name: 'hero', store, terrain, meshes: [meshes[0]!], instances: [{ kind: 'list', items: [[0, 0, 0, 0, 0, 0.5]] }], sun, sky, views, firstView: 'd25', geometry: { index: 'geo.json' } } as unknown as SceneDoc;
const hero200: SceneDoc = { format: 'engine-scene/1', name: 'hero200', store, terrain, meshes, instances: [{ kind: 'list', items: [[0, 0, 0, 0, 0, 0.5]] }, { kind: 'scatter', meshes: meshes.map((_, i) => i), count: 199, seed: 2024, area: [-110, -110, 110, 110] }], sun, sky,
  views: { ...views, in200: { pos: [12, g(12, 30) + 1.7, 30], yaw: yawTo(-0.4, -1), pitch: 0.15 } }, firstView: 'd25', geometry: { index: 'geo.json' } } as unknown as SceneDoc;
writeFileSync(OUTD + '/hero.scene.json', JSON.stringify(hero, null, 1));
writeFileSync(OUTD + '/hero200.scene.json', JSON.stringify(hero200, null, 1));
// the same views with the fir moved out of sight (190, 190): the background for the silhouette masks (compare.py)
writeFileSync(OUTD + '/hero_empty.scene.json', JSON.stringify({ ...hero, name: 'hero_empty', instances: [{ kind: 'list', items: [[0, 190, 190, 0, 0, 0.5]] }] }, null, 1));
if (TREE !== 'fir') {
  const firs = Object.keys(conf['fir']!.models).map((m) => ({ id: `${conf['fir']!.id}/${m}`, params })), n0 = meshes.length;
  const mixed = { ...hero200, name: 'mixed', meshes: [...meshes, ...firs], instances: [{ kind: 'list', items: [[0, 0, 0, 0, 0, 0.5]] }, { kind: 'scatter', meshes: meshes.map((_, i) => i), count: 99, seed: 2024, area: [-110, -110, 110, 110] },
    { kind: 'scatter', meshes: firs.map((_, i) => n0 + i), count: 100, seed: 2025, area: [-110, -110, 110, 110] }], geometry: { index: 'mixed.geo.json' } };
  writeFileSync(OUTD + '/mixed.scene.json', JSON.stringify(mixed, null, 1));
  const read = (d: string) => JSON.parse(readFileSync(d + '/geo.json', 'utf8')) as GeoIndexDoc, up = '../' + FIR.replace(/\\/g, '/').replace(/\/$/, '').split('/').pop() + '/';
  const fir = geoAssetList(read(FIR)).map((a) => ({ ...a, pages: a.pages.map((q) => ({ ...q, p: up + q.p })), assembly: { models: a.assembly!.models.map((m) => ({ ...m, inst: { ...m.inst, p: up + m.inst.p } })) } }));
  const both = { format: 'engine-geo/2', assets: Object.fromEntries([...geoAssetList(read(OUTD)), ...fir].map((a) => [a.id, a])) } as unknown as GeoIndexDoc;
  writeFileSync(OUTD + '/mixed.geo.json', indexText(both, (q) => new Uint8Array(readFileSync(`${OUTD}/${q}`))));
}
console.log(JSON.stringify({ tip: tip.map((v) => +v.toFixed(3)), twig: rows[best * 9], radial: +br.toFixed(2), ground: +y0.toFixed(3), views }, null, 0));
