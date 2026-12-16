# Hero tree, part 1: analyse the source twig geometry of a Poly Haven tree glTF.
# usage: python -I -X utf8 analyse_twigs.py <tree.gltf> <out dir> [pictures=3]
# Writes <out>/twigs.json (components, triangles per component, the unique twigs and their instances with the
# rigid + uniform-scale fit of each instance to its twig) and pictures <out>/twig_<k>_{wire,tex}.jpg.
# Method:
# - connected components of the twig primitive by shared vertex indices (scipy csgraph);
# - a twig instance = a run of stem components (> 4 triangles) and the needle components (4 triangles) after them,
#   in vertex order (the source's realised instances keep their vertex order);
# - two instances are the same twig when their stem/needle counts and their uv arrays (in vertex order) are equal;
#   the instance's transform is the Umeyama fit (rotation, uniform scale, translation) of the twig's first
#   instance to it, and its residual (max and rms vertex distance) is reported against the twig's size.
import sys
import os
import json
import hashlib
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gltf import Gltf  # noqa: E402


def components(I, nv):
    r = np.concatenate([I[:, 0], I[:, 1]])
    c = np.concatenate([I[:, 1], I[:, 2]])
    n, lab = connected_components(coo_matrix((np.ones(len(r), np.int8), (r, c)), shape=(nv, nv)), directed=False)
    return n, lab


def umeyama(X, Y):
    """s, R, t with Y ~ s R X + t (least squares)"""
    mx, my = X.mean(0), Y.mean(0)
    Xc, Yc = X - mx, Y - my
    S = Yc.T @ Xc / len(X)
    U, D, Vt = np.linalg.svd(S)
    E = np.eye(3)
    if np.linalg.det(U) * np.linalg.det(Vt) < 0:
        E[2, 2] = -1
    R = U @ E @ Vt
    vx = (Xc ** 2).sum() / len(X)
    s = np.trace(np.diag(D) @ E) / vx
    t = my - s * R @ mx
    return s, R, t


def instances_of(p):
    """split the twig primitive into instances: list of (vertex range a, e, stem tri counts, needle count)"""
    I, P = p['idx'], p['pos']
    nv = len(P)
    n, lab = components(I, nv)
    tl = lab[I[:, 0]]
    tc = np.bincount(tl, minlength=n)
    vc = np.bincount(lab, minlength=n)
    first = np.full(n, nv)
    np.minimum.at(first, lab, np.arange(nv))
    last = np.zeros(n, np.int64)
    np.maximum.at(last, lab, np.arange(nv))
    order = np.argsort(first)
    tco = tc[order]
    out = []
    i = 0
    while i < n:
        j = i
        stems = []
        while j < n and tco[j] > 4:
            stems.append(int(tco[j]))
            j += 1
        k = j
        while k < n and tco[k] == 4:
            k += 1
        a = int(first[order[i]])
        e = int(first[order[k]]) if k < n else nv
        out.append((a, e, stems, k - j))
        i = k
    stats = {
        'components': int(n),
        'contiguous': int(np.sum(last - first + 1 == vc)),
        'needle_components': int(np.sum(tc == 4)),
        'stem_components': int(np.sum(tc > 4)),
        'tris_per_component': {str(int(u)): int(c) for u, c in zip(*np.unique(tc, return_counts=True))},
        'verts_per_needle': sorted(set(int(v) for v in vc[tc == 4])),
    }
    return out, stats, lab, tl


def pca(X):
    c = X - X.mean(0)
    w, V = np.linalg.eigh(c.T @ c / len(X))
    return w[::-1], V[:, ::-1]


def needle_dims(P, I, a, e):
    """needle length (along the strip) and width, from each 6-vertex needle of the range [a, e)"""
    # needle vertices come in pairs across the strip: (0,1) base, (2,3) middle, (4,5) tip
    Ls, Ws = [], []
    v = a
    while v + 6 <= e:
        q = P[v:v + 6]
        base = (q[0] + q[1]) / 2
        tip = (q[4] + q[5]) / 2
        Ls.append(np.linalg.norm(tip - base))
        Ws.append(max(np.linalg.norm(q[0] - q[1]), np.linalg.norm(q[2] - q[3])))
        v += 6
    return np.array(Ls), np.array(Ws)


def tube_rings(P, UV):
    """a tube's rings: vertices of one uv coordinate along the tube; radius = mean distance to the ring centroid.
    The coordinate that gives rings of 3 or more vertices is the one along the tube. Returns radii in vertex order
    of the rings (base first as the source writes them)."""
    best = None
    for ax in (0, 1):
        key = np.round(UV[:, ax] * 4096).astype(np.int64)
        u, inv, cnt = np.unique(key, return_inverse=True, return_counts=True)
        ok = cnt >= 3
        if ok.sum() < 2:
            continue
        score = ok.mean()
        if best is None or score > best[0]:
            best = (score, inv, ok, cnt)
    if best is None:
        return []
    _, inv, ok, cnt = best
    radii = []
    seen = []
    for g in range(len(ok)):
        if not ok[g]:
            continue
        m = inv == g
        q = P[m]
        radii.append((int(np.where(m)[0][0]), float(np.linalg.norm(q - q.mean(0), axis=1).mean())))
    radii.sort()
    return [r for _, r in radii]


def stem_radii(P, UV, I, a, stem_end):
    """per stem component of the twig: radius at its first and last ring (m)"""
    out = []
    sub = I[(I.min(1) >= a) & (I.max(1) < stem_end)] - a
    n, lab = components(sub, stem_end - a)
    for k in range(n):
        vs = np.where(lab == k)[0]
        if len(vs) < 6:
            continue
        r = tube_rings(P[a + vs], UV[a + vs])
        if len(r) >= 2:
            out.append([r[0], r[-1], min(r)])
    return out


def raster(Pv, UVv, T, tex, alpha, size, wire=False, edge=None):
    """orthographic render of triangles (view coords x,y in [0,size), z depth) with texture and alpha test"""
    from PIL import Image, ImageDraw
    if wire:
        img = Image.new('RGB', (size, size), (250, 250, 250))
        d = ImageDraw.Draw(img)
        for t in T:
            pts = [(float(Pv[i, 0]), float(Pv[i, 1])) for i in t]
            d.line(pts + [pts[0]], fill=(30, 60, 30) if edge is None else edge(t), width=1)
        return img
    S = 2
    W = size * S
    col = np.full((W, W, 3), 250, np.float32)
    zb = np.full((W, W), np.inf, np.float32)
    th, tw = tex.shape[:2]
    Q = Pv[:, :2] * S
    for t in T:
        p0, p1, p2 = Q[t[0]], Q[t[1]], Q[t[2]]
        x0 = int(max(0, np.floor(min(p0[0], p1[0], p2[0]))))
        x1 = int(min(W - 1, np.ceil(max(p0[0], p1[0], p2[0]))))
        y0 = int(max(0, np.floor(min(p0[1], p1[1], p2[1]))))
        y1 = int(min(W - 1, np.ceil(max(p0[1], p1[1], p2[1]))))
        if x1 < x0 or y1 < y0:
            continue
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1) + 0.5, np.arange(y0, y1 + 1) + 0.5)
        den = (p1[1] - p2[1]) * (p0[0] - p2[0]) + (p2[0] - p1[0]) * (p0[1] - p2[1])
        if abs(den) < 1e-12:
            continue
        b0 = ((p1[1] - p2[1]) * (xs - p2[0]) + (p2[0] - p1[0]) * (ys - p2[1])) / den
        b1 = ((p2[1] - p0[1]) * (xs - p2[0]) + (p0[0] - p2[0]) * (ys - p2[1])) / den
        b2 = 1 - b0 - b1
        m = (b0 >= 0) & (b1 >= 0) & (b2 >= 0)
        if not m.any():
            continue
        z = b0 * Pv[t[0], 2] + b1 * Pv[t[1], 2] + b2 * Pv[t[2], 2]
        u = b0 * UVv[t[0], 0] + b1 * UVv[t[1], 0] + b2 * UVv[t[2], 0]
        v = b0 * UVv[t[0], 1] + b1 * UVv[t[1], 1] + b2 * UVv[t[2], 1]
        tx = (np.mod(u, 1.0) * tw).astype(int).clip(0, tw - 1)
        ty = (np.mod(v, 1.0) * th).astype(int).clip(0, th - 1)
        a = alpha[ty, tx] >= 128
        sub = zb[y0:y1 + 1, x0:x1 + 1]
        m = m & a & (z < sub)
        sub[m] = z[m]
        col[y0:y1 + 1, x0:x1 + 1][m] = tex[ty, tx][m]
    img = Image.fromarray(col.clip(0, 255).astype(np.uint8)).resize((size, size), Image.LANCZOS)
    return img


def main():
    src, out = sys.argv[1], sys.argv[2]
    npics = int(sys.argv[3]) if len(sys.argv) > 3 else 3
    os.makedirs(out, exist_ok=True)
    g = Gltf(src)
    twigs = {}   # signature -> record
    report = {'source': src.replace('\\', '/'), 'variants': []}
    keep = {}
    for mi, name in g.meshes():
        p = g.prim(mi, 'twig')
        if p is None:
            continue
        P, UV, I = p['pos'].astype(np.float64), p['uv'], p['idx']
        inst, stats, lab, tl = instances_of(p)
        # triangles of each vertex range: triangles are in vertex order too (checked below)
        tri_first = I.min(1)
        tri_order_ok = bool(np.all(np.diff(tri_first) >= -100000))
        vr = {'mesh': name, 'triangles': int(len(I)), 'vertices': int(len(P)), **stats, 'instances': len(inst)}
        nref = 0
        for (a, e, stems, nneedle) in inst:
            uvq = np.round(UV[a:e] * 65536).astype(np.int32)
            sig = hashlib.sha1(uvq.tobytes() + np.array(stems + [nneedle], np.int32).tobytes()).hexdigest()[:16]
            ts = np.where((tri_first >= a) & (tri_first < e))[0]
            if sig not in twigs:
                X = P[a:e]
                w, V = pca(X)
                Ls, Ws = needle_dims(P, I, a + (e - a) - nneedle * 6, e) if nneedle else (np.zeros(0), np.zeros(0))
                stem_end = e - nneedle * 6
                twigs[sig] = {
                    'id': len(twigs), 'sig': sig, 'stems': stems, 'needles': nneedle, 'vertices': e - a,
                    'triangles': int(len(ts)), 'first': {'mesh': name, 'a': a, 'e': e},
                    'size_m': float(np.sqrt(w[0]) * 4), 'pca_sd_m': [float(np.sqrt(max(x, 0))) for x in w],
                    'flatness': float(np.sqrt(max(w[2], 0)) / np.sqrt(w[0])),
                    'needle_length_m': [float(np.percentile(Ls, q)) for q in (10, 50, 90)] if len(Ls) else None,
                    'needle_width_m': [float(np.percentile(Ws, q)) for q in (10, 50, 90)] if len(Ws) else None,
                    'stem_radius_first_last_min_m': stem_radii(P, UV, I, a, stem_end),
                    'uv_stems': [UV[a:stem_end].min(0).tolist(), UV[a:stem_end].max(0).tolist()],
                    'uv_needles': [UV[stem_end:e].min(0).tolist(), UV[stem_end:e].max(0).tolist()] if nneedle else None,
                    'count': 0, 'per_variant': {}, 'scale': [], 'res_max_rel': 0.0, 'res_rms_rel': 0.0,
                }
                keep[sig] = (P[a:e].copy(), UV[a:e].copy(), I[ts] - a)
            tw = twigs[sig]
            X = keep[sig][0]
            Y = P[a:e]
            s, R, t = umeyama(X, Y)
            res = np.linalg.norm((s * (R @ X.T)).T + t - Y, axis=1)
            tw['res_max_rel'] = max(tw['res_max_rel'], float(res.max() / (tw['size_m'] * s)))
            tw['res_rms_rel'] = max(tw['res_rms_rel'], float(np.sqrt((res ** 2).mean()) / (tw['size_m'] * s)))
            tw['count'] += 1
            tw['per_variant'][name] = tw['per_variant'].get(name, 0) + 1
            tw['scale'].append(float(s))
            nref += len(ts)
        vr['triangles_in_instances'] = int(nref)
        vr['triangle_order_by_vertex'] = tri_order_ok
        report['variants'].append(vr)
    for tw in twigs.values():
        sc = np.array(tw.pop('scale'))
        tw['scale_p0_50_100'] = [float(sc.min()), float(np.median(sc)), float(sc.max())]
    report['unique_twigs'] = sorted(twigs.values(), key=lambda r: -r['count'])
    report['unique_count'] = len(twigs)
    report['instance_count'] = int(sum(t['count'] for t in twigs.values()))
    report['twig_triangles_source'] = int(sum(v['triangles'] for v in report['variants']))
    report['twig_triangles_unique'] = int(sum(t['triangles'] for t in twigs.values()))
    # texture use: share of the needle uv strip that the alpha map makes opaque
    from PIL import Image
    tdir = os.path.join(os.path.dirname(src), 'textures')
    alpha = np.array(Image.open(os.path.join(tdir, 'fir_tree_01_twig_alpha_4k.png')).convert('L'))
    tex = np.array(Image.open(os.path.join(tdir, 'fir_tree_01_twig_diff_4k.jpg')).convert('RGB')).astype(np.float32)
    used = np.zeros(alpha.shape, bool)
    for sig, (X, UVk, T) in keep.items():
        u = (np.mod(UVk[:, 0], 1) * 4096).astype(int).clip(0, 4095)
        v = (np.mod(UVk[:, 1], 1) * 4096).astype(int).clip(0, 4095)
        used[v, u] = True
    report['uv_max_u'] = float(max(np.max(k[1][:, 0]) for k in keep.values()))
    report['alpha_opaque_share_left_strip'] = float((alpha[:, : int(0.27 * 4096)] >= 128).mean())
    report['alpha_opaque_share_card_area'] = float((alpha[:, int(0.27 * 4096):] >= 128).mean())
    # needle-only alpha coverage over each needle's quad (in uv space): sample per needle triangle centroids
    cov = []
    for sig, (X, UVk, T) in keep.items():
        nneedle = twigs[sig]['needles']
        if not nneedle:
            continue
        base = len(X) - nneedle * 6
        for k in range(min(nneedle, 200)):
            q = UVk[base + k * 6: base + k * 6 + 6]
            lo, hi = q.min(0), q.max(0)
            us = np.linspace(lo[0], hi[0], 8)
            vs = np.linspace(lo[1], hi[1], 32)
            uu, vv = np.meshgrid(us, vs)
            tx = (np.mod(uu, 1) * 4096).astype(int).clip(0, 4095)
            ty = (np.mod(vv, 1) * 4096).astype(int).clip(0, 4095)
            cov.append((alpha[ty, tx] >= 128).mean())
    report['needle_quad_alpha_coverage_p10_50_90'] = [float(np.percentile(cov, q)) for q in (10, 50, 90)]
    with open(os.path.join(out, 'twigs.json'), 'w', encoding='utf8') as f:
        json.dump(report, f, indent=1)
    # pictures: the npics most repeated twigs, wireframe and textured, in their PCA plane
    for r in report['unique_twigs'][:npics]:
        X, UVk, T = keep[r['sig']]
        w, V = pca(X)
        c = (X - X.mean(0)) @ V
        ext = np.abs(c[:, :2]).max() * 1.08
        size = 1024
        Pv = np.stack([(c[:, 0] / ext * 0.5 + 0.5) * size, (0.5 - c[:, 1] / ext * 0.5) * size, -c[:, 2]], 1)
        nst = len(X) - r['needles'] * 6
        raster(Pv, UVk, T, tex, alpha, size, wire=True,
               edge=lambda t: (150, 60, 20) if t[0] < nst else (20, 90, 30)).save(os.path.join(out, f"twig_{r['id']}_wire.jpg"), quality=88)
        raster(Pv, UVk, T, tex, alpha, size).save(os.path.join(out, f"twig_{r['id']}_tex.jpg"), quality=88)
    print(json.dumps({k: report[k] for k in ('unique_count', 'instance_count', 'twig_triangles_source', 'twig_triangles_unique',
                                             'uv_max_u', 'needle_quad_alpha_coverage_p10_50_90')}))
    for r in report['unique_twigs']:
        print(r['id'], r['stems'], r['needles'], r['triangles'], r['count'], r['per_variant'], 'size', round(r['size_m'], 3),
              'flat', round(r['flatness'], 3), 'res', round(r['res_max_rel'], 6), 'scale', [round(x, 3) for x in r['scale_p0_50_100']],
              'needle L/W', r['needle_length_m'], r['needle_width_m'], 'stem r', r['stem_radius_first_last_min_m'])


if __name__ == '__main__':
    main()
