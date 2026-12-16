// Where the engine's tools and tests find what lives outside git (tools/env.cjs is the same for the .cjs tools).
// - ENGINE_STORE: the scene store (assets/catalog.json, assets/<asset>/..., scenes/<scene>/...), 57 MB of
//   binary assets that stay out of git. Default D:/poc/forest/site.
// - TYPESHADE_SRC: the compiler's src folder (compiler.ts, runtime.ts). Default D:/poc/forest/vendor/typeshade/src
//   (commit 49404d93). The root pin of this repository (6d6a979b) lacks Device APIs the engine calls: see README.
// - engine/out/ (git-ignored): site/ the shipped build with the store copied in and the scene documents,
//   site_test/ the test build, report/ the measurements.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const slash = (p: string): string => p.replace(/\\/g, '/');
export const ENGINE = slash(resolve(fileURLToPath(new URL('..', import.meta.url))));
export const STORE = slash(process.env['ENGINE_STORE'] ?? 'D:/poc/forest/site').replace(/\/$/, '');
export const TYPESHADE_SRC = slash(process.env['TYPESHADE_SRC'] ?? 'D:/poc/forest/vendor/typeshade/src').replace(/\/$/, '');
export const OUT = ENGINE + '/out';
export const SITE = OUT + '/site';
export const SITE_TEST = OUT + '/site_test';
export const REPORT = OUT + '/report';

/** null when the store is there, else the reason it is not (printed by the tests that need it) */
export function storeAbsent(): string | null {
  const cat = STORE + '/assets/catalog.json';
  return existsSync(cat) ? null : `store absent: no ${cat} (set ENGINE_STORE to the scene store's folder)`;
}

/** null when the compiler's sources are there, else the reason */
export function compilerAbsent(): string | null {
  return existsSync(TYPESHADE_SRC + '/runtime.ts') && existsSync(TYPESHADE_SRC + '/compiler.ts') ? null : `compiler sources absent: no ${TYPESHADE_SRC}/runtime.ts or compiler.ts (set TYPESHADE_SRC)`;
}

/** copy the store into engine/out/site once (the scene documents name the store by a path relative to
 *  themselves, so the store and the documents sit in one folder) and write the engine's scene documents
 *  (tools/make_scenes.ts) when they are not there. Returns the scenes folder, or the reason it cannot. */
export function siteScenes(): { dir: string } | { absent: string } {
  const why = storeAbsent();
  if (why) return { absent: why };
  if (!existsSync(SITE + '/assets/catalog.json')) { mkdirSync(SITE, { recursive: true }); cpSync(STORE + '/assets', SITE + '/assets', { recursive: true }); }
  if (!existsSync(SITE + '/scenes/forest.json')) cpSync(STORE + '/scenes', SITE + '/scenes', { recursive: true });
  if (!existsSync(SITE + '/scenes/forest.scene.json') || !existsSync(SITE + '/scenes/patch.scene.json')) {
    const r = Bun.spawnSync([process.execPath, 'tools/make_scenes.ts'], { cwd: ENGINE, stdout: 'pipe', stderr: 'pipe' });
    if (r.exitCode !== 0) throw new Error('tools/make_scenes.ts failed: ' + r.stderr.toString());
  }
  return { dir: SITE + '/scenes' };
}

/** the store's own paths for the tests that read it */
export const storeFile = (p: string): string => join(STORE, p);
