"""B2.1 item 8: count the sky pixels in the dumps of tools/b21_cover.cjs (sky: blue over green and red, bright; the
crowns and the trunks are not), and make 3x crops (nearest neighbour) for the eye.
usage (from engine/): python tools/b21_cover.py <dir before> <dir after> <distances ,-separated> <out dir> [crop x,y,w,h]
Prints, per distance, the share of the frame that is not sky for phone before, phone after and desktop (the reference),
the change of the phone's share against the desktop's, the mean absolute difference of the phone's picture from the
desktop's (0..255 per channel) and the mean level of each picture.
"""
import json, sys, os
import numpy as np
from PIL import Image

bef, aft, dists, out = sys.argv[1], sys.argv[2], [int(d) for d in sys.argv[3].split(",")], sys.argv[4]
crop = [int(v) for v in sys.argv[5].split(",")] if len(sys.argv) > 5 else None
os.makedirs(out, exist_ok=True)

def load(d, tier, dist):
    m = json.load(open(f"{d}/{tier}_d{dist}.json"))
    a = np.frombuffer(open(f"{d}/{tier}_d{dist}.rgba", "rb").read(), np.uint8).reshape(m["h"], m["w"], 4)[..., :3].astype(np.int32)
    return a, m

def sky(a):
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    return (b > g + 6) & (b > r + 15) & (b > 120)

def mean_abs_step(a):
    """edge noise: mean absolute luminance step between horizontal neighbours (aliased edges and speckle raise it)"""
    l = a.mean(-1); return float(np.abs(np.diff(l, axis=1)).mean())

rows = []
for d in dists:
    pb, mb = load(bef, "phone", d); pa, ma = load(aft, "phone", d); db, _ = load(bef, "desktop", d); da, _ = load(aft, "desktop", d)
    c = lambda a: 1 - float(sky(a).mean())
    r = {"d": d, "phone_before": c(pb), "phone_after": c(pa), "desktop": c(db), "desktop_after": c(da),
         "desktop_same": int((np.abs(db - da) > 2).any(-1).sum()), "step_pb": mean_abs_step(pb), "step_pa": mean_abs_step(pa), "step_d": mean_abs_step(db),
         "gpuErrors": [mb.get("gpuErrors"), ma.get("gpuErrors")],
         "mad_before": float(np.abs(pb - db).mean()), "mad_after": float(np.abs(pa - db).mean()),
         "lum": [float(pb.mean()), float(pa.mean()), float(db.mean())]}
    rows.append(r)
    print(f"d {d:3d} m: not sky phone before {r['phone_before']:.4f} after {r['phone_after']:.4f} desktop {r['desktop']:.4f} "
          f"(phone - desktop: before {r['phone_before'] - r['desktop']:+.4f}, after {r['phone_after'] - r['desktop']:+.4f}); "
          f"desktop pixels changed by the build {r['desktop_same']}; MAD phone vs desktop before {r['mad_before']:.2f} after {r['mad_after']:.2f}; mean level {r['lum'][0]:.1f} / {r['lum'][1]:.1f} / {r['lum'][2]:.1f}; neighbour step phone before {r['step_pb']:.2f} after {r['step_pa']:.2f} desktop {r['step_d']:.2f}")
    if crop:
        x, y, w, h = crop
        tiles = [Image.fromarray(a[y:y + h, x:x + w].astype(np.uint8)).resize((w * 3, h * 3), Image.NEAREST) for a in (pb, pa, db)]
        im = Image.new("RGB", (w * 9 + 20, h * 3), (255, 255, 255))
        for i, t in enumerate(tiles): im.paste(t, (i * (w * 3 + 10), 0))
        im.save(f"{out}/crop3x_d{d}_phone-before_phone-after_desktop.jpg", quality=90)
json.dump(rows, open(f"{out}/cover.json", "w"), indent=1)
