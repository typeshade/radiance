"""Hero tree, part 6: a tree's silhouette in two debug=mask pictures (plants magenta, ground black) against the empty scene.

usage: python -I -X utf8 silhouette.py <a.png> <zoom a> <b.png> <zoom b> <empty.png> <empty zoom 1> [w h]
A picture made with zoom z shows the middle 1/z of the zoom-1 view; both are reduced (box) to the pixels of a w x h zoom-1
picture and compared where the smaller of the two reaches. Alpha of a pixel: the share of its colour that is the plants'.
Prints JSON: coverage a, b (sum of alpha, in pixels), their ratio a/b, IoU of the soft masks (sum min / sum max) and of the
masks alpha > 0.5, the soft IoU after a 3 x 3 box (single samples of noise averaged), and the mean opacity inside the union of both masks (alpha > 0.1).
"""
import json, sys
import numpy as np
from PIL import Image


def load(path, zoom, w, h):
    im = Image.open(path).convert('RGB')
    cw, ch = int(round(w / zoom / 2)) * 2, int(round(h / zoom / 2)) * 2
    assert abs(im.width / cw - im.height / ch) < 0.05, (im.size, cw, ch)
    return np.asarray(im, np.float32), cw, ch


def reduce(a, cw, ch):
    return np.asarray(Image.fromarray(a, 'F').resize((cw, ch), Image.BOX), np.float32)


def mask(path, zoom, empty, w, h):
    px, cw, ch = load(path, zoom, w, h)
    e = Image.open(empty).convert('RGB')
    x0, y0 = (e.width - e.width / zoom) / 2, (e.height - e.height / zoom) / 2
    bg = np.asarray(e.resize((px.shape[1], px.shape[0]), Image.BILINEAR, box=(x0, y0, e.width - x0, e.height - y0)), np.float32)
    d = np.array([255, 0, 255], np.float32) - bg
    al = np.clip(((px - bg) * d).sum(2) / np.maximum((d * d).sum(2), 1), 0, 1)
    al[al < 0.02] = 0
    return reduce(al, cw, ch)


def centre(a, cw, ch):
    h, w = a.shape
    return a[(h - ch) // 2:(h - ch) // 2 + ch, (w - cw) // 2:(w - cw) // 2 + cw]


def main():
    pa, za, pb, zb, em = sys.argv[1], float(sys.argv[2]), sys.argv[3], float(sys.argv[4]), sys.argv[5]
    w, h = (int(sys.argv[7]), int(sys.argv[8])) if len(sys.argv) > 8 else (1920, 1080)
    A, B = mask(pa, za, em, w, h), mask(pb, zb, em, w, h)
    cw, ch = min(A.shape[1], B.shape[1]), min(A.shape[0], B.shape[0])
    A, B = centre(A, cw, ch), centre(B, cw, ch)
    if bool(np.isnan(A).any() or np.isnan(B).any()):
        raise SystemExit('a picture of no size')
    def box3(x):
        p = np.pad(x, 1)
        return sum(p[i:i + x.shape[0], j:j + x.shape[1]] for i in range(3) for j in range(3)) / 9
    A3, B3 = box3(A), box3(B)
    u = (A > 0.1) | (B > 0.1)
    hard = ((A > 0.5) & (B > 0.5)).sum() / max(1, ((A > 0.5) | (B > 0.5)).sum())
    print(json.dumps({'covA': round(float(A.sum()), 1), 'covB': round(float(B.sum()), 1), 'ratioAB': round(float(A.sum() / max(B.sum(), 1e-6)), 3),
                      'iouSoft': round(float(np.minimum(A, B).sum() / max(np.maximum(A, B).sum(), 1e-6)), 3), 'iouHard': round(float(hard), 3), 'iouSoft3x3': round(float(np.minimum(A3, B3).sum() / max(np.maximum(A3, B3).sum(), 1e-6)), 3),
                      'opacityA': round(float(A[u].mean()), 3) if u.any() else 0, 'opacityB': round(float(B[u].mean()), 3) if u.any() else 0}))


main()
