// Write down each GPU call of a scene's first frames, with no GPU (src/testing/device.ts).
// usage (from engine/, after `bun run programs`): bun tools/frame_record.ts <folder> <scene, from that folder> <out file> [frames]
import { writeFileSync } from 'node:fs';
import { frames, lines, page } from '../src/testing/device.ts';
import { SITE } from './env.ts';

const [root, scene, out, n = '12'] = process.argv.slice(2);
if (!root || !scene || !out) { console.log('usage: bun tools/frame_record.ts <folder> <scene> <out file> [frames]'); process.exit(1); }
const canvas = page(root, SITE + '/programs.json', ['timestamp-query', 'texture-compression-bc', 'float32-filterable', 'rg11b10ufloat-renderable'], 640, 360);
const { open } = await import('../src/engine/open.ts');
const e = await open(canvas, { scene, render: { gi: 1, aa: 'taa' } as never });
// (a frame starts when the loads of the one before are done: a wait that is long for files of the disk)
for (let i = 0; i < Number(n) && !e.stats().error; i++) { await new Promise((r) => setTimeout(r, 120)); frames.shift()?.(); }
const s = e.stats(); console.log({ ready: s.ready, error: s.error, passes: s.passes, lines: lines.length });
writeFileSync(out, lines.join('\n') + '\n'); process.exit(s.error ? 1 : 0);
