# Hero tree, part 2 (input of tools/hero/build.ts): the source glTF as plain arrays.
# usage: python -I -X utf8 export_source.py <tree.gltf> <out dir>
# Writes <out>/meta.json and raw little-endian arrays:
# - skeleton parts of each variant (bark, trunk, dead branches) at full resolution: <v>_<mat>.{pos,nrm,uv,idx}
#   (f32 x3, f32 x3, f32 x2 with the material's KHR_texture_transform applied, u32 x3); a part without uv gets a
#   cylindrical one (u: turn / 2 pi x 1.376, v: height x 1.186, the store bake's ranges for trunk_c)
# - each unique twig once, in its own frame (vertices less their centroid): twig<k>.{pos,nrm,uv,idx}
# - each variant's twig instances: <v>_inst.f32, 9 floats each (twig id, scale, quaternion x y z w, then the
#   position of the twig's centroid: 9 in all) in the mesh's own space (the node translation is not applied)
# - the textures used for voxel colour and coverage: tex_<mat>.rgba (u32 w, u32 h, then RGBA8), 1024 px for the twig
#   (colour from the diffuse map, alpha from the alpha map), 512 px for the others
import sys
import os
import json
import hashlib
import numpy as np
from scipy.spatial.transform import Rotation

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gltf import Gltf  # noqa: E402
from analyse_twigs import instances_of, umeyama  # noqa: E402

MATS = {'bark': 'bark', 'trunk_a': 'trunk_a', 'trunk_b': 'trunk_b', 'trunk_c': 'trunk_c', 'dead_branches': 'dead_branches', 'twig': 'twig'}


def tex_transform(g, prim_material, uv):
    m = g.g['materials'][prim_material]
    bc = m.get('pbrMetallicRoughness', {}).get('baseColorTexture', {})
    tt = bc.get('extensions', {}).get('KHR_texture_transform')
    if not tt:
        return uv
    off = np.array(tt.get('offset', [0, 0]), np.float64)
    sc = np.array(tt.get('scale', [1, 1]), np.float64)
    if tt.get('rotation', 0):
        raise SystemExit('texture rotation not handled')
    return uv * sc + off


def save(out, name, arr, dt):
    np.ascontiguousarray(arr, dtype=dt).tofile(os.path.join(out, name))


def write_tex(out, name, rgb_path, alpha_path, size):
    from PIL import Image
    im = Image.open(rgb_path).convert('RGB').resize((size, size), Image.LANCZOS)
    a = Image.open(alpha_path).convert('L').resize((size, size), Image.LANCZOS) if alpha_path else Image.new('L', (size, size), 255)
    px = np.dstack([np.array(im), np.array(a)]).astype(np.uint8)
    with open(os.path.join(out, f'tex_{name}.rgba'), 'wb') as f:
        f.write(np.array([size, size], '<u4').tobytes())
        f.write(px.tobytes())


def main():
    src, out = sys.argv[1], sys.argv[2]
    os.makedirs(out, exist_ok=True)
    g = Gltf(src)
    meta = {'source': src.replace('\\', '/'), 'variants': [], 'twigs': []}
    twigs = {}
    for mi, name in g.meshes():
        node = g.node_of_mesh(mi)
        vname = node['name']
        var = {'mesh': name, 'node': vname, 'parts': [], 'instances': 0}
        mats = [g.g['materials'][p['material']]['name'].replace('fir_tree_01_', '') for p in g.g['meshes'][mi]['primitives']]
        lo = np.full(3, np.inf)
        hi = np.full(3, -np.inf)
        for pi, p in enumerate(g.g['meshes'][mi]['primitives']):
            mat = mats[pi]
            pr = g.prim(mi, 'fir_tree_01_' + mat)
            P = pr['pos'].astype(np.float32)
            lo = np.minimum(lo, P.min(0))
            hi = np.maximum(hi, P.max(0))
            if mat == 'twig':
                inst, stats, lab, tl = instances_of(pr)
                Pd = pr['pos'].astype(np.float64)
                UV = pr['uv']
                I = pr['idx']
                tri_first = I.min(1)
                rows = []
                for (a, e, stems, nneedle) in inst:
                    uvq = np.round(UV[a:e] * 65536).astype(np.int32)
                    sig = hashlib.sha1(uvq.tobytes() + np.array(stems + [nneedle], np.int32).tobytes()).hexdigest()[:16]
                    if sig not in twigs:
                        X = Pd[a:e]
                        c = X.mean(0)
                        ts = np.where((tri_first >= a) & (tri_first < e))[0]
                        k = len(twigs)
                        twigs[sig] = {'id': k, 'X': X, 'c': c}
                        save(out, f'twig{k}.pos', X - c, '<f4')
                        save(out, f'twig{k}.nrm', pr['nrm'][a:e], '<f4')
                        save(out, f'twig{k}.uv', UV[a:e], '<f4')
                        save(out, f'twig{k}.idx', I[ts] - a, '<u4')
                        meta['twigs'].append({'id': k, 'sig': sig, 'nv': int(e - a), 'nt': int(len(ts)), 'stems': stems, 'needles': int(nneedle),
                                              'first': name, 'radius': float(np.linalg.norm(X - c, axis=1).max())})
                    tw = twigs[sig]
                    s, R, t = umeyama(tw['X'] - tw['c'], Pd[a:e])
                    q = Rotation.from_matrix(R).as_quat()   # x y z w
                    rows.append([tw['id'], s, *q, *t])
                rows = np.array(rows, np.float32)
                save(out, f'{vname}_inst.f32', rows, '<f4')
                var['instances'] = int(len(rows))
                var['twig_tris'] = int(len(I))
                continue
            UVp = pr.get('uv')
            if UVp is None:
                ang = np.arctan2(P[:, 2], P[:, 0])
                UVp = np.stack([(ang / (2 * np.pi) + 0.5) * 1.376, P[:, 1] * 1.186], 1)
                uvsrc = 'cylindrical'
            else:
                UVp = tex_transform(g, p['material'], UVp.astype(np.float64))
                uvsrc = 'source'
            base = f'{vname}_{mat}'
            save(out, base + '.pos', P, '<f4')
            save(out, base + '.nrm', pr['nrm'], '<f4')
            save(out, base + '.uv', UVp, '<f4')
            save(out, base + '.idx', pr['idx'], '<u4')
            var['parts'].append({'mat': mat, 'file': base, 'nv': int(len(P)), 'nt': int(len(pr['idx'])), 'uv': uvsrc})
        var['lo'] = lo.tolist()
        var['hi'] = hi.tolist()
        meta['variants'].append(var)
    tdir = os.path.join(os.path.dirname(src), 'textures')
    T = lambda n: os.path.join(tdir, f'fir_tree_01_{n}_4k.' + ('png' if n.endswith('alpha') else 'jpg'))
    write_tex(out, 'twig', T('twig_diff'), T('twig_alpha'), 1024)
    for m in ('bark', 'trunk_a', 'trunk_b'):
        write_tex(out, m, T(m + '_diff'), None, 512)
    # trunk_c and dead_branches take the bark's colour map in the source (trunk_c with its own texture transform)
    meta['textures'] = {'twig': 'twig', 'bark': 'bark', 'trunk_a': 'trunk_a', 'trunk_b': 'trunk_b', 'trunk_c': 'bark', 'dead_branches': 'bark'}
    with open(os.path.join(out, 'meta.json'), 'w', encoding='utf8') as f:
        json.dump(meta, f, indent=1)
    print(json.dumps({'twigs': len(meta['twigs']), 'variants': [(v['node'], v['instances'], [(p['mat'], p['nt']) for p in v['parts']], v['lo'], v['hi']) for v in meta['variants']]}))


if __name__ == '__main__':
    main()
