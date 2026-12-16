# B2.1 item 3: the numbers of one run set of tools/run_view.cjs (views deep, glade, trunk, floor; texcheck=1) against
# the same views drawn with bc=0 (rgba8): per view the image bytes in the ledger (stats().gpu.byCategory.images),
# the encode time (stats().textures.encoder.encodeMs: sum, median), the picture MAD against bc=0 (tools/picdiff.py's
# measure), and per image class the PSNR of each channel group (TexCheck: mean and min over the images checked).
# usage (from engine/): python tools/b21_item3.py <run dir> <bc=0 run dir>
import json, sys, os, statistics
import numpy as np
from PIL import Image

run, ref = sys.argv[1], sys.argv[2]
views = ['deep', 'glade', 'trunk', 'floor']
checks = {}
print(f'run {run} against {ref}')
for v in views:
    p = os.path.join(run, v + '.json')
    if not os.path.exists(p):
        print(v, 'missing'); continue
    d = json.load(open(p)); s = d.get('stats') or {}
    enc = (s.get('textures') or {}).get('encoder') or {}
    ms = enc.get('encodeMs') or []
    a = np.asarray(Image.open(os.path.join(run, v + '.png')).convert('RGB')).astype(np.int16)
    b = np.asarray(Image.open(os.path.join(ref, v + '.png')).convert('RGB')).astype(np.int16)
    dd = np.abs(a - b); mx = dd.max(axis=2)
    print(f"{v:6s} images {s['gpu']['byCategory']['images'] / 1e6:7.2f} MB  total {s['gpu']['total'] / 1e6:7.2f} MB  encodes {len(ms):3d} sum {sum(ms):7.0f} ms median {statistics.median(ms) if ms else 0:5.1f} ms  "
          f"MAD vs bc=0 {dd.mean():.2f} over8 {(mx > 8).mean():.3f}  error {d.get('error')} gpuErrors {s.get('gpuErrors')}")
    for c in enc.get('checks') or []:
        key = (c['cls'], c['format'], c['channels'])
        seen = checks.setdefault(key, {})
        seen[(c['owner'], c['layer'])] = c['psnr']
print('PSNR dB by class (every image checked in the four views, each image once): mean / min per channel group')
for (cls, fmt, chans), seen in sorted(checks.items()):
    vals = list(seen.values())
    cols = list(zip(*vals))
    print(f"  {cls:22s} {fmt:18s} n={len(vals):3d}  " + '  '.join(f"{name.strip()}: {statistics.mean(col):.2f} / {min(col):.2f}" for name, col in zip(chans.split(','), cols)))
