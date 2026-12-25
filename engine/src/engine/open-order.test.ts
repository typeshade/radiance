// The manager runs before the engine has its device (open.ts "B2.1 item 2"): it asks for the bytes held at each run. What answers it
// must be there by then. A name declared further down throws ("before initialization"), and the page whose load asked never lands.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const lines = readFileSync('src/engine/open.ts', 'utf8').split('\n'), at = lines.findIndex((l) => l.includes('new ResourceManager<'));
/** the names that an option's arrow function reads, without its own parameters */
function reads(option: string): string[] {
  const m = new RegExp(`\\b${option}: \\(([^)]*)\\) => ([^,]*)`).exec(lines[at]!); if (!m) throw new Error(`no ${option} on the manager's line`);
  const own = new Set(m[1]!.match(/\w+/g) ?? []);
  return [...new Set([...m[2]!.matchAll(/(?<![\w.])([A-Za-z_]\w*)/g)].map((x) => x[1]!))].filter((n) => !own.has(n));
}
/** the line that declares a name in open() */
const declared = (name: string): number => lines.findIndex((l) => new RegExp(`^  (?:const|let) (?:[^=]*?\\b)?${name}\\b|^  (?:const|let) .*, ${name} = `).test(l));

for (const option of ['ledgerTotal', 'bytesOf']) test(`${option} answers before the device is open`, () => {
  const names = reads(option); expect(names.length).toBeGreaterThan(0);
  for (const n of names) { const d = declared(n); expect(d).toBeGreaterThanOrEqual(0); expect({ name: n, before: d < at }).toEqual({ name: n, before: true }); }
});
