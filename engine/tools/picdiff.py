# Picture diff of two screenshots of the same view (tools/parity.cjs, HUD hidden): mean absolute difference over
# all pixels and channels (0-255), the share of pixels whose largest channel difference is over 8 and over 32,
# the mean of each picture, and an amplified difference picture (x4) for a look.
# usage: python tools/picdiff.py <a.png> <b.png> [diff.png]
import sys
import numpy as np
from PIL import Image
a = np.asarray(Image.open(sys.argv[1]).convert('RGB')).astype(np.int16)
b = np.asarray(Image.open(sys.argv[2]).convert('RGB')).astype(np.int16)
d = np.abs(a - b); m = d.max(axis=2)
print({'mad': round(float(d.mean()), 2), 'over8': round(float((m > 8).mean()), 3), 'over32': round(float((m > 32).mean()), 3),
       'meanA': [round(float(x), 1) for x in a.reshape(-1, 3).mean(0)], 'meanB': [round(float(x), 1) for x in b.reshape(-1, 3).mean(0)],
       'madTopHalf': round(float(d[: d.shape[0] // 2].mean()), 2), 'madBottomHalf': round(float(d[d.shape[0] // 2:].mean()), 2)})
if len(sys.argv) > 3: Image.fromarray(np.clip(d * 4, 0, 255).astype(np.uint8)).save(sys.argv[3])
