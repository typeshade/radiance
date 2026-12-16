# B3b part 2: pictures from tools/b3b_pairs.cjs: side-by-side JPEGs (left | right) and, against a picture with nothing
# in view (the object's mask: pixels that differ from it), the mask IoU and the MAD of right against left.
# usage: python tools/b3b_pics.py <dir> <W> <H> <out.jpg> <left rgba> <right rgba> [<empty rgba> <crop x0,y0,x1,y1>]
import sys, json
import numpy as np
from PIL import Image, ImageDraw
d, W, H, out, a, b = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5], sys.argv[6]
rd = lambda n: np.frombuffer(open(f'{d}/{n}', 'rb').read(), np.uint8).reshape(H, W, 4)[:, :, :3].astype(np.int16)
A, B = rd(a), rd(b)
res = {'left': a, 'right': b, 'mad_all': float(np.abs(A - B).mean())}
if len(sys.argv) > 7:
    E = rd(sys.argv[7])
    ma, mb = np.abs(A - E).max(2) > 12, np.abs(B - E).max(2) > 12
    u = ma | mb
    res.update(iou=float((ma & mb).sum() / max(u.sum(), 1)), mad_object=float(np.abs(A - B)[u].mean()) if u.any() else 0.0, px_left=int(ma.sum()), px_right=int(mb.sum()))
im = np.concatenate([A, np.full((H, 6, 3), 255, np.int16), B], 1).clip(0, 255).astype(np.uint8)
img = Image.fromarray(im); dr = ImageDraw.Draw(img)
dr.text((10, 10), a.replace('.rgba', ''), fill=(255, 255, 0)); dr.text((W + 16, 10), b.replace('.rgba', ''), fill=(255, 255, 0))
img.save(out, quality=90)
print(json.dumps(res))
