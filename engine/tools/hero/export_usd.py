# Trees from USD, input of tools/hero/build.ts: a tree built from parts (a skeleton and a PointInstancer of branches) as
# plain arrays. The same files as export_source.py writes for the fir's glTF.
# usage: python -I -X utf8 export_usd.py <tree of tools/hero/trees.json> <out dir>
# Writes <out>/meta.json and raw little-endian arrays:
# - skeleton parts of each tree (its meshes outside the instancers), one a material: <model>_<mat>.{pos,nrm,uv,idx}
#   (f32 x3, f32 x3, f32 x2, u32 x3), metres, y up
# - each unique library part once: twig<k>.{pos,nrm,uv,idx}. A library part takes one material, so a branch with bark and
#   leaves becomes two, in one frame (the branch's vertices less their centroid)
# - each tree's part instances: <model>_inst.f32, 9 floats each (library part, scale, quaternion x y z w, position of the
#   part's frame origin): one row for each library part of each instance
# What the source holds and how it is read:
# - an instancer under a prototype (a beech branch and its leaves) is flattened into the prototype's part
# - a prototype is known by its content (points, topology, uv, transforms), never by its name: names repeat, and the
#   trees of one asset share the parts of one library file
# - quads are cut as fans, `leftHanded` meshes are wound the other way round (counter-clockwise is the front here)
# - no normals are stored: the angle-weighted mean over the faces of a position, for each connected surface
# - the points are the rest pose. The files hold a skeletal animation (wind) that is not applied
# - scales: only uniform ones are written. One axis more than 0.5 % off the others, or a mirrored transform, stops the
#   export (none of the maple, beech and oak files has one; the half-precision quaternions are up to 0.13 % off)
import sys
import os
import json
import hashlib
import numpy as np
from pxr import Usd, UsdGeom, UsdShade

HERE = os.path.dirname(os.path.abspath(__file__))
UNIFORM = 0.005


def mat4(m):
    return np.array(m, np.float64)   # row vectors: p' = p M


def apply(m, p):
    return p @ m[:3, :3] + m[3, :3]


def read_mesh(prim, subsets):
    """The mesh's triangles by material: {material: (points, st, corner point ids, corner st ids)}, its rest points."""
    m = UsdGeom.Mesh(prim)
    fc = np.asarray(m.GetFaceVertexCountsAttr().Get(), np.int64)
    ix = np.asarray(m.GetFaceVertexIndicesAttr().Get(), np.int64)
    P = np.asarray(m.GetPointsAttr().Get(), np.float64)
    pv = UsdGeom.PrimvarsAPI(prim).GetPrimvar('st')
    if not pv or not pv.HasValue():
        raise SystemExit(f'{prim.GetPath()}: no uv (primvars:st)')
    st = np.asarray(pv.ComputeFlattened(), np.float64)
    if pv.GetInterpolation() == UsdGeom.Tokens.vertex:
        st = st[ix]
    elif pv.GetInterpolation() != UsdGeom.Tokens.faceVarying:
        raise SystemExit(f'{prim.GetPath()}: uv interpolation {pv.GetInterpolation()}')
    if m.GetHoleIndicesAttr().Get():
        raise SystemExit(f'{prim.GetPath()}: holes')
    at = np.cumsum(fc) - fc
    face, corner = [], []
    for k in range(int(fc.max()) - 2):
        f = np.flatnonzero(fc > k + 2)
        face.append(f)
        corner.append(np.stack([at[f], at[f] + k + 1, at[f] + k + 2], 1))
    face, corner = np.concatenate(face), np.concatenate(corner)
    order = np.argsort(face, kind='stable')
    face, corner = face[order], corner[order]
    if m.GetOrientationAttr().Get() == UsdGeom.Tokens.leftHanded:
        corner = corner[:, ::-1]
    of = np.full(len(fc), -1)
    names = []
    for s in UsdGeom.Subset.GetAllGeomSubsets(m):
        n = s.GetPrim().GetName()
        if n not in subsets:
            raise SystemExit(f'{s.GetPrim().GetPath()}: a subset the configuration does not name ({", ".join(subsets)})')
        f = np.asarray(s.GetIndicesAttr().Get(), np.int64)
        if (of[f] >= 0).any():
            raise SystemExit(f'{prim.GetPath()}: a face in two subsets')
        of[f] = len(names)
        names.append(subsets[n])
    if not names:
        b = UsdShade.MaterialBindingAPI(prim).ComputeBoundMaterial()[0]
        n = b.GetPrim().GetName().replace('_Material', '') if b else ''
        if n not in subsets:
            raise SystemExit(f'{prim.GetPath()}: no subsets, and its material {n!r} is not named by the configuration')
        of[:] = 0
        names = [subsets[n]]
    if (of < 0).any():
        raise SystemExit(f'{prim.GetPath()}: {(of < 0).sum()} faces in no subset')
    return P, st, ix, {names[k]: corner[of[face] == k] for k in range(len(names)) if (of[face] == k).any()}


def visible(prim):
    a = UsdGeom.Imageable(prim)
    return not a or a.GetVisibilityAttr().Get() != UsdGeom.Tokens.invisible


def meshes_under(stage, root, subsets, hidden, instances=None):
    """Every mesh drawn under root, in root's own frame (its own transform left out): [(prim, matrix)]. An instancer is
    flattened, or, with `instances` given, appended to it with its transforms and prototypes."""
    out = []

    def walk(prim, m):
        if prim.GetTypeName() == 'PointInstancer':
            I = UsdGeom.PointInstancer(prim)
            t = Usd.TimeCode.Default()
            X = I.ComputeInstanceTransformsAtTime(t, t, UsdGeom.PointInstancer.ExcludeProtoXform)
            ix = np.asarray(I.GetProtoIndicesAttr().Get(), np.int64)
            if len(X) != len(ix):
                raise SystemExit(f'{prim.GetPath()}: {len(X)} transforms for {len(ix)} instances (masked ones)')
            protos = [stage.GetPrimAtPath(q) for q in I.GetPrototypesRel().GetTargets()]
            own = [mat4(UsdGeom.Xformable(q).GetLocalTransformation()) if UsdGeom.Xformable(q) else np.eye(4) for q in protos]
            if instances is not None:
                instances.append((prim, protos, ix, [own[j] @ mat4(x) @ m for j, x in zip(ix, X)]))
                return
            sub = [meshes_under(stage, q, subsets, hidden) for q in protos]
            for j, x in zip(ix, X):
                w = own[j] @ mat4(x) @ m
                out.extend((p, a @ w) for p, a in sub[j])
            return
        if prim.IsA(UsdGeom.Mesh):
            out.append((prim, m))
        for c in prim.GetFilteredChildren(Usd.TraverseInstanceProxies(Usd.PrimIsActive & Usd.PrimIsDefined & ~Usd.PrimIsAbstract)):
            if c.IsA(UsdGeom.Subset):
                continue
            if not visible(c):
                hidden.append(str(c.GetPath()))
                continue
            x = UsdGeom.Xformable(c)
            walk(c, (mat4(x.GetLocalTransformation()) if x else np.eye(4)) @ m)

    walk(root, np.eye(4))
    return out


def join(cache, list_, subsets, unit):
    """The meshes of a list as arrays by material: {mat: [pos, nrm, uv, idx]}, metres. A vertex is a point with one uv."""
    acc = {}
    for prim, m in list_:
        k = str(prim.GetPath())
        if k not in cache:
            cache[k] = read_mesh(prim, subsets)
        P, st, ix, tri = cache[k]
        if np.linalg.det(m[:3, :3]) < 0:
            raise SystemExit(f'{k}: a mirrored transform')
        W = apply(m, P) * unit
        for mat, corner in tri.items():
            acc.setdefault(mat, []).append((W, st, ix, corner))
    out = {}
    for mat, pieces in acc.items():
        pos, nrm, uv, idx, base = [], [], [], [], 0
        for W, st, ix, corner in pieces:
            pid = ix[corner]
            N = normals(W, pid)
            key = np.concatenate([pid.reshape(-1, 1).astype(np.float64), st[corner].reshape(-1, 2)], 1)
            _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
            v = pid.reshape(-1)[first]
            pos.append(W[v])
            nrm.append(N[v])
            uv.append(st[corner].reshape(-1, 2)[first])
            idx.append(inv.reshape(-1, 3) + base)
            base += len(first)
        out[mat] = [np.concatenate(x) for x in (pos, nrm, uv, idx)]
    return out


def normals(P, T):
    """Angle-weighted vertex normals of one surface; points at one place (a uv or point seam) share theirs."""
    _, w = np.unique(np.round(P * 1e6), axis=0, return_inverse=True)
    w = w.reshape(-1)
    a, b, c = P[T[:, 0]], P[T[:, 1]], P[T[:, 2]]
    n = np.cross(b - a, c - a)
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-30)
    S = np.zeros((w.max() + 1, 3))
    for k, (p, q, r) in enumerate(((a, b, c), (b, c, a), (c, a, b))):
        u, v = q - p, r - p
        cs = (u * v).sum(1) / np.maximum(np.linalg.norm(u, axis=1) * np.linalg.norm(v, axis=1), 1e-30)
        np.add.at(S, w[T[:, k]], n * np.arccos(np.clip(cs, -1, 1))[:, None])
    lens = np.linalg.norm(S, axis=1, keepdims=True)
    S = np.where(lens > 1e-12, S / np.maximum(lens, 1e-12), [0.0, 1.0, 0.0])
    return S[w]


def decompose(m, where):
    """m = uniform scale, rotation (x y z w), translation; stops on anything else."""
    A = m[:3, :3].T   # columns
    d = np.linalg.det(A)
    sv = np.linalg.svd(A, compute_uv=False)
    if d <= 0 or sv.max() / sv.min() - 1 > UNIFORM:
        raise SystemExit(f'{where}: the transform is mirrored or not uniform (determinant {d:.4g}, axes {sv.round(5).tolist()})')
    s = float(np.cbrt(d))
    U, _, V = np.linalg.svd(A)
    R = U @ V
    q = np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1], 1 + R[0, 0] + R[1, 1] + R[2, 2]])
    if q[3] < 0.1:   # a turn near half a circle: from the eigenvector of the largest eigenvalue
        K = np.array([[R[0, 0] - R[1, 1] - R[2, 2], 0, 0, 0], [R[1, 0] + R[0, 1], R[1, 1] - R[0, 0] - R[2, 2], 0, 0],
                      [R[2, 0] + R[0, 2], R[2, 1] + R[1, 2], R[2, 2] - R[0, 0] - R[1, 1], 0],
                      [R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1], R[0, 0] + R[1, 1] + R[2, 2]]])
        w, v = np.linalg.eigh(K / 3)
        q = v[:, -1]
    q /= np.linalg.norm(q)
    return s, q * (1 if q[3] >= 0 else -1), m[3, :3], float(sv.max() / sv.min() - 1)


def main():
    name, out = sys.argv[1], sys.argv[2]
    cfg = json.load(open(os.path.join(HERE, 'trees.json'), encoding='utf8'))[name]
    U = cfg['usd']
    os.makedirs(out, exist_ok=True)
    save = lambda n, a, dt: np.ascontiguousarray(a, dtype=dt).tofile(os.path.join(out, n))
    meta = {'source': U['dir'], 'variants': [], 'twigs': [], 'colors': {}}
    parts, worst = {}, 0.0
    for model, f in U['trees'].items():
        stage = Usd.Stage.Open(U['dir'] + '/' + f)
        if UsdGeom.GetStageUpAxis(stage) != UsdGeom.Tokens.y:
            raise SystemExit(f'{f}: up axis {UsdGeom.GetStageUpAxis(stage)}')
        unit = UsdGeom.GetStageMetersPerUnit(stage)
        for p in stage.TraverseAll():
            if p.GetTypeName() == 'Shader' and p.GetAttribute('inputs:diffuseColor').HasValue():
                mat = U['subsets'].get(p.GetName().replace('_Material', ''))
                if mat:
                    meta['colors'][mat] = [round(float(c), 6) for c in p.GetAttribute('inputs:diffuseColor').Get()]
        root = stage.GetDefaultPrim() or stage.GetPseudoRoot()
        cache, hidden, inst = {}, [], []
        skel = join(cache, meshes_under(stage, root, U['subsets'], hidden, inst), U['subsets'], unit)
        var = {'mesh': f, 'node': model, 'parts': [], 'instances': 0, 'twig_tris': 0}
        lo, hi = np.full(3, np.inf), np.full(3, -np.inf)
        for mat, (P, N, UV, I) in skel.items():
            base = f'{model}_{mat}'
            save(base + '.pos', P, '<f4')
            save(base + '.nrm', N, '<f4')
            save(base + '.uv', UV, '<f4')
            save(base + '.idx', I, '<u4')
            var['parts'].append({'mat': mat, 'file': base, 'nv': len(P), 'nt': len(I), 'uv': 'source'})
            lo, hi = np.minimum(lo, P.min(0)), np.maximum(hi, P.max(0))
        rows, placed = [], 0
        for prim, protos, ix, X in inst:
            lib = {}
            for j in sorted(set(ix.tolist())):
                arrays = join(cache, meshes_under(stage, protos[j], U['subsets'], hidden), U['subsets'], unit)
                sig = hashlib.sha1(b''.join(m.encode() + a.astype('<f4' if a.dtype.kind == 'f' else '<u4').tobytes() for m in sorted(arrays) for a in arrays[m])).hexdigest()[:16]
                if sig not in parts:
                    c = np.concatenate([a[0] for a in arrays.values()]).mean(0)
                    ids = []
                    for mat in sorted(arrays):
                        P, N, UV, I = arrays[mat]
                        k = len(meta['twigs'])
                        save(f'twig{k}.pos', P - c, '<f4')
                        save(f'twig{k}.nrm', N, '<f4')
                        save(f'twig{k}.uv', UV, '<f4')
                        save(f'twig{k}.idx', I, '<u4')
                        meta['twigs'].append({'id': k, 'sig': sig, 'mat': mat, 'nv': len(P), 'nt': len(I), 'name': protos[j].GetName(), 'path': str(protos[j].GetPath()),
                                              'first': model, 'radius': float(np.linalg.norm(P - c, axis=1).max()), 'scale': [np.inf, 0.0], 'instances': 0})
                        ids.append(k)
                    parts[sig] = {'ids': ids, 'c': c, 'P': np.concatenate([a[0] for a in arrays.values()])}
                lib[j] = parts[sig]
            for n, (j, m) in enumerate(zip(ix.tolist(), X)):
                m = m.copy()
                m[3, :3] *= unit
                s, q, _, off = decompose(m, f'{prim.GetPath()} instance {n}')
                worst = max(worst, off)
                L = lib[j]
                t = apply(m, L['c'])
                W = apply(m, L['P'])
                lo, hi = np.minimum(lo, W.min(0)), np.maximum(hi, W.max(0))
                for k in L['ids']:
                    rows.append([k, s, *q, *t])
                    T = meta['twigs'][k]
                    T['scale'] = [min(T['scale'][0], s), max(T['scale'][1], s)]
                    T['instances'] += 1
                    var['twig_tris'] += T['nt']
                placed += 1
        save(f'{model}_inst.f32', np.array(rows, np.float64).reshape(-1, 9), '<f4')
        var.update({'instances': len(rows), 'placed': placed, 'lo': lo.tolist(), 'hi': hi.tolist(), 'hidden': len(set(hidden)),
                    'triangles': var['twig_tris'] + sum(p['nt'] for p in var['parts'])})
        meta['variants'].append(var)
        print(model, 'skeleton', [(p['mat'], p['nt']) for p in var['parts']], 'instances', placed, 'rows', len(rows), 'triangles', var['triangles'], 'box', (hi - lo).round(3).tolist())
    meta['textures'] = {}
    meta['notUniform'] = worst
    with open(os.path.join(out, 'meta.json'), 'w', encoding='utf8') as fo:
        json.dump(meta, fo, indent=1)
    print('library parts', len(meta['twigs']), [(t['id'], t['name'], t['mat'], t['nt'], t['instances']) for t in meta['twigs']])
    print('unique library triangles', sum(t['nt'] for t in meta['twigs']), 'colours', meta['colors'], 'largest axis ratio over 1:', round(worst, 6))


if __name__ == '__main__':
    main()
