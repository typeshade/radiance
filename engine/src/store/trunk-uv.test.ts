// The uvs of the scanned trunks (tools/b3/trunk_uv.py) and their coarse levels (trunk_lods.py): runs the Python tests beside
// them. They need numpy and scipy. Without them (CI) one listed case passes and prints the reason. PYTHON names the interpreter.
import { expect, test } from 'bun:test';
import { ENGINE } from '../../tools/env.ts';

const PY = process.env['PYTHON'] ?? 'D:/poc/vtex/.venv/Scripts/python.exe';
const run = (...args: string[]): { exitCode: number; stderr: { toString(): string } } | null => {
  try { return Bun.spawnSync([PY, '-I', '-X', 'utf8', ...args], { stdout: 'pipe', stderr: 'pipe' }); } catch { return null; }
};

if (run('-c', 'import numpy, scipy')?.exitCode === 0) {
  for (const [what, file] of [
    ['a trunk shows the bark of its scan over its whole length', 'trunk_uv_test.py'],
    ['a coarse level of a trunk has its width and its bark, with no step at a joint', 'trunk_lods_test.py'],
  ] as const) {
    test(what, () => {
      const r = run(ENGINE + '/tools/b3/' + file);
      if (r?.exitCode !== 0) console.log(r?.stderr.toString());
      expect(r?.exitCode).toBe(0);
    }, 60_000);
  }
} else {
  test('numpy or scipy absent (trunk-uv.test.ts): cases not run', () => { console.log(`trunk-uv.test.ts: ${PY} has no numpy or scipy (set PYTHON)`); });
}
