// A start asks for all that it needs at once: no file and no pipeline of the first picture waits for another pipeline (design record 0113,
// section 11, rule 2). The run has a process of its own, as those of frame-record.test.ts have.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

const absent = !existsSync('out/site/programs.json') && !process.env['CI'];
if (absent) console.log('programs absent: run `bun run programs` first, so the order of the start is not tested');
interface Start { readonly is: string; readonly why: string; readonly rounds: readonly { readonly files: readonly string[]; readonly pipelines: readonly string[] }[]; readonly late: readonly string[] }

describe('the order of a start (Verifies: Design 0113.11)', () => {
  for (const scene of absent ? [] : ['on', 'off']) test(`the scene with each feature ${scene} opens after one wait for pipelines, and each file is asked for before it`, () => {
    const r = Bun.spawnSync([process.execPath, 'tools/frame-record/start.ts', scene], { stdout: 'pipe', stderr: 'pipe' }), text = r.stdout.toString();
    if (r.exitCode !== 0) throw new Error(`the run failed: ${text}${r.stderr.toString()}`);
    const s = JSON.parse(text.trim().split('\n').at(-1)!) as Start, first = s.rounds[0]!;
    expect(s.rounds.length).toBe(1); expect(s.late).toEqual([]);
    expect(first.files).toContain('/scene.json'); if (scene === 'on') expect(first.files).toContain('/paint.png');
    // the browser makes them in the order they come: those of the first picture stand before those of the meshes
    const meshes = first.pipelines.findIndex((p) => p.startsWith('mesh.')); expect(meshes).toBeGreaterThan(0);
    // (the sky's and the terrain's modules have no label. A scene with bare ground asks for no pipeline of the terrain)
    const own = first.pipelines.slice(0, meshes); expect(own.filter((p) => p === (scene === 'on' ? '.fsMoved' : '.fs')).length).toBe(scene === 'on' ? 1 : 2);
    for (const name of scene === 'on' ? ['sand.fsMoved', 'sand.bake', 'sand.mip', 'post.fs'] : ['post.fs']) expect(own).toContain(name);
  }, 60000);
});
