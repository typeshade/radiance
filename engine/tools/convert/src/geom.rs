//! Spheres, the distance from a point to a triangle, and two searches for the nearest triangle.
use crate::num::*;
use rayon::prelude::*;

pub type Sphere = [f64; 4];

/// the sphere about the middle of the points' box
pub fn sphere_of_points(p: impl Iterator<Item = V3> + Clone) -> Sphere {
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for v in p.clone() {
        for a in 0..3 {
            if v[a] < lo[a] {
                lo[a] = v[a]
            }
            if v[a] > hi[a] {
                hi[a] = v[a]
            }
        }
    }
    let c = [(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0];
    let mut r = 0f64;
    for v in p {
        r = r.max(len(sub(v, c)));
    }
    [c[0], c[1], c[2], r]
}
pub fn sphere_of_spheres(s: impl Iterator<Item = Sphere> + Clone) -> Sphere {
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for v in s.clone() {
        for a in 0..3 {
            lo[a] = lo[a].min(v[a] - v[3]);
            hi[a] = hi[a].max(v[a] + v[3]);
        }
    }
    let c = [(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0];
    let mut r = 0f64;
    for v in s {
        r = r.max(hyp3(v[0] - c[0], v[1] - c[1], v[2] - c[2]) + v[3]);
    }
    [c[0], c[1], c[2], r]
}
/// the sphere about spheres, larger by `extra`
pub fn enclose(s: impl Iterator<Item = Sphere> + Clone, extra: f64) -> Sphere {
    let o = sphere_of_spheres(s);
    [o[0], o[1], o[2], o[3] + extra]
}

/// squared distance from point p to triangle abc (Ericson, Real-Time Collision Detection 5.1.5)
#[inline]
pub fn point_tri2(p: V3, a: V3, b: V3, c: V3) -> f64 {
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    let q = 'q: {
        if d1 <= 0.0 && d2 <= 0.0 {
            break 'q a;
        }
        let bp = sub(p, b);
        let (d3, d4) = (dot(ab, bp), dot(ac, bp));
        if d3 >= 0.0 && d4 <= d3 {
            break 'q b;
        }
        let vc = d1 * d4 - d3 * d2;
        if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
            let v = d1 / (d1 - d3);
            break 'q [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]];
        }
        let cp = sub(p, c);
        let (d5, d6) = (dot(ab, cp), dot(ac, cp));
        if d6 >= 0.0 && d5 <= d6 {
            break 'q c;
        }
        let vb = d5 * d2 - d1 * d6;
        if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
            let w = d2 / (d2 - d6);
            break 'q [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]];
        }
        let va = d3 * d6 - d5 * d4;
        if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
            let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
            break 'q [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
        }
        let den = 1.0 / (va + vb + vc);
        let (v, w) = (vb * den, vc * den);
        [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w]
    };
    let d = sub(p, q);
    d[0] * d[0] + d[1] * d[1] + d[2] * d[2]
}

/// what a box's squared distance is lowered by before it may rule a triangle out: far more than the rounding of point_tri2
const SLACK: f64 = 1.0 - 1e-9;
const TINY: f64 = 1e-20;

/// the squared distance from a point to a box, a little under it
#[inline(always)]
pub fn box2(p: V3, lo: [f32; 3], hi: [f32; 3]) -> f64 {
    let mut s = 0.0;
    for a in 0..3 {
        let d = (lo[a] as f64 - p[a]).max(p[a] - hi[a] as f64).max(0.0);
        s += d * d;
    }
    s * SLACK - TINY
}
/// a box in f32 that holds one in f64
pub fn outward(lo: V3, hi: V3) -> ([f32; 3], [f32; 3]) {
    (
        lo.map(|x| {
            let f = x as f32;
            if f as f64 > x {
                f.next_down()
            } else {
                f
            }
        }),
        hi.map(|x| {
            let f = x as f32;
            if (f as f64) < x {
                f.next_up()
            } else {
                f
            }
        }),
    )
}

#[derive(Clone, Copy)]
struct Node {
    lo: [f32; 3],
    hi: [f32; 3],
    /// a leaf: its first triangle. A branch: its second child (the first one follows it)
    at: u32,
    /// the triangles of a leaf, 0: a branch
    n: u32,
}
/// A fixed set of triangles as a tree of boxes. The distances are exact: the least of `point_tri2` over all triangles
pub struct Bvh {
    nodes: Vec<Node>,
    tris: Vec<[V3; 3]>,
}
impl Bvh {
    pub fn new(mut tris: Vec<[V3; 3]>) -> Bvh {
        let mut b = Bvh { nodes: Vec::with_capacity(tris.len() / 2 + 1), tris: vec![] };
        if !tris.is_empty() {
            b.build(&mut tris, 0);
        }
        b.tris = tris;
        b
    }
    fn build(&mut self, t: &mut [[V3; 3]], at: usize) {
        let (mut lo, mut hi, mut cl, mut ch) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3], [f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for q in t.iter() {
            for a in 0..3 {
                let (l, h) = (q[0][a].min(q[1][a]).min(q[2][a]), q[0][a].max(q[1][a]).max(q[2][a]));
                lo[a] = lo[a].min(l);
                hi[a] = hi[a].max(h);
                cl[a] = cl[a].min(l + h);
                ch[a] = ch[a].max(l + h);
            }
        }
        let (l, h) = outward(lo, hi);
        let me = self.nodes.len();
        self.nodes.push(Node { lo: l, hi: h, at: at as u32, n: t.len() as u32 });
        if t.len() <= 4 {
            return;
        }
        let ax = (0..3).max_by(|&a, &b| (ch[a] - cl[a]).total_cmp(&(ch[b] - cl[b]))).unwrap();
        let mid = t.len() / 2;
        let key = |q: &[V3; 3]| q[0][ax].min(q[1][ax]).min(q[2][ax]) + q[0][ax].max(q[1][ax]).max(q[2][ax]);
        t.select_nth_unstable_by(mid, |x, y| key(x).total_cmp(&key(y)));
        let (x, y) = t.split_at_mut(mid);
        self.nodes[me].n = 0;
        self.build(x, at);
        self.nodes[me].at = self.nodes.len() as u32;
        self.build(y, at + mid);
    }
    /// whether a triangle lies within the distance e of p
    #[inline]
    pub fn near(&self, p: V3, e: f64) -> bool {
        let e2 = e * e;
        let mut stack = [0u32; 64];
        let mut n = 0;
        if self.nodes.is_empty() || box2(p, self.nodes[0].lo, self.nodes[0].hi) > e2 {
            return false;
        }
        let mut i = 0usize;
        loop {
            let x = self.nodes[i];
            if x.n > 0 {
                for t in &self.tris[x.at as usize..(x.at + x.n) as usize] {
                    if point_tri2(p, t[0], t[1], t[2]).sqrt() <= e {
                        return true;
                    }
                }
            } else {
                let (l, r) = (i + 1, x.at as usize);
                let (dl, dr) = (box2(p, self.nodes[l].lo, self.nodes[l].hi), box2(p, self.nodes[r].lo, self.nodes[r].hi));
                // the child whose middle is nearer first: overlapping boxes both hold the point
                let c = |k: usize| {
                    let (a, b) = (self.nodes[k].lo, self.nodes[k].hi);
                    let d = [a[0] as f64 + b[0] as f64 - 2.0 * p[0], a[1] as f64 + b[1] as f64 - 2.0 * p[1], a[2] as f64 + b[2] as f64 - 2.0 * p[2]];
                    dot(d, d)
                };
                let swap = c(r) < c(l);
                let (f, df, s, ds) = if swap { (r, dr, l, dl) } else { (l, dl, r, dr) };
                match (df <= e2, ds <= e2) {
                    (true, true) => {
                        stack[n] = s as u32;
                        n += 1;
                        i = f;
                        continue;
                    }
                    (true, false) => {
                        i = f;
                        continue;
                    }
                    (false, true) => {
                        i = s;
                        continue;
                    }
                    _ => {}
                }
            }
            if n == 0 {
                return false;
            }
            n -= 1;
            i = stack[n] as usize;
        }
    }
    /// the squared distance to the nearest triangle
    pub fn dist2(&self, p: V3) -> f64 {
        let mut best = f64::INFINITY;
        if self.nodes.is_empty() {
            return best;
        }
        let mut stack = [(0u32, 0f64); 64];
        let mut n = 0;
        let mut i = 0usize;
        loop {
            let x = self.nodes[i];
            if x.n > 0 {
                for t in &self.tris[x.at as usize..(x.at + x.n) as usize] {
                    let d = point_tri2(p, t[0], t[1], t[2]);
                    if d < best {
                        best = d;
                    }
                }
            } else {
                let (l, r) = (i + 1, x.at as usize);
                let (dl, dr) = (box2(p, self.nodes[l].lo, self.nodes[l].hi), box2(p, self.nodes[r].lo, self.nodes[r].hi));
                let (f, df, s, ds) = if dr < dl { (r, dr, l, dl) } else { (l, dl, r, dr) };
                if ds < best {
                    stack[n] = (s as u32, ds);
                    n += 1;
                }
                if df < best {
                    i = f;
                    continue;
                }
            }
            loop {
                if n == 0 {
                    return best;
                }
                n -= 1;
                if stack[n].1 < best {
                    i = stack[n].0 as usize;
                    break;
                }
            }
        }
    }
    pub fn dist(&self, p: V3) -> f64 {
        self.dist2(p).sqrt()
    }
}

/// the farthest that a triangle's corners, edge middles and centre lie from a set of triangles, over all of `from`, or `least`
pub fn farthest(from: &[[V3; 3]], to: &Bvh, least: f64) -> f64 {
    let run = |l: &[[V3; 3]]| {
        let mut e = least;
        let mut at = |p: V3| {
            if !to.near(p, e) {
                e = e.max(to.dist(p));
            }
        };
        for t in l {
            for v in t {
                at(*v);
            }
            for w in MIDDLES {
                at(blend(w, t));
            }
        }
        e
    };
    if from.len() < 2048 {
        run(from)
    } else {
        from.par_chunks(1024).map(run).reduce(|| least, f64::max)
    }
}
/// the weights of a triangle's centre and its edge middles
pub const MIDDLES: [V3; 4] = [[1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0], [0.5, 0.5, 0.0], [0.0, 0.5, 0.5], [0.5, 0.0, 0.5]];
#[inline]
pub fn blend(w: V3, t: &[V3; 3]) -> V3 {
    [w[0] * t[0][0] + w[1] * t[1][0] + w[2] * t[2][0], w[0] * t[0][1] + w[1] * t[1][1] + w[2] * t[2][1], w[0] * t[0][2] + w[1] * t[1][2] + w[2] * t[2][2]]
}
/// the two-sided distance between two sets of triangles, over the corners, edge middles and centres of each
pub fn two_sided(a: &[[V3; 3]], b: &[[V3; 3]]) -> f64 {
    let e = farthest(b, &Bvh::new(a.to_vec()), 0.0);
    farthest(a, &Bvh::new(b.to_vec()), e)
}

/// The nearest triangle by a uniform grid of the triangles' boxes, searched ring by ring. Where two triangles lie at one
/// distance the order of the search decides, so this grid is that of tools/b3/lib.ts TriGrid
pub struct TriGrid {
    t: Vec<[V3; 3]>,
    cell: f64,
    lo: V3,
    n: [i64; 3],
    cells: Map<i64, Vec<u32>>,
}
impl TriGrid {
    pub fn new(t: Vec<[V3; 3]>) -> TriGrid {
        let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for q in &t {
            for v in q {
                for a in 0..3 {
                    lo[a] = lo[a].min(v[a]);
                    hi[a] = hi[a].max(v[a]);
                }
            }
        }
        let ext = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]).max(1e-6);
        let cell = ext / ((t.len() as f64).cbrt() * 1.5).max(4.0);
        let lo = lo.map(|v| v - 1e-9);
        let n = [0, 1, 2].map(|a| ((hi[a] - lo[a] + 2e-9) / cell).ceil().max(1.0) as i64);
        let mut g = TriGrid { t: vec![], cell, lo, n, cells: Map::default() };
        for (k, q) in t.iter().enumerate() {
            let i = [0, 1, 2].map(|a| (g.ci(q[0][a].min(q[1][a]).min(q[2][a]), a), g.ci(q[0][a].max(q[1][a]).max(q[2][a]), a)));
            for x in i[0].0..=i[0].1 {
                for y in i[1].0..=i[1].1 {
                    for z in i[2].0..=i[2].1 {
                        g.cells.entry((x * n[1] + y) * n[2] + z).or_default().push(k as u32);
                    }
                }
            }
        }
        g.t = t;
        g
    }
    fn ci(&self, v: f64, a: usize) -> i64 {
        (((v - self.lo[a]) / self.cell).floor().max(0.0) as i64).min(self.n[a] - 1)
    }
    /// the triangle that the search finds nearest
    pub fn nearest(&self, p: V3) -> u32 {
        let c = [self.ci(p[0], 0), self.ci(p[1], 1), self.ci(p[2], 2)];
        let (mut best, mut last) = (f64::INFINITY, u32::MAX);
        for r in 0..=self.n[0].max(self.n[1]).max(self.n[2]) {
            if best < f64::INFINITY && best.sqrt() < (r - 1).max(0) as f64 * self.cell {
                break;
            }
            for x in (c[0] - r).max(0)..=(c[0] + r).min(self.n[0] - 1) {
                for y in (c[1] - r).max(0)..=(c[1] + r).min(self.n[1] - 1) {
                    let side = (x - c[0]).abs() == r || (y - c[1]).abs() == r;
                    let mut z = c[2] - r;
                    while z <= c[2] + r {
                        if z >= 0 && z < self.n[2] {
                            if let Some(l) = self.cells.get(&((x * self.n[1] + y) * self.n[2] + z)) {
                                for &t in l {
                                    let q = &self.t[t as usize];
                                    let d = point_tri2(p, q[0], q[1], q[2]);
                                    if d < best {
                                        best = d;
                                        last = t;
                                    }
                                }
                            }
                        }
                        z += if side || r == 0 { 1 } else { 2 * r };
                    }
                }
            }
        }
        last
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn some(n: usize, r: &mut Rng) -> Vec<[V3; 3]> {
        (0..n)
            .map(|_| {
                let c = [r.next() * 3.0, r.next() * 5.0, r.next()];
                [0, 1, 2].map(|_| [c[0] + r.next() * 0.1, c[1] + r.next() * 0.1, c[2] + r.next() * 0.1])
            })
            .collect()
    }
    #[test]
    fn distance_by_the_tree_and_the_grid_is_that_of_every_triangle() {
        let mut r = Rng::new(7);
        for n in [1usize, 3, 40, 900] {
            let t = some(n, &mut r);
            let (b, g) = (Bvh::new(t.clone()), TriGrid::new(t.clone()));
            for _ in 0..400 {
                let p = [r.next() * 4.0 - 0.5, r.next() * 6.0 - 0.5, r.next() * 2.0 - 0.5];
                let d = t.iter().map(|q| point_tri2(p, q[0], q[1], q[2])).fold(f64::INFINITY, f64::min);
                assert_eq!(b.dist2(p), d);
                let q = t[g.nearest(p) as usize];
                assert_eq!(point_tri2(p, q[0], q[1], q[2]), d);
                assert!(b.near(p, d.sqrt()) && !b.near(p, d.sqrt() * 0.999999));
            }
        }
    }
    #[test]
    fn point_against_triangle_regions() {
        let t = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]];
        for (p, d) in [([0.2, 0.2, 3.0], 9.0), ([-1.0, -1.0, 0.0], 2.0), ([3.0, 0.0, 0.0], 4.0), ([0.0, 4.0, 0.0], 9.0), ([0.5, -2.0, 0.0], 4.0), ([-2.0, 0.5, 0.0], 4.0), ([1.0, 1.0, 0.0], 0.5)] {
            assert!((point_tri2(p, t[0], t[1], t[2]) - d).abs() < 1e-12, "{p:?}");
        }
    }
}
