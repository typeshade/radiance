//! The nearest triangle of a large fixed set, in f32: a complete binary tree of boxes, built by threads. The unit is the asset's
//! grid step, so a coordinate is a whole number under 65,536 (or a middle of such) and a distance keeps about 0.01 of a step.
use rayon::prelude::*;

pub type P3 = [f32; 3];
pub type Tri = [P3; 3];
const LEAF: usize = 4;

#[inline(always)]
fn sub(a: P3, b: P3) -> P3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline(always)]
fn dot(a: P3, b: P3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
/// the weights of the point of a triangle that is nearest to p (Ericson, Real-Time Collision Detection 5.1.5)
#[inline]
pub fn nearest_on(p: P3, t: &Tri) -> P3 {
    let (a, b, c) = (t[0], t[1], t[2]);
    let (ab, ac, ap) = (sub(b, a), sub(c, a), sub(p, a));
    let (d1, d2) = (dot(ab, ap), dot(ac, ap));
    if d1 <= 0.0 && d2 <= 0.0 {
        return [1.0, 0.0, 0.0];
    }
    let bp = sub(p, b);
    let (d3, d4) = (dot(ab, bp), dot(ac, bp));
    if d3 >= 0.0 && d4 <= d3 {
        return [0.0, 1.0, 0.0];
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return [1.0 - v, v, 0.0];
    }
    let cp = sub(p, c);
    let (d5, d6) = (dot(ab, cp), dot(ac, cp));
    if d6 >= 0.0 && d5 <= d6 {
        return [0.0, 0.0, 1.0];
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return [1.0 - w, 0.0, w];
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return [0.0, 1.0 - w, w];
    }
    let den = 1.0 / (va + vb + vc);
    let (v, w) = (vb * den, vc * den);
    [1.0 - v - w, v, w]
}
/// the squared distance from p to the point of a triangle with these weights
#[inline]
pub fn dist2_at(p: P3, t: &Tri, w: P3) -> f32 {
    // from the nearest corner's side: a difference of two near numbers keeps its digits
    let (ab, ac, pa) = (sub(t[1], t[0]), sub(t[2], t[0]), sub(t[0], p));
    let d = [0, 1, 2].map(|k| pa[k] + ab[k] * w[1] + ac[k] * w[2]);
    dot(d, d)
}

#[derive(Clone, Copy)]
struct Box3 {
    lo: P3,
    hi: P3,
}
const EMPTY: Box3 = Box3 { lo: [f32::INFINITY; 3], hi: [f32::NEG_INFINITY; 3] };
impl Box3 {
    #[inline(always)]
    fn dist2(&self, p: P3) -> f32 {
        let mut s = 0.0;
        for a in 0..3 {
            let d = (self.lo[a] - p[a]).max(p[a] - self.hi[a]).max(0.0);
            s += d * d;
        }
        s
    }
}
/// node 1 is the root, the children of i are 2 i and 2 i + 1, and the last `leaves` nodes hold runs of the triangles
pub struct Near {
    nodes: Vec<Box3>,
    leaves: usize,
    pub tris: Vec<Tri>,
    /// each triangle's number in the list that came in
    pub id: Vec<u32>,
}
impl Near {
    pub fn new(tris: &[Tri]) -> Near {
        let n = tris.len();
        let leaves = n.div_ceil(LEAF).next_power_of_two().max(1);
        let mut order: Vec<(P3, u32)> = tris.iter().enumerate().map(|(i, t)| ([0, 1, 2].map(|a| t[0][a].min(t[1][a]).min(t[2][a]) + t[0][a].max(t[1][a]).max(t[2][a])), i as u32)).collect();
        split(&mut order, leaves, 0, n, leaves);
        let id: Vec<u32> = order.into_iter().map(|x| x.1).collect();
        let tris: Vec<Tri> = id.iter().map(|&i| tris[i as usize]).collect();
        let mut nodes = vec![EMPTY; leaves * 2];
        for (k, b) in nodes[leaves..].iter_mut().enumerate() {
            for v in tris[k * n / leaves..(k + 1) * n / leaves].iter().flatten() {
                for a in 0..3 {
                    b.lo[a] = b.lo[a].min(v[a]);
                    b.hi[a] = b.hi[a].max(v[a]);
                }
            }
        }
        for i in (1..leaves).rev() {
            let (x, y) = (nodes[i * 2], nodes[i * 2 + 1]);
            nodes[i] = Box3 { lo: [0, 1, 2].map(|a| x.lo[a].min(y.lo[a])), hi: [0, 1, 2].map(|a| x.hi[a].max(y.hi[a])) };
        }
        Near { nodes, leaves, tris, id }
    }
    /// The squared distance to the nearest triangle and its place in `tris`. The search ends early once it is `enough`
    #[inline]
    pub fn find(&self, p: P3, enough: f32) -> (f32, u32) {
        let (mut best, mut at) = (f32::INFINITY, 0u32);
        let n = self.tris.len();
        let mut stack = [(0u32, 0f32); 40];
        let mut s = 0;
        let mut i = 1usize;
        loop {
            if i >= self.leaves {
                let k = i - self.leaves;
                for t in k * n / self.leaves..(k + 1) * n / self.leaves {
                    let q = &self.tris[t];
                    let d = dist2_at(p, q, nearest_on(p, q));
                    if d < best {
                        (best, at) = (d, t as u32);
                    }
                }
                if best <= enough {
                    return (best, at);
                }
            } else {
                let (dl, dr) = (self.nodes[i * 2].dist2(p), self.nodes[i * 2 + 1].dist2(p));
                let (f, df, g, dg) = if dr < dl { (i * 2 + 1, dr, i * 2, dl) } else { (i * 2, dl, i * 2 + 1, dr) };
                if dg < best {
                    stack[s] = (g as u32, dg);
                    s += 1;
                }
                if df < best {
                    i = f;
                    continue;
                }
            }
            loop {
                if s == 0 {
                    return (best, at);
                }
                s -= 1;
                if stack[s].1 < best {
                    i = stack[s].0 as usize;
                    break;
                }
            }
        }
    }
}
/// orders the triangles so that each run of leaves holds neighbours. The part begins at leaf `at` of `leaves`
fn split(t: &mut [(P3, u32)], width: usize, from: usize, n: usize, leaves: usize) {
    if width <= 1 || t.len() < 2 {
        return;
    }
    let (mut lo, mut hi) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]);
    for (c, _) in t.iter() {
        for a in 0..3 {
            lo[a] = lo[a].min(c[a]);
            hi[a] = hi[a].max(c[a]);
        }
    }
    let ax = (0..3).max_by(|&a, &b| (hi[a] - lo[a]).total_cmp(&(hi[b] - lo[b]))).unwrap();
    let mid = (from + width / 2) * n / leaves - from * n / leaves;
    if mid > 0 && mid < t.len() {
        t.select_nth_unstable_by(mid, |x, y| x.0[ax].total_cmp(&y.0[ax]).then(x.1.cmp(&y.1)));
    }
    let big = t.len() > 8192;
    let (x, y) = t.split_at_mut(mid);
    let half = width / 2;
    if big {
        rayon::join(|| split(x, half, from, n, leaves), || split(y, half, from + half, n, leaves));
    } else {
        split(x, half, from, n, leaves);
        split(y, half, from + half, n, leaves);
    }
}

/// the figures of a list of distances: mean, 50 %, 99 % and largest
pub fn figures(mut v: Vec<f32>) -> [f64; 4] {
    if v.is_empty() {
        return [0.0; 4];
    }
    v.par_sort_unstable_by(f32::total_cmp);
    let at = |q: f64| v[((v.len() - 1) as f64 * q) as usize] as f64;
    [v.iter().map(|&x| x as f64).sum::<f64>() / v.len() as f64, at(0.5), at(0.99), at(1.0)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::num::Rng;
    #[test]
    fn the_tree_finds_what_a_look_at_every_triangle_finds() {
        let mut r = Rng::new(3);
        let mut f = |m: f64| (r.next() * m) as f32;
        for n in [1usize, 2, 5, 17, 700, 9000] {
            let t: Vec<Tri> = (0..n)
                .map(|_| {
                    let c = [f(5000.0), f(3000.0), f(900.0)];
                    [0, 1, 2].map(|_| [c[0] + f(90.0), c[1] + f(90.0), c[2] + f(90.0)])
                })
                .collect();
            let b = Near::new(&t);
            let mut id = b.id.clone();
            id.sort();
            assert!(id.iter().enumerate().all(|(i, &x)| i as u32 == x));
            for _ in 0..200 {
                let p = [f(6000.0) - 500.0, f(4000.0) - 500.0, f(1200.0) - 100.0];
                let d = t.iter().map(|q| dist2_at(p, q, nearest_on(p, q))).fold(f32::INFINITY, f32::min);
                let (e, k) = b.find(p, -1.0);
                assert_eq!(e, d);
                assert_eq!(b.tris[k as usize], t[b.id[k as usize] as usize]);
                assert!(b.find(p, d * 1.1).0 <= d * 1.1);
                // the same as the exact one of geom.rs
                let w = |v: P3| v.map(|x| x as f64);
                let g = t.iter().map(|q| crate::geom::point_tri2(w(p), w(q[0]), w(q[1]), w(q[2]))).fold(f64::INFINITY, f64::min);
                assert!((g.sqrt() - (d as f64).sqrt()).abs() < 0.02, "{g} {d}");
            }
        }
    }
}
