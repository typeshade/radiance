// Check scene documents against the contract: the JSON schema's shape (docs/scene.schema.json, the subset of
// draft 2020-12 it uses), then the rules the schema cannot say (src/store/contract.ts checkScene), then the
// store the document names (checkAgainstStore: its catalog's format, the grounds and the mesh models, and the
// scene's own files on disk with their stored bytes), then the height file decoded (checkHeightField: a file in
// another encoding decodes to random jumps).
// The size limits (LIMITS.meshFileBytes, LIMITS.imageSide) apply to every tier, or to the one --tier names.
// usage: bun tools/check_scene.ts [--tier desktop|laptop|phone] <scene.json> [...]   exit 1 when a document fails
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { checkScene, checkAgainstStore, checkHeightField, checkGeoIndex, readGeoIndex, LIMITS, TIER_NAMES, type GeoIndexDoc, type SceneDoc, type TierName } from '../src/store/contract.ts';
import { loadScratch } from '../src/units/ground.ts';
import { decodeHeight } from '../src/store/plants.ts';
import { unfilterPage } from '../src/store/page-codec.ts';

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
export function checkFile(file: string, tier?: TierName): string[] {
  const doc = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const shape = schemaFaults(doc);
  let rules: string[]; try { rules = checkScene(doc); } catch (e) { rules = [`the rules could not be read past a fault of the shape (${(e as Error).message})`]; }
  if (shape.length || rules.length) return [...shape.map((f) => 'schema ' + f), ...rules.map((f) => 'contract ' + f)];
  const d = doc as SceneDoc, base = dirname(resolve(file)), catFile = join(base, d.store, 'catalog.json'), out: string[] = [];
  if (!existsSync(catFile)) return [`store: no catalog at ${catFile}`];
  out.push(...checkAgainstStore(d, JSON.parse(readFileSync(catFile, 'utf8')), tier).map((f) => 'store ' + f));
  const own = [d.terrain.height.file, ...(d.terrain.mix?.map ? [d.terrain.mix.map.file] : []), ...d.instances.flatMap((s) => (s.kind === 'packed' ? s.files.filter((f) => f !== null) : []))];
  for (const f of own) { const p = join(base, f!.p); if (!existsSync(p)) out.push(`file ${f!.p}: missing`); else if (statSync(p).size !== f!.n) out.push(`file ${f!.p}: ${statSync(p).size} B on disk, the document says ${f!.n}`); }
  if (!out.some((f) => f.startsWith(`file ${d.terrain.height.file.p}:`))) out.push(...checkHeightFile(d, base));
  // B3: the cluster store's index and every page it names (checkGeoIndex)
  if (d.geometry) {
    const at = join(base, d.geometry.index), dir = dirname(at);
    if (!existsSync(at)) out.push(`geometry.index ${d.geometry.index}: missing`);
    else { let g: GeoIndexDoc | null = null; try { g = readGeoIndex(new Uint8Array(readFileSync(at)), d.geometry.index); } catch (e) { out.push((e as Error).message); }
      if (g) out.push(...checkGeoIndex(g, (p) => { const f = join(dir, p); return existsSync(f) ? new Uint8Array(readFileSync(f)) : null; }, (b) => unfilterPage(new Uint8Array(inflateRawSync(b)))).map((f) => 'geometry ' + f)); }
  }
  return out;
}

/** The slack the size limits allow on `tier` (the budget bound's one upload): the largest unit the limits admit
 *  and its load scratch (units/ground.ts loadScratch), by units/catalog.ts's figures. An image pair holds
 *  2 x S^2 x 4/3 texels; the ground unit holds four layers of pairs and no scratch. `bpt`: 4 (rgba8) or 1 (block
 *  compression, the scratch of a BC3 colour image). */
export function limitSlack(tier: TierName, bpt: 1 | 4): { side: number; image: number; ground: number; mesh: number; slack: number } {
  const S = LIMITS.imageSide[tier], tex = (layers: number) => Math.round(S * S * bpt * layers * 4 / 3);
  const image = 2 * tex(1) + loadScratch(S, bpt === 4 ? 'rgba8unorm' : 'bc3-rgba-unorm'), ground = 2 * tex(4), mesh = LIMITS.meshFileBytes;
  return { side: S, image, ground, mesh, slack: Math.max(image, ground, mesh) };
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
  const args = process.argv.slice(2), ti = args.indexOf('--tier'), tier = ti >= 0 ? args[ti + 1] as TierName : undefined;
  if (ti >= 0) { args.splice(ti, 2); if (!tier || !TIER_NAMES.includes(tier)) { console.log(`--tier: one of ${TIER_NAMES.join(', ')}`); process.exit(1); } }
  for (const f of args) { const r = checkFile(f, tier); if (r.length) { bad++; console.log(`${f}: ${r.length} faults`); for (const x of r.slice(0, 20)) console.log('  ' + x); } else console.log(`${f}: holds (engine-scene/1)`); }
  if (!args.length) { console.log('usage: bun tools/check_scene.ts [--tier desktop|laptop|phone] <scene.json> [...]'); bad = 1; }
  process.exit(bad ? 1 : 0);
}
