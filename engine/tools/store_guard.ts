// The runtime guard of the tests that need the scene store (ENGINE_STORE, tools/env.ts) or the compiler's
// sources (TYPESHADE_SRC). When the store is absent the file's cases do not run: one listed case named
// "store absent (<file>)" passes and prints the reason, so a run without the store (CI) stays green and says why.
import { test } from 'bun:test';
import { compilerAbsent, storeAbsent } from './env.ts';

/** true when the store is there; else registers the listed "store absent" case and returns false */
export function withStore(file: string): boolean {
  const why = storeAbsent();
  if (why) test(`store absent (${file}): cases not run`, () => { console.log(`${file}: ${why}`); });
  return !why;
}

/** the same for the compiler's sources */
export function withCompiler(file: string): boolean {
  const why = compilerAbsent();
  if (why) test(`compiler absent (${file}): cases not run`, () => { console.log(`${file}: ${why}`); });
  return !why;
}
