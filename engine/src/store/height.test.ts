// The scene's height file (docs/scene.md "Terrain data"): its encoding and the third scene's own hills (B2 step 4).
// No store is read: the third scene's height file is a fixture of its own (src/store/fixtures/third_h.bin).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toInternal, type SceneDoc } from './contract.ts';
import { decodeHeight, encodeHeight, groundAt, groundGrad } from './plants.ts';

const FIX = join(import.meta.dir, 'fixtures');
const doc0 = (n: string) => JSON.parse(readFileSync(join(FIX, n + '.json'), 'utf8')) as SceneDoc;

// The height file's encoding (docs/scene.md "Terrain data"): encodeHeight is decodeHeight's inverse, and the third
// scene's file is in it. The fourth verifier wrote plain little-endian heights (the encoding was not written down):
// decoded as the contract says, they were a field of random jumps, and the GPU drew those (B2 step 4). The file was
// written again in the contract's encoding (the same heights); its sine hills decode smooth.
test('height encoding: round trip, and the third scene decodes to its smooth hills', () => {
  const r = (() => { let a = 7; return () => (a = (a * 1103515245 + 12345) >>> 0) & 0xffff; })();
  for (const n of [2, 3, 17, 64]) { const h = new Uint16Array(n * n).map(() => r()); expect(Array.from(decodeHeight(encodeHeight(h, n), n))).toEqual(Array.from(h)); }
  const d = doc0('third.scene'), n = d.terrain.height.n, h = decodeHeight(new Uint8Array(readFileSync(join(FIX, 'third_h.bin'))), n);
  const m = (v: number) => v / 65535 * (d.terrain.height.max - d.terrain.height.min) + d.terrain.height.min;
  let step = 0; for (let j = 0; j < n; j++) for (let i = 1; i < n; i++) step = Math.max(step, Math.abs(m(h[j * n + i]!) - m(h[j * n + i - 1]!)), Math.abs(m(h[i * n + j]!) - m(h[(i - 1) * n + j]!)));
  expect(step).toBeLessThan(0.5);
  // the verifier's first samples (out/ver_engine4/site3/scenes/third_h.bin, little-endian): 32767, 34584, 36378, 38128
  expect(Array.from(h.subarray(0, 4))).toEqual([32767, 34584, 36378, 38128]);
  // groundAt at a sample is that sample, and halfway along a row it is the Catmull-Rom mean (9 (b + c) - (a + d)) / 16
  const { scene } = toInternal(d), at = (i: number, j: number) => groundAt(h, scene, (i / (n - 1) - 0.5) * scene.size, (j / (n - 1) - 0.5) * scene.size);
  expect(at(5, 9)).toBeCloseTo(m(h[9 * n + 5]!), 6);
  expect(at(5.5, 9)).toBeCloseTo((9 * (m(h[9 * n + 5]!) + m(h[9 * n + 6]!)) - m(h[9 * n + 4]!) - m(h[9 * n + 7]!)) / 16, 6);
});

// B2.1 item 7: the ground is a Catmull-Rom surface through the samples (groundGrad, the GPU's terrainHeightGrad). Its value
// at every sample is the sample, its slope is the derivative of its height, and the slope has no step at a cell's edge (the
// bilinear surface's slope jumped there by up to the change of slope between two cells).
test('ground surface: samples kept, analytic slope, slope continuous across cell edges', () => {
  // a rough field: random heights, so any step in the slope at a cell edge would show
  const n = 17, r = (() => { let a = 11; return () => (a = (a * 1103515245 + 12345) >>> 0) & 0xffff; })();
  const h = new Uint16Array(n * n).map(() => r());
  const scene = { size: 32, height: { n, min: -5, max: 7 } } as unknown as Parameters<typeof groundAt>[1];
  const m = (v: number) => v / 65535 * 12 - 5, cell = scene.size / (n - 1), X = (i: number) => (i / (n - 1) - 0.5) * scene.size;
  // every sample, the map's edge included (the far edge is clamped to n - 1.001 of a cell: within 0.1 % of a cell's change)
  let worst = 0;
  for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) worst = Math.max(worst, Math.abs(groundAt(h, scene, X(i), X(j)) - m(h[j * n + i]!)));
  expect(worst).toBeLessThan(1e-9);
  const e = 1e-6 * cell, f = 1e-4 * cell;
  let stepX = 0, stepZ = 0, fd = 0, bilinStep = 0;
  for (let j = 1; j < n - 2; j++) for (let i = 1; i < n - 2; i++) for (const t of [0.13, 0.5, 0.91]) {
    // across the edge x = X(i) at z inside a cell, and across z = X(j)
    const z = X(j) + t * cell, x = X(i) + t * cell;
    stepX = Math.max(stepX, Math.abs(groundGrad(h, scene, X(i) - e, z)[1] - groundGrad(h, scene, X(i) + e, z)[1]));
    stepZ = Math.max(stepZ, Math.abs(groundGrad(h, scene, x, X(j) - e)[2] - groundGrad(h, scene, x, X(j) + e)[2]));
    // the slope is the derivative of the height
    const g = groundGrad(h, scene, x, z);
    fd = Math.max(fd, Math.abs((groundAt(h, scene, x + f, z) - groundAt(h, scene, x - f, z)) / (2 * f) - g[1]), Math.abs((groundAt(h, scene, x, z + f) - groundAt(h, scene, x, z - f)) / (2 * f) - g[2]));
    // the bilinear surface's slope along x on the two sides of the edge x = X(i): the step this test rules out
    const row = (a: number) => m(h[j * n + a]!) * (1 - t) + m(h[(j + 1) * n + a]!) * t;
    bilinStep = Math.max(bilinStep, Math.abs((row(i) - row(i - 1)) - (row(i + 1) - row(i))) / cell);
  }
  expect(stepX).toBeLessThan(1e-4);
  expect(stepZ).toBeLessThan(1e-4);
  expect(fd).toBeLessThan(1e-4);
  expect(bilinStep).toBeGreaterThan(1);   // the field is rough enough for a step to show
});

