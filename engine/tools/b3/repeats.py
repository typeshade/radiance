# Repeated parts of a source glTF: which runs of vertices of a primitive are one piece placed many times (a tree's sprays, a
# branch's leaves). A modelling tool that writes its instances out keeps each one's vertex order, so two copies of a
# part have the same uv array, and one similarity (rotation, uniform scale, translation) takes one to the other.
# usage: python -I -X utf8 repeats.py <asset.gltf> [material suffix ...]   (prints a table; export_parts.py imports find)
# Method, from the first vertex not explained yet: the places whose next PROBE uv equal those here; for each, how far the
# uv stay equal and the fit of the first PROBE vertices holds; the part ends where most of the copies leave (at the end
# of a connected component). No copy: the component there is unique geometry.
# find_stems is for sprays whose needles lie in the same primitive as their stems (needles are too alike to start a run): a
# spray is a run of stem components (more than NEEDLE vertices) and the needles after them, and two sprays are one part when
# their stems are equal. `exact` says whether the needles are equal too; else the part's needles stand for the copy's.
import os
import sys
import json
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'hero'))
from gltf import Gltf  # noqa: E402

NEEDLE = 24  # the most vertices of a component that is a needle or a bundle's piece
TOL = 2e-3   # the largest residual of a copy, of the part's size


def similarity(X, Y):
    """s, R, t with Y = s R X + t (least squares, rotation only)"""
    mx, my = X.mean(0), Y.mean(0)
    A, B = X - mx, Y - my
    U, D, Vt = np.linalg.svd(B.T @ A / len(X))
    E = np.eye(3)
    if np.linalg.det(U) * np.linalg.det(Vt) < 0:
        E[2, 2] = -1
    R = U @ E @ Vt
    v = (A ** 2).sum() / len(X)
    s = float(np.trace(np.diag(D) @ E) / v) if v > 0 else 1.0
    return s, R, my - s * R @ mx


def ends_of(I, nv):
    """per vertex the end (exclusive) of the run of vertices that holds its connected component, runs closed in order"""
    n, lab = connected_components(coo_matrix((np.ones(len(I) * 2, np.int8), (np.r_[I[:, 0], I[:, 1]], np.r_[I[:, 1], I[:, 2]])), shape=(nv, nv)), directed=False)
    last = np.zeros(n, np.int64)
    np.maximum.at(last, lab, np.arange(nv))
    first = np.full(n, nv, np.int64)
    np.minimum.at(first, lab, np.arange(nv))
    reach = np.maximum.accumulate(last[lab])
    cut = np.where(reach == np.arange(nv))[0] + 1        # after these vertices no component is open
    return cut, n


def find(P, UV, I, probe=48, most=24):
    """parts: [(first vertex, vertices)], copies: [(part, first vertex, s, R, t)], unique: [(first vertex, vertices)]"""
    nv = len(P)
    P = P.astype(np.float64)
    q = np.round(UV * 65536).astype(np.int64)
    key = (q[:, 0] << 32) ^ (q[:, 1] & 0xffffffff)
    cut, _ = ends_of(I, nv)
    starts = np.r_[0, cut[:-1]]
    # a hash of the probe uv after each start: copies of a part start with equal hashes
    w = np.random.default_rng(1).integers(1, 1 << 62, probe, dtype=np.int64)
    kp = np.r_[key, np.full(probe, -1, np.int64)]
    h = np.zeros(len(starts), np.int64)
    with np.errstate(over='ignore'):
        for k in range(probe):
            h += kp[starts + k] * w[k]
    order = np.argsort(h, kind='stable')
    hs = h[order]
    where = {int(s): i for i, s in enumerate(starts)}
    parts, copies, unique = [], [], []
    lib = {}
    at = 0

    def fits(a, b, n):
        """how many of the n vertices from b are the part from a under one similarity"""
        n = min(n, nv - b)
        k = min(n, probe)
        if k < 4 or (key[a:a + k] != key[b:b + k]).any():
            return 0, None
        s, R, t = similarity(P[a:a + k], P[b:b + k])
        size = max(np.abs(P[a:a + k] - P[a:a + k].mean(0)).max() * s, 0.05)
        m, step = 0, 256
        while m < n:
            c = min(n, m + step)
            bad = np.where((key[a + m:a + c] != key[b + m:b + c]) | (np.abs(P[b + m:b + c] - (s * P[a + m:a + c] @ R.T + t)).max(1) > TOL * size))[0]
            if len(bad):
                m += int(bad[0])
                break
            m = c
            step *= 4
        return m, (s, R, t)

    ci = 0
    while at < nv:
        ci = where[at]
        done = False
        for pi in lib.get(int(h[ci]), []):
            a, n = parts[pi]
            m, T = fits(a, at, n)
            if m == n:
                copies.append((pi, at, *similarity(P[a:a + n], P[at:at + n])))
                at += n
                done = True
                break
        if done:
            continue
        # a new part: how far do later places with the same start follow this one
        lo, hi = np.searchsorted(hs, h[ci], side='left'), np.searchsorted(hs, h[ci], side='right')
        j = lo + np.searchsorted(order[lo:hi], ci, side='right')
        others = starts[order[j:min(hi, j + most * 8)]]
        lens = []
        for b in (int(x) for x in others[:: max(1, len(others) // most)]):
            m, _ = fits(at, b, b - at)
            c = np.searchsorted(cut, at + m, side='right') - 1    # the last component end the copy reaches
            if c >= 0 and cut[c] > at:
                lens.append(int(cut[c] - at))
        if lens:
            # the shortest run that two copies end at: the atom, not a branch built of it
            v, c = np.unique(lens, return_counts=True)
            c = v[(c >= 2) & (v >= probe)]
            n = int(c[0] if len(c) else v[-1])
            lib.setdefault(int(h[ci]), []).append(len(parts))
            parts.append((at, n))
            copies.append((len(parts) - 1, at, 1.0, np.eye(3), np.zeros(3)))
            at += n
        else:
            n = int(cut[ci] - at)
            if unique and unique[-1][0] + unique[-1][1] == at:
                unique[-1] = (unique[-1][0], unique[-1][1] + n)
            else:
                unique.append((at, n))
            at += n
    # the probe reads past a part smaller than itself: component by component, the unique runs may still be copies
    rest, groups = [], {}
    for pi, (a, n) in enumerate(parts):
        groups.setdefault(key[a:a + n].tobytes(), []).append(pi)
    loose = []
    for v0, n in unique:
        c = cut[np.searchsorted(cut, v0, side='right'):np.searchsorted(cut, v0 + n, side='right')]
        loose += [(int(b), int(e - b)) for b, e in zip(np.r_[v0, c[:-1]], c)]
    for b, n in loose:
        k = key[b:b + n].tobytes()
        for pi in groups.get(k, []) if n > 3 else []:
            a = parts[pi][0]
            s, R, t = similarity(P[a:a + n], P[b:b + n])
            if np.abs(P[b:b + n] - (s * P[a:a + n] @ R.T + t)).max() <= TOL * max(np.ptp(P[b:b + n], axis=0).max(), 0.05):
                copies.append((pi, b, s, R, t))
                break
        else:
            if n > 3:
                groups.setdefault(k, []).append(len(parts))
                parts.append((b, n))
                copies.append((len(parts) - 1, b, 1.0, np.eye(3), np.zeros(3)))
            else:
                rest.append((b, n))
    # a new part without a second copy is unique geometry after all
    many = np.bincount([c[0] for c in copies], minlength=len(parts))
    old = sum(len(x) for x in lib.values())
    keep = [pi for pi in range(len(parts)) if pi < old or many[pi] > 1]
    new = {pi: i for i, pi in enumerate(keep)}
    unique = rest + [parts[pi] for pi in range(len(parts)) if pi not in new]
    return [parts[pi] for pi in keep], [(new[c[0]], *c[1:]) for c in copies if c[0] in new], sorted(unique)


def find_stems(P, UV, I):
    """the same three lists as find, and per copy whether it is exact; the needles of a copy that is not are the part's"""
    nv = len(P)
    P = P.astype(np.float64)
    q = np.round(UV * 65536).astype(np.int64)
    key = (q[:, 0] << 32) ^ (q[:, 1] & 0xffffffff)
    cut, _ = ends_of(I, nv)
    st = np.r_[0, cut[:-1]]
    big = (cut - st) > NEEDLE
    head = np.where(big & ~np.r_[False, big[:-1]])[0]          # the first stem component of each spray
    ends = np.r_[head[1:], len(st)]
    unique = [(0, int(st[head[0]]))] if head[0] > 0 else []
    groups = {}
    for h, e in zip(head, ends):
        k = h
        while k < e and big[k]:
            k += 1
        a, b, z = int(st[h]), int(st[k]) if k < len(st) else nv, int(cut[e - 1])
        groups.setdefault((b - a, hash(key[a:b].tobytes())), []).append((a, b, z))
    parts, copies, exact = [], [], []
    for (_, _), l in groups.items():
        n = np.array([z - a for a, b, z in l])
        a0, b0, z0 = l[int(np.argsort(n)[len(n) // 2])]          # the spray of the median size stands for the part
        parts.append((a0, z0 - a0))
        for a, b, z in l:
            s, R, t = similarity(P[a0:b0], P[a:b])
            ok = z - a == z0 - a0 and (key[a:z] == key[a0:z0]).all()
            if ok:
                s, R, t = similarity(P[a0:z0], P[a:z])
                e = np.abs(P[a:z] - (s * P[a0:z0] @ R.T + t)).max()
                ok = bool(e <= TOL * max(np.ptp(P[a:z], axis=0).max(), 0.05))
                if not ok:
                    s, R, t = similarity(P[a0:b0], P[a:b])
            copies.append((len(parts) - 1, a, s, R, t))
            exact.append(ok)
    return parts, copies, unique, exact


if __name__ == '__main__':
    g = Gltf(sys.argv[1])
    want = sys.argv[2:]
    for mi, name in g.meshes():
        for p in g.g['meshes'][mi]['primitives']:
            mat = g.material_name(p)
            if want and not any(mat.endswith(w) for w in want):
                continue
            a = p['attributes']
            P, UV = g.acc(a['POSITION']), g.acc(a['TEXCOORD_0']) if 'TEXCOORD_0' in a else None
            I = g.acc(p['indices']).astype(np.int64).reshape(-1, 3)
            if UV is None or not len(I):
                print(name, mat, len(I), 'no uv')
                continue
            stems = os.environ.get('STEMS') == '1'
            parts, copies, unique, *ex = find_stems(P, UV, I) if stems else find(P, UV, I)
            cnt = np.bincount([c[0] for c in copies], minlength=len(parts)) if copies else []
            cov = sum(parts[c[0]][1] for c in copies)
            f = np.sort(I.min(1))
            tn = [int(np.searchsorted(f, a0 + n) - np.searchsorted(f, a0)) for a0, n in parts]
            sc = [c[2] for c in copies]
            print(json.dumps({'mesh': name, 'mat': mat, 'tris': len(I), 'verts': len(P), 'parts': len(parts), 'copies': len(copies), 'covered': round(cov / len(P), 4), **({'exact': int(sum(ex[0]))} if ex else {}), 'uniqueRuns': len(unique), 'partTris': int(sum(tn)),
                              'top': sorted([(int(c), t) for c, t in zip(cnt, tn)], reverse=True)[:12], 'scale': [round(min(sc), 3), round(max(sc), 3)] if sc else None}))
