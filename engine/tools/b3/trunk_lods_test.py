# Tests of trunk_lods.py on the trunk that trunk_uv_test.py makes. usage: python -I -X utf8 trunk_lods_test.py
# The trunk has a second chart under the scan's one, as the real ones have, and a dead twig. The simplifier here keeps every
# triangle, so the tests see what the real one starts from.
import os
import sys
import unittest
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import trunk_lods as K  # noqa: E402
import trunk_uv as T  # noqa: E402
import trunk_uv_test as M  # noqa: E402

BORDER, DOWN, SIDES, TARGET = 0.95, 2.0, 8, 720       # the height between the charts, how far down in v the lower one is moved


def two_charts(mesh):
    """the made trunk with its chart cut in two at BORDER"""
    P, N, UV, I = T.cut_at(mesh, BORDER)
    low = P[I][:, :, 1].mean(1) < BORDER
    J = np.where(low[:, None], I + len(P), I)
    v, J = np.unique(J, return_inverse=True)
    UV = np.concatenate([UV, UV - [0, DOWN]])
    return np.concatenate([P, P])[v], np.concatenate([N, N])[v], UV[v], J.reshape(-1, 3)


def twig():
    """a twig of 0.3 m on the side of the trunk at 1.3 m, with a small chart inside the scan's one"""
    x, a = np.linspace(0.15, 0.5, 8), np.linspace(0, 2 * np.pi, 7)
    P = np.stack([np.repeat(x[:, None], 7, 1), 1.3 + 0.005 * np.repeat(np.cos(a)[None], 8, 0), 0.005 * np.repeat(np.sin(a)[None], 8, 0)], 2)
    UV = np.stack([np.repeat((x * 0.1)[:, None], 7, 1), np.repeat((0.3 + a * 0.002)[None], 8, 0)], 2)
    return P.reshape(-1, 3), np.tile([0.0, 1.0, 0.0], (56, 1)), UV.reshape(-1, 2), K.sides_of(8, 6)


def keep(P, N, UV, I, lock, target):
    return I


class Level(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        src = two_charts(M.made())
        cls.scan = T.Scan(src[0], src[2], src[3], *M.CONF['scan'])
        cls.mesh = T.trunk(src, M.CONF, {})
        cls.up = K.rings(cls.mesh, cls.scan, SIDES, 31)
        cls.foot = K.foot(cls.mesh, cls.up[0][:SIDES + 1], cls.up[1][:SIDES + 1])

    def test_the_rings_have_the_width_and_the_middle_of_the_trunk(self):
        P, _, _, I = self.mesh
        ys = np.arange(0.6, M.TOP - 0.1, 0.2)
        (m0, a0), (m1, a1) = T.sections(P, I, ys), T.sections(self.up[0], self.up[3], ys)
        self.assertLess(np.abs(a1 / a0 - 1).max(), 0.02)
        self.assertLess(np.linalg.norm(m1 - m0, axis=1).max(), 0.02)

    def test_the_foot_meets_the_first_ring(self):
        row = M.SCAN / 39 * 11                      # a height where the trunk has vertices, and the cut just over it takes them
        for join in (K.JOIN, row + 0.0015):
            up = K.rings(self.mesh, self.scan, SIDES, 31, join)
            first = up[0][:SIDES]
            P, _, _, I, lock = K.foot(self.mesh, up[0][:SIDES + 1], up[1][:SIDES + 1], True, join)
            y, _ = M.open_edges(P, I)
            v = np.unique(I)
            top = v[P[v, 1] > join - 0.01]
            # each corner is a vertex that the simplifier keeps, and the rest of the edge is on the straight sides between them
            a, d = first, np.roll(first, -1, 0) - first
            t = np.clip(((P[top][:, None] - a) * d).sum(2) / (d * d).sum(1), 0, 1)
            with self.subTest(join=join):
                self.assertTrue(((y < 0.01) | (y > join - 1e-9)).all())
                self.assertLess(np.linalg.norm(first[:, None] - P[lock], axis=2).min(1).max(), 1e-9)
                self.assertLess(np.linalg.norm(P[top][:, None] - a - t[..., None] * d, axis=2).min(1).max(), 1e-3)

    def test_the_foot_keeps_vertices_up_its_closing_line(self):
        P, _, UV, I, lock = self.foot
        line = np.flatnonzero(lock & (P[:, 1] < K.JOIN - 0.02))
        self.assertGreater(len(np.unique(np.round(P[line, 1], 3))), 3)
        self.assertGreater(np.ptp(UV[line, 0]), 0.9 * self.scan.span)
        few = K.foot(self.mesh, self.up[0][:SIDES + 1], self.up[1][:SIDES + 1], line=False)[4]
        self.assertEqual(few.sum(), SIDES + 1)

    def test_the_bark_runs_on_over_the_join_and_the_chart_border(self):
        # under the first turn a ring has the uvs of the trunk's own surface at its height, but for the closing line
        P, _, UV, _ = self.up
        y0 = self.scan.hi
        share = np.tile(np.arange(SIDES + 1) / SIDES, len(P) // (SIDES + 1))
        inner = (P[:, 1] < y0 - 1e-6) & (share > 0) & (share < 1)
        v = 0.95 - P[inner, 1] * M.PER
        self.assertLess(np.minimum(np.abs(UV[inner, 1] - v), np.abs(UV[inner, 1] + DOWN - v)).max(), 5e-3)      # 12 mm
        u = np.minimum(np.abs(UV[inner, 0] - share[inner] * self.scan.span), np.abs(UV[inner, 0] - (1 - share[inner]) * self.scan.span))
        self.assertLess(u.max(), 0.02 * self.scan.span)

    def test_no_side_is_shaded_or_painted_apart(self):
        P, N, UV, I = self.up
        n = len(P) // (SIDES + 1)
        self.assertTrue(np.allclose(N.reshape(n, SIDES + 1, 3)[:, 0], N.reshape(n, SIDES + 1, 3)[:, -1]))
        self.assertLess(np.ptp(UV[I][:, :, 0], axis=1).max(), 2 * self.scan.span / SIDES)      # none across the closing line
        q, _, y = M.stretch(P, UV, I)
        self.assertLess(q[y < self.scan.hi].max(), 1.3)
        far = q[y > self.scan.hi]
        self.assertLess(far.max() / far.min(), 1.3)

    def test_a_level_has_the_triangles_it_is_asked_for_and_no_twig_unless_asked(self):
        calls = []

        def few(P, N, UV, I, lock, target):
            calls.append((target, len(I)))
            return I[:target]
        t = twig()
        mesh = T.join([self.mesh, t])
        P, _, _, I = K.level(mesh, self.scan, TARGET, SIDES, few)
        self.assertLess(abs(len(I) - TARGET), 2 * SIDES)
        self.assertEqual(calls, [(TARGET // 3, len(self.foot[3]))])
        _, _, _, J = K.level(mesh, self.scan, TARGET, SIDES, few, twigs=100)
        self.assertEqual(calls[-1], (100, len(t[3])))
        self.assertEqual(len(J), len(I) + len(t[3]))

    def test_a_level_reaches_the_top(self):
        for P, _, _, I in (K.level(self.mesh, self.scan, TARGET, SIDES, keep), K.prism(self.mesh, self.scan, 4, 9)):
            self.assertGreater(P[I][:, :, 1].max(), M.TOP - 0.1)

    def test_the_prism_has_the_length_round_of_the_trunk(self):
        P, _, UV, I = K.prism(self.mesh, self.scan, 4, 9)
        ys = np.linspace(1.3, M.TOP - 0.2, 20)
        self.assertLess(np.abs(T.sections(P, I, ys)[1] / T.sections(self.mesh[0], self.mesh[3], ys)[1] - 1).max(), 0.06)
        self.assertTrue(((UV > self.scan.box[0] - 0.01) & (UV < self.scan.box[1] + 0.01)).all())


if __name__ == '__main__':
    unittest.main()
