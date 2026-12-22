# Stand-in materials for a tree whose source has no textures: flat colours of tools/hero/trees.json ("standin") as the
# images that the store's catalog names, and a catalog that holds the tree beside the shipped store's assets.
# usage: python -I -X utf8 standins.py <tree of trees.json> <store dir (geo.json of build.ts)> <export dir> [shipped store = out/site/assets]
# Writes <store dir>/assets/catalog.json and <store dir>/assets/<id>/*. Every other asset's files are named where they lie.
# When textures come: replace <id>/<material>_c.webp (colour, and coverage in alpha) and _n.webp (normal x and y on top,
# roughness and occlusion at half size below), and `first`. The pages hold the source's uv already.
import sys
import os
import io
import json
import hashlib
import numpy as np
from PIL import Image

SIZE, FIRST = 256, 32


def webp(a, **k):
    b = io.BytesIO()
    Image.fromarray(a).save(b, 'WEBP', lossless=True, exact=True, **k)
    return b.getvalue()


def main():
    tree, out, src = sys.argv[1:4]
    here = os.path.dirname(os.path.abspath(__file__))
    site = sys.argv[4] if len(sys.argv) > 4 else os.path.join(here, '../../out/site/assets')
    conf = json.load(open(os.path.join(here, 'trees.json'), encoding='utf8'))[tree]
    aid = conf['id']
    geo = json.load(open(os.path.join(out, 'geo.json'), encoding='utf8'))['assets'][aid]
    meta = json.load(open(os.path.join(src, 'meta.json'), encoding='utf8'))
    os.makedirs(os.path.join(out, 'assets', aid), exist_ok=True)
    files, mats = [], []

    def put(name, b):
        p = f'{aid}/{name}.{hashlib.sha1(b).hexdigest()[:10]}.' + ('bin' if name.endswith('first') else 'webp')
        open(os.path.join(out, 'assets', p), 'wb').write(b)
        files.append({'p': p, 'n': len(b)})
        return len(files) - 1

    for name in sorted(conf['materials'], key=conf['materials'].get):
        leaf = conf['library'].get(name, {}).get('alpha', False)
        rough = 140 if leaf else 230

        def pair(s):
            c = np.zeros((s, s, 4), np.uint8)
            c[:] = [*conf['standin'][name], 255]
            n = np.full((s * 3 // 2, 2 * s, 3), 128, np.uint8)
            n[s:, :s // 2], n[s:, s // 2:s] = rough, 255
            return webp(c), webp(n)

        c, n = pair(SIZE)
        c0, n0 = pair(FIRST)
        f = put(name + '_first', c0 + n0)
        mats.append({'name': f'{aid}_{name}', 'size': SIZE, 'alpha': leaf, 'double': leaf, 'cutoff': 0.5, 'texel_mm': 1,
                     'first': {'f': f, 'size': FIRST, 'c': [0, len(c0)], 'n': [len(c0), len(n0)]}, 'c': put(name + '_c', c), 'n': put(name + '_n', n), 'd': -1})
    models = []
    for v in meta['variants']:
        size = [v['hi'][a] - v['lo'][a] for a in range(3)]
        own = sorted((p for p in geo['parts'] if p['model'] == v['node']), key=lambda p: p['part'])
        models.append({'name': v['node'], 'kind': 'tree', 'lo': [-size[0] / 2, 0, -size[2] / 2], 'size': size, 'sphere': [0, size[1] / 2, 0, float(np.linalg.norm(size)) / 2],
                       'height': size[1], 'radius': max(size[0], size[2]) / 2, 'pmax': 65535, 'src_tris': v['triangles'], 'nlod': 1,
                       'parts': [{'mat': p['mat'], 'uvo': p['uvo'], 'umax': 65535, 'sway': 0, 'lods': [None]} for p in own]})
    cat = json.load(open(os.path.join(site, 'catalog.json'), encoding='utf8'))
    up = os.path.relpath(site, os.path.join(out, 'assets')).replace('\\', '/')
    for a in cat['assets'].values():
        for f in a.get('files', []):
            f['p'] = f'{up}/{f["p"]}'
    cat['assets'][aid] = {'kind': 'plant', 'source': 'stand-in materials: the source has no textures', 'files': files, 'materials': mats, 'models': models}
    json.dump(cat, open(os.path.join(out, 'assets', 'catalog.json'), 'w', encoding='utf8'))
    print(aid, len(mats), 'materials', sum(f['n'] for f in files), 'B;', [(m['name'], [round(x, 2) for x in m['size']]) for m in models])


main()
