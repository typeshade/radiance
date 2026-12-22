# Hero tree, part 6: compare two renders of the same view of the hero fir, and a background render (the fir out of sight).
# usage: python -I -X utf8 compare.py <a.png> <b.png> <background.png> [side-by-side.jpg] [label a] [label b]
# The fir's silhouette in a picture: pixels whose largest channel differs from the background by more than 12.
# Prints JSON: MAD over all pixels, MAD inside the union of both silhouettes, silhouette IoU, coverage ratio b / a
# (silhouette pixels), and writes a side-by-side JPEG (a | b) with labels when asked.
import sys
import json
import numpy as np
from PIL import Image, ImageDraw

a = np.asarray(Image.open(sys.argv[1]).convert('RGB')).astype(np.int16)
b = np.asarray(Image.open(sys.argv[2]).convert('RGB')).astype(np.int16)
g = np.asarray(Image.open(sys.argv[3]).convert('RGB')).astype(np.int16)
ma = np.abs(a - g).max(2) > 12
mb = np.abs(b - g).max(2) > 12
u = ma | mb
d = np.abs(a - b)
out = {'mad': round(float(d.mean()), 2), 'madInSilhouette': round(float(d[u].mean()), 2) if u.any() else 0.0,
       'iou': round(float((ma & mb).sum() / max(u.sum(), 1)), 4), 'coverageA': int(ma.sum()), 'coverageB': int(mb.sum()),
       'coverageRatioBA': round(float(mb.sum() / max(ma.sum(), 1)), 4)}
print(json.dumps(out))
if len(sys.argv) > 4:
    la = sys.argv[5] if len(sys.argv) > 5 else 'a'
    lb = sys.argv[6] if len(sys.argv) > 6 else 'b'
    A = Image.fromarray(a.astype(np.uint8))
    B = Image.fromarray(b.astype(np.uint8))
    W, H = A.size
    S = Image.new('RGB', (W * 2 + 8, H), (255, 255, 255))
    S.paste(A, (0, 0))
    S.paste(B, (W + 8, 0))
    dr = ImageDraw.Draw(S)
    for x, t in ((10, la), (W + 18, lb)):
        dr.rectangle([x - 4, 6, x + 9 * len(t) + 6, 26], fill=(0, 0, 0))
        dr.text((x, 10), t, fill=(255, 255, 255))
    S.save(sys.argv[4], quality=88)
