//! The coarsest triangle levels of a loose piece (tools/hero/coarse.ts): a leaf as four triangles, two or one, and a branch
//! tube as a prism of three sides. The size is such that the mean cover over all directions is the piece's own.
use crate::cover::*;
use crate::geom::*;
use crate::mesh::*;
use crate::num::*;
use crate::pieces::Level;
use std::sync::Arc;

/// the distance of a triangle list to the piece. Over the limit it may be any number over the limit
pub type Measure<'a> = &'a dyn Fn(&Over, &[u32], f64) -> f64;

fn mean(x: &[f64]) -> f64 {
    sum(x) / x.len() as f64
}
/// a piece's corners as plain numbers
fn soup(m: &Over, t: &[u32]) -> Vec<f32> {
    t.iter().flat_map(|&v| m.at(v).map(|x| x as f32)).collect()
}
fn extent(s: &[f32]) -> f64 {
    (0..3)
        .map(|a| {
            let (l, h) = s.iter().skip(a).step_by(3).fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &x| (l.min(x as f64), h.max(x as f64)));
            h - l
        })
        .fold(1e-9, f64::max)
}
/// a new vertex near the point p on the mesh's grid, with the uv of the nearest of `from`, or None outside the grid
fn put(m: &mut Over, p: V3, n: V3, from: &[u32]) -> Option<u32> {
    let q = inside16(m.grid(p))?;
    let (mut v, mut d) = (from[0], f64::INFINITY);
    for &x in from {
        let e = len(sub(m.at(x), p));
        if e < d {
            (d, v) = (e, x);
        }
    }
    let (uv, pid) = (m.uv(v), m.pid_of(q));
    Some(m.vertex(pid, oct_of(n), uv))
}

/// the frame of a leaf: its middle, long axis, side axis and normal, and the sides of the rectangle that has the same spread
pub struct Leaf {
    c: V3,
    u: V3,
    v: V3,
    n: V3,
    l: f64,
    w: f64,
    cover: Vec<f64>,
    px: f64,
    dirs: Vec<Dir>,
    from: Vec<u32>,
    /// points of the surface, and the surface
    src: Vec<V3>,
    tree: Bvh,
}
pub fn leaf_frame(m: &Over, t: &[u32]) -> Option<Leaf> {
    let s = soup(m, t);
    let at = |i: usize| [s[i * 3] as f64, s[i * 3 + 1] as f64, s[i * 3 + 2] as f64];
    let (mut area, mut c, mut n, mut tri) = (0f64, [0f64; 3], [0f64; 3], vec![]);
    for i in 0..t.len() / 3 {
        let p = [at(i * 3), at(i * 3 + 1), at(i * 3 + 2)];
        let a = len(cross(sub(p[1], p[0]), sub(p[2], p[0]))) / 2.0;
        area += a;
        for k in 0..3 {
            let o = oct_unit(m.oct(t[i * 3 + k]));
            for j in 0..3 {
                c[j] += p[k][j] * a / 3.0;
                n[j] += o[j] * a;
            }
        }
        tri.push((p, a));
    }
    if !(area > 0.0) {
        return None;
    }
    let c = c.map(|x| x / area);
    // the area's second moments: the exact ones of each triangle
    let mut q = [0f64; 6];
    for (p, a) in &tri {
        let d = p.map(|x| sub(x, c));
        let e = [0, 1, 2].map(|j| d[0][j] + d[1][j] + d[2][j]);
        for (k, (i, j)) in [(0, 0), (0, 1), (0, 2), (1, 1), (1, 2), (2, 2)].into_iter().enumerate() {
            q[k] += a / 12.0 * (e[i] * e[j] + d[0][i] * d[0][j] + d[1][i] * d[1][j] + d[2][i] * d[2][j]);
        }
    }
    let mul = |x: V3| [q[0] * x[0] + q[1] * x[1] + q[2] * x[2], q[1] * x[0] + q[3] * x[1] + q[4] * x[2], q[2] * x[0] + q[4] * x[1] + q[5] * x[2]];
    // the longest axis by powers, the second one inside the plane across it
    let mut u = unit(mul([1.0, 0.7, 0.4]));
    for _ in 0..200 {
        u = unit(mul(u));
    }
    let a0 = unit(cross(u, if u[0].abs() < 0.8 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] }));
    let a1 = cross(u, a0);
    let (x, y, z) = (dot(a0, mul(a0)), dot(a0, mul(a1)), dot(a1, mul(a1)));
    let th = 0.5 * (2.0 * y).atan2(x - z);
    let v = unit([0, 1, 2].map(|j| a0[j] * th.cos() + a1[j] * th.sin()));
    let mut w = cross(u, v);
    if dot(w, n) < 0.0 {
        w = w.map(|x| -x);
    }
    let (px, nv) = (extent(&s) / 32.0, s.len() / 3);
    let mut src: Vec<V3> = (0..nv).step_by((nv / 80).max(1)).map(at).collect();
    // the ends of the leaf are always among the points
    for d in [u, v, w] {
        for g in [1.0, -1.0] {
            let (mut m, mut far) = (0, f64::NEG_INFINITY);
            for i in 0..nv {
                let x = g * dot(at(i), d);
                if x > far {
                    (far, m) = (x, i);
                }
            }
            src.push(at(m));
        }
    }
    let dirs = sphere_dirs();
    let side = |x: V3| (12.0 * dot(x, mul(x)).max(0.0) / area).sqrt();
    Some(Leaf { c, u, v, n: w, l: side(u), w: side(v), cover: true_cover(&s, px, &dirs), px, dirs, from: unique(t.iter().copied()), src, tree: Bvh::new(tri.into_iter().map(|x| x.0).collect()) })
}

/// the shapes a leaf may take: points (the long axis in halves of L, the side axis in halves of W) and triangles
type Shape = (&'static [[f64; 2]], &'static [usize]);
const FOUR: [Shape; 1] = [(&[[-1.2, 0.0], [-0.6, -1.0], [0.5, -0.9], [1.2, 0.0], [0.5, 0.9], [-0.6, 1.0]], &[0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5])];
const TWO: [Shape; 2] = [(&[[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]], &[0, 1, 2, 0, 2, 3]), (&[[-1.4, 0.0], [0.0, -1.4], [1.4, 0.0], [0.0, 1.4]], &[0, 1, 2, 0, 2, 3])];
const ONE: [Shape; 2] = [(&[[1.6, 0.0], [-0.8, 1.4], [-0.8, -1.4]], &[0, 1, 2]), (&[[-1.6, 0.0], [0.8, -1.4], [0.8, 1.4]], &[0, 1, 2])];

/// Nelder and Mead's simplex search: no slopes needed, and the same result each time
fn search(f: impl Fn(&[f64]) -> f64, x0: &[f64], size: f64, rounds: usize) -> Vec<f64> {
    let n = x0.len();
    let mut s: Vec<(Vec<f64>, f64)> = (0..=n)
        .map(|i| {
            let mut x = x0.to_vec();
            if i > 0 {
                x[i - 1] += size;
            }
            let y = f(&x);
            (x, y)
        })
        .collect();
    for _ in 0..rounds {
        s.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        let mut c = vec![0f64; n];
        for x in &s[..n] {
            for k in 0..n {
                c[k] += x.0[k] / n as f64;
            }
        }
        let worst = s[n].clone();
        let at = |t: f64| {
            let x: Vec<f64> = c.iter().zip(&worst.0).map(|(v, w)| v + t * (w - v)).collect();
            let y = f(&x);
            (x, y)
        };
        let far = at(-1.0);
        if far.1 < s[0].1 {
            let on = at(-2.0);
            s[n] = if on.1 < far.1 { on } else { far };
        } else if far.1 < s[n - 1].1 {
            s[n] = far;
        } else {
            let near = at(if far.1 < worst.1 { -0.5 } else { 0.5 });
            if near.1 < far.1.min(worst.1) {
                s[n] = near;
            } else {
                for i in 1..=n {
                    let x: Vec<f64> = s[i].0.iter().zip(&s[0].0).map(|(v, w)| (v + w) / 2.0).collect();
                    let y = f(&x);
                    s[i] = (x, y);
                }
            }
        }
    }
    s.into_iter().reduce(|a, b| if b.1 < a.1 { b } else { a }).unwrap().0
}

/// A leaf as four triangles, two or one: the shape whose cover is the leaf's own and that lies nearest to the leaf. The size
/// follows from the mean cover. The search moves the points for the distance and for the cover of each direction
pub fn coarse_leaf(m: &mut Over, f: &Leaf, count: usize, measure: &dyn Fn(&Over, &[u32]) -> f64) -> Option<Level> {
    // one flat triangle has no cover from its edge, where a curled leaf has some: a hundredth more spreads that miss
    let goal = mean(&f.cover) * if count == 1 { 1.01 } else { 1.0 };
    let s = (f.l * f.w).sqrt();
    let (mut best, mut low) = (None, f64::INFINITY);
    let shapes: &[Shape] = match count {
        4 => &FOUR,
        2 => &TWO,
        _ => &ONE,
    };
    for &(p, t) in shapes {
        let place = |x: &[f64]| -> Vec<[f32; 3]> { x.chunks_exact(3).map(|x| [0, 1, 2].map(|a| (f.c[a] + s * (x[0] * f.u[a] + x[1] * f.v[a] + x[2] * f.n[a])) as f32)).collect() };
        let tri = |p: &[[f32; 3]]| -> Vec<f32> { t.iter().flat_map(|&i| p[i]).collect() };
        // the points at the size of the right cover, and what they miss
        let sized = |x: &[f64]| {
            let (mut y, mut by) = (x.to_vec(), vec![]);
            for i in 0..2 {
                by = true_cover(&tri(&place(&y)), f.px, &f.dirs);
                let s = (goal / mean(&by).max(1e-12)).sqrt();
                if i == 0 || (s - 1.0).abs() > 0.02 {
                    y.iter_mut().for_each(|v| *v *= s);
                }
            }
            (y, by)
        };
        let miss = |x: &[f64]| {
            let (y, by) = sized(x);
            let p: Vec<V3> = place(&y).iter().map(|p| p.map(|x| x as f64)).collect();
            let tris: Vec<[V3; 3]> = t.chunks_exact(3).map(|t| [p[t[0]], p[t[1]], p[t[2]]]).collect();
            let c = by.iter().zip(&f.cover).fold(0.0, |c, (v, w)| c + (v - w) * (v - w));
            let mut d = 0f64;
            for &q in &f.src {
                d = d.max(tris.iter().map(|t| point_tri2(q, t[0], t[1], t[2])).fold(f64::INFINITY, f64::min));
            }
            for t in &tris {
                for w in [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], MIDDLES[1], MIDDLES[2], MIDDLES[3], MIDDLES[0]] {
                    let e = f.tree.dist(blend(w, t));
                    d = d.max(e * e);
                }
            }
            d.sqrt() / s + 0.5 * (c / by.len() as f64).sqrt() / goal
        };
        let x0: Vec<f64> = p.iter().flat_map(|q| [q[0] * f.l / 2.0 / s, q[1] * f.w / 2.0 / s, 0.0]).collect();
        let x = search(miss, &x0, 0.15, 40 * p.len());
        let y = miss(&x);
        if y >= low {
            continue;
        }
        let q: Vec<V3> = place(&sized(&x).0).iter().map(|p| p.map(|x| x as f64)).collect();
        let vs: Vec<Option<u32>> = q.iter().map(|&p| put(m, p, f.n, &f.from)).collect();
        let Some(vs) = vs.into_iter().collect::<Option<Vec<u32>>>() else { continue };
        if unique(vs.iter().map(|&v| m.pid(v))).len() < vs.len() {
            continue;
        }
        // the same side up as the leaf
        let over = dot(cross(sub(q[t[1]], q[t[0]]), sub(q[t[2]], q[t[0]])), f.n) < 0.0;
        let tris: Vec<u32> = (0..t.len()).map(|k| vs[t[if over { k - k % 3 + 2 - k % 3 } else { k }]]).collect();
        best = Some(Level { err: measure(m, &tris), tris: Arc::new(tris) });
        low = y;
    }
    best
}

/// a list with no triangle that has two corners on one grid point
fn sound(m: &Over, t: &[u32]) -> bool {
    t.chunks_exact(3).all(|t| {
        let [a, b, c] = [m.pid(t[0]), m.pid(t[1]), m.pid(t[2])];
        a != b && b != c && a != c
    })
}
/// The triangles of a leaf's level moved from its middle until their mean cover is the leaf's. The outline moves by a few
/// percent. None where it is so already or cannot be
pub fn same_cover(m: &mut Over, f: &Leaf, t: &[u32]) -> Option<Vec<u32>> {
    let s0 = soup(m, t);
    let mut s = 1.0;
    for _ in 0..2 {
        let at: Vec<f32> = s0.iter().enumerate().map(|(i, &x)| (f.c[i % 3] + (x as f64 - f.c[i % 3]) * s) as f32).collect();
        s *= (mean(&f.cover) / mean(&true_cover(&at, f.px, &f.dirs)).max(1e-12)).sqrt();
    }
    if (s - 1.0f64).abs() < 0.002 {
        return None;
    }
    let mut map: Map<u32, u32> = Map::default();
    let mut o = vec![];
    for &v in t {
        if let Some(&x) = map.get(&v) {
            o.push(x);
            continue;
        }
        let p = m.at(v);
        let q = inside16(m.grid([0, 1, 2].map(|a| f.c[a] + (p[a] - f.c[a]) * s)))?;
        let (pid, oct, uv) = (m.pid_of(q), m.oct(v), m.uv(v));
        let x = m.vertex(pid, oct, uv);
        map.insert(v, x);
        o.push(x);
    }
    sound(m, &o).then_some(o)
}

/// a tube's middle line: middles and radii of its slices, by the way along the surface from the end farthest off
pub struct Tube {
    pub at: Vec<(V3, f64)>,
    from: Vec<u32>,
    area: f64,
}
/// None for a piece whose surface leaves a slice empty
pub fn tube_line(m: &Over, t: &[u32]) -> Option<Tube> {
    let mut ids: Map<u32, u32> = Map::default();
    let mut p: Vec<V3> = vec![];
    let tp: Vec<[usize; 3]> = t
        .chunks_exact(3)
        .map(|c| {
            [c[0], c[1], c[2]].map(|v| {
                let g = m.pid(v);
                *ids.entry(g).or_insert_with(|| {
                    p.push(m.p(g));
                    p.len() as u32 - 1
                }) as usize
            })
        })
        .collect();
    let mut nb: Vec<Vec<(u32, f64)>> = vec![vec![]; p.len()];
    let mut area = 0f64;
    let size = |c: &[usize; 3]| len(cross(sub(p[c[1]], p[c[0]]), sub(p[c[2]], p[c[0]])));
    for c in &tp {
        area += size(c) / 2.0;
        for k in 0..3 {
            let (x, y) = (c[k], c[(k + 1) % 3]);
            let l = len(sub(p[x], p[y]));
            for (x, y) in [(x, y), (y, x)] {
                if !nb[x].iter().any(|n| n.0 == y as u32) {
                    nb[x].push((y as u32, l));
                }
            }
        }
    }
    let far = |s: usize| {
        let mut d = vec![f64::INFINITY; p.len()];
        d[s] = 0.0;
        let mut open = std::collections::BinaryHeap::from([(std::cmp::Reverse(0u64), s as u32)]);
        while let Some((std::cmp::Reverse(x), i)) = open.pop() {
            // the bits of numbers over zero are in the numbers' order
            if x > d[i as usize].to_bits() {
                continue;
            }
            for &(y, l) in &nb[i as usize] {
                let e = d[i as usize] + l;
                if e < d[y as usize] {
                    d[y as usize] = e;
                    open.push((std::cmp::Reverse(e.to_bits()), y));
                }
            }
        }
        d
    };
    let d0 = far(0);
    let top = d0.iter().enumerate().fold(0, |m, (i, &x)| if x < f64::INFINITY && x > d0[m] { i } else { m });
    let d = far(top);
    let long = d.iter().filter(|x| **x < f64::INFINITY).fold(f64::NEG_INFINITY, |m, &x| m.max(x));
    if !(long > 0.0) {
        return None;
    }
    // cut the surface into slices of equal way: a slice's middle, and the perimeter from its area
    let n = round((p.len() as f64).sqrt()).clamp(2.0, 24.0) as usize;
    let mut bins = vec![(0f64, [0f64; 3]); n];
    const K: usize = 6;
    for q in &tp {
        let a = size(q) / 2.0 / (K * K) as f64;
        for i in 0..K {
            for j in 0..K {
                let (mut x, mut y) = ((i as f64 + 0.5) / K as f64, (j as f64 + 0.5) / K as f64);
                if x + y > 1.0 {
                    (x, y) = (1.0 - x, 1.0 - y);
                }
                let w = [1.0 - x - y, x, y];
                let g = (0..3).fold(0.0, |s, k| s + w[k] * d[q[k]]) / long * n as f64;
                if g.is_nan() {
                    continue;
                }
                let b = &mut bins[(g.floor().max(0.0) as usize).min(n - 1)];
                b.0 += a;
                for e in 0..3 {
                    b.1[e] += a * (0..3).fold(0.0, |s, k| s + w[k] * p[q[k]][e]);
                }
            }
        }
    }
    if bins.iter().any(|b| b.0 <= 0.0) {
        return None;
    }
    let mid: Vec<V3> = bins.iter().map(|b| b.1.map(|x| x / b.0)).collect();
    let r: Vec<f64> = (0..n)
        .map(|i| {
            let (h, l) = ((i + 1).min(n - 1), i.saturating_sub(1));
            let seg = len(sub(mid[h], mid[l])) / (h - l) as f64;
            bins[i].0 / seg.max(1e-9) / (2.0 * std::f64::consts::PI)
        })
        .collect();
    // the ends lie half a slice beyond the first and the last middle
    let over = |a: usize, b: usize| (along(mid[a], sub(mid[b], mid[a]), -0.5), (r[a] + (r[a] - r[b]) / 2.0).max(0.0));
    let mut at = vec![over(0, 1)];
    at.extend(mid.iter().copied().zip(r.iter().copied()));
    at.push(over(n - 1, n - 2));
    Some(Tube { at, from: unique(t.iter().copied()), area })
}

/// A tube's level moved out along its normals until its area is the tube's again: the corners of a level lie on the source,
/// so its sides cut inside a round tube. None where it is so already, or where a point would leave the grid or a triangle fold
fn same_area(m: &mut Over, f: &Tube, t: &[u32]) -> Option<Vec<u32>> {
    let mut n: Ordered<u32, V3> = Ordered::default();
    let mut area = 0f64;
    for t in t.chunks_exact(3) {
        let g = [m.pid(t[0]), m.pid(t[1]), m.pid(t[2])];
        let q = g.map(|g| m.p(g));
        let c = cross(sub(q[1], q[0]), sub(q[2], q[0]));
        area += len(c) / 2.0;
        for p in g {
            if n.get(p).is_none() {
                n.entry(p, || c);
                continue;
            }
            let o = n.entry(p, || c);
            for a in 0..3 {
                o[a] += c[a];
            }
        }
    }
    let long = f.at.windows(2).fold(0.0, |s, w| s + len(sub(w[1].0, w[0].0)));
    let grow = f.area / area.max(1e-12) - 1.0;
    if grow.abs() < 0.003 || grow.abs() > 0.25 {
        return None;
    }
    n.items.iter_mut().for_each(|x| x.1 = unit(x.1));
    // the way out for the missing area on a round tube, then two steps by what it gave (the triangles may face inward)
    let moved = |by: f64| {
        t.chunks_exact(3).fold(0.0, |s, t| {
            let q = [t[0], t[1], t[2]].map(|v| along(m.at(v), *n.get(m.pid(v)).unwrap(), by));
            s + len(cross(sub(q[1], q[0]), sub(q[2], q[0]))) / 2.0
        }) - area
    };
    let mut by = grow * f.area / (2.0 * std::f64::consts::PI * long.max(1e-9));
    for _ in 0..2 {
        let got = moved(by);
        if got.abs() < 1e-12 {
            return None;
        }
        by *= (grow * area / got).min(2.0).max(-2.0);
    }
    let mut to: Map<u32, u32> = Map::default();
    for &(g, d) in &n.items {
        let q = inside16(m.grid(along(m.p(g), d, by)))?;
        to.insert(g, m.pid_of(q));
    }
    let mut at: Map<u32, u32> = Map::default();
    let o: Vec<u32> = t.iter().map(|&v| *at.entry(v).or_insert_with(|| m.vertex(to[&m.pid(v)], m.oct(v), m.uv(v)))).collect();
    sound(m, &o).then_some(o)
}
/// each level of a tube from `from` on at the area of the tube, with its error measured again
pub fn same_areas(m: &mut Over, f: &Tube, l: &mut [Level], from: usize, measure: &dyn Fn(&Over, &[u32]) -> f64) {
    for k in from..l.len() {
        if Arc::ptr_eq(&l[k].tris, &l[k - 1].tris) {
            l[k] = l[k - 1].clone();
            continue;
        }
        let was = l[k].tris.clone();
        let Some(s) = same_area(m, f, &was) else { continue };
        let now = Level { err: measure(m, &s).max(l[k - 1].err), tris: Arc::new(s) };
        for x in l[k..].iter_mut() {
            if Arc::ptr_eq(&x.tris, &was) {
                *x = now.clone();
            }
        }
    }
}

/// A tube as a prism of three sides along the fewest points of its middle line that keep it within `e`. A thin end is a
/// point. flat: as one sheet, for a tube far narrower than a pixel. Its area is half the tube's, so its mean cover is the
/// same, and each piece is turned about its line by an angle of its own
pub fn coarse_tube(m: &mut Over, f: &Tube, e: f64, measure: Measure, flat: bool) -> Option<Level> {
    const PI: f64 = std::f64::consts::PI;
    let n = f.at.len();
    let mut keep = vec![0, n - 1];
    let off = |i: usize, a: usize, b: usize| {
        let ((p, ra), (pb, rb), (pi, ri)) = (f.at[a], f.at[b], f.at[i]);
        let (d, q) = (sub(pb, p), sub(pi, p));
        let t = (dot(q, d) / dot(d, d).max(1e-18)).min(1.0).max(0.0);
        len(sub(q, along([0.0; 3], d, t))) + (ri - (ra * (1.0 - t) + rb * t)).abs()
    };
    let sides = if flat { 1 } else { 3 };
    loop {
        let (mut ok, mut tris, mut gain) = (true, vec![], 1f64);
        for _ in 0..3 {
            if !ok {
                break;
            }
            tris.clear();
            let mut side: Option<V3> = None;
            let mut before: Option<(Vec<u32>, Vec<V3>)> = None;
            let ps: Vec<(V3, f64)> = keep.iter().map(|&k| (f.at[k].0, f.at[k].1 * gain)).collect();
            let big = ps.iter().map(|x| x.1).fold(f64::NEG_INFINITY, f64::max);
            let mut area = 0f64;
            for k in 0..ps.len() {
                if !ok {
                    break;
                }
                let (a, b) = (ps[k.saturating_sub(1)].0, ps[(k + 1).min(ps.len() - 1)].0);
                let d = unit(sub(b, a));
                let mut s = side.unwrap_or(if d[0].abs() < 0.8 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] });
                s = unit(along(s, d, -dot(s, d)));
                let turned = |s: V3, o: V3, t: f64| [0, 1, 2].map(|e| s[e] * t.cos() + o[e] * t.sin());
                if side.is_none() && flat {
                    let t = (f.from[0] as f64 * 2.39996) % (2.0 * PI);
                    s = unit(turned(s, cross(d, s), t));
                }
                side = Some(s);
                let o = cross(d, s);
                let tip = (k == 0 || k == ps.len() - 1) && ps[k].1 < 0.4 * big;
                let r = ps[k].1 * if flat { PI / 2.0 } else { 2.0 * PI / (3.0 * 3f64.sqrt()) };
                let dirs: Vec<V3> = if tip {
                    vec![d]
                } else if flat {
                    vec![s, s.map(|x| -x)]
                } else {
                    (0..3).map(|j| turned(s, o, j as f64 * 2.0 * PI / 3.0)).collect()
                };
                let p: Vec<V3> = if tip { vec![ps[k].0] } else { dirs.iter().map(|&x| along(ps[k].0, x, r)).collect() };
                let Some(v) = p.iter().enumerate().map(|(j, &x)| put(m, x, if flat { o } else { dirs[j] }, &f.from)).collect::<Option<Vec<u32>>>() else {
                    ok = false;
                    break;
                };
                if let Some((av, ap)) = &before {
                    for j in 0..sides {
                        let i = (j + 1) % 3;
                        match (av.len(), v.len()) {
                            (1, 1) => {
                                ok = false;
                                break;
                            }
                            (1, _) => tris.extend([av[0], v[i], v[j]]),
                            (_, 1) => tris.extend([av[j], av[i], v[0]]),
                            _ => tris.extend([av[j], av[i], v[i], av[j], v[i], v[j]]),
                        }
                    }
                    for j in 0..sides {
                        let (a0, a1) = (ap[j % ap.len()], ap[(j + 1) % ap.len()]);
                        let (b0, b1) = (p[j % p.len()], p[(j + 1) % p.len()]);
                        area += (len(cross(sub(a1, a0), sub(b1, a0))) + len(cross(sub(b1, a0), sub(b0, a0)))) / 2.0;
                    }
                }
                before = Some((v, p));
            }
            gain *= (if flat { 0.5 } else { 1.0 } * f.area / area.max(1e-12)).min(2.0);
        }
        if ok {
            let t: Vec<u32> = tris.chunks_exact(3).filter(|t| sound(m, t)).flatten().copied().collect();
            if !t.is_empty() {
                let err = measure(m, &t, e);
                if err <= e {
                    return Some(Level { tris: Arc::new(t), err });
                }
            }
        }
        // the point of the line farthest from its chord
        let (mut at, mut d) = (usize::MAX, 0.0);
        for w in keep.windows(2) {
            for i in w[0] + 1..w[1] {
                let e = off(i, w[0], w[1]);
                if e > d {
                    (d, at) = (e, i);
                }
            }
        }
        if at == usize::MAX || keep.len() > 8 {
            return None;
        }
        keep.push(at);
        keep.sort_unstable();
    }
}
