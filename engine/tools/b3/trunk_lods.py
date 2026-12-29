# The coarse levels of a scanned trunk with the bark of its scan (trunk_uv.py), offline.
#
# A simplifier that works to a small number of triangles bends a tube, tears its twigs into fins and can lose the upper trunk:
# the turns and the closing line of the bark are seams, and seams use its triangles up. So a coarse level is built here:
# - `rings`: rings of `sides` corners on the trunk's own surface, from the height `join` to the top. Up to the height y0 a corner
#   has the uv of the surface there. Above it the bark goes down the scan in one step and up in the next, as in trunk_uv.py, with
#   longer steps where there are few rings
# - `foot`: the triangles under `join`, for a simplifier. The rings begin on the same surface with the same uvs, so neither the
#   width nor the colour changes there
# `level` puts the two together. `prism` is the level for the far view, where a trunk has a few dozen triangles.
# The dead twigs are charts of their own. A level leaves them out or simplifies them apart from the trunk. All heights are
# those of the scan.
import numpy as np
from scipy.spatial import cKDTree
from trunk_uv import Axis, charts, cut_at, join as put, sections, weld

JOIN = 0.55                 # metres: over the roots, under the first twig
EDGE = 0.03                 # share of the turn: the uv keeps this far from the closing line, which is not straight between two rings
KEEP = 0.08                 # metres between the vertices that a foot keeps on its closing line
JUMP = 0.05                 # an edge whose two sides are this far apart in the uv is a seam that shows


def closing(P, UV, I):
    """the vertices, one of each pair, on the edges whose two sides lie apart in the uv"""
    w = weld(P)
    E = np.concatenate([I[:, [0, 1]], I[:, [1, 2]], I[:, [2, 0]]])
    E = np.where((w[E[:, 0]] > w[E[:, 1]])[:, None], E[:, ::-1], E)
    o = np.lexsort((w[E[:, 1]], w[E[:, 0]]))
    a, b = E[o[:-1]], E[o[1:]]
    return np.unique(a[(w[a] == w[b]).all(1) & (np.abs(UV[a] - UV[b]).max(2) > JUMP).all(1)])


class Band:
    """A part of a trunk between two heights that is one picture round it: a place on it by the share of the turn from the line
    where the picture closes, and the height"""
    def __init__(self, P, UV, I, axis):
        self.I = I
        v = closing(P, UV, I)
        if not len(v):
            raise ValueError('a band of the trunk has no line where its picture closes')
        v = v[np.argsort(P[v, 1])]
        t = np.unwrap(axis.turn(P[v]), period=1)
        self.line = lambda y: np.interp(y, P[v, 1], t)
        t = (axis.turn(P) - self.line(P[:, 1]) + 0.5) % 1 - 0.5
        c = t[I]                                            # each triangle on its side of the line: the shares run from 0 to 1
        far = c[np.arange(len(I)), np.abs(c).argmax(1)]
        c = np.where(np.ptp(c, axis=1)[:, None] > 0.5, c % 1, c)        # those opposite the line, where the angle jumps
        side = np.where(np.ptp(t[I], axis=1) > 0.5, 1, far)
        self.t = np.where(side[:, None] < 0, c + 1, c)
        self.y, self.A = P[I][:, :, 1], np.concatenate([P, UV], 1)[I]
        self.lo, self.hi = self.y.min(), self.y.max()
        self.tree = cKDTree(np.c_[self.t.mean(1), self.y.mean(1)])

    def at(self, s, y):
        """P, UV of the places (s, y)"""
        near = self.tree.query(np.c_[s, y], k=min(48, len(self.I)))[1]
        e1, e2 = (np.stack([self.t[near, k] - self.t[near, 0], self.y[near, k] - self.y[near, 0]], 2) for k in (1, 2))
        d = np.stack([s[:, None] - self.t[near, 0], y[:, None] - self.y[near, 0]], 2)
        det = e1[..., 0] * e2[..., 1] - e1[..., 1] * e2[..., 0]
        det = np.where(np.abs(det) < 1e-12, np.inf, det)
        b1, b2 = (d[..., 0] * e2[..., 1] - d[..., 1] * e2[..., 0]) / det, (e1[..., 0] * d[..., 1] - e1[..., 1] * d[..., 0]) / det
        b = np.where(np.isinf(det)[..., None], -np.inf, np.stack([1 - b1 - b2, b1, b2], 2))
        best, r = b.min(2).argmax(1), np.arange(len(s))
        b = np.clip(b[r, best], 0, 1)
        A = ((b / b.sum(1, keepdims=True))[:, :, None] * self.A[near[r, best]]).sum(1)
        return A[:, :3], A[:, 3:]


def bands(mesh, scan, top):
    """the bands of a trunk: under the scan's chart that the tube repeats, on it, the tube, and the twigs"""
    P, N, UV, I = mesh
    lab = charts(len(P), I)
    of, y = lab[I[:, 0]], P[I][:, :, 1]
    # a twig is a chart that takes a small part of the turn, so it is in few of the 16 parts of it
    part = np.floor(Axis(P, I, 0.3).turn(P[I].mean(1)) % 1 * 16).astype(int) % 16
    big = (np.bincount(of * 16 + part, minlength=(of.max() + 1) * 16).reshape(-1, 16) > 0).sum(1)[of] > 4
    n = np.maximum(np.bincount(of), 1)
    mid = np.stack([np.bincount(of, UV[I].mean(1)[:, k]) / n for k in (0, 1)], 1)
    lo, hi = scan.box
    inside = ((mid > lo) & (mid < hi)).all(1)[of]           # charts of the scan's own bark
    tube = y.mean(1) > scan.hi                              # the trunk is cut there
    on = ~tube & inside & big
    low = np.full(of.max() + 1, np.inf)                     # what lies under it, and not a scrap beside it
    np.minimum.at(low, of, y.min(1))
    return I[~tube & ~on & big & (low[of] < y[on].min())], I[on], I[tube & big & (y.min(1) < top)], I[~big]


def sides_of(count, sides):
    """the triangles between `count` rings of sides + 1 vertices each"""
    a = (np.arange(count - 1)[:, None] * (sides + 1) + np.arange(sides)).reshape(-1)
    return np.concatenate([np.stack([a, a + sides + 1, a + 1], 1), np.stack([a + 1, a + sides + 1, a + sides + 2], 1)])


def rings(mesh, scan, sides, count, join=JOIN):
    """The trunk above `join` as about `count` rings: P, N, UV, I. scan: the trunk_uv.Scan that the tube repeats"""
    P, N, UV, I = mesh
    y0, top = scan.hi, P[I][:, :, 1].max() - 0.02
    low, on, tube, _ = bands(mesh, scan, top)
    border = max(P[on][:, :, 1].min() + 0.01, join)
    axis = Axis(P, np.concatenate([low, on, tube]), join - 0.05)
    out, at = [], 0
    wide = 2 / (1 + np.cos(np.pi / sides))                  # a polygon with its corners on the trunk is this much narrower

    def add(band, ys, uv=None):
        nonlocal at
        s, y = np.tile(np.arange(sides + 1) / sides, len(ys)), np.repeat(ys, sides + 1)
        h = np.clip(y, band.lo, band.hi)
        X, U = band.at(s, h)[0], band.at(np.clip(s, EDGE, 1 - EDGE), h)[1]
        c = np.stack([np.interp(y, axis.y, axis.mid[:, k]) for k in (0, 1)], 1)
        X = np.c_[c[:, 0] + (X[:, 0] - c[:, 0]) * wide, y, c[:, 1] + (X[:, 2] - c[:, 1]) * wide]
        X = X.reshape(len(ys), sides + 1, 3)
        X[:, -1] = X[:, 0]
        n = X.reshape(-1, 3)[:, [0, 2]] - c                 # one normal of the scan would shade a whole side
        J = at + sides_of(len(ys), sides)
        n = np.insert(n / np.linalg.norm(n, axis=1, keepdims=True), 1, 0, 1)
        out.append((X.reshape(-1, 3), n, U if uv is None else scan.uv(s, np.repeat(uv, sides + 1)), J))
        at += len(s)

    steps = lambda a, b, d: np.linspace(a, b, max(int(np.ceil((b - a) / d)), 1) + 1)
    below, over = steps(join, border, 0.25) if border > join else [], steps(border, y0, 0.5)
    if len(below):
        add(Band(P, UV, low, axis), below)
    add(Band(P, UV, on, axis), over)
    # over the scan's own bark each step goes across the scan. A step is longer where the trunk is thicker, so the stretch is
    # the same all over
    n = max(count - max(len(below) - 1, 0) - len(over), 1)
    y = np.linspace(y0, top, 400)
    gone = np.r_[0, np.cumsum((1 / axis.around(y[1:]) + 1 / axis.around(y[:-1])) / 2)]
    ys = np.interp(np.arange(n + 1) / n * gone[-1], gone, y)
    add(Band(P, UV, tube, axis), ys, np.where(np.arange(n + 1) % 2, scan.lo, scan.hi))
    return tuple(np.concatenate([p[k] for p in out]) for k in range(4))


def foot(mesh, first, normals, line=True, join=JOIN, reach=0.3):
    """The triangles under `join`, for a simplifier. first, normals: the corners of the first ring. Within `reach` of the join
    the surface goes over to the ring's straight sides, so a simplifier takes the vertices between the corners away at no cost,
    and the two parts meet. Returns P, N, UV, I and which vertices the simplifier has to keep: those at the corners, and with
    `line` some up the line where the picture closes, because a long straight piece of that line leaves the chart"""
    P, N, UV, I = cut_at(mesh, join)
    v, J = np.unique(I[P[I][:, :, 1].mean(1) < join], return_inverse=True)
    P, N, UV, J = P[v], N[v], UV[v], J.reshape(-1, 3)
    top = np.flatnonzero(P[:, 1] > join - 0.0031)                       # cut_at takes a vertex this near as on the cut
    P[top, 1] = join
    q = first[:-1, [0, 2]]
    axis = Axis(P, J, join - reach, join)
    c = np.stack([np.interp(P[:, 1], axis.y, axis.mid[:, k]) for k in (0, 1)], 1)
    c0 = axis.mid[-1]
    d = P[:, [0, 2]] - c
    r = np.linalg.norm(d, axis=1)
    e = d / np.maximum(r, 1e-9)[:, None]
    a, b = q - c0, np.roll(q, -1, 0) - c0
    n = np.stack([b[:, 1] - a[:, 1], a[:, 0] - b[:, 0]], 1)               # the ring is the inside of its sides' lines
    n *= np.sign((n * a).sum(1))[:, None]
    to = 1 / np.maximum((e @ n.T) / (n * a).sum(1), 1e-9).max(1)         # how far the ring is from its middle, that way
    # how far the surface itself is at the join, that way
    t = np.arctan2(d[:, 1], d[:, 0])
    o = top[np.argsort(t[top])]
    own = np.interp(t, t[o], r[o], period=2 * np.pi)
    w = np.clip((P[:, 1] - join) / reach + 1, 0, 1)
    w = w * w * (3 - 2 * w)
    # what bends out further than the trunk (a root) keeps its place, so only the difference at the join is added
    x = c + e * (r + (to - own) * w)[:, None]
    P[:, [0, 2]] = np.where((w > 0)[:, None], x, P[:, [0, 2]])
    v, w = closing(P, UV, J), weld(P)
    near = cKDTree(P[top]).query(first[:-1])[1]                         # each corner of the ring is a vertex, with its copies
    seam = np.flatnonzero(np.isin(w[top], w[v]))                        # the first corner is the end of the closing line
    if len(seam):
        near[0] = seam[np.linalg.norm(P[top[seam]] - first[0], axis=1).argmin()]
    lock = np.zeros(len(P), bool)
    for k, X, n in zip(near, first[:-1], normals):
        same = top[np.linalg.norm(P[top] - P[top[k]], axis=1) < 1e-6]
        P[same], N[same], lock[same] = X, n, True
    v = v[(P[v, 1] > 0.15) & (P[v, 1] < join - 0.02)]
    for y in np.arange(0.2, join, KEEP) if line and len(v) else ():
        lock |= w == w[v[np.abs(P[v, 1] - y).argmin()]]
    return P, N, UV, J, lock


def level(mesh, scan, target, sides, simplify, twigs=0, join=JOIN):
    """A level of about `target` triangles, a third of them in the foot, and `twigs` more for the twigs over the join: P, N, UV, I.
    simplify(P, N, UV, I, lock, target) -> I: a simplifier that keeps the vertices `lock`"""
    few = target // 3
    up = rings(mesh, scan, sides, (target - few) // (2 * sides) + 1, join)
    # with few triangles the shape needs them all, and the closing line gets none
    P, N, UV, I, lock = foot(mesh, up[0][:sides + 1], up[1][:sides + 1], few > 150, join)
    parts = [(P, N, UV, np.asarray(simplify(P, N, UV, I, lock, few), np.int64)), up]
    if twigs:
        P, N, UV, I = mesh
        T = bands(mesh, scan, np.inf)[3]
        T = T[P[T][:, :, 1].min(1) > join]
        if len(T):
            parts.append((P, N, UV, np.asarray(simplify(P, N, UV, T, np.zeros(len(P), bool), twigs), np.int64)))
    return put(parts)


def prism(mesh, scan, sides, count, base=0.0):
    """The level for the far view: `count` rings from the height `base` to the top, with no foot"""
    P, _, _, I = mesh
    top = P[I][:, :, 1].max()
    y, s = np.linspace(base, top, count), np.arange(sides + 1) / sides
    mid, around = sections(P, I, np.clip(y, 1.2, top - 0.02))            # not the roots and the ground
    a = 2 * np.pi * (s + scan.close)
    r = around / (2 * sides * np.sin(np.pi / sides)) * np.where(y < base + 0.1, 1.3, 1)
    n = np.stack([np.cos(a), 0 * a, np.sin(a)], 1)
    X = np.concatenate([np.stack([m[0] + k * n[:, 0], 0 * a + h, m[1] + k * n[:, 2]], 1) for m, k, h in zip(mid, r, y)])
    room = 0.05 * (scan.hi - scan.lo)
    U = np.concatenate([scan.uv(s, 0 * s + (scan.lo + room if k % 2 else scan.hi - room)) for k in range(count)])
    return X, np.tile(n, (count, 1)), U, sides_of(count, sides)
