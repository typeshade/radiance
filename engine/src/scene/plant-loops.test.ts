// Which files read the placed plants on the CPU (docs/design/0113-the-structure-of-the-renderer.md, section 8). A forest holds
// 680,000 of them, so a loop over them in a frame costs the frame. The GPU reads them: the culling kernel, the cut and the plan
// of the indirect light do so in each frame. The CPU has the words of a tile while it lands.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const READERS = ['engine/open.ts', 'store/plants.ts'];
const root = fileURLToPath(new URL('..', import.meta.url));
test('no other file reads the placed plants on the CPU (Verifies: Design 0113.8)', () => {
  const found = (readdirSync(root, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && /\bdecodePlants\(/.test(readFileSync(root + f, 'utf8')));
  expect(found.sort()).toEqual(READERS);
});
test('a set of plants that has landed names its slots and its models, and no plant (Verifies: Design 0113.8)', () => {
  const type = /export interface InstanceRun \{(.*)\}/.exec(readFileSync(root + 'units/meshes.ts', 'utf8'))![1]!;
  expect([...type.matchAll(/readonly (\w+):/g)].map((m) => m[1])).toEqual(['first', 'count', 'range', 'perModel']);
});
