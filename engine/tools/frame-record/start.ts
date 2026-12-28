// What a start waits for, with no GPU (device.ts): the pipelines are held until the page is at rest, then all of them are let go at once.
// It writes one line of JSON: for each time that they were held, the files and the pipelines asked for since the time before.
// usage (from engine/, after `bun run programs`): bun tools/frame-record/start.ts on|off
import { readFileSync } from 'node:fs';
import { SITE } from '../env.ts';
import { page, quiet } from './device.ts';
import { SCENES } from './scene.ts';

const own = SCENES[process.argv[2] as 'on' | 'off'], files = own.files(), programs = SITE + '/programs.json';
let asked: string[] = [], pipelines: string[] = [], held: (() => void)[] = [];
const canvas = page((p) => { asked.push(p); return p === '/programs.json' ? readFileSync(programs) : files.get(p); }, ['timestamp-query', 'texture-compression-bc', 'float32-filterable', 'rg11b10ufloat-renderable', 'atomic-vec2u-min-max'], 640, 360);
type Stage = { readonly module: { readonly label: string }; readonly entryPoint: string };
type Asked = { readonly vertex?: Stage; readonly fragment?: Stage; readonly compute?: Stage };
const gpu = (globalThis as unknown as { navigator: { gpu: { requestAdapter(): Promise<{ requestDevice(): Promise<Record<string, (d: Asked) => Promise<unknown>>> }> } } }).navigator.gpu;
const device = await (await gpu.requestAdapter()).requestDevice();
for (const k of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
  const make = device[k]!; device[k] = (d) => { const s = (d.fragment ?? d.compute ?? d.vertex)!; pipelines.push(`${s.module.label}.${s.entryPoint}`); return new Promise((ok) => { held.push(() => ok(make(d))); }); };
}
const { open } = await import('../../src/engine/open.ts');
const rounds: { files: string[]; pipelines: string[] }[] = []; let is = 'opening', why = '';
open(canvas, { scene: 'scene.json', tier: 'desktop', render: own.render }).then(() => { is = 'open'; }, (e: unknown) => { is = 'failed'; why = String(e); });
for (let i = 0; i < 20 && is === 'opening'; i++) {
  await quiet(); if (is !== 'opening') break;
  rounds.push({ files: asked, pipelines }); asked = []; pipelines = []; const go = held; held = []; for (const f of go) f();
}
console.log(JSON.stringify({ is, why, rounds, late: asked })); process.exit(is === 'open' ? 0 : 1);
