// A scene whose small plants stay with the distance (docs/scene.md, `keep`), from one where they end at `far`. The plants of a model with
// `keep` that stand farther off than `near` move from the squares, which are fetched near the camera, into the far layer. The scene loses
// no plant and gets none: only the file that holds it is another. The opening list gets the new names of the files.
// usage (from engine/): bun tools/keep_plants.ts <scene.json> <out folder> <rules.json>
//   rules.json: { "<cls>": { "most": 2, "end": 600, "start": 40 (optional), "not": ["asset", ..] (optional: no voxels, so not these) }, .. }
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { checkScene, toInternal, type InstanceSet, type SceneDoc } from '../src/store/contract.ts';
import { decodePlants, encodePlants, plantFiles } from '../src/store/plants.ts';
import { thinsFrom, type ModelParams, type PlantFileRec } from '../src/store/types.ts';
import { shaderFns } from './shader_cpu.ts';

const Hasher = (Bun as unknown as { CryptoHasher: new (a: string) => { update(b: Uint8Array): { digest(e: 'hex'): string } } }).CryptoHasher;

type Rule = NonNullable<ModelParams['keep']> & { readonly not?: readonly string[] };
const [from, out, rulesAt] = process.argv.slice(2); if (!from || !out || !rulesAt) throw new Error('usage: bun tools/keep_plants.ts <scene.json> <out folder> <rules.json>');
const doc = JSON.parse(readFileSync(from, 'utf8')) as SceneDoc, rules = JSON.parse(readFileSync(rulesAt, 'utf8')) as Record<string, Rule>;
const meshes = doc.meshes.map((m) => {
  const r = rules[m.params.cls]; if (!r || r.not?.includes(m.id.split('/')[0]!)) return m;
  const { not: _, ...keep } = r; return { ...m, params: { ...m.params, keep } };
});
const { scene } = toInternal({ ...doc, meshes }), files = plantFiles(scene), near = scene.plants.near, thin = shaderFns('algorithm/thinning');
const setOf = scene.modelParams.map((P) => P.keep ? { start: thinsFrom(P), most: P.keep.most, end: P.keep.end } : null);
const wide = (mi: number, a: number, b: number): boolean => { const T = setOf[mi]; return !!T && (thin['Thinning_gone']!(T, thin['orderOf']!(a, b)) as number) > near; };
const kept: number[] = [], recs = new Map<string, PlantFileRec>(); let moved = 0;
const put = (name: string, words: Uint32Array, first: number, span: number): PlantFileRec => {
  const raw = encodePlants(words, first, span), z = deflateRawSync(raw, { level: 9 }), p = `${name}.${new Hasher('sha256').update(z).digest('hex').slice(0, 10)}.bin`;
  mkdirSync(dirname(join(out, p)), { recursive: true }); writeFileSync(join(out, p), z); return { p, n: z.length, z: raw.length, count: words.length / 2 };
};
for (const f of [...files].reverse()) {   // (the far layer is the first: it comes last, with all that moved)
  const words = decodePlants(inflateRawSync(readFileSync(join(dirname(from), f.file.p))), f.from, f.span, f.file.p).words, stay: number[] = [];
  if (!f.lo) { recs.set(f.file.p, put(f.file.p.split('.').slice(0, -2).join('.'), Uint32Array.from([...words, ...kept]), f.from, f.span)); continue; }
  for (let i = 0; i < words.length; i += 2) { const to = wide(words[i + 1]! & 1023, words[i]!, words[i + 1]!) ? kept : stay; if (to === kept) moved++; to.push(words[i]!, words[i + 1]!); }
  recs.set(f.file.p, put(f.file.p.split('.').slice(0, -2).join('.'), Uint32Array.from(stay), f.from, f.span));
}
const instances = doc.instances.map((s): InstanceSet => s.kind === 'packed' ? { ...s, files: s.files.map((f) => f && recs.get(f.p)!) } : s);
let made: SceneDoc = { ...doc, meshes, instances };
if (doc.opening) {
  let list = readFileSync(join(dirname(from), doc.opening.file.p), 'utf8'); for (const [was, is] of recs) list = list.replaceAll(was, is.p);
  writeFileSync(join(out, doc.opening.file.p), list); made = { ...made, opening: { ...doc.opening, file: { ...doc.opening.file, n: new TextEncoder().encode(list).length } } };
}
const bad = checkScene(made); if (bad.length) throw new Error(bad.join('\n'));
writeFileSync(join(out, from.split(/[\\/]/).at(-1)!), JSON.stringify(made));
const sum = (l: Iterable<PlantFileRec>): number => [...l].reduce((a, f) => a + f.n, 0), far0 = files.find((f) => !f.lo)?.file, far1 = far0 && recs.get(far0.p);
console.log(`${moved} plants of ${scene.count} into the far layer: ${far0?.n} B -> ${far1?.n} B; all files ${sum(files.map((f) => f.file))} B -> ${sum(recs.values())} B`);
