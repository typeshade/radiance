"""B2.1 item 8: does the opacity of the mip chain the page builds keep the leaf share (the share of texels at or above the
cut-off) of each alpha-tested texture? The page builds level l from level l - 1 with texprep.shade.ts mipColor: the mean
of four texels times a gain, clamped to 0..1, stored in 8 bits. The gain comes from the store's `again` (tools/bake_tex.py
of the live page: again[0] is already in the stored image, again[k] is meant for level k). This script builds the same
chain on the CPU from the stored images and prints the leaf share per level for four rules:
  none     no gain at all
  page     the gain the page applies at commit 714360a: level l gets again[l - 1] (src/units/ground.ts #build, gainsAt)
  store    level l gets again[l] (what tools/bake_tex.py means)
  exact    the gain worked out on the level itself (the quantile rule of bake_tex.py, on the decoded image)
usage (from engine/): python tools/b21_alpha_mips.py [store folder, default D:/poc/forest/site] [out json]
"""
import json, sys
import numpy as np
from PIL import Image

STORE = sys.argv[1] if len(sys.argv) > 1 else "D:/poc/forest/site"
OUT = sys.argv[2] if len(sys.argv) > 2 else None
cat = json.load(open(f"{STORE}/assets/catalog.json"))

def keep(x, cov, cut):
    # bake_tex.py keep(): the gain that puts the (1 - cov) quantile at the cut-off, at least 1, at most 6
    return float(np.clip(cut / max(float(np.quantile(x, 1 - cov)), 1e-3), 1.0, 6.0)) if 0 < cov < 1 else 1.0

def chain(a0, gain_of, cut):
    """leaf share per level; gain_of(l, prev_mean) gives the gain of level l"""
    cur = a0; out = [float((cur >= cut).mean())]
    while cur.shape[0] > 1:
        h = cur.shape[0] // 2
        m = cur.reshape(h, 2, h, 2).mean((1, 3))
        cur = np.round(np.clip(m * gain_of(len(out), m), 0, 1) * 255) / 255
        out.append(float((cur >= cut).mean()))
    return out

rows = []
for aid, asset in cat["assets"].items():
    for m in asset.get("materials", []):
        if not m or not m.get("alpha") or not m.get("again") or not m.get("cutoff"): continue
        f = asset["files"][m["c"]]["p"]
        a0 = np.asarray(Image.open(f"{STORE}/assets/{f}").convert("RGBA"), np.float32)[..., 3] / 255
        cut, g = m["cutoff"], m["again"]
        cov0 = float((a0 >= cut).mean())
        r = {"asset": aid, "mat": m["name"], "size": a0.shape[0], "cutoff": cut, "again": g,
             "none": chain(a0, lambda l, x: 1.0, cut),
             "page": chain(a0, lambda l, x: g[min(l - 1, len(g) - 1)], cut),
             "store": chain(a0, lambda l, x: g[min(l, len(g) - 1)], cut),
             "exact": chain(a0, lambda l, x: keep(x, cov0, cut), cut)}
        rows.append(r)

def err(r, k, lv):
    """relative change of the leaf share at levels 1..lv against level 0"""
    s = r[k]; return [abs(s[l] / max(s[0], 1e-9) - 1) for l in range(1, min(lv, len(s) - 1) + 1)]

print(f"{len(rows)} alpha-tested materials")
for k in ["none", "page", "store", "exact"]:
    e = np.array([max(err(r, k, 5)) for r in rows]); e4 = np.array([err(r, k, 4)[-1] for r in rows])
    signed = np.array([r[k][4] / max(r[k][0], 1e-9) - 1 for r in rows])
    print(f"{k:6s} worst |share/share0 - 1| over levels 1-5: median {np.median(e):.3f} max {e.max():.3f}; at level 4: median {np.median(e4):.3f} max {e4.max():.3f}; level 4 signed mean {signed.mean():+.3f}")
for r in rows[:6]:
    print(r["asset"], r["mat"], r["size"], " ".join(f"{k}:" + ",".join(f"{v:.3f}" for v in r[k][:7]) for k in ["none", "page", "store", "exact"]))
if OUT: json.dump(rows, open(OUT, "w"), indent=1)
