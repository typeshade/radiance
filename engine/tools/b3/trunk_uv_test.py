# Tests of trunk_uv.py on trunks made here. usage: python -I -X utf8 trunk_uv_test.py
# A made trunk: a foot that opens into a disc of ground, and a leaning, tapering tube. Its atlas is one chart that goes once round
# up to the height SCAN, and above it uvs that lie elsewhere (JUNK), as in the source trees.
import os
import sys
import unittest
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import trunk_uv as T  # noqa: E402

SCAN, TOP, JUNK = 1.9, 9.0, 0.8
CONF = {'scan': [1.0, 1.7]}
PER = 0.4                                   # uv a metre: once round at the breast height is 0.4 * 2 pi * 0.2


def made(seam=0.7, wide=0.2, scan=True, root=None):
    """P, N, UV, I of a trunk whose chart closes at the angle `seam`. With `root` it stands upright and has one root at that angle"""
    ys = np.r_[np.linspace(0, SCAN, 40), np.linspace(SCAN, TOP, 40)[1:]]
    around = 48
    a = seam + np.linspace(0, 2 * np.pi, around + 1)
    r = wide * (1 - 0.7 * ys / TOP) + 0.5 * np.exp(-ys / 0.08)
    lean = 0.03 * ys ** 1.5 * (root is None)
    r = np.repeat(r[:, None], around + 1, 1)
    if root is not None:
        r += 0.15 * np.exp(-ys / 0.4)[:, None] * np.maximum(np.cos(a - root), 0)[None] ** 6
    P = np.stack([np.cos(a)[None] * r + lean[:, None], np.repeat(ys[:, None], around + 1, 1), np.sin(a)[None] * r], 2)
    P[:, -1] = P[:, 0]
    round_ = 2 * np.pi * 0.2 * PER
    u = np.repeat(np.linspace(0, 1, around + 1)[None] * round_, len(ys), 0)
    v = np.repeat((0.95 - ys * PER)[:, None], around + 1, 1)
    UV = np.stack([u, v], 2)
    UV[ys > SCAN] = np.stack([u, v * 0.05 + JUNK], 2)[ys > SCAN]
    N = np.repeat(np.stack([np.cos(a), np.zeros_like(a), np.sin(a)], 1)[None], len(ys), 0)
    i, j = [k.reshape(-1) for k in np.meshgrid(np.arange(len(ys) - 1), np.arange(around), indexing='ij')]
    q = lambda i, j: i * (around + 1) + j
    I = np.concatenate([np.stack([q(i, j), q(i + 1, j), q(i, j + 1)], 1), np.stack([q(i + 1, j), q(i + 1, j + 1), q(i, j + 1)], 1)])
    return P.reshape(-1, 3), N.reshape(-1, 3), UV.reshape(-1, 2) if scan else np.zeros((P.size // 3, 2)), I


def stretch(P, UV, I):
    """the longer scale of each triangle's uv over the shorter one, its area and its height"""
    e1, e2 = P[I[:, 1]] - P[I[:, 0]], P[I[:, 2]] - P[I[:, 0]]
    d1, d2 = UV[I[:, 1]] - UV[I[:, 0]], UV[I[:, 2]] - UV[I[:, 0]]
    x = e1 / np.linalg.norm(e1, axis=1)[:, None]
    n = np.cross(e1, e2)
    area = np.linalg.norm(n, axis=1) / 2
    y = np.cross(n / (2 * area[:, None]), x)
    E = np.stack([np.stack([(e1 * x).sum(1), (e2 * x).sum(1)], 1), np.stack([(e1 * y).sum(1), (e2 * y).sum(1)], 1)], 1)
    s = np.linalg.svd(np.stack([d1, d2], 2) @ np.linalg.inv(E), compute_uv=False)
    return s[:, 0] / np.maximum(s[:, 1], 1e-12), area, P[I][:, :, 1].mean(1)


def open_edges(P, I):
    J = T.weld(P)[I]
    e, c = np.unique(np.sort(np.concatenate([J[:, [0, 1]], J[:, [1, 2]], J[:, [2, 0]]]), 1), axis=0, return_counts=True)
    X = np.zeros((J.max() + 1, 3))
    X[J] = P[I]
    return X[e[c == 1]][:, :, 1].mean(1), int((c > 2).sum())


class Trunk(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = made()
        cls.bare = made(seam=-1.1, wide=0.17, scan=False)
        scans = {'one': (cls.src, CONF)}
        cls.own = T.trunk(cls.src, CONF, scans)
        cls.taken = T.trunk(cls.bare, {'like': 'one'}, scans)

    def both(self):
        return (('own', self.own, self.src), ('like', self.taken, self.bare))

    def test_the_picture_is_not_stretched(self):
        for name, (P, _, UV, I), _ in self.both():
            q, area, y = stretch(P, UV, I)
            for h in np.arange(0.5, TOP, 0.5):
                at = (y >= h) & (y < h + 0.5)
                o = np.argsort(q[at])
                c = np.cumsum(area[at][o]) / area[at].sum()
                with self.subTest(trunk=name, height=h):
                    self.assertLess(q[at][o][np.searchsorted(c, 0.5)], 1.3)
                    self.assertLess(q[at][o][np.searchsorted(c, 0.9)], 2.0)

    def test_every_uv_lies_in_the_scan(self):
        for name, (P, _, UV, I), _ in self.both():
            tube = P[I][:, :, 1].min(1) >= CONF['scan'][1] - 1e-6
            u, v = UV[I[tube]].reshape(-1, 2).T
            with self.subTest(trunk=name):
                self.assertGreater(v.min(), 0.95 - 1.7 * PER - 0.01)
                self.assertLess(v.max(), 0.95 - 1.0 * PER + 0.01)
                self.assertGreater(u.min(), -0.01)
                self.assertLess(u.max(), 2 * np.pi * 0.2 * PER + 0.01)

    def test_no_triangle_spans_the_line_where_the_chart_closes(self):
        for name, (_, _, UV, I), _ in self.both():
            with self.subTest(trunk=name):
                self.assertLess(np.ptp(UV[I][:, :, 0], axis=1).max(), 0.5 * 2 * np.pi * 0.2 * PER)

    def test_the_surface_stays_closed_and_the_same(self):
        for name, (P, N, _, I), (P0, _, _, I0) in self.both():
            y, more = open_edges(P, I)
            with self.subTest(trunk=name):
                self.assertEqual(more, 0)
                self.assertTrue(((y < 0.01) | (y > TOP - 0.01)).all())
                a, b = (np.linalg.norm(np.cross(p[i[:, 1]] - p[i[:, 0]], p[i[:, 2]] - p[i[:, 0]]), axis=1).sum() for p, i in ((P, I), (P0, I0)))
                self.assertAlmostEqual(a / b, 1, 5)
                self.assertTrue(np.allclose(np.linalg.norm(N, axis=1), 1, atol=1e-3))

    def test_the_scan_keeps_its_own_uvs(self):
        P, _, UV, _ = self.own
        low = P[:, 1] < CONF['scan'][1] - 0.05
        self.assertTrue(np.allclose(UV[low, 1], 0.95 - P[low, 1] * PER, atol=1e-9))

    def test_the_picture_runs_on_where_the_tube_begins(self):
        # at the first height of the tube, the vertices of the foot and those of the tube have the same uvs
        y0 = CONF['scan'][1]
        for name, (P, _, UV, I), _ in self.both():
            above = P[I][:, :, 1].mean(1) > y0
            a, b = (np.unique(I[k][np.abs(P[I[k]][:, :, 1] - y0) < 1e-6]) for k in (above, ~above))
            with self.subTest(trunk=name):
                far = [np.linalg.norm(UV[b[np.linalg.norm(P[b] - P[k], axis=1) < 1e-5]] - UV[k], axis=1).min() for k in a]
                self.assertLess(max(far), 0.02)

    def test_the_two_sides_of_a_turn_stay_apart(self):
        # a turn is a seam: each of its vertices is there twice, a step of the stored uv or more apart, all the way round
        y0 = CONF['scan'][1]
        for name, (P, _, UV, I), _ in self.both():
            v = np.unique(I[P[I][:, :, 1].min(1) >= y0 - 1e-6])
            w = T.weld(P)[v]
            v, w = v[np.argsort(w, kind='stable')], np.sort(w)
            a, b = v[:-1][w[1:] == w[:-1]], v[1:][w[1:] == w[:-1]]
            d = np.abs(UV[a] - UV[b]).max(1)
            turn = (d < 0.01) & (P[a, 1] > y0 + 0.01)
            with self.subTest(trunk=name):
                self.assertGreaterEqual(d[turn].min(initial=1), 1 / 65535)
                self.assertLess(d[turn].max(initial=0), 4 / 65535)
                at = np.round(P[a[turn], 1], 1)
                full = [y for y in np.unique(at) if (at == y).sum() >= 40]
                self.assertGreaterEqual(len(full), 8)

    def test_a_trunk_takes_the_scan_at_the_angle_where_the_feet_agree(self):
        # each foot has one root, and the trunks are upright: a lean would count in the fit too. The bark on the root of the
        # scan has to come to the root of the other trunk
        there, seam = 2.1, 0.7
        want = (there - seam) / (2 * np.pi) % 1 * 2 * np.pi * 0.2 * PER
        scans = {'one': (made(root=there), CONF)}
        for here in (1.2, 3.0, 4.0, 5.2):
            P, _, UV, I = T.trunk(made(seam=-1.1, wide=0.17, scan=False, root=here), {'like': 'one'}, scans)
            a = (np.arctan2(P[:, 2], P[:, 0]) - here + np.pi) % (2 * np.pi) - np.pi
            on = np.intersect1d(np.unique(I), np.flatnonzero((np.abs(a) < 0.1) & (P[:, 1] > 0.1) & (P[:, 1] < 0.5)))
            with self.subTest(root=here):
                self.assertGreater(len(on), 4)
                self.assertLess(np.abs(np.median(UV[on, 0]) - want), 0.03 * 2 * np.pi * 0.2 * PER)

    def test_two_runs_give_the_same_bytes(self):
        again = T.trunk(self.bare, {'like': 'one'}, {'one': (self.src, CONF)})
        self.assertTrue(all(np.array_equal(a, b) for a, b in zip(again, self.taken)))


if __name__ == '__main__':
    unittest.main()
