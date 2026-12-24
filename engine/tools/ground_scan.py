"""One scanned ground (colour, normal, roughness, height) as a ground asset of the store, for a scene with `terrain.sand` (docs/sand.md).

  python tools/ground_scan.py <scan folder> <store folder> <name> --colour 0.42,0.41,0.39 [--size 1024] [--tint 0.35] [--cq 80] [--nq 70]

It reads *_B, *_N, *_ORM and *_H (png) of the folder and writes <store folder>/ground/<name>.*.webp: the colour, and the four planes (normal x, normal y;
roughness, height at half the size), at the full size, a half, a quarter, an eighth, and the first images of 128 texels. The last line is the asset's record
for the catalog, with `tall`: metres from height 0 to height 1. That number is fitted: the slopes of the height image against the normals.

--colour: the mean colour to give it (linear light). --tint: how much of the scan's own hue stays round that mean, 0..1."""
import argparse, glob, io, json, os
import numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None
ap = argparse.ArgumentParser(); ap.add_argument('scan'); ap.add_argument('store'); ap.add_argument('name'); ap.add_argument('--colour', default='0.42,0.41,0.39')
ap.add_argument('--size', type=int, default=1024); ap.add_argument('--tint', type=float, default=0.35); ap.add_argument('--cq', type=int, default=80); ap.add_argument('--nq', type=int, default=70); ap.add_argument('--metres', type=float, default=1.0)
a = ap.parse_args(); S = a.size

def load(k, mode):
    f = [x for x in glob.glob(a.scan + '/**/*', recursive=True) if x.lower().endswith((f'_{k}.png'.lower(), f'_{k}.jpg'.lower()))]
    if len(f) != 1: raise SystemExit(f'{a.scan}: {len(f)} images *_{k}, not one')
    return np.asarray(Image.open(f[0]).convert(mode), np.float32) / 255
def half(x): return (x[0::2, 0::2] + x[1::2, 0::2] + x[0::2, 1::2] + x[1::2, 1::2]) / 4
def down(x, n):
    while x.shape[0] > n: x = half(x)
    return x
colour = down(load('B', 'RGB') ** 2.2, S); N = load('N', 'RGB') * 2 - 1; rough = down(load('ORM', 'RGB')[..., 1], S); H = down(load('H', 'L'), S)
slope = down(-N[..., :2] / np.maximum(N[..., 2:], 0.2), S)   # dh/dx and dh/dy (down the image), where both agree with the height image

# metres from height 0 to 1, from the slopes over some texels, and the sign of the green channel
g = lambda x, ax: (np.roll(x, -4, ax) - np.roll(x, 4, ax)) * S / 8 / a.metres
box = lambda x, ax: sum(np.roll(x, k, ax) for k in range(-3, 4)) / 7
gx, gy = g(H, 1), g(H, 0); fx = (gx * box(slope[..., 0], 1)).sum() / (gx * gx).sum(); fy = (gy * box(slope[..., 1], 0)).sum() / (gy * gy).sum()
if fy < 0: slope[..., 1] *= -1; fy = -fy
lo, hi = np.percentile(H, [0.05, 99.95]); tall = float((fx + fy) / 2 * (hi - lo)); H = np.clip((H - lo) / (hi - lo), 0, 1)

want = np.array([float(x) for x in a.colour.split(',')], np.float32); lum = colour @ np.array([0.2126, 0.7152, 0.0722], np.float32); mean = colour.mean((0, 1))
hue = colour / np.maximum(lum[..., None], 1e-4) / (mean / lum.mean()); colour = np.clip(want * (lum / lum.mean())[..., None] * hue ** a.tint, 0, 1); colour *= want / colour.mean((0, 1)); colour = np.clip(colour, 0, 1)

def webp(x, mode, q): b = io.BytesIO(); Image.fromarray((np.clip(x, 0, 1) * 255 + 0.5).astype(np.uint8), mode).save(b, 'WEBP', quality=q, method=6); return b.getvalue()
def images(n):
    s = down(slope, n); z = 1 / np.sqrt(1 + (s ** 2).sum(-1)); xy = [(np.clip(-s[..., k] * z, -1, 1) * 127.5 + 128) / 255 for k in (0, 1)]
    r, h = half(down(rough, n)), half(down(H, n))
    return webp(down(colour, n) ** (1 / 2.2), 'RGB', a.cq), webp(np.concatenate([np.concatenate(xy, 1), np.concatenate([r, h, np.full((n // 2, n), 0.5, np.float32)], 1)], 0), 'L', a.nq)
os.makedirs(a.store + '/ground', exist_ok=True); files = []
def put(what, b): p = f'ground/{a.name}.{what}'; open(f'{a.store}/{p}', 'wb').write(b); files.append({'p': p, 'n': len(b)}); return len(files) - 1
c1, n1 = images(128); put('first.bin', c1 + n1); c, n = (put(f'{k}.webp', b) for k, b in zip('cn', images(S))); steps = []
for div in (2, 4):
    if S // div > 128: i = images(S // div); steps.append({'div': div, 'c': put(f'{div}.c.webp', i[0]), 'n': put(f'{div}.n.webp', i[1])})
print('fit of the height, metres from 0 to 1:', round(float(fx), 4), round(float(fy), 4), ' bytes', [f['n'] for f in files], sum(f['n'] for f in files))
print(json.dumps({'kind': 'ground', 'metres': a.metres, 'tall': round(tall, 4), 'files': files, 'materials': [{'name': a.name + '_0', 'size': S, 'alpha': False, 'double': True, 'texel_mm': 1000 * a.metres / S, 'cutoff': 0, 'first': {'f': 0, 'size': 128, 'c': [0, len(c1)], 'n': [len(c1), len(n1)]}, 'steps': steps, 'c': c, 'n': n, 'd': -1}]}))
