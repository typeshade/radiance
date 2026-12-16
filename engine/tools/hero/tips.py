# Hero tree, part 6: radius of the branch ends in the source, and their width in pixels at a distance.
# usage: python -I -X utf8 tips.py <export dir (export_source.py)> <out json>
# A tube's rings are the vertices of one uv coordinate along it (analyse_twigs.tube_rings); a tube's end radius is the
# radius of its last ring (the ring farthest from the trunk's axis). Pixel width at d (1080 rows, vertical fov 60 deg):
# 2 r / (2 d tan 30 deg / 1080).
import sys, os, json
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from analyse_twigs import components, tube_rings  # noqa: E402

src, out = sys.argv[1], sys.argv[2]
meta = json.load(open(os.path.join(src, 'meta.json'), encoding='utf8'))
px = lambda d: 2 * d * np.tan(np.pi / 6) / 1080
res = {}
def ends(pos, uv, idx):
    n, lab = components(idx, len(pos))
    r_end = []
    for k in range(n):
        vs = np.where(lab == k)[0]
        if len(vs) < 8:
            continue
        P, U = pos[vs], uv[vs]
        best = None
        for ax in (0, 1):
            key = np.round(U[:, ax] * 4096).astype(np.int64)
            u, inv, cnt = np.unique(key, return_inverse=True, return_counts=True)
            ok = cnt >= 3
            if ok.sum() < 2:
                continue
            if best is None or ok.mean() > best[0]:
                best = (ok.mean(), inv, ok)
        if best is None:
            continue
        _, inv, ok = best
        rings = []
        for gi in np.where(ok)[0]:
            q = P[inv == gi]
            c = q.mean(0)
            rings.append((np.hypot(c[0], c[2]), float(np.linalg.norm(q - c, axis=1).mean())))
        rings.sort()
        r_end.append(rings[-1][1])
    return np.array(r_end)
for v in meta['variants']:
    for p in v['parts']:
        if p['mat'] not in ('bark', 'dead_branches'):
            continue
        f = os.path.join(src, p['file'])
        pos = np.fromfile(f + '.pos', '<f4').reshape(-1, 3); uv = np.fromfile(f + '.uv', '<f4').reshape(-1, 2); idx = np.fromfile(f + '.idx', '<u4').reshape(-1, 3).astype(np.int64)
        r = ends(pos, uv, idx)
        res.setdefault(p['mat'], []).extend(r.tolist())
tw = []
for t in meta['twigs']:
    pos = np.fromfile(os.path.join(src, f"twig{t['id']}.pos"), '<f4').reshape(-1, 3); uv = np.fromfile(os.path.join(src, f"twig{t['id']}.uv"), '<f4').reshape(-1, 2); idx = np.fromfile(os.path.join(src, f"twig{t['id']}.idx"), '<u4').reshape(-1, 3).astype(np.int64)
    ns = t['nv'] - t['needles'] * 6
    sub = idx[(idx.max(1) < ns)]
    tw.extend(ends(pos[:ns], uv[:ns], sub).tolist())
res['twig_stems'] = tw
outj = {}
for k, r in res.items():
    r = np.array(r); r = r[(r > 1e-4) & (r < 0.2)]
    q = {s: float(np.percentile(r, s)) for s in (10, 50, 90)}
    outj[k] = {'ends': int(len(r)), 'radius_m_p10_50_90': [q[10], q[50], q[90]], 'width_px_p10_50_90_at': {str(d): [2 * q[s] / px(d) for s in (10, 50, 90)] for d in (2, 8, 25, 80)}}
json.dump(outj, open(out, 'w'), indent=1)
print(json.dumps(outj, indent=1))
