"""The pictures of scanned rocks, from the levels that `convert atlas` writes to the tiles of a store (docs/convert.md "The
textures of the rocks").

usage: python tools/rock_tiles.py tiles <atlas dir> <store dir> [piece ...] [--procs 5]    the tiles; a run that was stopped goes on
       python tools/rock_tiles.py index <atlas dir> <store dir> [--rough x]    <store dir>/tex.json
       python tools/rock_tiles.py tint <atlas dir> <scene file> <family.json>    `textures.tint` of the scene (docs/scene.md)
       python tools/rock_tiles.py detail <atlas dir> <piece> <level> <y> <x>    the repeating detail of a scene, as the piece `detail`: 512 texels from there

A tile shows 512 x 512 texels of one level and 8 more on each side. Its file holds two AV1 pictures without their AVIF
container, which the index holds once for each kind: 16 bytes (the magic, the xxh32 of all that follows, the kind << 28 |
length of each picture), then the colour, then the normal.
- Level 0: red and green are the scan's own normal map (x, y), blue is the occlusion.
- The other levels: the normal n of the source surface in the model's space, 128 + 127.5 n (0.5 + 0.5 occlusion).
The level of 512 texels is the root of a piece, in <piece>/t/root.bin. Needs numpy and Pillow with AVIF (libaom)."""
import sys, os, io, json, struct, zlib
import numpy as np
from PIL import Image

VERSION, TILE, EDGE, MAGIC = 4, 512, 8, 0x31544B52
# the kinds of picture: colour, normal, and a normal at half the size
KINDS = [(TILE + 2 * EDGE, '4:2:0'), (TILE + 2 * EDGE, '4:4:4'), (TILE // 2 + EDGE, '4:4:4')]
GRAIN = 0.8                 # the share of the lost fine detail that the film grain gives back

def quality(level, mm):
    """the AVIF quality of a level. mm: the size of its texel on the rock"""
    return 48 if level > 1 or mm > 1 else 40 if level == 1 or mm > 0.5 else 32

def xxh32(b):
    P1, P2, P3, P4, P5, M = 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f, 0x165667b1, 0xffffffff
    rot = lambda x, r: ((x << r) | (x >> (32 - r))) & M
    n, i = len(b), 0
    if n >= 16:
        w = np.frombuffer(b[:n // 16 * 16], '<u4').reshape(-1, 4)
        v = [(P1 + P2) & M, P2, 0, (-P1) & M]
        for k in range(4):
            x = v[k]
            for y in w[:, k].tolist():
                x = (x + y * P2) & M; x = (((x << 13) | (x >> 19)) * P1) & M
            v[k] = x
        h = (rot(v[0], 1) + rot(v[1], 7) + rot(v[2], 12) + rot(v[3], 18)) & M; i = len(w) * 16
    else:
        h = P5
    h = (h + n) & M
    while i + 4 <= n: h = (rot((h + struct.unpack_from('<I', b, i)[0] * P3) & M, 17) * P4) & M; i += 4
    while i < n: h = (rot((h + b[i] * P5) & M, 11) * P1) & M; i += 1
    h = ((h ^ (h >> 15)) * P2) & M; h = ((h ^ (h >> 13)) * P3) & M
    return h ^ (h >> 16)

# ---- AVIF
def avif(a, q, sub, speed, grain=None):
    f = io.BytesIO()
    Image.fromarray(a).save(f, 'AVIF', quality=q, subsampling=sub, speed=speed, max_threads=1, **({'advanced': {'film-grain-table': grain}} if grain else {}))
    return f.getvalue()
def split(b):
    """(the container, the places of its two lengths, the AV1 data)"""
    o = 0
    while True:
        n, t = struct.unpack_from('>I4s', b, o)
        if t == b'mdat': break
        o += n
    head, pay = bytearray(b[:o + 8]), b[o + 8:]
    k = head.index(b'iloc') - 4; at = k + struct.unpack_from('>I', head, k)[0] - 4   # (the table of places ends with the length of its one item)
    if struct.unpack_from('>I', head, at)[0] != len(pay) or n != len(pay) + 8: raise ValueError('an AVIF container of another shape')
    for i in (at, o): head[i:i + 4] = bytes(4)
    return bytes(head), (at, o), pay

# ---- the film grain: the fine detail that the coder left out, as numbers of a noise (AV1 6.8.20). The decoder makes it again
YUV = np.array([[.299, .587, .114], [-.168736, -.331264, .5], [.5, -.418688, -.081312]], np.float32)
WIN = np.hanning(34)[1:-1]; WIN = WIN[:, None] * WIN[None]
LAG = [(y, x) for y in range(-3, 1) for x in range(-3, 4) if y < 0 or x < 0]
def spectrum(x):
    b = np.stack([x[i:i + 32, j:j + 32] for i in range(0, x.shape[0] - 31, 32) for j in range(0, x.shape[1] - 31, 32)]); b = b - b.mean((1, 2), keepdims=True)
    return (np.abs(np.fft.fft2(b * WIN)) ** 2).mean(0) / (WIN ** 2).sum()
def filter_of(S):
    """the 24 coefficients of the noise's filter from the spectrum it must have, their shift, and its gain in power"""
    r = np.fft.ifft2(S).real; r = r / max(r[0, 0], 1e-9)
    A = np.array([[r[(a[0] - b[0]) % 32, (a[1] - b[1]) % 32] for b in LAG] for a in LAG]); v = np.array([r[a[0] % 32, a[1] % 32] for a in LAG]); f = np.fft.fftfreq(64)
    for reg in (.02, .1, .3, 1, 3, 10):
        c = np.linalg.solve(A + np.eye(24) * reg, v); sh = 7 if np.abs(c * 128).max() <= 127 else 6
        q = np.clip(np.round(c * (1 << sh)), -128, 127); c = q / (1 << sh)
        W = np.abs(1 - sum(k * np.exp(2j * np.pi * (f[:, None] * d[0] + f[None] * d[1])) for k, d in zip(c, LAG)))
        if W.min() > .12 and np.abs(c).sum() < 1.6: return q.astype(int), sh, (1 / np.maximum(W ** 2, 1e-4)).mean()
    return np.zeros(24, int), 7, 1.
def box(x, n):
    p = np.pad(x, (n // 2 + 1, n // 2), 'reflect').astype(np.float64).cumsum(0).cumsum(1)
    return (p[n:, n:] - p[:-n, n:] - p[n:, :-n] + p[:-n, :-n]) / (n * n)
def local(x): return box((x - box(x, 5)) ** 2, 9)
def grain_table(path, src, dec, seed, bins=6):
    s, d = src.astype(np.float32) @ YUV.T, dec.astype(np.float32) @ YUV.T; y = d[..., 0]
    lost = [np.maximum(spectrum(s[..., c]) - spectrum(d[..., c]), 0) for c in range(3)]; ar = [filter_of(x) for x in lost]; sh = min(a[1] for a in ar)
    here = np.maximum(local(s[..., 0]) - local(d[..., 0]), 0); mean = max(float(here.mean()), 1e-6)
    tot = [x.mean() * min(1., 1.25 * float(np.median(here)) / mean) for x in lost]   # (few strong places are edges, and no noise)
    ed = np.linspace(*(np.percentile(y, [1, 99]) + [0, 1e-3]), bins + 1); xs, ys = [], []
    for i in range(bins):
        m = (y >= ed[i]) & (y < ed[i + 1])
        if m.sum() >= 200: xs.append(int(np.clip((ed[i] + ed[i + 1]) / 2, 0, 255))); ys.append(np.sqrt(tot[0] * min(here[m].mean() / mean, 4)))
    if not xs or len(set(xs)) != len(xs): xs, ys = [128], [np.sqrt(tot[0])]
    amp = [np.array(ys) * GRAIN / np.sqrt(ar[0][2]), *(np.sqrt(tot[c]) * GRAIN / np.sqrt(ar[c][2]) for c in (1, 2))]; ss = 11
    while ss > 8 and max(np.max(a) for a in amp) * (1 << ss) / 32 > 255: ss -= 1
    u = lambda a: int(np.clip(round(float(a) * (1 << ss) / 32), 0, 255)); Y = list(zip(xs, map(u, amp[0])))
    if len(Y) == 1: Y = [(0, Y[0][1]), (255, Y[0][1])]
    line = lambda n, P: f'\t{n} {len(P)} ' + ' '.join(f'{a} {b}' for a, b in P) + '\n'; co = [a[0] if a[1] == sh else np.round(a[0] / 2).astype(int) for a in ar]
    with open(path, 'w', newline='\n') as f:
        f.write(f'filmgrn1\nE 0 9223372036854775807 1 {seed} 1\n\tp 3 {sh} 0 {ss} 0 1 128 192 256 128 192 256\n' + line('sY', Y) + line('sCb', [(0, u(amp[1])), (255, u(amp[1]))]) + line('sCr', [(0, u(amp[2])), (255, u(amp[2]))])
                + '\tcY ' + ' '.join(map(str, co[0])) + '\n\tcCb ' + ' '.join(map(str, co[1])) + ' 0\n\tcCr ' + ' '.join(map(str, co[2])) + ' 0\n')
def picture(a, q, kind, seed, tmp, grain=True):
    sub, speed = KINDS[kind][1], 4 if kind == 0 else 6   # (of a normal, speed 6 is as good for its bytes)
    if not grain: return split(avif(a, q, sub, speed))
    dec = np.asarray(Image.open(io.BytesIO(avif(a, q, sub, 6))).convert('RGB')); grain_table(tmp, a, dec, seed)
    return split(avif(a, q, sub, speed, tmp))

# ---- the tiles
def window(a, y, x, n, edge, wrap=False):
    if wrap: return np.pad(np.asarray(a), ((edge, edge), (edge, edge), (0, 0)), 'wrap')    # (a picture of one tile that repeats)
    i = np.arange(-edge, n + edge); m = a.shape[0] - 1; ys, xs = np.clip(y * n + i, 0, m), np.clip(x * n + i, 0, m)
    return np.asarray(a[ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1])[ys - ys[0]][:, xs - xs[0]]
def level(atlas, piece, what, l): return np.load(f'{atlas}/{piece}/{what}.{l}.npy', mmap_mode='r')
def tile(job):
    atlas, out, piece, l, y, x, q, half, wrap, seed = job; path = f'{out}/{piece}/t/' + ('root.bin' if y < 0 else f'{l}/{y}_{x}.bin')
    if os.path.exists(path): return 0
    y, x = max(y, 0), max(x, 0); tmp = f'{out}/{os.getpid()}.grain'
    c = window(level(atlas, piece, 'c', l), y, x, TILE, EDGE, wrap)
    k = l - half; n, e, kind = (TILE, EDGE, 1) if k >= 0 else (TILE // 2, EDGE // 2, 2); k = max(k, 0); occ = window(level(atlas, piece, 'o', k), y, x, n, e, wrap)
    if l == 0: nrm = np.concatenate([window(level(atlas, piece, 't', 0), y, x, n, e, wrap), occ], 2)
    else:
        v = (window(level(atlas, piece, 'n', k), y, x, n, e).astype(np.float32) - 128) / 127.5
        nrm = np.clip(np.round(128 + 127.5 * v / np.maximum(np.linalg.norm(v, axis=2, keepdims=True), 1e-6) * (.5 + occ / 510.)), 0, 255).astype(np.uint8)
    a, b = picture(c, q, 0, 1 + seed % 65000, tmp), picture(nrm, q, kind, 1 + (seed * 7 + 13) % 65000, tmp, l == 0)    # (in a normal whose length is the occlusion, grain is dark speckle)
    rest = struct.pack('<II', len(a[2]), kind << 28 | len(b[2])) + a[2] + b[2]; os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + '.part', 'wb') as f: f.write(struct.pack('<II', MAGIC, xxh32(rest)) + rest)
    os.replace(path + '.part', path); os.remove(tmp); return 1
def sides(S): return [S >> l for l in range(20) if S >> l >= TILE]
def jobs(atlas, out, piece):
    fig = json.load(open(f'{atlas}/{piece}/atlas.json')); S = fig['colour']; N = level(atlas, piece, 'n', 0).shape[0]
    if N not in (S, S // 2): raise ValueError(f'{piece}: a normal picture of {N} texels for a colour of {S}')
    key = f'{VERSION} {S} {fig["side"]:.6g}'; at = f'{out}/{piece}/t.key'
    if os.path.exists(f'{out}/{piece}/t') and not (os.path.exists(at) and open(at).read() == key): raise ValueError(f'{piece}: the store holds tiles of another version: remove {out}/{piece}/t')
    os.makedirs(f'{out}/{piece}/t', exist_ok=True); open(at, 'w').write(key); o = []
    for l, s in enumerate(sides(S)):
        q = quality(l, fig['side'] / s * 1000)
        o += [(atlas, out, piece, l, y if s > TILE else -1, x, q, 1 if N < S else 0, bool(fig.get('wrap')), zlib.crc32(f'{piece} {l} {y} {x}'.encode())) for y in range(s // TILE) for x in range(s // TILE)]
    return o[::-1]      # (the root first)
def tiles(atlas, out, pieces, procs):
    import multiprocessing as mp, time
    if sys.platform == 'win32':
        import ctypes; ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)   # below normal, the workers too
    with mp.Pool(procs, maxtasksperchild=400) as pool:
        for p in pieces:
            t = time.time(); J = jobs(atlas, out, p); n = sum(pool.imap_unordered(tile, J, 4)); print(f'{p}: {n} of {len(J)} tiles made in {time.time() - t:.0f} s', flush=True)

# ---- the repeating detail
def blur(a, s):
    """of a picture that repeats"""
    f = np.fft.fftfreq(a.shape[0]); g = np.exp(-2 * (np.pi * s) ** 2 * (f[:, None] ** 2 + f[None] ** 2)); return np.fft.ifft2(np.fft.fft2(a) * g).real
def detail(atlas, piece, l, y, x, cut=28, over=96):
    """A place of a scan as a picture that repeats: its edges go over into each other, and what is wider than `cut` texels leaves, so that the
    repeat does not show. A place with strong marks loses a part of them. The colour is grey round 128 (sRGB): the shader takes it as a factor. Red and green of the normal are the slopes"""
    n = TILE + over; at = (slice(y, y + n), slice(x, x + n)); c = ((level(atlas, piece, 'c', l)[at] / 255.) ** 2.2) @ np.array([.2126, .7152, .0722]); t = (level(atlas, piece, 't', l)[at].astype(np.float64) - 128) / 127.5
    w = (np.arange(over) + .5) / over; w = w * w * (3 - 2 * w)
    def loop(a):
        for _ in range(2):    # (the two sides are alike in nothing but their statistics: the weights keep the variance)
            m = a.mean(); a = a - m; head, tail = a[:over], a[TILE:]; W = w[:, None]; a = np.concatenate([(head * W + tail * (1 - W)) / np.sqrt(W ** 2 + (1 - W) ** 2), a[over:TILE]]).T + m
        return a
    L = loop(np.log(np.maximum(c, 1e-4))); L = L - blur(L, cut); L = L * (L.std() / np.sqrt(blur(L * L, cut))) ** .7; L = np.clip(L, -1.2, 1.2); L -= np.log(np.exp(L).mean()); T = np.stack([loop(t[..., k]) for k in (0, 1)], 2); T = np.stack([T[..., k] - blur(T[..., k], cut) for k in (0, 1)], 2)
    os.makedirs(f'{atlas}/detail', exist_ok=True); put = lambda k, a: np.save(f'{atlas}/detail/{k}.0.npy', np.clip(np.round(a), 0, 255).astype(np.uint8))
    side = json.load(open(f'{atlas}/{piece}/atlas.json')); side = side['side'] * TILE * 2 ** l / side['colour']
    put('c', np.repeat((((128 / 255.) ** 2.2 * np.exp(L)) ** (1 / 2.2) * 255)[..., None], 3, 2)); put('t', 128 + 127.5 * T); put('o', np.full((TILE, TILE, 1), 255)); put('n', np.full((TILE, TILE, 3), 128))
    with open(f'{atlas}/detail/atlas.json', 'w') as f: json.dump({'side': side, 'colour': TILE, 'mean': [(128 / 255.) ** 2.2] * 3, 'wrap': True, 'from': [piece, l, y, x]}, f)
    print(f'{side:.3f} m; brightness {np.exp(L).std():.3f}, slopes {T.std():.3f}')

# ---- the index
def index(atlas, out, pieces, rough):
    heads = []
    for n, sub in KINDS: h, at, _ = split(avif(np.random.default_rng(0).integers(0, 255, (n, n, 3), dtype=np.uint8), 40, sub, 8)); heads.append({'b': __import__('base64').b64encode(h).decode(), 'at': at})
    A, total = {}, 0
    for p in pieces:
        fig = json.load(open(f'{atlas}/{p}/atlas.json')); S = fig['colour']; f = f'{out}/{p}/t/'; mean = np.array(fig['mean'])
        size = [[os.path.getsize(f + (f'{l}/{y}_{x}.bin' if s > TILE else 'root.bin')) for y in range(s // TILE) for x in range(s // TILE)] for l, s in enumerate(sides(S))]; total += sum(map(sum, size))
        r = fig.get('second', 0) if not p.startswith('khs_') else 0    # (an occlusion picture alone names no roughness)
        A[p] = {'size': S, 'metres': round(fig['side'], 4), 'rough': round(r if r > .2 else rough, 3), 'mean': [round(float(v), 4) for v in mean], 'open': round(fig.get('open', 1), 3), 'bytes': size}
    # the roots of all pieces in one file: the first picture needs them all
    at, n = {}, 0
    with open(f'{out}/roots.bin', 'wb') as f:
        for p in A: b = open(f'{out}/{p}/t/root.bin', 'rb').read(); at[p] = n; n += len(b); f.write(b)
    d = {'format': 'engine-tiles/1', 'tile': TILE, 'edge': EDGE, 'heads': heads, 'assets': A, 'roots': {'p': 'roots.bin', 'n': n, 'at': at}}
    with open(f'{out}/tex.json', 'w', newline='\n') as f: json.dump(d, f, separators=(',', ':'))
    print(f'{len(A)} pieces, {sum(len(l) for a in A.values() for l in a["bytes"])} tiles, {total} B')

# ---- the tint of a scene
def tint(atlas, scene, family):
    """The family names the mean colour of the pieces by the start of their names (linear light, the longest start counts). A piece takes the
    saturation that its mean needs, not under 0.6, then a gain a channel that brings the mean of its picture there and keeps black
    and white: v k / (1 + v (k - 1)). What varies in the scan stays. A fourth number is `even`: how far dark and bright places come to the mean"""
    F, doc, lum, T = json.load(open(family)), json.load(open(scene)), np.array([.2126, .7152, .0722]), {}
    for m in doc['meshes']:
        p = m['id'].split('/')[0]; at = max((k for k in F if p.startswith(k)), key=len, default=None)
        if at is None or not os.path.exists(f'{atlas}/{p}/c.4.npy'): continue
        c = (np.load(f'{atlas}/{p}/c.4.npy').reshape(-1, 3)[::7] / 255.) ** 2.2; want, mean = np.array(F[at][:3]), np.array(json.load(open(f'{atlas}/{p}/atlas.json'))['mean'])
        far = lambda v: np.abs(v / (v @ lum) - 1).max()
        sat = float(np.clip(far(want) / far(mean), .6, 1)); y = (c @ lum)[:, None]; c = np.maximum(y + (c - y) * sat, 0); k = []
        for i in range(3):
            lo, hi = .05, 20.
            for _ in range(30):
                g = (lo * hi) ** .5; v = c[:, i]; lo, hi = (g, hi) if (v * g / (1 + v * (g - 1))).mean() < want[i] else (lo, g)
            k.append(round(g, 3))
        T[p] = [*k, round(sat, 3), *F[at][3:4]]
    doc['textures'] = {**doc['textures'], 'tint': T}
    with open(scene, 'w', newline='\n') as f: json.dump(doc, f, separators=(',', ':'))
    print(f'{len(T)} pieces, {len(json.dumps(T, separators=(",", ":")))} B in {scene}')

if __name__ == '__main__':
    a = sys.argv[1:]; opt = {}
    while any(x.startswith('--') for x in a): i = next(i for i, x in enumerate(a) if x.startswith('--')); opt[a[i][2:]] = a[i + 1]; del a[i:i + 2]
    if len(a) < 3 or a[0] not in ('tiles', 'index', 'tint', 'detail'): sys.exit(__doc__)
    if a[0] == 'tint': tint(*a[1:4]); sys.exit()
    if a[0] == 'detail': detail(a[1], a[2], *map(int, a[3:6])); sys.exit()
    atlas, out = a[1], a[2]; pieces = a[3:] or sorted(d for d in os.listdir(atlas) if os.path.exists(f'{atlas}/{d}/atlas.json'))
    if a[0] == 'tiles': tiles(atlas, out, pieces, int(opt.get('procs', 5)))
    else: index(atlas, out, [p for p in pieces if os.path.exists(f'{out}/{p}/t/root.bin')], float(opt.get('rough', .85)))
