// Unit kinds and file kinds. A unit is what the resource manager fetches, holds and may evict as one
// piece; a file kind is what the metrics count bytes by (names: tools/pack.py, tools/build_scene.ts).
// The unit kinds are generic (stage B1): a terrain (its height samples, its ground images as one ladder, its
// detail records), a mesh asset (its LOD files, each finer one a child of the coarser: the LOD ladder of one
// asset), an instance set (a file of placements), an image set (a material's image steps as one ladder, a
// detail record), the sky and the light (no files). The manager does not read the kind: it sees groups,
// parents and bytes; the kind is the label its stats count by.

export const UNIT_KINDS = ['terrain', 'mesh', 'instances', 'images', 'sky'] as const;
export type UnitKind = (typeof UNIT_KINDS)[number];

/** A host's rule for naming the kind of a file: the first rule whose pattern matches the file's name wins. */
export type KindRule = readonly [RegExp, string];
/** The kind of a file by its name: the host's rules (a store's naming is the host's to know), images by their
 *  extension, else the name without its content hash. */
export function fileKind(url: string, rules: readonly KindRule[] = []): string {
  const n = url.split('/').pop() ?? url;
  for (const [re, kind] of rules) if (re.test(n)) return kind;
  if (/\.(webp|png|jpe?g|avif|ktx2)$/.test(n)) return 'textures';
  return n.replace(/\.[0-9a-f]{10}\./, '.');
}

/** Whether a file name carries a content hash (such a file never changes, so it may be cached for good). */
export const isHashed = (path: string): boolean => /\.[0-9a-f]{10}\.[a-z0-9]+$/.test(path);
