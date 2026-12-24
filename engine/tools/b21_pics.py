"""B2.1: before/after pictures for the owner (read on a phone): side by side, a 3x crop (nearest neighbour), and for a
debug view of normals the difference amplified.
usage (from engine/): python tools/b21_pics.py <before dir> <after dir> <name> <out jpg> [crop x,y,w,h] [amplify]
<name> is a dump's stem (for example pose0_d0, which reads pose0_d0.rgba and pose0_d0.json). With amplify k, a third
panel shows |after - before| * k. Prints the mean and the 99th percentile of |after - before| (0..255).
"""
import json, sys
import numpy as np
from PIL import Image

bef, aft, name, out = sys.argv[1:5]
crop = [int(v) for v in sys.argv[5].split(",")] if len(sys.argv) > 5 and sys.argv[5] else None
amp = float(sys.argv[6]) if len(sys.argv) > 6 else 0

def load(d):
    m = json.load(open(f"{d}/{name}.json"))
    return np.frombuffer(open(f"{d}/{name}.rgba", "rb").read(), np.uint8).reshape(m["h"], m["w"], 4)[..., :3].astype(np.int32)

a, b = load(bef), load(aft)
d = np.abs(b - a)
print(f"{name}: |after - before| mean {d.mean():.3f} p99 {np.quantile(d.max(-1), 0.99):.1f} max {d.max()}")
panels = [a, b] + ([np.clip(d * amp, 0, 255)] if amp else [])
if crop:
    x, y, w, h = crop; k = 3
    panels = [p[y:y + h, x:x + w] for p in panels]
else:
    k = 1; h, w = a.shape[:2]
ims = [Image.fromarray(p.astype(np.uint8)).resize((w * k, h * k), Image.NEAREST) for p in panels]
if not crop: ims = [i.resize((w // 2, h // 2), Image.BILINEAR) for i in ims]
W, H = ims[0].size
im = Image.new("RGB", (W * len(ims) + 10 * (len(ims) - 1), H), (255, 255, 255))
for i, t in enumerate(ims): im.paste(t, (i * (W + 10), 0))
im.save(out, quality=90)
