// The audit of a built site: what is shipped, what the page reaches, and what the store names.
// Pure: the caller hands in the site's files (path -> bytes). tools/audit_site.ts reads a folder.
// It replaces the blind spot of the old tools/bytes.py, which did not follow ES module imports.
import { gzipSync } from 'node:zlib';
import { isHashed } from './kinds.ts';
import type { Catalog, Scene } from './types.ts';
import { SCENE_FORMAT, type SceneDoc } from './contract.ts';

export type SiteFiles = ReadonlyMap<string, Uint8Array>;

export interface AuditFinding { readonly level: 'error' | 'warn'; readonly what: string }
export interface AuditReport {
  readonly files: number;
  readonly bytes: number;
  /** the page's own code: every file index.html reaches through script tags and ES imports */
  readonly code: { readonly files: readonly string[]; readonly bytes: number; readonly gzip: number };
  readonly store: { readonly files: number; readonly bytes: number };
  readonly orphans: readonly string[];
  readonly findings: readonly AuditFinding[];
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const join = (from: string, spec: string): string => {
  const parts = from.split('/').slice(0, -1);
  for (const s of spec.split('/')) { if (s === '..') parts.pop(); else if (s !== '.' && s !== '') parts.push(s); }
  return parts.join('/');
};

/** The ES module graph from index.html: script src, static `import ... from '...'`, `import('...')` and `export ... from`. */
export function codeGraph(site: SiteFiles, entry = 'index.html'): { reached: string[]; missing: string[] } {
  const reached: string[] = [], missing: string[] = [], seen = new Set<string>();
  const visit = (path: string) => {
    if (seen.has(path)) return; seen.add(path);
    const b = site.get(path); if (!b) { missing.push(path); return; }
    reached.push(path);
    const src = text(b), specs: string[] = [];
    if (path.endsWith('.html')) for (const m of src.matchAll(/<script[^>]*\bsrc=["']([^"']+)["']/g)) specs.push(m[1]!);
    else for (const m of src.matchAll(/(?:\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*[\w*{}\s,$]+\s*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/g)) specs.push(m[1]!);
    for (const s of specs) if (s.startsWith('.') || !/^[a-z]+:/.test(s)) visit(join(path, s.replace(/^\//, './')));
  };
  visit(entry);
  return { reached, missing };
}

/** The _headers rules of a static host: path pattern -> header lines. */
export function parseHeaders(src: string): { pattern: string; headers: string[] }[] {
  const out: { pattern: string; headers: string[] }[] = [];
  for (const line of src.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) out[out.length - 1]?.headers.push(line.trim());
    else out.push({ pattern: line.trim(), headers: [] });
  }
  return out;
}
const matches = (pattern: string, path: string): boolean => new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/:\w+/g, '[^/]+') + '$').test(path);

export function auditSite(site: SiteFiles, opts: { catalog: string; scenes: readonly string[]; testMarker?: string }): AuditReport {
  const findings: AuditFinding[] = [], err = (what: string) => findings.push({ level: 'error', what }), warn = (what: string) => findings.push({ level: 'warn', what });
  const { reached, missing } = codeGraph(site);
  for (const m of missing) err(`the page reaches ${m}, which is not in the site`);
  const codeBytes = reached.reduce((s, p) => s + site.get(p)!.length, 0), codeGzip = reached.reduce((s, p) => s + gzipSync(site.get(p)!, { level: 9 }).length, 0);
  if (opts.testMarker) for (const p of reached) if (text(site.get(p)!).includes(opts.testMarker)) err(`${p} ships test-only code (${opts.testMarker})`);
  const named = new Set<string>(); let storeBytes = 0;
  const name = (base: string, f: { p: string; n: number }) => {
    const path = join(base, f.p); named.add(path); const b = site.get(path);
    if (!b) err(`${path} is named but not in the site`); else if (b.length !== f.n) err(`${path} is ${b.length} bytes; its record says ${f.n}`); else storeBytes += b.length;
  };
  const catB = site.get(opts.catalog);
  if (!catB) err(`no catalog ${opts.catalog}`);
  else { const cat = JSON.parse(text(catB)) as Catalog; named.add(opts.catalog); for (const A of Object.values(cat.assets)) for (const f of A.files) name(opts.catalog, f); }
  for (const sp of opts.scenes) {
    const b = site.get(sp); if (!b) { err(`no scene ${sp}`); continue; }
    named.add(sp); const raw = JSON.parse(text(b)) as Scene | SceneDoc;
    // a scene document of the contract (engine-scene/1), or a scene file of the store (the live page's)
    if ('format' in raw && raw.format === SCENE_FORMAT) { const d = raw as SceneDoc; name(sp, d.terrain.height.file); for (const set of d.instances) if (set.kind === 'packed') for (const f of set.files) if (f) name(sp, f); }
    else { const s = raw as Scene; name(sp, s.height.file); for (const f of s.plants.files) if (f) name(sp, f); }
  }
  // other data the page reads by URL (not through imports)
  for (const p of site.keys()) if (/^(shaders|programs)\.json$/.test(p)) named.add(p);
  const hb = site.get('_headers');
  if (hb) {
    named.add('_headers');
    const rules = parseHeaders(text(hb));
    for (const r of rules) if (r.headers.some((h) => /immutable/.test(h))) {
      // immutable must reach only files with a hash in their name. A static host also sends the rule's
      // headers on a 404 answer under the pattern, and the browser may keep that answer for good.
      const plain = [...site.keys()].filter((p) => matches(r.pattern, '/' + p) && !isHashed(p));
      if (plain.length) err(`_headers puts immutable on ${r.pattern}, which covers files without a hash: ${plain.slice(0, 3).join(', ')}`);
      warn(`_headers puts immutable on ${r.pattern}: a missing file under it answers 404 with immutable (the page asks again with cache 'reload')`);
    }
  } else warn('no _headers file');
  const orphans = [...site.keys()].filter((p) => !named.has(p) && !reached.includes(p));
  for (const o of orphans) warn(`${o} is shipped but neither reached nor named`);
  let bytes = 0; for (const b of site.values()) bytes += b.length;
  return { files: site.size, bytes, code: { files: reached, bytes: codeBytes, gzip: codeGzip }, store: { files: named.size, bytes: storeBytes }, orphans, findings };
}
