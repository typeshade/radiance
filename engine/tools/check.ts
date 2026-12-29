// The engine's type check: tsc over src, tools and types with `typeshade/runtime` resolved to TYPESHADE_SRC
// (tools/env.ts). tsconfig.json cannot read an environment variable, so this writes out/tsconfig.check.json
// (extends tsconfig.json, adds the path) and runs the engine's own tsc (engine/node_modules/typescript7).
// When the compiler's sources are absent the check is NOT RUN: it prints the reason and exits 1 (a check that
// did not run never reads as green). CI runs it in the job `engine (typecheck + test + programs)`.
// usage (from engine/): bun run check
import { mkdirSync, writeFileSync } from 'node:fs';
import { compilerAbsent, ENGINE, OUT, TYPESHADE_SRC } from './env.ts';

const why = compilerAbsent();
if (why) { console.log(`engine check NOT RUN: ${why}`); process.exit(1); }
mkdirSync(OUT, { recursive: true });
writeFileSync(OUT + '/tsconfig.check.json', JSON.stringify({
  extends: '../tsconfig.json',
  compilerOptions: { paths: { 'typeshade/runtime': [TYPESHADE_SRC + '/runtime.ts'], 'typeshade/compiler': [TYPESHADE_SRC + '/compiler.ts'] } },
  include: ['../src/**/*.ts', '../tools/**/*.ts', '../types/**/*.d.ts'],
  exclude: ['../tools/**/*.shade.ts'],   // (the shader of tools/taa: the compiler reads it)
}, null, 1));
const tsc = ENGINE + '/node_modules/typescript7/bin/tsc';
const r = Bun.spawnSync([process.execPath, tsc, '--noEmit', '-p', OUT + '/tsconfig.check.json'], { cwd: ENGINE, stdout: 'inherit', stderr: 'inherit' });
console.log(`engine check (tsc, typeshade/runtime = ${TYPESHADE_SRC}/runtime.ts): ${r.exitCode === 0 ? 'pass' : 'FAIL'}`);
process.exit(r.exitCode);
