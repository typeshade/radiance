// Script bytes TypeShade's runtime brings into a page, per entry and build variant; per-module bytes from Bun's metafile.
// Run from engine/: bun tools/device_bytes.ts  ->  engine/out/report/bytes/{sizes.json,modules-*.tsv}
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { REPORT, TYPESHADE_SRC } from './env.ts';
const out = REPORT + '/bytes';
if (!existsSync(out)) mkdirSync(out, { recursive: true });
writeFileSync(out + '/bare_entry.ts', `import { createDevice } from '${TYPESHADE_SRC}/runtime.ts';\n` + "(globalThis as never as { d: unknown }).d = createDevice;\n");
const entries: Record<string, string> = {
  'createDevice bare': out + '/bare_entry.ts',
  'createDevice, engine calls': 'tools/device_entry.ts',
  'createRuntime, engine calls': 'tools/runtime_entry.ts',
};
const typeshadeRuntime = { name: 'typeshade-runtime', setup(b: { onResolve(o: { filter: RegExp }, f: () => { path: string }): void }) { b.onResolve({ filter: /^typeshade\/runtime$/ }, () => ({ path: TYPESHADE_SRC + '/runtime.ts' })); } };
const base = { minify: true, target: 'browser', format: 'esm', metafile: true, plugins: [typeshadeRuntime] } as const;
const variants: Record<string, object> = {
  'minify': {},
  'minify+NODE_ENV=production': { define: { 'process.env.NODE_ENV': '"production"' } },
  'minify+drop console': { drop: ['console'] },
  'minify+splitting': { splitting: true },
  'whitespace+syntax only': { minify: { whitespace: true, syntax: true, identifiers: false } },
  'no minify': { minify: false },
};
const gz = (b: Uint8Array) => gzipSync(b, { level: 9 }).length;
const rows: object[] = [];
for (const [ename, entry] of Object.entries(entries))
  for (const [vname, v] of Object.entries(variants)) {
    if (vname !== 'minify' && ename === 'createDevice bare') continue;
    const r = await Bun.build({ entrypoints: [entry], ...base, ...v } as never);
    if (!r.success) { console.log(ename, vname, r.logs); continue; }
    const m = (r as never as { metafile: { outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }>; imports: { path: string; kind: string }[] }> } }).metafile;
    const files = new Map(await Promise.all(r.outputs.filter((o) => o.kind !== 'sourcemap').map(async (o) => [o.path.replace(/^.*[\\/]/, ''), { kind: o.kind, b: new Uint8Array(await o.arrayBuffer()) }] as const)));
    const epName = [...files].find(([, f]) => f.kind === 'entry-point')![0];
    // eager = the entry chunk and every chunk it reaches by static import; the rest loads only on a dynamic import (WebGL2 tier, fuse executor)
    const eager = new Set<string>(), walk = (n: string) => { if (eager.has(n)) return; eager.add(n); for (const i of m.outputs['./' + n]?.imports ?? []) if (i.kind === 'import-statement') walk(i.path.replace(/^\.\//, '')); };
    walk(epName);
    const sum = (names: string[], f: (b: Uint8Array) => number) => names.reduce((s, n) => s + f(files.get(n)!.b), 0);
    const eagerN = [...eager], allN = [...files.keys()];
    const row = { entry: ename, variant: vname, files: files.size, eagerBytes: sum(eagerN, (b) => b.length), eagerGzip: sum(eagerN, gz), totalBytes: sum(allN, (b) => b.length), totalGzip: sum(allN, gz) };
    rows.push(row);
    console.log(`${ename.padEnd(40)} ${vname.padEnd(28)} files ${row.files}  eager ${row.eagerBytes} B / ${row.eagerGzip} gz   total ${row.totalBytes} B / ${row.totalGzip} gz`);
    if (vname === 'minify') {
      const per = new Map<string, number>();
      for (const o of Object.values(m.outputs)) for (const [p, i] of Object.entries(o.inputs)) per.set(p, (per.get(p) ?? 0) + i.bytesInOutput);
      const sorted = [...per].sort((a, b) => b[1] - a[1]);
      writeFileSync(`${out}/modules-${ename.replace(/[^a-z]+/gi, '_')}.tsv`, sorted.map(([p, n]) => `${n}\t${p.replace(/^.*typeshade\//, '')}`).join('\n') + '\n');
    }
  }
writeFileSync(out + '/sizes.json', JSON.stringify(rows, null, 1));
