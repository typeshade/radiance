# The images of a broad-leaved tree of tools/hero/trees.json from its 4096 x 4096 source pictures, in place of the flat colours of
# standins.py: run standins.py first, then this tool on the same store. The settings, by tree and material: textures.json.
# usage: python -I -X utf8 textures.py <tree> <store dir> <export dir (meta.json, *.uv)>
# Rewrites the tree's materials and files in <store dir>/assets/catalog.json. The pages are not touched.
#
# What is stored for a material (docs/scene.md, "Textures of a tree"), all as AVIF:
# - its colour (4:2:0), and one grey picture with the normal's two slopes and, at half the size, an empty plane (the roughness:
#   the shader works it out of the colour) and the occlusion, or a leaf's translucency scaled to a mean of a half;
# - a first image of an eighth of the size, steps between where textures.json asks for them;
# - for a bark its detail tile (types.ts TileRec): a patch of what the source has over the stored picture.
# The source's v runs up and the store's down, so the pictures are stored upside down with the normal's y turned.
import sys
import os
import io
import json
import hashlib
import numpy as np
from PIL import Image, ImageDraw

Image.MAX_IMAGE_PIXELS = None
SRC, GN = 4096, 128
# mesh.shade.ts lightOf passes P.through (0.55) times `thin` times the leaf's own colour, by the cosine, as the source's path
# tracer does with its transmission colour. PASS takes the 0.55 out.
PASS = 1 / 0.55


def xxh32(b):
    p1, p2, p3, p4, p5, m = 0x9E3779B1, 0x85EBCA77, 0xC2B2AE3D, 0x27D4EB2F, 0x165667B1, 0xFFFFFFFF
    rot = lambda x, r: ((x << r) | (x >> (32 - r))) & m
    n, w = len(b), np.frombuffer(b[:len(b) // 4 * 4], '<u4').tolist()
    i = 0
    if n >= 16:
        a = [(p1 + p2) & m, p2, 0, (-p1) & m]
        while i + 4 <= len(w):
            a = [rot((a[k] + w[i + k] * p2) & m, 13) * p1 & m for k in range(4)]
            i += 4
        h = (rot(a[0], 1) + rot(a[1], 7) + rot(a[2], 12) + rot(a[3], 18)) & m
    else:
        h = p5
    h = (h + n) & m
    for x in w[i:]:
        h = rot((h + x * p3) & m, 17) * p4 & m
    for x in b[len(w) * 4:]:
        h = rot((h + x * p5) & m, 11) * p1 & m
    h = (h ^ (h >> 15)) * p2 & m
    h = (h ^ (h >> 13)) * p3 & m
    return f'{h ^ (h >> 16):08x}'


def avif(a, q, sub='4:2:0'):
    im, b = Image.fromarray(a), io.BytesIO()
    im.save(b, 'AVIF', quality=q, speed=4, subsampling='4:0:0' if im.mode == 'L' else sub)
    return b.getvalue()


def back(b):
    return np.asarray(Image.open(io.BytesIO(b)), np.float32)[..., :3] if Image.open(io.BytesIO(b)).mode != 'L' else np.asarray(Image.open(io.BytesIO(b)), np.float32)


def u8(x):
    return (np.clip(x, 0, 255) + 0.5).astype(np.uint8)


def box(a, f):
    h, w = a.shape[0] // f, a.shape[1] // f
    return a.reshape(h, f, w, f, *a.shape[2:]).mean((1, 3), dtype=np.float32) if f > 1 else a.astype(np.float32)


def resize(a, s):
    return np.asarray(Image.fromarray(a.astype(np.float32), 'F').resize((s, s), Image.BILINEAR), np.float32)


def lin(c):
    return (np.asarray(c, np.float32) / 255) ** 2.2


def gam(c):
    return 255 * np.clip(c, 0, None) ** (1 / 2.2)


def lowpass(a, strips, linear):
    """the strips whose texels are much finer than a pixel at half a metre keep only what is asked for: no byte goes into the rest"""
    for x0, x1, res in strips:
        f = SRC // res
        if f < 2:
            continue
        w = (x1 - x0) // f * f
        p = a[:, x0:x0 + w].astype(np.float32)
        q = box(lin(p) if linear else p, f)
        q = gam(q) if linear else q
        q = q if q.ndim == 3 else q[..., None]
        up = np.stack([np.asarray(Image.fromarray(q[..., k], 'F').resize((w, SRC), Image.BILINEAR)) for k in range(q.shape[2])], -1)
        a[:, x0:x0 + w] = u8(up).reshape(p.shape)
    return a


def triangles(path):
    return [np.fromfile(path + e, t).reshape(-1, n) for e, t, n in (('.pos', '<f4', 3), ('.uv', '<f4', 2), ('.idx', '<u4', 3))]


def surface(src, meta, mat):
    """the uv triangles of a material and the area (m2) each has over the tree's variants"""
    uvs, areas, n, scale = [], [], {}, {}
    for v in meta['variants']:
        for r in np.fromfile(f"{src}/{v['node']}_inst.f32", '<f4').reshape(-1, 9):
            n[int(r[0])] = n.get(int(r[0]), 0) + float(r[1]) ** 2
    parts = [(f"{src}/{p['file']}", 1) for v in meta['variants'] for p in v['parts'] if p['mat'] == mat] + [(f"{src}/twig{t['id']}", n.get(t['id'], 0)) for t in meta['twigs'] if t.get('mat') == mat]
    for path, k in parts:
        pos, uv, ix = triangles(path)
        p = pos[ix]
        uvs.append(uv[ix])
        areas.append(np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) / 2 * k)
    return np.concatenate(uvs), np.concatenate(areas)


def turned(q, p):
    t = 2 * np.cross(q[:3], p)
    return p + q[3] * t + np.cross(q[:3], t)


def openness(src, meta, cell=0.1, dense=300, points=1500, ways=48):
    """the share of the light around that comes through the crown to a leaf, as the eye sees the leaves, and the same of the wood
    as [at the foot, what the top adds]: every tree variant as area on a grid, rays from points on its surface (of wood on the
    outer side only), a point counted by how open it is itself (so much of it is seen)"""
    rng, total, wood = np.random.default_rng(1), [0.0, 0.0], []
    leafy = {t['id'] for t in meta['twigs'] if t.get('mat') == 'leaves'}

    def load(path):
        pos, _, ix = triangles(path)
        p = pos[ix].astype(np.float64)
        n = np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0])
        a = np.linalg.norm(n, axis=1)
        return p, n / np.maximum(a, 1e-20)[:, None], a / 2

    def spread(t, k):
        p, n, a = t
        i, u = rng.choice(len(a), k, p=a / a.sum()), rng.random((2, k, 1))
        u = np.where(u.sum(0) > 1, 1 - u, u)
        return p[i, 0] + u[0] * (p[i, 1] - p[i, 0]) + u[1] * (p[i, 2] - p[i, 0]), n[i], a.sum() / k

    for v in meta['variants']:
        got = []   # place, normal, area, 1 for a leaf
        rows = np.fromfile(f"{src}/{v['node']}_inst.f32", '<f4').reshape(-1, 9).astype(np.float64)
        lib = {i: load(f'{src}/twig{i}') for i in np.unique(rows[:, 0]).astype(int)}
        for r in rows:
            t, i = lib[int(r[0])], int(r[0])
            k = max(int(dense * t[2].sum() * r[1] ** 2 / 0.4), 24)
            p, n, a = spread(t, k)
            got.append((turned(r[2:6], p * r[1]) + r[6:9], turned(r[2:6], n), np.full(k, a * r[1] ** 2), np.full(k, i in leafy)))
        for part in v['parts']:
            p, n, a = spread(load(f"{src}/{part['file']}"), 40000)
            got.append((p, n, np.full(len(p), a), np.full(len(p), part['mat'] == 'leaves')))
        p, n, a, leaf = (np.concatenate(k) for k in zip(*got))
        lo = p.min(0) - cell
        dim = np.ceil((p.max(0) + cell - lo) / cell).astype(int)
        at = np.ravel_multi_index(np.floor((p - lo) / cell).astype(int).T, dim)
        # area across a ray in a volume: a half of a flat leaf turned any way, a quarter of a round twig's surface
        grid = np.bincount(at, a * np.where(leaf, 0.5, 0.25), minlength=dim.prod()).reshape(dim) / cell ** 3
        i = np.concatenate([rng.choice(np.flatnonzero(k), points, p=a[k] / a[k].sum()) for k in (leaf, ~leaf)])
        d = rng.normal(size=(2 * points, ways, 3))
        d /= np.linalg.norm(d, axis=-1, keepdims=True)
        w, deep = (d * n[i][:, None]).sum(-1), np.zeros((2 * points, ways))
        d = np.where(((w < 0) & ~leaf[i][:, None])[..., None], -d, d)
        w = np.abs(w)
        for s in np.arange(cell, 40, cell):
            q = np.floor((p[i][:, None] + d * s - lo) / cell).astype(int)
            inside = ((q >= 0) & (q < dim)).all(-1)
            if not inside.any():
                break
            q = np.where(inside[..., None], q, 0)
            deep += np.where(inside, grid[q[..., 0], q[..., 1], q[..., 2]], 0) * cell
        seen = (np.exp(-deep) * w).sum(1) / w.sum(1)
        total[0] += a[leaf].sum() * (seen[:points] ** 2).sum()
        total[1] += a[leaf].sum() * seen[:points].sum()
        wood.append((p[i[points:], 1] / p[:, 1].max(), seen[points:], np.sqrt(seen[points:] * a[~leaf].sum())))
    h, s, w = (np.concatenate(k) for k in zip(*wood))
    line = np.linalg.lstsq(np.stack([w, w * h], 1), w * s, rcond=None)[0]
    return total[0] / total[1], line.tolist()


def outline(uv, s):
    """1 inside the leaves' outlines, in the store's frame, on s x s"""
    key = np.round(uv.reshape(len(uv), -1) * 8192).astype(np.int64)
    uv = uv[np.unique(key, axis=0, return_index=True)[1]]
    im = Image.new('L', (SRC, SRC))
    d = ImageDraw.Draw(im)
    o = np.floor(uv.min(1))
    for t in (uv - o[:, None]) * SRC:
        d.polygon([tuple(p) for p in t.tolist()], fill=255, outline=255)
    return box(np.asarray(im, np.float32) / 255, SRC // s)


def fill(a, w):
    """the space between the leaves: the mean of what is near, so it costs no bytes and the mips keep the leaf's colour. a: S x S x C, w: weight"""
    a, w = a * w[..., None], w.copy()
    pyr = [(a, w)]
    while pyr[-1][1].shape[0] > 1:
        pyr.append((box(pyr[-1][0], 2), box(pyr[-1][1], 2)))
    out = pyr[-1][0] / max(float(pyr[-1][1][0, 0]), 1e-6)
    for a, w in pyr[-2::-1]:
        s = w.shape[0]
        up = np.stack([resize(out[..., k], s) for k in range(out.shape[2])], -1) if s > 2 else np.repeat(np.repeat(out, 2, 0), 2, 1)
        k = np.minimum(w * 4, 1)[..., None]
        out = np.where(w[..., None] > 1e-3, a / np.maximum(w, 1e-3)[..., None], up) * k + up * (1 - k)
    return out


def slopes(n, f):
    """the normal's two slopes, 0..255 (128: none), as the mean direction of f x f texels"""
    if f == 1:
        return n.astype(np.float32)
    out = np.empty((SRC // f, SRC // f, 2), np.float32)
    for y in range(0, SRC, 512):
        v = (n[y:y + 512].astype(np.float32) - 127.5) / 127.5
        z = np.sqrt(np.maximum(1 - (v * v).sum(-1), 0))
        v, z = box(v, f), box(z, f)
        out[y // f:(y + 512) // f] = v / np.maximum(np.sqrt((v * v).sum(-1) + z * z), 1e-4)[..., None] * 127.5 + 128
    return out


def levels(c, n, e, size, leaf):
    """the pictures of a size: colour, and the grey picture of the planes"""
    f = SRC // size
    col = np.concatenate([gam(box(lin(c[y:y + 512]), f)) for y in range(0, SRC, 512)])
    nn, ee = slopes(n, f), box(e, 2 * f)
    if leaf is not None:
        col, nn, ee = fill(col, box(leaf, f)), fill(nn, box(leaf, f)), fill(ee[..., None], box(leaf, 2 * f))[..., 0]
    return col, nn, ee


def packed(col, nn, ee, q):
    size = col.shape[0]
    plane = np.zeros((size * 3 // 2, 2 * size), np.uint8)
    plane[:size, :size], plane[:size, size:] = u8(nn[..., 0] - 0.5), u8(nn[..., 1] - 0.5)
    plane[size:, size // 2:size] = u8(ee - 0.5)
    plane[size:, size:] = 128
    bias = np.zeros(3, np.float32)
    for _ in range(3):   # the encoder moves the mean colour by up to half a step of 255: taken back here
        b = avif(u8(col + bias - 0.5), q[0])
        bias += (col - back(b)).mean((0, 1))
    return b, avif(plane, q[1])


def tile(c, n, cb, nb, size, conf, strips):
    """what the source has over the decoded pictures: its strength on 128 x 128, and a patch of it over that strength that repeats"""
    dc, dn = back(cb), back(nb)
    r = [c[..., k] - resize(dc[..., k], SRC) for k in range(3)]
    ax = np.linalg.eigh(np.cov(np.stack([x[::7, ::7].ravel() for x in r])))[1][:, -1]
    ax = ax * np.sign(ax.sum())
    lum = (r[0] * ax[0] + r[1] * ax[1] + r[2] * ax[2]) / 255
    del r
    z = [lum] + [(n[..., k].astype(np.float32) - 0.5 - resize(dn[:size, k * size:(k + 1) * size], SRC)) / 127.5 for k in range(2)]
    B = SRC // GN
    g = np.stack([np.sqrt(box(z[0] ** 2, B)), np.sqrt((box(z[1] ** 2, B) + box(z[2] ** 2, B)) / 2)], -1)
    top = np.quantile(g.reshape(-1, 2), 0.999, axis=0)
    gb = avif(u8(np.dstack([g[..., 0] / top[0], g[..., 1] / top[1], np.zeros((GN, GN))]) * 255), 60, '4:4:4')
    G = [resize(np.clip(back(gb)[..., k] / 255, 0.004, 1) * top[k], SRC) for k in range(2)]
    z = [z[0] / G[0], z[1] / G[1], z[2] / G[1]]
    x0, x1 = strips[conf['strip']][:2]
    T, M = conf['size'], conf['size'] * 3 // 32   # M: the texels over which its two ends are blended
    W, best = T + M, None
    med = np.median(g[:, x0 // B + 1:x1 // B - 1].reshape(-1, 2), 0)
    for y in range(64, SRC - W - 64, 128):
        for x in range(x0 + 32, x1 - W - 32, 96):
            p = g[y // B:(y + W) // B, x // B:(x + W) // B].reshape(-1, 2)
            s = float(np.abs(p.mean(0) / med - 1).sum() + (p.std(0) / med).sum())
            if best is None or s < best[0]:
                best = (s, y, x)
    _, y, x = best
    p = np.stack([np.clip(k[y:y + W, x:x + W], -4, 4) for k in z], -1)
    w = np.linspace(0, 1, M + 2)[1:-1] * np.pi / 2
    a, b = np.sin(w)[None, :, None], np.cos(w)[None, :, None]
    p = np.concatenate([p[:, :M] * a + p[:, T:] * b, p[:, M:T]], 1)
    p = np.concatenate([p[:M] * a.transpose(1, 0, 2) + p[T:] * b.transpose(1, 0, 2), p[M:T]], 0)
    p = p - p.mean((0, 1))
    p /= p.std((0, 1))
    tb = avif(u8(128 + 127 * p / 4 - 0.5), conf['q'], '4:4:4')
    d = (back(tb) - 128) / 127
    rms = d.std((0, 1))
    amount = conf.get('amount', 1)
    return tb, gb, {'size': T, 'per': SRC // T, 'gain': [round(float(amount * top[0] / rms[0]), 5), round(float(amount * top[1] / rms[1:].mean()), 5)], 'axis': [round(float(v), 4) for v in ax]}


def srgb(c):
    c = np.asarray(c, np.float32) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def adjusted(c, controls, tint, amount=1):
    """a colour (linear light) as the source's material shows it: the controls are saturation, factor and power, and the tint
    lies over the result as an overlay (0.5: neutral)"""
    sat, k, p = controls
    y = (c * np.asarray([0.3, 0.59, 0.11], np.float32)).sum(-1, keepdims=True)
    c = np.clip((y + (c - y) * sat) * k, 0, None) ** p
    return over(c, tint, amount)


def over(c, tint, amount):
    t = np.asarray(tint, np.float32)
    return np.clip(c + (np.where(c < 0.5, 2 * c * t, 1 - 2 * (1 - c) * (1 - t)) - c) * amount, 0, 1)


def material(c, e, m):
    """the picture's colour as the material shows it (stored so: the shader has nothing left to do), and for a leaf the light it
    lets through (three channels, linear). In bands: the pictures are large"""
    out, thru = np.empty_like(c), np.empty(c.shape, np.float16) if 'thin' in m else None
    for y in range(0, SRC, 512):
        a = adjusted(srgb(c[y:y + 512]), m['controls'], m['tint'])
        if 'noise' in m:
            a = over(a, m['noise']['tint'], m['noise']['amount'])
        out[y:y + 512] = u8(gam(a))
        if thru is not None:
            sat, k, p = m['thin']['controls']
            thru[y:y + 512] = adjusted(a * (e[y:y + 512, :, None] / 255 * k), [sat, 1, p], m['thin']['tint'])
    return out, thru


def roughness(red, occ, r):
    v = np.clip(np.clip(srgb(red) * 2.1 * r['strength'] + (1 - occ / 255) * r.get('ao', 0), 0, None) ** r['contrast'], 0, 1)
    return np.clip(r['min'] + (r['max'] - r['min']) * v, 0.08, 1)


def fitted(grey, want):
    """the roughness as the shader has it, clamp(a + b x the grey of the stored colour, low, high), nearest to what is wanted"""
    low, high = (float(v) for v in np.quantile(want, (0.02, 0.98)))
    best = None
    for lo in np.linspace(low, high, 6):
        for hi in np.linspace(lo, high, 6):
            b, a = np.polyfit(grey, want, 1)
            for _ in range(8):   # only where the line is not cut off
                v = a + b * grey
                k = (v > lo) & (v < hi)
                if k.sum() < 100 or np.ptp(grey[k]) < 1e-3:
                    break
                b, a = np.polyfit(grey[k], want[k], 1)
            rms = float(np.sqrt(np.mean((np.clip(a + b * grey, lo, hi) - want) ** 2)))
            if best is None or rms < best[0]:
                best = (rms, [round(float(v), 3) for v in (a, b, lo, hi)])
    return best


def main():
    tree, out, src = sys.argv[1:4]
    here = os.path.dirname(os.path.abspath(__file__))
    trees, every = (json.load(open(os.path.join(here, f), encoding='utf8')) for f in ('trees.json', 'textures.json'))
    conf, T = trees[tree], every[tree]
    aid, meta = conf['id'], json.load(open(os.path.join(src, 'meta.json'), encoding='utf8'))
    at = os.path.join(out, 'assets', 'catalog.json')
    cat = json.load(open(at, encoding='utf8'))
    os.makedirs(os.path.join(out, 'assets', aid), exist_ok=True)
    files, recs, means, note = [], {}, {}, []

    def put(name, ext, b):
        p = f'{aid}/{name}.{hashlib.sha1(b).hexdigest()[:10]}.{ext}'
        open(os.path.join(out, 'assets', p), 'wb').write(b)
        files.append({'p': p, 'n': len(b), 'h': xxh32(b)})
        note.append((name, len(b)))
        return len(files) - 1

    around = openness(src, meta)
    firsts = []
    for name in sorted(conf['materials'], key=conf['materials'].get):
        m = T[name]
        if isinstance(m, str):
            continue
        read = lambda f: np.asarray(Image.open(os.path.join(every['dir'], m[f])).convert('RGBA') if m[f].endswith('_C.png') else Image.open(os.path.join(every['dir'], m[f])))[::-1]
        c, na = read('c')[..., :3].copy(), read('n')
        n, e = na[..., :2].copy(), na[..., m['extra']].astype(np.float32)
        n[..., 1] = 255 - n[..., 1]
        occ = na[..., m['rough'].get('from', m['extra'])]   # what the source's roughness takes for the occlusion
        uv, area = surface(src, meta, name)
        # places spread over what the tree shows of this material: its surface, not the picture
        pick = np.random.default_rng(1).choice(len(area), 400000, p=area / area.sum())
        mid = uv[pick].mean(1)
        x, y = (np.floor((mid[:, k] - np.floor(mid[:, k])) * SRC).astype(int) % SRC for k in (0, 1))
        want = roughness(c[y, x, 0], occ[y, x].astype(np.float32), m['rough'])
        del na, occ
        c, thru = material(c, e, m)
        rms, rough = fitted((c[y, x] / 255 * np.asarray([0.299, 0.587, 0.114])).sum(-1), want)
        note.append((name + ': roughness wanted (mean, spread), fit, its error', (round(float(want.mean()), 3), round(float(want.std()), 3), rough, round(rms, 3))))
        leaf = None
        if m.get('leaf'):
            leaf = outline(uv, SRC)
            # the fourth plane: how much of its own colour a texel lets through, scaled to a mean of a half; `thin` has the rest
            own, through = lin(c[y, x]), thru[y, x].astype(np.float32)
            grey = np.asarray([0.2126, 0.7152, 0.0722], np.float32)
            for b in range(0, SRC, 512):
                e[b:b + 512] = (thru[b:b + 512].astype(np.float32) * grey).sum(-1) / np.maximum((lin(c[b:b + 512]) * grey).sum(-1), 1e-3)
            mean = float((e[y, x] * (own * grey).sum(-1)).sum() / (own * grey).sum())
            e = np.minimum(e * (127.5 / mean), 255)
            thin = PASS * through.mean(0) / (own * (e[y, x] / 127.5)[:, None]).mean(0)
            del thru
            note.append((name + ': share of the picture inside the outlines', round(float(leaf.mean()), 3)))
        else:
            c, n = lowpass(c, m['strips'], True), lowpass(n, m['strips'], False)
            e = lowpass(u8(e)[..., None], m['strips'], False)[..., 0].astype(np.float32)
        L = {'tint': [1, 1, 1], 'sat': 1, 'normal': m['normal'], 'rough': rough, 'wood': [round(v, 3) for v in around[1]]}
        if leaf is not None:
            L['thin'] = [round(float(v), 4) for v in thin]
            L['leaf'] = [m['f0'], round(float(around[0]), 3)]
        x, y = x // 8, y // 8
        small, _, _ = levels(c, n, e, 512, leaf)
        own = lin(small[y, x]).mean(0)
        L['mean'] = [round(float(want.mean()), 3), 1 if leaf is not None else round(float(box(e, 8)[y, x].mean()) / 255, 3)]
        means[name] = own
        rec = {'size': m['size'], 'alpha': False, 'double': leaf is not None, 'cutoff': 0, 'texel_mm': round(m['mm'] * SRC / m['size'], 4), 'aniso': m['aniso'], 'd': -1, 'look': L}
        if 'trunk' in m:
            rec['trunk'] = {'texel_mm': round(m['trunk']['mm'] * SRC / m['size'], 4), 'r': m['trunk']['r']}
        cb, nb = packed(*levels(c, n, e, m['size'], leaf), m['q'])
        rec['c'], rec['n'] = put(name + '_c', 'avif', cb), put(name + '_n', 'avif', nb)
        if m['steps']:
            rec['steps'] = []
            for d in m['steps']:
                a, b = packed(*levels(c, n, e, m['size'] // d, leaf), m['q'])
                rec['steps'].append({'div': d, 'c': put(f'{name}_c{d}', 'avif', a), 'n': put(f'{name}_n{d}', 'avif', b)})
        if 'tile' in m:
            tb, gb, t = tile(c, n, cb, nb, m['size'], m['tile'], m['strips'])
            rec['tile'] = {'f': put(name + '_tile', 'bin', tb + gb), 't': [0, len(tb)], 'g': [len(tb), len(gb)], **t}
        firsts.append((rec, packed(*levels(c, n, e, m['size'] // 8, leaf), m['q'])))
        recs[name] = rec
    # the first images of the tree's materials in one file: one request
    b, places = b'', []
    for rec, (a, n) in firsts:
        places.append((rec, [len(b), len(a)], [len(b) + len(a), len(n)]))
        b += a + n
    f = put('first', 'bin', b)
    for rec, c, n in places:
        rec['first'] = {'f': f, 'size': rec['size'] // 8, 'c': c, 'n': n}
    names = sorted(conf['materials'], key=conf['materials'].get)
    for name in names:
        if isinstance(T[name], str):
            recs[name] = recs[T[name]]
    crown = conf['crown']
    vox = {'from': [conf['standin']['bark'], conf['standin'][crown]], 'to': [[round(float(v), 5) for v in means[k]] for k in ('bark', crown)]}
    A = cat['assets'][aid]
    A['source'], A['files'] = 'its source pictures (tools/hero/textures.json)', files
    A['materials'] = [{'name': f'{aid}_{name}', **recs[name], 'look': {**recs[name]['look'], 'voxels': vox}} for name in names]
    json.dump(cat, open(at, 'w', encoding='utf8'))
    for k, v in note:
        print(f'  {k}: {v}')
    print(aid, len(files), 'files', sum(f['n'] for f in files), 'B; means (sRGB)', {k: [round(float(x)) for x in gam(v)] for k, v in means.items()}, 'pillow avif')


main()
