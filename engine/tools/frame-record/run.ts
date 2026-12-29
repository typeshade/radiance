// Write down each GPU call of a scene's first frames, with no GPU (device.ts).
// usage (from engine/, after `bun run programs`):
//   bun tools/frame-record/run.ts on|off|pool|steam|both <out file> [frames]    one of the small scenes of scene.ts
//   (`bun run bake:frame-record` writes the two golden files, which src/engine/frame-record.test.ts holds)
//   bun tools/frame-record/run.ts <folder> <scene, from it> <out file> [frames]     a scene of a store
//   --all: each frame in full. Without it, the first four and the last three are, and each other one is a count and a hash
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { SITE } from '../env.ts';
import { answers, lines, nextFrame, page, quiet, written } from './device.ts';
import { ANSWERS, SCENES } from './scene.ts';

const all = process.argv.includes('--all'), args = process.argv.slice(2).filter((x) => x !== '--all');
const own = args[0] === 'on' || args[0] === 'off' || args[0] === 'steam' || args[0] === 'pool' || args[0] === 'both' ? SCENES[args[0]] : null, [root, scene, out, n = '15'] = own ? ['', 'scene.json', ...args.slice(1)] : args;
if (root === undefined || !scene || !out) { console.log('usage: bun tools/frame-record/run.ts on|off|pool|steam|both <out file> [frames], or <folder> <scene> <out file> [frames]'); process.exit(1); }
const files = own?.files(), programs = SITE + '/programs.json', read = (p: string): Uint8Array | undefined => (p === '/programs.json' ? readFileSync(programs) : files ? files.get(p) : existsSync(root + p) && statSync(root + p).isFile() ? readFileSync(root + p) : undefined);
if (own) for (const [label, f] of ANSWERS) answers.set(label, f);
const canvas = page(read, ['timestamp-query', 'texture-compression-bc', 'float32-filterable', 'rg11b10ufloat-renderable', 'atomic-vec2u-min-max'], 640, 360);
const { open } = await import('../../src/engine/open.ts');
const e = await open(canvas, { scene, tier: 'desktop', render: own?.render ?? { gi: 1, smooth: 'taa' } });
for (let i = 0; i < Number(n) && !e.stats().error; i++) { await quiet(); nextFrame(); }
await quiet();
const s = e.stats(); console.log(JSON.stringify({ ready: s.ready, error: s.error, passes: s.passes, lines: lines.length }));
writeFileSync(out, written(lines, (f, last) => all || f <= 4 || f > last - 3)); process.exit(s.error ? 1 : 0);
