# Stored bytes of trees built from parts, a table: what the asset holds, by tree and by kind, beside its source.
# usage: python -I -X utf8 tree_bytes.py <store dir> <export dir> [<store dir> <export dir> ...]
# Reads build.json, geo.json and the files of each store (build.ts), meta.json of each export. A tree's own share: its
# skeleton, its aggregate voxels and its instance file. The library is one for all trees of the asset. The clusters' bytes
# are those of the pages before they are packed and deflated. Compressed: gzip 9 of the inflated pages, file by file.
import sys
import os
import json
import gzip
import zlib

for store, src in zip(sys.argv[1::2], sys.argv[2::2]):
    b = json.load(open(store + '/build.json', encoding='utf8'))
    g = json.load(open(store + '/geo.json', encoding='utf8'))
    m = json.load(open(src + '/meta.json', encoding='utf8'))
    for a in g['assets'].values():
        size = lambda p: os.path.getsize(f'{store}/{p}')
        pages, inst = sum(size(p['p']) for p in a['pages']), {x['model']: size(x['inst']['p']) for x in a['assembly']['models']}
        raw = [zlib.decompress(open(f'{store}/{p["p"]}', 'rb').read(), -15) if p.get('z') else open(f'{store}/{p["p"]}', 'rb').read() for p in a['pages']]
        index = os.path.getsize(store + '/geo.json')
        print(f'{a["id"]}: {len(raw)} pages {pages:,} B stored, {sum(map(len, raw)):,} B inflated, gzip 9 of the inflated {sum(len(gzip.compress(r, 9)) for r in raw):,} B; '
              f'{len(inst)} instance files {sum(inst.values()):,} B; index {index:,} B (gzip 9 {len(gzip.compress(open(store + "/geo.json", "rb").read(), 9)):,}); all {pages + sum(inst.values()) + index:,} B')
        print(f'  library: {len(m["twigs"])} parts, {sum(t["nt"] for t in m["twigs"]):,} source triangles, {b["clusterBytes"]["library"]:,} B of clusters')
        for v in m['variants']:
            o, t = b['byModel'][v['node']], v.get('triangles', sum(p['nt'] for p in v['parts']) + v['twig_tris'])
            print(f'  {v["node"]}: {t:,} source triangles drawn, {v.get("placed", v["instances"])} instances; skeleton {o["skeleton"]:,} B, aggregate {o["aggregate"]:,} B, instance file {inst[v["node"]]:,} B')
    if os.path.isdir(m.get('source', '')):
        f = [x for x in os.listdir(m['source']) if x.lower().endswith('.usd')]
        n = sum(os.path.getsize(f'{m["source"]}/{x}') for x in f)
        print(f'  source: {len(f)} USD files {n:,} B')
