// B2.1 item 7, CPU side: decode the drawn ground's position (b21_ground_probe.cjs dumps, debug 13/14/15) and compare its
// height with the CPU's groundAt (store/plants.ts, Catmull-Rom), with the bilinear surface of the samples (groundAt before
// B2.1), and with the grid the GPU draws: flat triangles (open.ts: a,c,b and b,c,d) between vertices that stand on groundAt.
// usage (from engine/): bun tools/b21_ground_compare.ts <dump dir> <scene.json> <views ,-separated>
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { decodeHeight, groundAt, groundGrad } from '../src/store/plants.ts';
import { toInternal, type SceneDoc } from '../src/store/contract.ts';

const [dir, sceneFile, views] = process.argv.slice(2) as [string, string, string];
const doc = JSON.parse(readFileSync(sceneFile, 'utf8')) as SceneDoc, { scene } = toInternal(doc);
const hb0 = readFileSync(join(dirname(sceneFile), doc.terrain.height.file.p)), hb = doc.terrain.height.file.z ? inflateRawSync(hb0) : hb0, n = doc.terrain.height.n, H = decodeHeight(new Uint8Array(hb), n);
const at = (i: number, j: number) => H[i + n * j]! / 65535 * (scene.height.max - scene.height.min) + scene.height.min;
const bilinear = (x: number, z: number) => {
  const cl = (v: number) => Math.min(Math.max((v / scene.size + 0.5) * (n - 1), 0), n - 1.001);
  const u = cl(x), v = cl(z), i = Math.floor(u), j = Math.floor(v), fx = u - i, fz = v - j;
  return (at(i, j) * (1 - fx) + at(i + 1, j) * fx) * (1 - fz) + (at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx) * fz;
};
// the grid of open.ts (GRID vertices a side, each at groundAt) and its two triangles a cell
const HN = Math.max(n, 2), GRID = HN > 1025 ? 1025 : (HN - 1) * Math.max(1, Math.ceil(256 / (HN - 1))) + 1;
const V = (i: number, j: number) => groundAt(H, scene, (i / (GRID - 1) - 0.5) * scene.size, (j / (GRID - 1) - 0.5) * scene.size);
const grid = (x: number, z: number) => {
  const cl = (v: number) => Math.min(Math.max((v / scene.size + 0.5) * (GRID - 1), 0), GRID - 1.001);
  const u = cl(x), v = cl(z), i = Math.floor(u), j = Math.floor(v), fx = u - i, fz = v - j;
  const a = V(i, j), b = V(i + 1, j), c = V(i, j + 1), d = V(i + 1, j + 1);
  return fx + fz <= 1 ? a + (b - a) * fx + (c - a) * fz : d + (c - d) * (1 - fx) + (b - d) * (1 - fz);
};
const q = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(a.length * p))]!;
console.log(`grid ${GRID} vertices a side (${(scene.size / (GRID - 1)).toFixed(3)} m), samples ${n} (${(scene.size / (n - 1)).toFixed(3)} m)`);
{
  // the surfaces themselves, at 200,000 random places of the map: Catmull-Rom against bilinear, the grid against
  // Catmull-Rom, and the jump of the normal across a cell edge (bilinear) as an angle
  let s = 12345; const rnd = () => (s = (s * 1103515245 + 12345) >>> 0) / 4294967296;
  const dCB: number[] = [], dGC: number[] = [], kink: number[] = [], cell = scene.size / (n - 1), e = 1e-4 * cell;
  const slopeX = (f: (x: number, z: number) => number, x: number, z: number) => (f(x + e, z) - f(x - e, z)) / (2 * e);
  for (let k = 0; k < 200000; k++) {
    const x = (rnd() * 0.98 - 0.49) * scene.size, z = (rnd() * 0.98 - 0.49) * scene.size, g = groundAt(H, scene, x, z);
    dCB.push(Math.abs(g - bilinear(x, z))); dGC.push(Math.abs(grid(x, z) - g));
    if (k < 20000) {
      // the bilinear surface's slope along x just before and just after the cell edge left of x
      const xe = (Math.floor((x / scene.size + 0.5) * (n - 1)) / (n - 1) - 0.5) * scene.size, a = slopeX(bilinear, xe - 2 * e, z), b = slopeX(bilinear, xe + 2 * e, z);
      kink.push(Math.abs(Math.atan(a) - Math.atan(b)) * 180 / Math.PI);
    }
  }
  // the plants' lean (place.shade.ts): the normal before B2.1 (central differences of the bilinear surface one sample
  // apart) against the normal now (the Catmull-Rom surface's own slope), as an angle
  const ang: number[] = [];
  for (let k = 0; k < 20000; k++) {
    const x = (rnd() * 0.98 - 0.49) * scene.size, z = (rnd() * 0.98 - 0.49) * scene.size;
    const o = [-(bilinear(x + cell, z) - bilinear(x - cell, z)), 2 * cell, -(bilinear(x, z + cell) - bilinear(x, z - cell))];
    const gg = groundGrad(H, scene, x, z), nw = [-gg[1], 1, -gg[2]];
    const c = (o[0]! * nw[0]! + o[1]! * nw[1]! + o[2]! * nw[2]!) / Math.hypot(...o) / Math.hypot(...nw);
    ang.push(Math.acos(Math.min(1, c)) * 180 / Math.PI);
  }
  ang.sort((u, v) => u - v);
  console.log(`lean: angle between the normal before and after B2.1 median ${q(ang, 0.5).toFixed(3)} p99 ${q(ang, 0.99).toFixed(3)} max ${ang[ang.length - 1]!.toFixed(3)} deg`);
  for (const a of [dCB, dGC, kink]) a.sort((u, v) => u - v);
  const g = (a: number[], u: string) => `median ${q(a, 0.5).toFixed(4)} p99 ${q(a, 0.99).toFixed(4)} max ${a[a.length - 1]!.toFixed(4)} ${u}`;
  console.log(`surfaces: |Catmull-Rom - bilinear| ${g(dCB, 'm')}; |grid triangles - Catmull-Rom| ${g(dGC, 'm')}; bilinear slope jump at a cell edge ${g(kink, 'deg')} (Catmull-Rom: none)`);
}
for (const view of views.split(',')) {
  const meta = JSON.parse(readFileSync(join(dir, `${view}_d13.json`), 'utf8')) as { w: number; h: number };
  const D = [13, 14, 15].map((d) => readFileSync(join(dir, `${view}_d${d}.rgba`)));
  const ok = (b: Uint8Array, k: number) => b[k] === b[k + 2];
  const val = (b: Uint8Array, k: number) => (b[k]! + b[k + 1]! / 255) / 255;
  const eA: number[] = [], eB: number[] = [], eT: number[] = [], dG: number[] = [];
  let total = 0, inSky = 0;
  for (let k = 0; k < meta.w * meta.h * 4; k += 4) {
    total++;
    if (!(ok(D[0]!, k) && ok(D[1]!, k) && ok(D[2]!, k))) { inSky++; continue; }
    // a mesh's pixel is the same in the three dumps (its shader has no debug view): not the ground
    if (D[0]![k] === D[1]![k] && D[1]![k] === D[2]![k] && D[0]![k + 1] === D[1]![k + 1] && D[1]![k + 1] === D[2]![k + 1]) { inSky++; continue; }
    const x = (val(D[0]!, k) - 0.5) * scene.size, z = (val(D[1]!, k) - 0.5) * scene.size, y = val(D[2]!, k) * 1024 - 512;
    const g = groundAt(H, scene, x, z);
    eA.push(Math.abs(y - g)); eB.push(Math.abs(y - bilinear(x, z))); eT.push(Math.abs(y - grid(x, z))); dG.push(Math.abs(grid(x, z) - g));
  }
  for (const a of [eA, eB, eT, dG]) a.sort((u, v) => u - v);
  const f = (a: number[]) => `median ${q(a, 0.5).toFixed(4)} p99 ${q(a, 0.99).toFixed(4)} max ${a[a.length - 1]!.toFixed(4)} m, within 0.05 m ${(100 * a.filter((v) => v <= 0.05).length / a.length).toFixed(1)} %`;
  console.log(`${view}: ${eA.length} ground pixels of ${total} (${inSky} sky, plants or mixed)`);
  console.log(`  |drawn - groundAt (Catmull-Rom)|:     ${f(eA)}`);
  console.log(`  |drawn - bilinear (before B2.1)|:     ${f(eB)}`);
  console.log(`  |drawn - grid triangles on groundAt|: ${f(eT)}`);
  console.log(`  |grid triangles - groundAt| (model):  ${f(dG)}`);
}
