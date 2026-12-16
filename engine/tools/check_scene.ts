// Check scene documents against the contract: the JSON schema's shape (docs/scene.schema.json, the subset of
// draft 2020-12 it uses), then the rules the schema cannot say (src/store/contract.ts checkScene), then the
// store the document names (checkAgainstStore: its catalog's format, the grounds and the mesh models, and the
// scene's own files on disk with their stored bytes), then the height file decoded (checkHeightField: a file in
// another encoding decodes to random jumps).
// usage: bun tools/check_scene.ts <scene.json> [...]   exit 1 when a document fails
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { checkScene, checkAgainstStore, checkHeightField, type SceneDoc } from '../src/store/contract.ts';
import { decodeHeight } from '../src/store/plants.ts';

type Schema = Record<string, unknown>;
const SCHEMA = JSON.parse(readFileSync(fileURLToPath(new URL('../docs/scene.schema.json', import.meta.url)), 'utf8')) as Schema;

const typeOk = (t: string, v: unknown): boolean =>
  t === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) : t === 'array' ? Array.isArray(v) : t === 'integer' ? Number.isInteger(v) :
  t === 'number' ? typeof v === 'number' && Number.isFinite(v) : t === 'null' ? v === null : typeof v === t;

/** the faults of `v` against schema `s` (the keywords docs/scene.schema.json uses) */
export function schemaFaults(v: unknown, s: Schema = SCHEMA, at = '$', root: Schema = SCHEMA): string[] {
  if (typeof s['$ref'] === 'string') { const p = (s['$ref'] as string).replace(/^#\//, '').split('/'); let r: unknown = root; for (const k of p) r = (r as Schema)[k]; return schemaFaults(v, r as Schema, at, root); }
  if ('const' in s) return v === s['const'] ? [] : [`${at}: must be ${JSON.stringify(s['const'])}`];
  if (Array.isArray(s['oneOf'])) {
    const each = (s['oneOf'] as Schema[]).map((x) => schemaFaults(v, x, at, root)), n = each.filter((f) => !f.length).length;
    if (n === 1) return [];
    if (n > 1) return [`${at}: matches ${n} of the forms (one wanted)`];
    // none: the faults of the nearest form (the fewest faults), so the message names the field
    const near = each.reduce((a, b) => (b.length < a.length ? b : a));
    return [`${at}: matches none of the forms; the nearest says: ${near.join('; ')}`];
  }
  const out: string[] = [];
  if (typeof s['type'] === 'string' && !typeOk(s['type'], v)) return [`${at}: must be ${s['type']}`];
  if (typeof v === 'number') {
    if (typeof s['minimum'] === 'number' && v < s['minimum']) out.push(`${at}: must be >= ${s['minimum']}`);
    if (typeof s['exclusiveMinimum'] === 'number' && v <= s['exclusiveMinimum']) out.push(`${at}: must be > ${s['exclusiveMinimum']}`);
    if (typeof s['maximum'] === 'number' && v > s['maximum']) out.push(`${at}: must be <= ${s['maximum']}`);
  }
  if (typeof v === 'string') {
    if (typeof s['minLength'] === 'number' && v.length < s['minLength']) out.push(`${at}: too short`);
    if (typeof s['pattern'] === 'string' && !new RegExp(s['pattern']).test(v)) out.push(`${at}: must match ${s['pattern']}`);
  }
  if (Array.isArray(v)) {
    if (typeof s['minItems'] === 'number' && v.length < s['minItems']) out.push(`${at}: at least ${s['minItems']} items`);
    if (typeof s['maxItems'] === 'number' && v.length > s['maxItems']) out.push(`${at}: at most ${s['maxItems']} items`);
    if (s['items']) v.forEach((x, i) => out.push(...schemaFaults(x, s['items'] as Schema, `${at}[${i}]`, root)));
  } else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>, props = (s['properties'] ?? {}) as Record<string, Schema>;
    for (const k of (s['required'] ?? []) as string[]) if (!(k in o)) out.push(`${at}.${k}: required`);
    if (typeof s['minProperties'] === 'number' && Object.keys(o).length < s['minProperties']) out.push(`${at}: at least ${s['minProperties']} entries`);
    for (const [k, x] of Object.entries(o)) {
      if (props[k]) out.push(...schemaFaults(x, props[k]!, `${at}.${k}`, root));
      else if (s['additionalProperties'] === false) out.push(`${at}.${k}: not in the contract`);
      else if (s['additionalProperties'] && typeof s['additionalProperties'] === 'object') out.push(...schemaFaults(x, s['additionalProperties'] as Schema, `${at}.${k}`, root));
    }
  }
  return out;
}

/** every fault of the document at `file`: schema and contract rules (both, so a rule fault shows beside a schema
 *  fault), then, when both hold, the store and the scene's own files */
export function checkFile(file: string): string[] {
  const doc = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const shape = schemaFaults(doc);
  let rules: string[]; try { rules = checkScene(doc); } catch (e) { rules = [`the rules could not be read past a fault of the shape (${(e as Error).message})`]; }
  if (shape.length || rules.length) return [...shape.map((f) => 'schema ' + f), ...rules.map((f) => 'contract ' + f)];
  const d = doc as SceneDoc, base = dirname(resolve(file)), catFile = join(base, d.store, 'catalog.json'), out: string[] = [];
  if (!existsSync(catFile)) return [`store: no catalog at ${catFile}`];
  out.push(...checkAgainstStore(d, JSON.parse(readFileSync(catFile, 'utf8'))).map((f) => 'store ' + f));
  const own = [d.terrain.height.file, ...(d.terrain.mix?.map ? [d.terrain.mix.map.file] : []), ...d.instances.flatMap((s) => (s.kind === 'packed' ? s.files.filter((f) => f !== null) : []))];
  for (const f of own) { const p = join(base, f!.p); if (!existsSync(p)) out.push(`file ${f!.p}: missing`); else if (statSync(p).size !== f!.n) out.push(`file ${f!.p}: ${statSync(p).size} B on disk, the document says ${f!.n}`); }
  if (!out.some((f) => f.startsWith(`file ${d.terrain.height.file.p}:`))) out.push(...checkHeightFile(d, base));
  return out;
}

/** the faults of the scene's height file, read from `base` (the document's folder), inflated when `file.z` is set,
 *  decoded (store/plants.ts decodeHeight) and judged (contract.ts checkHeightField) */
export function checkHeightFile(d: SceneDoc, base: string): string[] {
  const H = d.terrain.height, p = join(base, H.file.p);
  if (!existsSync(p)) return [`file ${H.file.p}: missing`];
  let bytes = new Uint8Array(readFileSync(p));
  if (H.file.z !== undefined) { try { bytes = new Uint8Array(inflateRawSync(bytes)); } catch (e) { return [`file ${H.file.p}: not raw deflate (${(e as Error).message})`]; } }
  if (bytes.length !== 2 * H.n * H.n) return [`file ${H.file.p}: ${bytes.length} B${H.file.z !== undefined ? ' inflated' : ''}; ${H.n} x ${H.n} heights of 16 bits are ${2 * H.n * H.n} B`];
  return checkHeightField(decodeHeight(bytes, H.n), H.n, d.terrain.size, H.min, H.max, `file ${H.file.p}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let bad = 0;
  for (const f of process.argv.slice(2)) { const r = checkFile(f); if (r.length) { bad++; console.log(`${f}: ${r.length} faults`); for (const x of r.slice(0, 20)) console.log('  ' + x); } else console.log(`${f}: holds (engine-scene/1)`); }
  if (!process.argv[2]) { console.log('usage: bun tools/check_scene.ts <scene.json> [...]'); bad = 1; }
  process.exit(bad ? 1 : 0);
}
