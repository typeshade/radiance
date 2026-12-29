# A tree of the forest as parts, offline (input of tools/hero/build.ts): the source glTF's repeated sprays, leaves and
# branches once each, a table of their instances, and the rest (trunk, bark) as plain arrays.
# usage: python -I -X utf8 export_parts.py <asset id> <out dir>     (the asset: tools/b3/forest_trees.json)
# The files are those of tools/hero/export_source.py: meta.json, <node>_<mat>.{pos,nrm,uv,idx}, twig<k>.{pos,nrm,uv,idx},
# <node>_inst.f32 (twig id, scale, quaternion x y z w, position of the twig's centroid), tex_<mat>.rgba.
# - a material of `library` is taken apart by repeats.py: `find` (whole copies), or `find_stems` where `stems` is set (a spray
#   whose needles were scattered again: its stems place the spray that stands for it)
# - geometry of such a material that has no copy (or fewer than `least`) becomes library parts too, one instance each, cut at a grid of `loose_m`
# - a part of the same material found in two models is one part (equal uv, one similarity)
# - a trunk of `trunks` gets the bark of its scan over its whole length (trunk_uv.py). `scan`: the heights of the scan that the
#   tube above repeats. `like`: the trunk whose scan and material it takes, because its own atlas is missing
import os
import sys
import json
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial.transform import Rotation

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', 'hero'))
from gltf import Gltf  # noqa: E402
from repeats import find, find_stems, similarity  # noqa: E402
from trunk_uv import trunk  # noqa: E402

ROOT = os.environ.get('SOURCE_ROOT', 'D:/poc/forest/assets/ph')


def save(out, name, arr, dt):
    np.ascontiguousarray(arr, dtype=dt).tofile(os.path.join(out, name))


def write_tex(out, name, rgb, alpha, size):
    from PIL import Image
    im = Image.open(rgb).convert('RGB').resize((size, size), Image.LANCZOS)
    a = Image.open(alpha).convert('L').resize((size, size), Image.LANCZOS) if alpha else Image.new('L', (size, size), 255)
    with open(os.path.join(out, f'tex_{name}.rgba'), 'wb') as f:
        f.write(np.array([size, size], '<u4').tobytes())
        f.write(np.dstack([np.array(im), np.array(a)]).astype(np.uint8).tobytes())


class Tris:
    """the triangles of a run of vertices (a component's vertices are one run)"""
    def __init__(self, I):
        lo = I.min(1)
        self.o = np.argsort(lo, kind='stable')
        self.lo, self.I = lo[self.o], I

    def of(self, a, n):
        return self.I[self.o[np.searchsorted(self.lo, a):np.searchsorted(self.lo, a + n)]]


def read(g, p):
    """a primitive's P, N, I, its uvs as stored and as the texture is laid (KHR_texture_transform), and where they come from"""
    a = p['attributes']
    P, N, I = g.acc(a['POSITION']).astype(np.float64), g.acc(a['NORMAL']), g.acc(p['indices']).astype(np.int64).reshape(-1, 3)
    if 'TEXCOORD_0' in a:
        raw = g.acc(a['TEXCOORD_0'])
        tt = g.g['materials'][p['material']].get('pbrMetallicRoughness', {}).get('baseColorTexture', {}).get('extensions', {}).get('KHR_texture_transform', {})
        return P, N, I, raw, raw.astype(np.float64) * np.array(tt.get('scale', [1, 1])) + np.array(tt.get('offset', [0, 0])), 'source'
    ang = np.arctan2(P[:, 2], P[:, 0])
    raw = np.stack([(ang / (2 * np.pi) + 0.5) * 1.376, P[:, 1] * 1.186], 1)
    return P, N, I, raw, raw, 'cylindrical'


def main():
    aid, out = sys.argv[1], sys.argv[2]
    with open(os.path.join(HERE, 'forest_trees.json'), encoding='utf8') as f:
        conf = json.load(f)[aid]
    os.makedirs(out, exist_ok=True)
    g = Gltf(f'{ROOT}/{aid}/{aid}_4k.gltf')
    mats = [m['name'] for m in g.g['materials']]
    by_mat = {v: k for k, v in conf['materials'].items()}
    meta = {'source': g.path, 'variants': [], 'twigs': []}
    lib = {}                                   # material: [(uv key, positions about the centroid)]

    def part_of(mat, P, N, UV, tris):
        """the library part equal to this one, or a new one: its id, and (s, R, t) from its frame to P"""
        c = P.mean(0)
        k = np.round(UV * 65536).astype(np.int64).tobytes()
        for tid, k2, X in lib.setdefault(mat, []):
            if k2 != k:
                continue
            s, R, t = similarity(X, P)
            if np.abs(s * X @ R.T + t - P).max() < 2e-3 * max(np.ptp(P, axis=0).max(), 0.05):
                return tid, s, R, t
        tid = len(meta['twigs'])
        lib[mat].append((tid, k, P - c))
        save(out, f'twig{tid}.pos', P - c, '<f4')
        save(out, f'twig{tid}.nrm', N, '<f4')
        save(out, f'twig{tid}.uv', UV, '<f4')
        save(out, f'twig{tid}.idx', tris, '<u4')
        meta['twigs'].append({'id': tid, 'mat': mat, 'nv': len(P), 'nt': len(tris), 'radius': float(np.linalg.norm(P - c, axis=1).max())})
        return tid, 1.0, np.eye(3), c

    trunks, scans = conf.get('trunks', {}), {}
    for m in g.g['meshes']:
        for p in m['primitives']:
            mat = by_mat[p['material']]
            if 'scan' in trunks.get(mat, {}) and mat not in scans:
                P, N, I, _, UV, _ = read(g, p)
                scans[mat] = ((P, N, UV, I), trunks[mat])

    nodes = []
    for n in g.g['nodes']:
        m = g.g['meshes'][n['mesh']]
        lo = min(g.g['accessors'][p['attributes']['POSITION']]['min'][0] for p in m['primitives']) + n.get('translation', [0, 0, 0])[0]
        nodes.append((lo, n))
    for _, n in sorted(nodes, key=lambda x: x[0]):         # the store bake's order of the models
        mi, vname = n['mesh'], n['name'] if len(nodes) > 1 else conf.get('model', aid)
        if any(k in n for k in ('rotation', 'scale', 'matrix')):
            raise SystemExit(f'{vname}: a node with a rotation or a scale')
        var = {'mesh': g.g['meshes'][mi]['name'], 'node': vname, 'parts': [], 'instances': 0}
        lo, hi, rows, note = np.full(3, np.inf), np.full(3, -np.inf), [], {}
        for p in g.g['meshes'][mi]['primitives']:
            mat = by_mat[p['material']]
            P, N, I, raw, UV, src = read(g, p)
            lo, hi = np.minimum(lo, P.min(0)), np.maximum(hi, P.max(0))
            if mat in trunks:
                (P, N, UV, I), src = trunk((P, N, UV, I), trunks[mat], scans), 'scan'
                mat = trunks[mat].get('like', mat)
            L = conf['library'].get(mat)
            if not L:
                base = f'{vname}_{mat}'
                save(out, base + '.pos', P, '<f4')
                save(out, base + '.nrm', N, '<f4')
                save(out, base + '.uv', UV, '<f4')
                save(out, base + '.idx', I, '<u4')
                var['parts'].append({'mat': mat, 'file': base, 'nv': len(P), 'nt': len(I), 'uv': src})
                continue
            T = Tris(I)
            parts, copies, unique, *ex = find_stems(P, raw, I) if L.get('stems') else find(P, raw, I)
            # a run found fewer than `least` times is loose geometry
            seen = np.bincount([c[0] for c in copies], minlength=len(parts))
            few = [k for k in range(len(parts)) if seen[k] < L.get('least', 2)]
            unique = unique + [(c[1], parts[c[0]][1]) for c in copies if c[0] in few]
            made = []
            for k, (v0, nv) in enumerate(parts):
                made.append(None if k in few else part_of(mat, P[v0:v0 + nv], N[v0:v0 + nv], UV[v0:v0 + nv], T.of(v0, nv) - v0))
            for k, at, s, R, t in copies:
                if made[k] is None:
                    continue
                tid, s0, R0, t0 = made[k]                  # frame -> the part in place -> its copy
                rows.append([tid, s * s0, *Rotation.from_matrix(R @ R0).as_quat(), *(s * R @ t0 + t)])
            loose = 0
            if unique:
                keep = np.zeros(len(P), bool)
                for v0, nv in unique:
                    keep[v0:v0 + nv] = True
                Iu = I[keep[I[:, 0]]]
                if L.get('loose') == 'skeleton':           # long pieces: a mesh of the skeleton, simplified as one
                    used, inv = np.unique(Iu, return_inverse=True)
                    base = f'{vname}_{mat}'
                    save(out, base + '.pos', P[used], '<f4')
                    save(out, base + '.nrm', N[used], '<f4')
                    save(out, base + '.uv', UV[used], '<f4')
                    save(out, base + '.idx', inv.reshape(-1, 3), '<u4')
                    var['parts'].append({'mat': mat, 'file': base, 'nv': len(used), 'nt': len(Iu), 'uv': src})
                    loose, unique = len(Iu), []
            if unique:
                used, inv = np.unique(Iu, return_inverse=True)
                inv = inv.reshape(-1, 3)
                nc, lab = connected_components(coo_matrix((np.ones(len(inv) * 2, np.int8), (np.r_[inv[:, 0], inv[:, 1]], np.r_[inv[:, 1], inv[:, 2]])), shape=(len(used), len(used))), directed=False)
                w = np.bincount(lab, minlength=nc)
                cen = np.stack([np.bincount(lab, P[used, k], nc) / w for k in range(3)], 1)
                cell = np.unique(np.floor(cen / L.get('loose_m', 1.0)).astype(np.int64), axis=0, return_inverse=True)[1].reshape(-1)
                for c in range(int(cell.max()) + 1):
                    t = inv[cell[lab[inv[:, 0]]] == c]
                    vs, ti = np.unique(t, return_inverse=True)
                    v = used[vs]
                    tid, s, R, tr = part_of(mat, P[v], N[v], UV[v], ti.reshape(-1, 3))
                    meta['twigs'][tid]['loose'] = 1
                    rows.append([tid, s, *Rotation.from_matrix(R).as_quat(), *tr])
                    loose += len(ti) // 3
            note[mat] = {'triangles': len(I), 'copies': len(copies), 'exact': int(sum(ex[0])) if ex else len(copies), 'loose_triangles': loose}
        save(out, f'{vname}_inst.f32', np.array(rows, np.float32), '<f4')
        var.update(instances=len(rows), library=note, lo=lo.tolist(), hi=hi.tolist())
        meta['variants'].append(var)
    meta['textures'] = {}
    for mat, k in conf['materials'].items():
        t = g.g['materials'][k]['pbrMetallicRoughness']['baseColorTexture']
        rgb = g.dir + '/' + g.g['images'][g.g['textures'][t['index']]['source']]['uri']
        alpha = rgb.replace('_diff_', '_alpha_').replace('.jpg', '.png')
        has = os.path.exists(alpha)
        write_tex(out, mat, rgb, alpha if has else None, 1024 if has else 512)
        meta['textures'][mat] = mat
    with open(os.path.join(out, 'meta.json'), 'w', encoding='utf8') as f:
        json.dump(meta, f, indent=1)
    print(json.dumps({'asset': aid, 'materials': mats, 'library': [(t['mat'], t['nt']) for t in meta['twigs']][:40], 'parts': len(meta['twigs']),
                      'variants': [(v['node'], v['instances'], v['library'], [(p['mat'], p['nt']) for p in v['parts']]) for v in meta['variants']]}))


if __name__ == '__main__':
    main()
