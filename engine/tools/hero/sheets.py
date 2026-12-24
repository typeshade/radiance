# Hero tree, part 6: the report pictures, from the captures of shots.cjs (out/report/hero/shots/<tag>/<view>[@zoom].png).
# usage: python -I sheets.py <shots dir> <out dir>
# tags read: c_auto, c_mesh, c_vox, c_lod, c_ref (3840x2160, view@zoom), c200, c200lod, m_auto, m_ref (mask), m_empty.
import sys, os, json, numpy as np
from PIL import Image, ImageDraw, ImageFont
S, O = sys.argv[1], sys.argv[2]; os.makedirs(O, exist_ok=True)
F = ImageFont.truetype('arial.ttf', 22)
def im(tag, v): return Image.open('%s/%s/%s.png' % (S, tag, v)).convert('RGB')
def ref(tag, v, zoom):  # the supersampled narrow view, box reduced to the pixels of the 1920x1080 view's middle
    a = im(tag, v + ('' if zoom == 1 else '@%g' % zoom)); w, h = 1920 / zoom, 1080 / zoom; return a.resize((round(w), round(h)), Image.BOX)
def mid(a, w, h, cx=None, cy=None):
    cx = a.width / 2 if cx is None else cx; cy = a.height / 2 if cy is None else cy
    x = min(max(round(cx - w / 2), 0), a.width - w); y = min(max(round(cy - h / 2), 0), a.height - h); return a.crop((x, y, x + w, y + h))
def row(cells, name, k=1, quality=88):
    # cells: [(picture, label)], one height; k: enlarged by whole pixels
    ims = [c.resize((c.width * k, c.height * k), Image.NEAREST) for c, _ in cells]; W = sum(i.width for i in ims) + 8 * (len(ims) - 1); H = ims[0].height + 32
    out = Image.new('RGB', (W, H), (16, 16, 16)); d = ImageDraw.Draw(out); x = 0
    for i, (_, t) in zip(ims, cells): out.paste(i, (x, 32)); d.text((x + 6, 4), t, font=F, fill=(240, 240, 240)); x += i.width + 8
    if name: out.save('%s/%s.jpg' % (O, name), quality=quality)
    return out
def stack(rows, name, quality=88):
    W = max(r.width for r in rows); out = Image.new('RGB', (W, sum(r.height for r in rows)), (16, 16, 16)); y = 0
    for r in rows: out.paste(r, (0, y)); y += r.height
    out.save('%s/%s.jpg' % (O, name), quality=quality)
def mad(a, b): return float(np.abs(np.asarray(a, np.float32) - np.asarray(b, np.float32)).mean())
def box(v, tag='m_auto'):  # the plant's pixels in the mask picture (magenta on black)
    a = np.asarray(im(tag, v), np.int32); m = (a[..., 0] > 60) & (a[..., 2] > 60) & (a[..., 1] < a[..., 0] // 2); ys, xs = np.nonzero(m); return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
fig = {}
for v, n in (('tip2', '2 m'), ('tip8', '8 m')):
    row([(mid(im('c_auto', v), 960, 1000), 'parts (new), ' + n), (mid(im('c_lod', v), 960, 1000), 'geo=lod (deployed bake)'), (mid(ref('c_ref', v, 1), 960, 1000), 'reference: all source triangles, 2x2 samples')], 'branch_' + v)
    row([(mid(im('c_auto', v), 320, 320), 'parts (new), ' + n + ', x3'), (mid(im('c_lod', v), 320, 320), 'geo=lod (deployed bake)'), (mid(ref('c_ref', v, 1), 320, 320), 'reference')], 'branch_' + v + '_zoom', 3)
for v, w, h, k in (('d25', 700, 1000, 1), ('d80', 280, 340, 3)):
    x0, y0, x1, y1 = box(v); c = ((x0 + x1) / 2, (y0 + y1) / 2); a, b, z = (mid(im(t, v), w, h, *c) for t in ('c_mesh', 'c_vox', 'c_auto'))
    fig['mesh_voxel_' + v] = mad(a, b); row([(a, v[1:] + ' m: mesh only'), (b, 'voxels only (forced)'), (z, 'auto (what is drawn)')], 'mesh_voxel_' + v, k)
rows = []
for v in ('s9', 's17', 's35', 's69', 's138', 's277'):
    x0, y0, x1, y1 = box(v); s = max(x1 - x0, y1 - y0); s = min(max(s + 6, 32), 1000); k = max(1, min(12, 600 // s)); w = min(s, 1000); c = ((x0 + x1) / 2, (y0 + y1) / 2)
    a, b = mid(im('c_mesh', v), w, s, *c), mid(im('c_auto', v), w, s, *c); fig['switch_' + v] = {'madCrown': round(mad(a, b), 2), 'madPicture': round(mad(im('c_mesh', v), im('c_auto', v)), 3)}
    if s > 600: a, b = (i.resize((600, 600), Image.BOX) for i in (a, b))
    rows.append(row([(a, '%s m: mesh' % v[1:]), (b, 'auto, MAD %.1f in this frame' % mad(a, b))], None, k))
stack([row([(rows[i], ''), (rows[i + 1], '')], None) if rows[i].height == rows[i + 1].height else row([(rows[i], ''), (rows[i + 1].resize((rows[i + 1].width * rows[i].height // rows[i + 1].height, rows[i].height)), '')], None) for i in (0, 2, 4)], 'switches')
for v, z, k in (('d80', 3, 3), ('d300', 10, 9)):
    x0, y0, x1, y1 = box(v); w, h = x1 - x0 + 8, y1 - y0 + 8; cx, cy = (x0 + x1) / 2, (y0 + y1) / 2; r = ref('m_ref', v, z)
    row([(mid(im('m_auto', v), w, h, cx, cy), v[1:] + ' m: auto'), (mid(r, w, h, cx - 960 + r.width / 2, cy - 540 + r.height / 2), 'reference')], 'silhouette_' + v, k)
row([(im('c200', 'in200').resize((1280, 720), Image.BOX), '200 trees: parts (new)'), (im('c200lod', 'in200').resize((1280, 720), Image.BOX), 'geo=lod (deployed bake)')], 'hero200_in')
row([(im('c200', 'd80').resize((1280, 720), Image.BOX), '200 trees from 80 m: parts (new)'), (im('c200lod', 'd80').resize((1280, 720), Image.BOX), 'geo=lod (deployed bake)')], 'hero200_d80')
json.dump(fig, open(O + '/sheets.json', 'w'), indent=1); print(json.dumps(fig))
