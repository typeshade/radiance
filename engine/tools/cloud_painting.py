# The painting of the cave scene (docs/weather.md, `weather.painting`): clouds in the manner of dancheong, the painted woodwork
# of Korean halls. The pattern is drawn here from circles and strokes. No picture is read.
#
#   python cloud_painting.py <out.webp> [width] [height] [seed]
#
# Colour: how the paint looks (sRGB). Alpha: how much paint is there. The wall shows through where the alpha is low.
import sys
from math import comb

import numpy as np
from PIL import Image

# old paint: every colour has come some way to the lime
INK, WHITE = (88, 72, 62), (222, 212, 190)
BLUE = [(56, 84, 116), (86, 126, 152), (142, 172, 180), (208, 210, 194)]
OCHRE = [(142, 78, 52), (188, 118, 66), (212, 160, 98), (226, 200, 152)]
GREEN = [(64, 100, 90), (98, 138, 118), (154, 178, 152), (212, 212, 188)]


class Cloth:
    """A picture of twice the asked size: it is made smaller at the end, and so its edges are soft."""

    def __init__(self, w: int, h: int, seed: int):
        self.w, self.h = w * 2, h * 2
        self.unit = self.h  # lengths are shares of the height
        y, x = np.mgrid[0 : self.h, 0 : self.w].astype(np.float32)
        self.x, self.y = (x + 0.5) / self.unit, (y + 0.5) / self.unit
        self.rgb = np.zeros((self.h, self.w, 3), np.float32) + np.array(WHITE, np.float32)
        self.a = np.zeros((self.h, self.w), np.float32)
        self.rng = np.random.default_rng(seed)
        # a hand does not draw a true circle: every distance is moved a little by a slow wave
        self.sway = sum(np.sin(self.x * f * 6.28 + p) * np.sin(self.y * g * 6.28 + q) for f, g, p, q in self.rng.uniform((2, 2, 0, 0), (9, 9, 6.28, 6.28), (6, 4))) * 0.0011

    def fill(self, inside: np.ndarray, colour, alpha: float) -> None:
        self.rgb[inside] = colour
        self.a[inside] = alpha

    def body(self, d: np.ndarray, hues, line: float, step: float) -> None:
        """A shape from its distance (negative inside): a white edge, a dark line, then bands from deep to pale."""
        d = d + self.sway
        self.fill(d < line * 1.7, WHITE, 0.9)
        self.fill(d < 0, INK, 0.95)
        for k, c in enumerate(hues):
            self.fill(d < -line - step * k, c, 0.97)

    def rope(self, points, wides) -> np.ndarray:
        """The distance to a line of straight pieces, whose half width changes from point to point."""
        out = np.full_like(self.x, 9)
        for (ax, ay), (bx, by), r, q in zip(points, points[1:], wides, wides[1:]):
            ux, uy = bx - ax, by - ay
            t = np.clip(((self.x - ax) * ux + (self.y - ay) * uy) / max(ux * ux + uy * uy, 1e-9), 0, 1)
            np.minimum(out, np.hypot(self.x - ax - ux * t, self.y - ay - uy * t) - (r + (q - r) * t), out=out)
        return out

    def bend(self, points, wide, n: int = 22) -> np.ndarray:
        """A rope along the smooth curve of its points (Bernstein), from the first half width to the second."""
        t, p = np.linspace(0, 1, n), np.array(points, np.float64)
        k = len(p) - 1
        curve = sum((comb(k, i) * (1 - t) ** (k - i) * t**i)[:, None] * p[i] for i in range(k + 1))
        return self.rope([tuple(c) for c in curve], [wide[0] + (wide[1] - wide[0]) * s for s in t])

    def cloud(self, x: float, y: float, s: float, hues, side: int) -> None:
        """A head of three soft lobes with a curl in each, and two tails that wave away from it. side: 1 to the right, -1 to the left."""
        at = lambda u, v: (x + u * s * side, y + v * s)
        low = self.bend([at(-0.1, 0.45), at(0.6, 1.0), at(1.0, 0.45), at(1.65, 0.85)], (0.15 * s, 0.01 * s))
        tail = self.bend([at(0.2, 0.3), at(1.0, 0.7), at(1.3, -0.25), at(2.4, 0.3)], (0.23 * s, 0.012 * s))
        for t in (low, tail):
            self.body(t, hues, 0.026 * s, 0.05 * s)
        # the lobes run into each other: a soft least of their distances
        k = 16 / s
        lobes = [np.hypot(self.x - px, self.y - py) - r * s for (px, py), r in ((at(-0.46, 0.16), 0.38), (at(0.0, -0.32), 0.4), (at(0.46, 0.12), 0.36), (at(0.0, 0.2), 0.36))]
        self.body(-np.logaddexp.reduce([-k * d for d in lobes]) / k, hues, 0.028 * s, 0.075 * s)
        for u, v, r, a, turn in ((-0.46, 0.16, 0.25, 0.2, 1), (0.0, -0.32, 0.26, 2.2, 1), (0.46, 0.12, 0.23, 2.9, -1)):
            q = np.linspace(0, 1, 26)
            curl = [at(u + r * (1 - 0.72 * z) * np.cos(a + turn * z * 7.4), v + r * (1 - 0.72 * z) * np.sin(a + turn * z * 7.4)) for z in q]
            self.fill(self.rope(curl, [(0.034 - 0.016 * z) * s for z in q]) + self.sway < 0, hues[0], 0.97)
            self.fill(np.hypot(self.x - curl[-1][0], self.y - curl[-1][1]) < 0.045 * s, hues[0], 0.97)

    def border(self, y0: float, y1: float) -> None:
        """A band of half flowers that stand on its lower line, blue and ochre in turn."""
        line, tall = 0.006, y1 - y0
        self.fill((self.y > y0) & (self.y < y1), GREEN[2], 0.8)
        n = int(self.w / self.unit / (tall * 1.15))
        for i in range(n + 1):
            x = (i + 0.5) * self.w / self.unit / n
            hues = (BLUE, OCHRE)[i % 2]
            d = np.maximum(np.hypot((self.x - x) * 1.0, self.y - y1) - tall * 0.78, y0 - self.y)
            d = np.where(self.y < y1, d, 1)
            self.body(d, hues, line * 0.8, tall * 0.15)
        for y in (y0, y1):
            self.fill(np.abs(self.y - y + self.sway) < line * 1.6, WHITE, 0.95)
            self.fill(np.abs(self.y - y + self.sway) < line * 0.7, INK, 0.95)

    def picture(self) -> Image.Image:
        # old paint has lost much of its colour, and all of it has come some way to the lime
        grey = self.rgb @ np.array((0.3, 0.59, 0.11), np.float32)
        old = grey[..., None] + (self.rgb - grey[..., None]) * 0.6
        old = old + (np.array(WHITE, np.float32) - old) * 0.12
        out = np.dstack([old, self.a * 255]).astype(np.uint8)
        # colour and alpha are made smaller apart, so no colour is lost where the alpha is low
        small = [Image.fromarray(out[..., k]).resize((self.w // 2, self.h // 2), Image.BOX) for k in range(4)]
        return Image.merge("RGBA", small)


def main() -> None:
    out = sys.argv[1]
    w, h, seed = (int(v) for v in (sys.argv[2:5] + ["768", "576", "7"][len(sys.argv) - 2 :]))
    c = Cloth(w, h, seed)
    c.a[:] = 0.42  # the lime under the paint
    wide = w / h
    for x, y, s, hues, side in (
        (0.27, 0.42, 0.21, BLUE, 1), (wide - 0.24, 0.36, 0.16, OCHRE, -1), (0.62, 0.72, 0.21, OCHRE, 1), (0.14, 0.83, 0.12, GREEN, 1), (wide - 0.15, 0.86, 0.11, BLUE, -1),
    ):
        c.cloud(x, y, s, hues, side)
    c.border(0.03, 0.15)
    c.picture().save(out, quality=50, alpha_quality=30, method=6)


if __name__ == "__main__":
    main()
