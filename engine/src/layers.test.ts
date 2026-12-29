// The layer map of README.md, held: each file imports only its own layer and the layers under it, and
// only gpu/ext.ts calls the WebGPU device to allocate (createTexture, createBuffer, createSampler,
// requestDevice); gpu/device.ts is the one place that takes the native device from it.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';

/** top first; a layer may import the layers after it */
export const LAYERS = ['app', 'engine', 'features', 'metrics', 'units', 'frame', 'scene', 'resources', 'gpu', 'store'] as const;
const ROOT = 'src';   // bun test runs in engine/
const all: string[] = [];
const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = `${d}/${n}`; if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) all.push(p.replace(/\\/g, '/')); } };
walk(ROOT);
/** the engine's own files (not tests): the allocation and cast scans */
const files = all.filter((p) => !p.endsWith('.test.ts'));
const layerOf = (p: string) => p.slice(ROOT.length + 1).split('/')[0]!;
/** every module a file names: static imports and re-exports (single or double quotes, `import type`,
 *  side-effect imports), dynamic `import()`, and `require()` */
export function specifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/(?:^|[\s;}])(?:import|export)\s[^'";]*?\bfrom\s*(['"])([^'"]+)\1/g)) out.push(m[2]!);
  for (const m of src.matchAll(/(?:^|[\s;])import\s*(['"])([^'"]+)\1/g)) out.push(m[2]!);
  for (const m of src.matchAll(/\b(?:import|require)\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) out.push(m[2]!);
  return out;
}
/** the layer a relative specifier of `file` lands in (null: outside src/ layers, or not relative) */
const targetLayer = (file: string, spec: string): string | null => {
  if (!spec.startsWith('.')) return null;
  const parts = file.split('/').slice(0, -1);
  for (const seg of spec.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
  const p = parts.join('/');
  return p.startsWith(ROOT + '/') && p.split('/').length > 2 ? p.split('/')[1]! : null;
};

test('the import scan sees every form', () => {
  const src = `import a from '../a/x.ts';\nimport { b } from "../b/y.ts";\nimport type { C } from '../c/z.ts';\nexport { d } from '../d/w.ts';\nimport '../e/side.ts';\nconst f = await import('../f/dyn.ts');\nconst g = await import("../g/dyn.ts");\nconst h = require('../h/r.ts');\nimport {\n  i,\n} from '../i/multi.ts';`;
  expect(specifiers(src).sort()).toEqual(['../a/x.ts', '../b/y.ts', '../c/z.ts', '../d/w.ts', '../e/side.ts', '../f/dyn.ts', '../g/dyn.ts', '../h/r.ts', '../i/multi.ts']);
});

test('every import goes down the layer map (or stays in its layer), test files included', () => {
  const bad: string[] = [];
  let scanned = 0;
  for (const f of all) {
    if (f === `${ROOT}/layers.test.ts`) continue;   // the map itself, at the root
    const from = layerOf(f), rank = LAYERS.indexOf(from as never);
    expect(rank).toBeGreaterThanOrEqual(0);
    scanned++;
    for (const spec of specifiers(readFileSync(f, 'utf8'))) {
      const to = targetLayer(f, spec); if (to === null) continue;
      const r = LAYERS.indexOf(to as never);
      if (r < 0) bad.push(`${f.slice(ROOT.length + 1)} imports ${spec}: no layer ${to}`);
      else if (r < rank) bad.push(`${f.slice(ROOT.length + 1)} imports ${to} (${spec})`);
    }
  }
  expect(scanned).toBeGreaterThan(40);
  expect(bad).toEqual([]);
});

test('only gpu/ext.ts allocates on the WebGPU device; only gpu/device.ts takes the native device', () => {
  const alloc = /\.(createTexture|createBuffer|createSampler|requestDevice|requestAdapter)\(|getContext\('webgpu'\)/;
  const users = files.filter((f) => alloc.test(readFileSync(f, 'utf8'))).map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/'));
  expect(users).toEqual(['gpu/ext.ts']);
  const native = files.filter((f) => /nativeDevice\(/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/')).sort();
  expect(native).toEqual(['gpu/device.ts', 'gpu/ext.ts']);
});

test('no binding cast: draws and pipelines are typed by the generated program types', () => {
  const casts = files.filter((f) => / as never/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(ROOT.length + 1).replace(/\\/g, '/'));
  expect(casts).toEqual([]);
});

/** the source without its comments and texts, where the name of a type or a call can stand */
const codeOf = (src: string): string => src.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/[^\n]*/g, '').replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''");
const TOUCHES = /\bGPU[A-Z]\w*|\.(?:nativeEncoder|nativePass|nativeTexture|createView|setPipeline|setBindGroup|setIndexBuffer|setVertexBuffer|dispatchWorkgroups\w*|begin(?:Compute|Render)Pass|copy\w+To\w+|clearBuffer|write(?:Buffer|Texture)|executeBundles|mapAsync|getMappedRange|resolveQuerySet|onSubmittedWorkDone|destroy)\(|queue\.submit\(/;

test('the scan for WebGPU sees a type and a call, and no comment or text', () => {
  expect(TOUCHES.test(codeOf('let a: GPUBuffer;'))).toBe(true); expect(TOUCHES.test(codeOf('p.setPipeline(x);'))).toBe(true);
  expect(TOUCHES.test(codeOf("// a GPUBuffer\n/* e.mapAsync(1) */ const a = 'GPUBuffer';"))).toBe(false);
});

// Verifies: Design 0113.5
test('only gpu/ touches WebGPU', () => {
  const users = files.filter((f) => layerOf(f) !== 'gpu' && TOUCHES.test(codeOf(readFileSync(f, 'utf8')))).map((f) => f.slice(ROOT.length + 1));
  expect(users).toEqual([]);
});

/** the modules that a shader of shaders/math/ names and that lie outside it. (TypeShade itself is not outside) */
const outsideMath = (src: string): string[] => specifiers(src).filter((s) => !/^\.\/[\w-]+\.shade\.ts$/.test(s) && !/^typeshade(?:\/|$)/.test(s));

// Verifies: Design 0113.12
test('shaders/math/ imports only its own files and TypeShade', () => {
  expect(outsideMath('import { a } from "./bits.shade.ts";\nimport { b } from "typeshade/random";')).toEqual([]);
  const wrong = ['../lib-common.shade.ts', './../lib-gi.shade.ts', '../../src/scene/math.ts', './deep/x.shade.ts', 'typeshade-other'];
  expect(outsideMath(wrong.map((w) => `import { a } from "${w}";`).join('\n'))).toEqual(wrong);
  const own = readdirSync('shaders/math'), bad = own.flatMap((f) => outsideMath(readFileSync(`shaders/math/${f}`, 'utf8')).map((s) => `${f} imports ${s}`));
  expect(own.length).toBeGreaterThan(5);
  expect(bad).toEqual([]);
});

/** the modules that a shader of shaders/algorithm/ names and that are not in it, in shaders/math/ or in TypeShade */
const outsideAlgorithm = (src: string): string[] => outsideMath(src).filter((s) => !/^\.\.\/math\/[\w-]+\.shade\.ts$/.test(s));

// Verifies: Design 0113.12
test('shaders/algorithm/ imports only its own files, shaders/math/ and TypeShade', () => {
  expect(outsideAlgorithm('import { a } from "./tiling.shade.ts";\nimport { b } from "../math/bits.shade.ts";\nimport { c } from "typeshade/random";')).toEqual([]);
  const wrong = ['../lib-common.shade.ts', '../math/deep/x.shade.ts', '../mathx/a.shade.ts', '../../src/scene/math.ts'];
  expect(outsideAlgorithm(wrong.map((w) => `import { a } from "${w}";`).join('\n'))).toEqual(wrong);
  const own = readdirSync('shaders/algorithm');
  expect(own.length).toBeGreaterThan(0);
  expect(own.flatMap((f) => outsideAlgorithm(readFileSync(`shaders/algorithm/${f}`, 'utf8')).map((s) => `${f} imports ${s}`))).toEqual([]);
});

/** what a shader holds of a program's memory: a binding (`declare const`), and the memory that a workgroup shares */
const memoryOf = (src: string): string[] => codeOf(src).match(/\bdeclare\s+\w+\s+\w+|\blet\s+\w+\s*:\s*workgroup\b/g) ?? [];

// Verifies: Design 0113.12
test('shaders/math/ and shaders/algorithm/ declare no binding and no shared memory', () => {
  expect(memoryOf('// declare const a: uniform<f32>;\nexport function f(x: f32): f32 { let y: f32 = x; return y; }')).toEqual([]);
  expect(memoryOf('declare const zz: uniform<f32>;\nexport declare const t: texture_2d<f32>;\nlet w: workgroup<u32>;')).toEqual(['declare const zz', 'declare const t', 'let w: workgroup']);
  expect(['math', 'algorithm'].flatMap((d) => readdirSync(`shaders/${d}`).flatMap((f) => memoryOf(readFileSync(`shaders/${d}/${f}`, 'utf8')).map((m) => `${d}/${f}: ${m}`)))).toEqual([]);
});
