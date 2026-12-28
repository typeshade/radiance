// The functions of a shader on the CPU, for a test: the shader's own code through the compiler, in place of a copy of it.
import { readFileSync } from 'node:fs';
import { ENGINE, TYPESHADE_SRC } from './env.ts';

const { compile } = await import(TYPESHADE_SRC + '/compiler.ts') as typeof import('typeshade/compiler');
const { compileModuleJs } = await import(TYPESHADE_SRC + '/index.ts') as typeof import('typeshade');

const textOf = (path: string): string | undefined => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

/** Every function of `shaders/<name>.shade.ts` by its name, and a method as `Class_method`. A vector is an array of numbers. text: a
 *  shader that is no file, compiled as if it lay there. */
export function shaderFns(name: string, text?: string): Record<string, (...a: unknown[]) => unknown> {
  const file = `${ENGINE}/shaders/${name}.shade.ts`;
  const r = compile(text ?? readFileSync(file, 'utf8'), { fileName: file, readDocument: textOf });
  const bad = r.diagnostics.filter((d) => d.category === 'error');
  if (bad.length) throw new Error(`${name}: ${bad.map((d) => d.message).join('\n')}`);
  return compileModuleJs(r.module).fns as unknown as Record<string, (...a: unknown[]) => unknown>;
}
