# The uvs of a scanned trunk above its scan, offline (export_parts.py calls it).
#
# A trunk of these trees is a scan of the lowest two metres with an atlas of its own, and a plain tube above it. The tube's
# uvs belong to another texture, which the source's material mixes in by the vertex colour COLOR_1. A glTF holds one texture
# for the part, so the tube shows the atlas out of place: leaves, moss and the smears between the charts.
#
# Here the whole trunk shows the scan. The bark between two heights of the scan is one chart that goes once round the trunk:
# - the tube repeats that chart. It goes down the scan and up again, so the picture runs on at each turn, and it goes round
#   once, so the picture closes where the scan's own chart closes. A step along the trunk is as long in the picture as a step
#   round it. The bark gets finer as the trunk gets thinner
# - a trunk whose own atlas is missing takes the scan of another one (`like`): both feet are laid on a ring by a conformal
#   map, and a point takes the uv of the other foot's point there. So the picture is not stretched
#
# A turn is a seam of the uvs (two copies of a vertex, TURN apart), so that the levels of the hierarchy keep its line.
import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.sparse.linalg import splu
from scipy.spatial import cKDTree

GRID = 0.002                # metres between the heights that the turns are counted on
TURN = 2.0 / 65535          # what keeps the two sides of a turn apart: a step of the stored uv or two
SNAP = 0.15                 # a vertex nearer to a cut than this share of the edge is moved onto it in the picture alone


def weld(P):
    """the number of each vertex's place"""
    return np.unique(np.round(P * 1e5).astype(np.int64), axis=0, return_inverse=True)[1].reshape(-1)


def charts(n, I):
    """the number of the uv chart of each vertex: what the triangles join without a seam"""
    return connected_components(coo_matrix((np.ones(len(I) * 2, np.int8), (np.r_[I[:, 0], I[:, 1]], np.r_[I[:, 1], I[:, 2]])), shape=(n, n)), directed=False)[1]


def seam(P, I, lab):
    """the vertices on the edges where a chart meets itself: the line up the trunk where its picture closes"""
    w = weld(P)
    E = np.concatenate([I[:, [0, 1]], I[:, [1, 2]], I[:, [2, 0]]])
    E = np.where((w[E[:, 0]] > w[E[:, 1]])[:, None], E[:, ::-1], E)
    o = np.lexsort((w[E[:, 1]], w[E[:, 0]]))
    a, b = E[o[:-1]], E[o[1:]]
    return np.unique(a[(w[a] == w[b]).all(1) & (a != b).any(1) & (lab[a] == lab[b]).all(1)])


def sections(P, I, ys):
    """the middle (x, z) and the length round of the mesh's cut at each height"""
    Y, mid, around = P[:, 1], np.zeros((len(ys), 2)), np.zeros(len(ys))
    lo, hi = Y[I].min(1), Y[I].max(1)
    for k, y in enumerate(ys):
        T = I[(lo <= y) & (hi > y)]
        ends = []
        for a, b in ((0, 1), (1, 2), (2, 0)):
            ya, yb = Y[T[:, a]], Y[T[:, b]]
            on = (ya <= y) != (yb <= y)
            f = np.where(on, (y - ya) / np.where(on, yb - ya, 1), np.nan)[:, None]
            ends.append(P[T[:, a]][:, [0, 2]] * (1 - f) + P[T[:, b]][:, [0, 2]] * f)
        ends = np.stack(ends, 1)                       # each triangle: two ends, and one row without a number
        a, b = np.nanmin(np.where(np.isnan(ends), np.inf, 0) + np.arange(3)[None, :, None], 1), None
        on = ~np.isnan(ends[:, :, 0])
        first, last = on.argmax(1), 2 - on[:, ::-1].argmax(1)
        a, b = ends[np.arange(len(T)), first], ends[np.arange(len(T)), last]
        w = np.linalg.norm(a - b, axis=1)
        around[k] = w.sum()
        mid[k] = ((a + b) / 2 * w[:, None]).sum(0) / max(w.sum(), 1e-12) if len(T) else np.nan
    return mid, around


class Axis:
    """the middle line of a trunk above the height `y0` (and up to `top`), its length round, and the angle of a place about it
    in turns"""
    def __init__(self, P, I, y0, top=np.inf):
        top = min(top, P[I][:, :, 1].max())
        self.y = np.linspace(y0, top - 1e-3, max(int((top - y0) / 0.05), 2))
        self.mid, self.round = sections(P, I, self.y)

    def turn(self, P):
        c = [np.interp(P[:, 1], self.y, self.mid[:, k]) for k in (0, 1)]
        return np.arctan2(P[:, 2] - c[1], P[:, 0] - c[0]) / (2 * np.pi)

    def around(self, y):
        return np.interp(y, self.y, self.round)


class Scan:
    """The chart of a scan that goes once round its trunk between the heights lo and hi: uv = f(share of the turn from the
    chart's edge, height), fitted, and the angle of that edge"""
    def __init__(self, P, UV, I, lo, hi):
        lab = charts(len(P), I)
        Y = P[I][:, :, 1]
        band = (Y.min(1) > lo) & (Y.max(1) < hi)
        chart = np.bincount(lab[I[band, 0]]).argmax()
        T = I[band & (lab[I[:, 0]] == chart)]
        self.lo, self.hi, self.chart = lo, hi, chart
        v = (lab == chart) & (P[:, 1] < hi + 0.05)
        self.box = UV[v].min(0), UV[v].max(0)
        self.axis = Axis(P, I[lab[I[:, 0]] == chart], lo, hi)     # with the triangles across both ends: a cut is a whole ring
        v = np.unique(T)
        t, u, y = self.axis.turn(P[v]), UV[v], P[v, 1]
        # the share of the turn by u, which runs along it: this unwraps the angle
        k = np.clip(((y - lo) / (hi - lo) * 12).astype(int), 0, 11)
        ends = np.array([[u[k == b, 0].min(), u[k == b, 0].max()] for b in range(12)])
        s = (u[:, 0] - ends[k, 0]) / (ends[k, 1] - ends[k, 0])
        way = 1 if np.abs(np.exp(2j * np.pi * (t - s)).mean()) > np.abs(np.exp(2j * np.pi * (t + s)).mean()) else -1
        s = s if way > 0 else 1 - s
        edge = np.angle(np.exp(2j * np.pi * (t - s)).mean()) / (2 * np.pi)
        t = s + (t - s - edge + 0.5) % 1 - 0.5 + edge
        # the edge of the chart as a line over the height
        self.edge = np.polyfit(y, t - s, 1)
        t = t - np.polyval(self.edge, y)
        # where the chart closes at the height hi
        v = seam(P, I[lab[I[:, 0]] == chart], lab)
        v = v[(P[v, 1] > lo) & (P[v, 1] < hi + 0.1)]
        v = v[np.argsort(P[v, 1])]
        line = np.polyval(self.edge, P[v, 1])
        self.close = np.interp(hi, P[v, 1], line + (self.axis.turn(P[v]) - line + 0.5) % 1 - 0.5)
        self.fit = np.linalg.lstsq(self.terms(t, y), u, rcond=None)[0]
        self.off = np.abs(self.terms(t, y) @ self.fit - u).max(0)
        a, b = self.uv(np.full(9, 0.0), np.linspace(lo, hi, 9)), self.uv(np.full(9, 1.0), np.linspace(lo, hi, 9))
        self.span = np.linalg.norm(b - a, axis=1).mean()                    # uv once round
        self.rise = abs(self.uv(np.array([0.5]), np.array([hi]))[0, 1] - self.uv(np.array([0.5]), np.array([lo]))[0, 1]) / (hi - lo)     # uv a metre up

    def terms(self, t, y):
        h = (y - self.lo) / (self.hi - self.lo)
        a = 2 * np.pi * t
        return np.stack([b * h ** k for k in range(3) for b in (np.ones(len(t)), t, np.cos(a), np.sin(a), np.cos(2 * a), np.sin(2 * a))], 1)

    def uv(self, t, y):
        return self.terms(t, y) @ self.fit


def split(P, A, I, f, near):
    """Cuts each triangle that the zero line of the vertex field f crosses. A: more values of a vertex (its normal, its uv).
    A vertex whose field is under `near`, and that lies by the line on its edge, counts as on it, so that no sliver is made.
    Returns P, A, I and which vertices are on the line"""
    w = weld(P)
    E = np.concatenate([I[:, [0, 1]], I[:, [1, 2]], I[:, [2, 0]]])
    d = np.full(w.max() + 1, np.inf)
    for a, b in ((0, 1), (1, 0)):
        a, b = E[:, a], E[:, b]
        x = f[a] * f[b] < 0
        np.minimum.at(d, w[a[x]], np.abs(f[a[x]] / (f[a[x]] - f[b[x]])))
    side = np.where((d[w] < SNAP) & (np.abs(f) < near), 0, np.sign(f))
    cut, p, v, out = {}, [], [], [I[(side[I].min(1) >= 0) | (side[I].max(1) <= 0)]]

    def at(a, b):
        k = (min(a, b), max(a, b))
        if k not in cut:
            x = f[k[0]] / (f[k[0]] - f[k[1]])
            cut[k] = len(P) + len(p)
            p.append(P[k[0]] * (1 - x) + P[k[1]] * x)
            v.append(A[k[0]] * (1 - x) + A[k[1]] * x)
        return cut[k]

    for t in I[(side[I].min(1) < 0) & (side[I].max(1) > 0)]:
        s = side[t]
        if (s == 0).any():
            a, b, c = np.roll(t, -int(np.argmax(s == 0)))
            m = at(b, c)
            out.append([[a, b, m], [a, m, c]])
        else:
            a, b, c = np.roll(t, -next(k for k in range(3) if s[k] != s[(k + 1) % 3] and s[k] != s[(k + 2) % 3]))
            m, o = at(a, b), at(a, c)
            out.append([[a, m, o], [m, b, c], [m, c, o]])
    return (np.concatenate([P, np.array(p).reshape(-1, 3)]), np.concatenate([A, np.array(v).reshape(-1, A.shape[1])]),
            np.concatenate(out).astype(np.int64), np.r_[side == 0, np.ones(len(p), bool)])


def turns(scan, axis, y0, seed=1):
    """The way through the scan for the heights above y0: the heights of the turns, and the length gone at each height of a
    grid. A leg goes from a turn to the next one. The turns lie at uneven heights of the scan, so no two legs are the same"""
    y = np.arange(y0, axis.y[-1] + GRID, GRID)
    mid = np.stack([np.interp(y, axis.y, axis.mid[:, k]) for k in (0, 1)], 1)
    slope = np.linalg.norm(np.gradient(mid, y, axis=0), axis=1)
    # metres of the scan that a metre of the trunk shows: once round is once round
    rate = np.sqrt(1 + slope ** 2) * scan.span / scan.rise / np.maximum(axis.around(y), 1e-3)
    gone = np.r_[0, np.cumsum((rate[1:] + rate[:-1]) / 2 * GRID)]
    rng, room = np.random.default_rng(seed), scan.hi - scan.lo
    legs, h, at, down = [], y0, 0.0, True
    while True:
        to = scan.lo + room * 0.3 * rng.random() if down else scan.hi - room * 0.3 * rng.random()
        legs.append((at, h, -1 if down else 1))         # the length gone at its start, the scan's height there, the way
        at, h, down = at + abs(to - h), to, not down
        if at >= gone[-1]:
            return y, gone, legs


def tube(P, N, I, scan, axis, y0, edge):
    """the triangles above y0 with the scan's bark: P, N, UV, I. `edge`: the angle in turns where the picture closes"""
    w = weld(P)
    keep = np.unique(w, return_index=True)[1]
    P, N, I = P[keep], N[keep], w[I]
    I = I[(I[:, 0] != I[:, 1]) & (I[:, 1] != I[:, 2]) & (I[:, 2] != I[:, 0])]
    y, gone, legs = turns(scan, axis, y0)
    turn = lambda P: (axis.turn(P) - edge + 0.5) % 1 - 0.5
    # the line where the chart closes: the triangles near it, not those on the far side, where the angle jumps
    t = turn(P)
    near = np.ptp(t[I], axis=1) < 0.5
    P, N, J, zero = split(P, N, I[near], t, 0.01)
    I = np.concatenate([J, I[~near]])
    on = np.full(len(P), np.nan)                                        # the length gone at the turn that a vertex lies on
    for at, _, _ in legs[1:]:
        n = len(P)
        P, N, I, hit = split(P, N, I, P[:, 1] - np.interp(at, gone, y), 0.008)
        zero = np.r_[zero, np.abs(turn(P[n:])) < 2e-3]
        on = np.r_[on, np.full(len(P) - n, np.nan)]
        on[hit] = at
    L = np.array(legs)
    leg = np.searchsorted(L[:, 0], np.interp(P[I].mean(1)[:, 1], y, gone), side='right') - 1
    # the share of the turn at each corner: on the closing line it is 0 or 1, by the side of the triangle
    t = np.where(zero, 0.0, turn(P))[I]
    ref = t[np.arange(len(I)), np.abs(t).argmax(1)]
    ref = np.where(np.ptp(t, axis=1) < 0.5, ref, 0.5) % 1
    share = np.where(zero[I], (ref > 0.5)[:, None], np.where((ref > 0.5)[:, None] & (t < 0.25) | (t < -0.25), t + 1, t))
    g = np.where(np.isnan(on), np.interp(P[:, 1], y, gone), on)[I]
    h = L[leg, 1][:, None] + L[leg, 2][:, None] * (g - L[leg, 0][:, None])
    uv = scan.uv(share.reshape(-1), h.reshape(-1))
    uv[:, 1] += np.repeat(leg % 2, 3) * TURN
    return pack(P, N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9), I, uv)


def pack(P, N, I, uv):
    """arrays with one vertex for each place and uv of a corner"""
    v = I.reshape(-1)
    k = np.unique(np.c_[v, np.round(uv * 2 ** 20).astype(np.int64)], axis=0, return_index=True, return_inverse=True)
    return P[v[k[1]]], N[v[k[1]]], uv[k[1]], k[2].reshape(-1, 3)


class Foot:
    """A trunk below y0 laid on a ring by a conformal map: x is the angle in radians, z grows from 0 at y0 to `rim`"""
    def __init__(self, P, I, y0, axis):
        w = weld(P)
        keep = np.unique(w, return_index=True)[1]
        self.of, X, J = w, P[keep], w[I]
        J = J[(J[:, 0] != J[:, 1]) & (J[:, 1] != J[:, 2]) & (J[:, 2] != J[:, 0])]
        c = np.array([np.interp(y0, axis.y, axis.mid[:, k]) for k in (0, 1)])
        q = np.arctan2(X[:, 2] - c[1], X[:, 0] - c[0])
        # cotangent weights, never below a small one, so that the map does not fold
        E, W = [], []
        for a, b, o in ((0, 1, 2), (1, 2, 0), (2, 0, 1)):
            e, f = X[J[:, a]] - X[J[:, o]], X[J[:, b]] - X[J[:, o]]
            E.append(J[:, [a, b]])
            W.append(np.maximum((e * f).sum(1) / np.maximum(np.linalg.norm(np.cross(e, f), axis=1), 1e-12) / 2, 1e-3))
        E, W, n = np.concatenate(E), np.concatenate(W), len(X)
        A = coo_matrix((W, (E[:, 0], E[:, 1])), shape=(n, n)).tocsr()
        A = A + A.T
        L = (coo_matrix((np.asarray(A.sum(1)).reshape(-1), (np.arange(n), np.arange(n)))) - A).tocsc()
        und = np.unique(np.sort(np.concatenate([J[:, [0, 1]], J[:, [1, 2]], J[:, [2, 0]]]), 1), axis=0, return_counts=True)
        open_ = np.unique(und[0][und[1] == 1])
        used = np.unique(J)
        top = np.intersect1d(open_, np.flatnonzero(X[:, 1] > y0 - 0.1))
        rest = np.setdiff1d(open_, top)
        # the outer border: the loop of open edges with the most vertices
        be = und[0][und[1] == 1]
        lab = connected_components(coo_matrix((np.ones(len(be)), (be[:, 0], be[:, 1])), shape=(n, n)), directed=False)[1]
        rim = rest[lab[rest] == np.bincount(lab[rest]).argmax()]
        held = np.union1d(top, rim)
        free = np.setdiff1d(used, held)
        lu = splu(L[free][:, free].tocsc())

        def solve(b, at):
            """L x = b with x = at on the held vertices"""
            x = np.zeros(n)
            x[held] = at[held]
            x[free] = lu.solve(b[free] - L[free][:, held] @ x[held])
            return x
        # z: 0 at y0 with the slope of a cylinder, and `rim` where the flow through the trunk is that of a full turn
        z0, z1 = np.zeros(n), np.zeros(n)
        z0[top] = (y0 - X[top, 1]) * 2 * np.pi / axis.around(y0)
        z1[rim] = 1
        z0, z1 = solve(np.zeros(n), z0), solve(np.zeros(n), z1)
        flow = lambda z: -(L @ z)[top].sum()
        self.rim = (2 * np.pi - flow(z0)) / flow(z1)
        self.z = z0 + self.rim * z1
        # x: the angle, made harmonic. It keeps the angle at y0
        d = (q[E[:, 1]] - q[E[:, 0]] + np.pi) % (2 * np.pi) - np.pi
        b = np.bincount(E[:, 0], W * d, n) - np.bincount(E[:, 1], W * d, n)
        hold = splu(L[np.setdiff1d(used, top)][:, np.setdiff1d(used, top)].tocsc())
        g = np.zeros(n)
        g[np.setdiff1d(used, top)] = hold.solve(b[np.setdiff1d(used, top)])
        self.x = q + g
        self.X, self.J = X, J


def like(P, N, I, foot, other, OP, UV, OI, shift):
    """The part P, I (below y0, laid out by `foot`) with the uvs of another trunk's scan (OP, UV, OI, laid out by `other`), and
    the angle in turns where its picture closes at y0. `shift`: turns from this trunk's angle to the other's"""
    lab = charts(len(UV), OI)
    ox, oz = other.x[other.of], other.z[other.of]
    wrap = lambda x: (x + np.pi) % (2 * np.pi) - np.pi
    # the line up the scan where its chart closes, as the angle over z, and the part cut along it: no triangle spans it
    v = seam(OP, OI, lab)
    v = v[np.argsort(oz[v])]
    lz, lx = oz[v], np.unwrap(ox[v])
    line = lambda z: np.interp(z, lz, lx)
    z = foot.z[foot.of]
    z = z * (1 + (other.rim / foot.rim - 1) * np.clip(z / foot.rim, 0, 1))
    d = wrap(foot.x[foot.of] + shift * 2 * np.pi - line(z))
    near = (np.abs(d[I]).max(1) < 0.6) & (z[I].min(1) < lz[-1])
    P, A, J, on = split(P, np.c_[N, z, d], I[near], d, 0.03)
    I, N, z, d = np.concatenate([J, I[~near]]), A[:, :3], A[:, 3], np.where(on, 0, A[:, 4])
    N = N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
    side = np.where((np.abs(d[I]).max(1) < 0.6) & (z[I].min(1) < lz[-1]), np.sign(d[I].sum(1)), 0).astype(int)
    A = np.stack([ox[OI], oz[OI]], 2)                                   # each source triangle in the plane, its corners near its first
    A[:, 1:, 0] = A[:, :1, 0] + (A[:, 1:, 0] - A[:, :1, 0] + np.pi) % (2 * np.pi) - np.pi
    e1, e2 = A[:, 1] - A[:, 0], A[:, 2] - A[:, 0]
    det = e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]
    good = np.abs(det) > 1e-12
    A, e1, e2, det, T, chart = A[good], e1[good], e2[good], det[good], OI[good], lab[OI[good][:, 0]]
    mid = A.mean(1)

    def ring(p):
        return np.c_[np.cos(p[:, 0]) * np.exp(-p[:, 1] / 4), np.sin(p[:, 0]) * np.exp(-p[:, 1] / 4), p[:, 1] / 4]

    def find(p, tree, ids, k):
        """the triangle of `ids` that holds each point, or that it lies least outside of, and its place in it"""
        near = ids[tree.query(ring(p), k=min(k, len(ids)))[1].reshape(len(p), -1)]
        d = p[:, None] - A[near, 0]
        d[..., 0] = (d[..., 0] + np.pi) % (2 * np.pi) - np.pi
        b1 = (d[..., 0] * e2[near, 1] - d[..., 1] * e2[near, 0]) / det[near]
        b2 = (e1[near, 0] * d[..., 1] - e1[near, 1] * d[..., 0]) / det[near]
        b = np.stack([1 - b1 - b2, b1, b2], 2)
        best = b.min(2).argmax(1)
        r = np.arange(len(p))
        return near[r, best], b[r, best]

    q = np.c_[line(z) + d, z]
    over = wrap(mid[:, 0] - line(mid[:, 1]))                            # on which side of the line a source triangle lies
    c = q[I]
    c[:, 1:, 0] = c[:, :1, 0] + (c[:, 1:, 0] - c[:, :1, 0] + np.pi) % (2 * np.pi) - np.pi
    own = chart[find(c.mean(1), cKDTree(ring(mid)), np.arange(len(T)), 24)[0]]
    uv = np.zeros((len(I) * 3, 2))
    for k, s in np.unique(np.c_[own, side], axis=0):
        ids = np.flatnonzero((chart == k) & ((s == 0) | (over * s > 0) & (np.abs(over) < 1.5)))
        ids = ids if len(ids) else np.flatnonzero(chart == k)
        at = np.flatnonzero(np.repeat((own == k) & (side == s), 3))
        v, back = np.unique(I.reshape(-1)[at], return_inverse=True)
        t, b = find(q[v], cKDTree(ring(mid[ids])), ids, 24)
        # a corner past the chart's edge goes on in the same way, not far
        b = 1 / 3 + (b - 1 / 3) * np.minimum(1, 1.5 / np.maximum(np.abs(b - 1 / 3).max(1, keepdims=True), 1e-9))
        uv[at] = (b[:, :, None] * UV[T[t]]).sum(1)[back]
    return pack(P, N, I, uv), line(0) / (2 * np.pi) - shift


def fit_shift(foot, other, steps=72):
    """the turns from one foot to another at which their shapes agree best: the height and the distance from the middle"""
    z = np.linspace(0.3, 0.95, 14)
    q = np.arange(steps) / steps * 2 * np.pi

    def field(f):
        used = np.unique(f.J)
        x, s = f.x[used] % (2 * np.pi), f.z[used] / f.rim
        t = cKDTree(np.c_[np.cos(x), np.sin(x), s * 2])
        g = np.array([[np.cos(a), np.sin(a), b * 2] for b in z for a in q])
        X = f.X[used][t.query(g)[1]].reshape(len(z), steps, 3)
        return np.stack([X[..., 1], np.hypot(X[..., 0], X[..., 2])], 2)
    a, b = field(foot), field(other)
    return int(np.argmin([((a - np.roll(b, -k, 1)) ** 2).sum() for k in range(steps)])) / steps


def join(parts):
    n = np.cumsum([0] + [len(p[0]) for p in parts])
    return tuple(np.concatenate([p[k] for p in parts]) for k in range(3)) + (np.concatenate([p[3] + o for p, o in zip(parts, n)]),)


def trunk(own, conf, scans):
    """The trunk with the scan's bark over its whole length: P, N, UV, I.
    own: P, N, UV, I of the source. conf: `scan`, the heights of the scan that its tube repeats, and `like`, the material whose
    scan it takes in place of its own. scans: material -> (own, conf) of the trunks that `like` names"""
    src, sc = scans[conf['like']] if 'like' in conf else (own, conf)
    lo, y0 = sc['scan']
    scan = Scan(src[0], src[2], src[3], lo, y0)
    P, N, UV, I = cut_at(own, y0)
    if 'like' in conf:
        body = np.ones(len(I), bool)
    else:
        # the dead twigs of a scan are charts of their own, and they keep their uvs
        lab = charts(len(P), I)
        T = I[(P[I][:, :, 1].min(1) > lo) & (P[I][:, :, 1].max(1) < y0)]
        body = lab[I[:, 0]] == np.bincount(lab[T[:, 0]]).argmax()
    axis = Axis(P, I[body], y0 - 0.2)
    up = body & (P[I].mean(1)[:, 1] > y0)
    if 'like' in conf:
        S = cut_at(src, y0)
        J = S[3][S[0][S[3]].mean(1)[:, 1] < y0]
        mine, other = Foot(P, I[~up], y0, axis), Foot(S[0], J, y0, scan.axis)
        foot, edge = like(P, N, I[~up], mine, other, S[0], S[2], J, fit_shift(mine, other))
    else:
        edge = scan.close
        v, J = np.unique(I[~up], return_inverse=True)
        foot = (P[v], N[v], UV[v], J.reshape(-1, 3))
    return join([foot, tube(P, N, I[up], scan, axis, y0, edge)])


def cut_at(mesh, y0):
    """a mesh P, N, UV, I with its triangles cut at the height y0"""
    P, N, UV, I = mesh
    P, A, I, _ = split(P, np.c_[N, UV], I, P[:, 1] - y0, 0.003)
    return P, A[:, :3] / np.maximum(np.linalg.norm(A[:, :3], axis=1, keepdims=True), 1e-9), A[:, 3:], I
