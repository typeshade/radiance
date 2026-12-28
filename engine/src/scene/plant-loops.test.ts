// Which files read the placed plants on the CPU (docs/design/0113-the-structure-of-the-renderer.md, section 8). A forest holds
// 680,000 of them, so a loop over them in a frame costs the frame. The GPU reads them: the culling kernel and the cut do so in
// each frame. The list only shrinks: gi.ts leaves it when `GiLight.plan()` goes.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const READERS = ['units/gi.ts', 'units/meshes.ts'];
test('no other file reads the placed plants on the CPU (Verifies: Design 0113.8)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const found = (readdirSync(root, { recursive: true }) as string[]).map((f) => f.replaceAll('\\', '/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && /\bplacedRuns\b/.test(readFileSync(root + f, 'utf8')));
  expect(found.sort()).toEqual(READERS);
});
