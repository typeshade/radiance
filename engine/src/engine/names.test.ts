// The engine's layers name no asset of a store and no scene: every asset id of the forest's catalog, each of
// its model names, and the forest's own words are looked for in every source file of the layers below the
// hosts (src/app holds the hosts and may name a default scene file), and in the engine's shaders (shaders/).
// Comments count too: a rule written for one asset is a forest rule. Besides the names, the forest's behaviour:
// its stream bed (a terrain feature the shaders once carved by formula), cover by class label ('canopy', 'mid':
// the contract says cover with a number), and its file naming (base., mid., near., .l0.: the host's rules).
// A height function of noise in a shader (the terrain must come from the scene's height samples) is caught too.
import { test, expect } from 'bun:test';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { STORE } from '../../tools/env.ts';
import { withStore } from '../../tools/store_guard.ts';

const ROOT = join(import.meta.dir, '..');
const CATALOG = STORE + '/assets/catalog.json';
const files: string[] = [];
const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== 'app') walk(p); } else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p); } };
walk(ROOT);
const SHADERS = join(import.meta.dir, '..', '..', 'shaders');
for (const n of readdirSync(SHADERS)) if (n.endsWith('.ts')) files.push(join(SHADERS, n));

if (withStore('names.test')) test('the engine layers name no forest asset, model or scene word', () => {
  expect(existsSync(CATALOG)).toBe(true);
  const cat = JSON.parse(readFileSync(CATALOG, 'utf8')) as { assets: Record<string, { models?: readonly { name?: string }[] }> };
  const words = new Set<string>(['forest', 'glade', 'aerial', 'canopy', 'stream bed']);
  for (const [id, a] of Object.entries(cat.assets)) { words.add(id); for (const m of a.models ?? []) if (m.name && m.name.length > 3) words.add(m.name); }
  expect(words.size).toBeGreaterThan(Object.keys(cat.assets).length);
  const hits: string[] = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8').toLowerCase();
    for (const w of words) { const re = new RegExp(`(^|[^a-z0-9_])${w.toLowerCase().replace(/[^a-z0-9_]/g, '\\$&')}([^a-z0-9_]|$)`); if (re.test(src)) hits.push(`${f.slice(join(ROOT, '..').length + 1)}: ${w}`); }
    // the live page's class labels and file naming as string literals
    for (const re of [/['"`]mid['"`]/, /['"`]near lods['"`]/, /\^base\\\./, /\^mid\\\./, /\^near\\\./]) if (re.test(src)) hits.push(`${f.slice(join(ROOT, '..').length + 1)}: ${re.source}`);
    // a terrain height made of noise in a shader: the height must be the scene's samples (a texture)
    if (f.endsWith('.shade.ts') && /function\s+terrainheight\s*\(\s*p\s*:/.test(src)) hits.push(`${f.slice(join(ROOT, '..').length + 1)}: a height function of position alone`);
  }
  expect(hits).toEqual([]);
  expect(files.some((f) => f.endsWith('terrain.shade.ts'))).toBe(true);
});
