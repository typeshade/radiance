# Crown cover of a tree against its reference of all source triangles, for a list of views: silhouette.py on each.
# usage: python -I -X utf8 cover.py <tag of the pictures> <tag of the reference> <tag of the empty scene> <view[@zoom of the reference]> ...
# The tags are folders of out/report/hero/shots (shots.cjs, debug=mask). The pictures are at zoom 1 and 1920 x 1080.
import sys
import os
import json
import subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
S = os.path.join(HERE, '../../out/report/hero/shots')
a, r, e = sys.argv[1:4]
for v in sys.argv[4:]:
    n, _, z = v.partition('@')
    o = json.loads(subprocess.run([sys.executable, '-I', '-X', 'utf8', HERE + '/silhouette.py', f'{S}/{a}/{n}.png', '1', f'{S}/{r}/{v}.png', z or '1', f'{S}/{e}/{n}.png', '1'], capture_output=True, text=True, check=True).stdout)
    print(f'{n:>5}: cover {o["ratioAB"]:.3f} (pixels {o["covA"]:.0f} / {o["covB"]:.0f}), overlap soft {o["iouSoft"]:.3f}, after 3 x 3 {o["iouSoft3x3"]:.3f}')
