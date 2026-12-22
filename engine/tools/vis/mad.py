"""Mean absolute difference (of 255) of pictures of one name in two folders, over the picture and over a crop.

usage: python -I -X utf8 mad.py <dir a> <dir b> <name> ... [--crop x0,y0,x1,y1 (shares of the picture)] [--save dir]
Prints per name: MAD, the share of pixels that differ by more than 8, and the mean of each. --save writes |a-b| x 8.
"""
import os, sys
import numpy as np
from PIL import Image

a = sys.argv[1:]
crop, save = None, None
if '--crop' in a:
    i = a.index('--crop'); crop = [float(v) for v in a[i + 1].split(',')]; del a[i:i + 2]
if '--save' in a:
    i = a.index('--save'); save = a[i + 1]; del a[i:i + 2]; os.makedirs(save, exist_ok=True)
da, db, names = a[0], a[1], a[2:]
for n in names:
    fb = n if ':' not in n else n.split(':')[1]
    fa = n.split(':')[0]
    A = np.asarray(Image.open(f'{da}/{fa}.png').convert('RGB'), np.float32)
    B = np.asarray(Image.open(f'{db}/{fb}.png').convert('RGB'), np.float32)
    if crop:
        h, w = A.shape[:2]
        s = (slice(int(crop[1] * h), int(crop[3] * h)), slice(int(crop[0] * w), int(crop[2] * w)))
        A, B = A[s], B[s]
    d = np.abs(A - B)
    k = 8
    h8, w8 = A.shape[0] // k * k, A.shape[1] // k * k
    box = lambda x: x[:h8, :w8].reshape(h8 // k, k, w8 // k, k, 3).mean((1, 3))
    print(f'{n}: MAD {d.mean():.3f}  over 8: {(d.max(2) > 8).mean() * 100:.2f} %  after an 8 x 8 mean {np.abs(box(A) - box(B)).mean():.3f}  mean {A.mean():.2f} / {B.mean():.2f}')
    if save:
        Image.fromarray(np.clip(d * 8, 0, 255).astype(np.uint8)).save(f'{save}/{fa}.diff.png')
