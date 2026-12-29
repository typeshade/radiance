// The GPU calls of the first frames of three small scenes, held to golden files (tools/frame-record). Each run has a process of its
// own: the stand-in takes the place of the page's clock, its fetch and its device.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';

const GOLDEN = 'tools/frame-record/golden', PROGRAMS = 'out/site/programs.json', RUNS = 'out/frame-record';   // bun test runs in engine/
/** the first line that is not the golden one, or null */
export function firstOther(now: string, golden: string): string | null {
  if (now === golden) return null;
  const a = now.split('\n'), b = golden.split('\n'), i = a.findIndex((l, k) => l !== b[k]), k = i < 0 ? a.length : i, frame = a.slice(0, k + 1).filter((l) => l.startsWith('-- frame')).at(-1) ?? 'before the first frame';
  return `line ${k + 1} (${frame})\n  golden: ${b[k] ?? 'no more lines'}\n  now:    ${a[k] ?? 'no more lines'}\n${a.length} lines, the golden file has ${b.length}. Each frame in full: bun tools/frame-record/run.ts on|off|pool <out file> --all. When the change is meant: bun run bake:frame-record`;
}
const absent = !existsSync(PROGRAMS);
if (absent && !process.env['CI']) console.log(`programs absent: no engine/${PROGRAMS} (run \`bun run programs\` first), so the frame record is not compared`);

describe('the frame record (Verifies: Design 0113.7)', () => {
  for (const scene of absent && !process.env['CI'] ? [] : ['on', 'off', 'pool']) test(`the scene with each feature ${scene} makes the GPU calls of its golden file`, () => {
    mkdirSync(RUNS, { recursive: true });
    const out = `${RUNS}/${scene}.txt`, r = Bun.spawnSync([process.execPath, 'tools/frame-record/run.ts', scene, out], { stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) throw new Error(`the run failed: ${r.stdout.toString()}${r.stderr.toString()}`);
    expect(firstOther(readFileSync(out, 'utf8'), readFileSync(`${GOLDEN}/${scene}.txt`, 'utf8'))).toBeNull();
  }, 60000);
  test('the scene with each feature on has a pass of each, and draws what came by the read-backs', () => {
    const t = readFileSync(`${GOLDEN}/on.txt`, 'utf8');
    for (const kernel of ['gi.', 'air ', 'sand)', 'weather ', 'contact.', 'tiles.', 'clusters.', 'vis.', 'hzb.', 'post ']) expect(t.includes(`(${kernel}`)).toBe(true);
  });
  test('a changed count, binding or order is named with its line', () => {
    const golden = '-- frame 1\nsetBindGroup 0, a\ndraw 3\ndraw 6\n';
    expect(firstOther(golden, golden)).toBeNull();
    expect(firstOther(golden.replace('draw 3', 'draw 4'), golden)).toContain('line 3 (-- frame 1)\n  golden: draw 3\n  now:    draw 4');
    expect(firstOther(golden.replace('0, a', '0, b'), golden)).toContain('line 2');
    expect(firstOther(golden.replace('draw 3\ndraw 6', 'draw 6\ndraw 3'), golden)).toContain('line 3');
    expect(firstOther(golden + 'end', golden)).toContain('line 5');
  });
});
