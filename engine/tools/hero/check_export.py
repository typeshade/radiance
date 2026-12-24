# The check of export_usd.py's arrays against the USD files, by a second way of reading them.
# usage: python -I -X utf8 check_export.py <tree of tools/hero/trees.json> <export dir> [points an instance, default 40]
# - triangles: a recursive count over the stage, an instancer counted by its prototypes (nothing flattened)
# - bounds: each corner of each drawn triangle, through the transforms USD gives (UsdGeom.PointInstancer with the
#   prototype's own transform, XformCache for the rest), against the bounds of the exported arrays placed as build.ts
#   places them; USD's ComputeWorldBound beside them (it reads the
#   extents the file states, which are up to 0.09 m off the points)
# - positions: points sampled in every instance, USD's place against scale, quaternion and position of the instance row
# Fails (exit 1) on another triangle count, a bound over 1 mm off, or a sampled point over 1 mm off.
import sys
import os
import json
import numpy as np
from pxr import Usd, UsdGeom, Gf

TOL = 0.001


def main():
    name, d = sys.argv[1], sys.argv[2]
    per = int(sys.argv[3]) if len(sys.argv) > 3 else 40
    cfg = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'trees.json'), encoding='utf8'))[name]
    meta = json.load(open(os.path.join(d, 'meta.json'), encoding='utf8'))
    f32 = lambda n, w: np.fromfile(os.path.join(d, n), '<f4').reshape(-1, w).astype(np.float64)
    twig = [f32(f'twig{t["id"]}.pos', 3) for t in meta['twigs']]
    rng, bad = np.random.default_rng(1), 0

    def rotate(q, p):
        t = 2 * np.cross(q[:3], p)
        return p + q[3] * t + np.cross(q[:3], t)

    for (model, f), var in zip(cfg['usd']['trees'].items(), meta['variants']):
        stage = Usd.Stage.Open(cfg['usd']['dir'] + '/' + f)
        t = Usd.TimeCode.Default()
        xc = UsdGeom.XformCache(t)
        cnt, corners = {}, {}

        def tris(p):
            k = str(p.GetPath())
            if k not in cnt:
                c = np.asarray(UsdGeom.Mesh(p).GetFaceVertexCountsAttr().Get())
                cnt[k] = int((c - 2).sum())
            return cnt[k]

        def used(p):
            k = str(p.GetPath())
            if k not in corners:
                m = UsdGeom.Mesh(p)
                corners[k] = np.asarray(m.GetPointsAttr().Get(), np.float64)[np.unique(np.asarray(m.GetFaceVertexIndicesAttr().Get()))]
            return corners[k]

        def kids(p):
            return [c for c in p.GetFilteredChildren(Usd.TraverseInstanceProxies()) if not (UsdGeom.Imageable(c) and UsdGeom.Imageable(c).GetVisibilityAttr().Get() == 'invisible')]

        def count(p):
            if p.GetTypeName() == 'PointInstancer':
                I = UsdGeom.PointInstancer(p)
                pr = [count(stage.GetPrimAtPath(q)) for q in I.GetPrototypesRel().GetTargets()]
                return sum(pr[j] * n for j, n in enumerate(np.bincount(np.asarray(I.GetProtoIndicesAttr().Get()), minlength=len(pr))))
            return (tris(p) if p.IsA(UsdGeom.Mesh) else 0) + sum(count(c) for c in kids(p))

        def places(p, m):
            """(mesh prim, world matrix) of everything drawn under p, m the matrix over p's own transform."""
            if p.GetTypeName() == 'PointInstancer':
                I = UsdGeom.PointInstancer(p)
                pr = [stage.GetPrimAtPath(q) for q in I.GetPrototypesRel().GetTargets()]
                own = xc.GetLocalTransformation(p)[0]
                for j, x in zip(I.GetProtoIndicesAttr().Get(), I.ComputeInstanceTransformsAtTime(t, t, UsdGeom.PointInstancer.IncludeProtoXform)):
                    q = pr[j]
                    inv = xc.GetLocalTransformation(q)[0].GetInverse() if UsdGeom.Xformable(q) else Gf.Matrix4d(1)
                    yield list(places(q, inv * x * own * m))   # places() puts the prototype's own transform back
                return
            w = (xc.GetLocalTransformation(p)[0] if UsdGeom.Xformable(p) else Gf.Matrix4d(1)) * m
            if p.IsA(UsdGeom.Mesh):
                yield (p, w)
            for c in kids(p):
                yield from places(c, w)

        def flat(x):
            for y in x:
                if isinstance(y, list):
                    yield from flat(y)
                else:
                    yield y

        root = stage.GetDefaultPrim() or stage.GetPseudoRoot()
        n = count(root)
        # the exported tree: its bounds, and for each placed instance the rows that make it
        rows = f32(f'{model}_inst.f32', 9)
        lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
        for p in var['parts']:
            P = f32(p['file'] + '.pos', 3)
            lo, hi = np.minimum(lo, P.min(0)), np.maximum(hi, P.max(0))
        groups, last = [], None
        for r in rows:
            key = r[1:].tobytes()
            if key != last:
                groups.append([])
            groups[-1].append(r)
            last = key
        ulo, uhi, worst, i = np.full(3, np.inf), np.full(3, -np.inf), 0.0, 0
        for item in places(root, Gf.Matrix4d(1)):
            inst = isinstance(item, list)
            pts = []
            for p, w in flat([item]):
                W = used(p) @ np.array(w)[:3, :3] + np.array(w)[3, :3]
                ulo, uhi = np.minimum(ulo, W.min(0)), np.maximum(uhi, W.max(0))
                pts.append(W)
            if not inst:
                continue
            E = np.concatenate([rotate(r[2:6], twig[int(r[0])] * r[1]) + r[6:9] for r in groups[i]])
            i += 1
            lo, hi = np.minimum(lo, E.min(0)), np.maximum(hi, E.max(0))
            U = np.concatenate(pts)
            for u in U[rng.integers(0, len(U), per)]:
                worst = max(worst, float(np.linalg.norm(E - u, axis=1).min()))
        b = UsdGeom.BBoxCache(t, [UsdGeom.Tokens.default_, UsdGeom.Tokens.render]).ComputeWorldBound(root).ComputeAlignedRange()
        db = float(max(np.abs(lo - ulo).max(), np.abs(hi - uhi).max()))
        got = sum(p['nt'] for p in var['parts']) + int(sum(meta['twigs'][int(r[0])]['nt'] for r in rows))
        ok = got == n and db < TOL and worst < TOL and i == len(groups)
        bad += not ok
        print(f'{model}: triangles {got} / {n}, instances {len(groups)} / {i}, box {np.round(hi - lo, 4).tolist()} (off by {db * 1000:.3f} mm, ComputeWorldBound {[round(x, 4) for x in b.GetSize()]}), '
              f'{i * per} points at most {worst * 1000:.3f} mm off: {"ok" if ok else "FAIL"}')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
