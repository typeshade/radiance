// B3 item 0b: a mesh file is checked at load against its own bytes (meshes.ts meshFileFaults), not only the
// catalog's declared counts: its length, its pieces' ranges, and the GPU bytes its LODs decode to.
import { expect, test } from 'bun:test';
import { meshFileFaults } from './meshes.ts';
import { LIMITS } from '../store/contract.ts';
import type { Tables } from '../store/catalog.ts';

const lod = (nv: number, ni: number, at = 0) => ({ lod: { nv, ni, v: [at, 10] as const, i: [at + 10, 10] as const } });
const man = (pieces: unknown[], n = 100, z?: number) => ({ files: [{ p: 'a/m0.bin', n, ...(z ? { z } : {}) }], pieces: [pieces] }) as unknown as Pick<Tables, 'files' | 'pieces'>;

test('a file of the declared length and sizes passes', () => {
  expect(meshFileFaults(man([lod(100, 300)]), 0, new Uint8Array(100))).toBeNull();
});
test('a file shorter or longer than the catalog names is refused with both figures', () => {
  expect(meshFileFaults(man([lod(100, 300)]), 0, new Uint8Array(99))).toBe('a/m0.bin: the file holds 99 B, the catalog names 100 B');
  expect(meshFileFaults(man([lod(100, 300)], 40, 100), 0, new Uint8Array(100))).toBeNull();
});
test('a piece past the end of the file is refused', () => {
  expect(meshFileFaults(man([lod(100, 300, 85)]), 0, new Uint8Array(100))).toContain("a piece's range 95+10 passes the file's 100 B");
});
test('a file that decodes past the limit is refused with the figures', () => {
  const nv = Math.ceil(LIMITS.meshFileBytes / 12) + 1, r = meshFileFaults(man([lod(nv, 0)]), 0, new Uint8Array(100));
  expect(r).toContain(`decodes to ${(nv * 12).toLocaleString('en-US')} GPU bytes`);
  expect(r).toContain(`at most ${LIMITS.meshFileBytes.toLocaleString('en-US')} B`);
});
