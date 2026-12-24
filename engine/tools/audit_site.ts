// Audit a built site: every file the catalog and scenes name is there with its size, no test-only code ships,
// the _headers file is right for hashed and unhashed files, and no file is an orphan.
// usage: bun tools/audit_site.ts <site dir>   exit 1 on an error finding
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { auditSite } from '../src/store/audit.ts';
import { SITE } from './env.ts';

const root = (process.argv[2] ?? SITE).replace(/\\/g, '/').replace(/\/$/, '');
const site = new Map<string, Uint8Array>();
const walk = (dir: string): void => {
  for (const name of readdirSync(dir)) {
    const p = `${dir}/${name}`;
    if (statSync(p).isDirectory()) walk(p);
    else site.set(p.slice(root.length + 1), new Uint8Array(readFileSync(p)));
  }
};
walk(root);
const scenes = [...site.keys()].filter((p) => p.startsWith('scenes/') && p.endsWith('.json'));
// `.shot=` is set only in the test build (src/app/main.ts, TEST_BUILD)
const r = auditSite(site, { catalog: 'assets/catalog.json', scenes, testMarker: '.shot=' });
console.log(`files ${r.files}, ${r.bytes} B; code ${r.code.files.join(',')} ${r.code.bytes} B (gzip ${r.code.gzip}); store ${r.store.files} files ${r.store.bytes} B; orphans ${r.orphans.length}`);
for (const f of r.findings) console.log(`[${f.level}] ${f.what}`);
if (r.findings.some((f) => f.level === 'error')) process.exit(1);
