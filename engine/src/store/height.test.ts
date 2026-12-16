// The scene's height file (docs/scene.md "Terrain data"): its encoding and the third scene's own hills (B2 step 4).
// No store is read: the third scene's height file is a fixture of its own (src/store/fixtures/third_h.bin).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toInternal, type SceneDoc } from './contract.ts';
import { decodeHeight, encodeHeight, groundAt } from './plants.ts';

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
  // groundAt at a sample is that sample, and between samples it is bilinear
  const { scene } = toInternal(d), at = (i: number, j: number) => groundAt(h, scene, (i / (n - 1) - 0.5) * scene.size, (j / (n - 1) - 0.5) * scene.size);
  expect(at(5, 9)).toBeCloseTo(m(h[9 * n + 5]!), 6);
  expect(at(5.5, 9)).toBeCloseTo((m(h[9 * n + 5]!) + m(h[9 * n + 6]!)) / 2, 6);
});

