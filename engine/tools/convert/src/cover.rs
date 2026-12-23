//! The coverage of voxel levels, fitted to the true outline of the triangles that they stand for (tools/hero/cover.ts).
use crate::num::*;
use crate::voxel::Vox;
use rayon::prelude::*;
use std::ops::Deref;

/// a direction: azimuth and elevation in degrees
pub type Dir = (f64, f64);
const fn ring(el: [f64; 2]) -> [Dir; 12] {
    let mut r = [(0.0, 0.0); 12];
    let mut i = 0;
    while i < 12 {
        r[i] = ((i % 6) as f64 * 30.0, el[i / 6]);
        i += 1;
    }
    r
}
const fn four(el: [f64; 4], from: f64) -> [Dir; 12] {
    let mut r = [(0.0, 0.0); 12];
    let mut i = 0;
    while i < 12 {
        r[i] = ((i % 3) as f64 * 60.0 + from + ((i / 3) % 2) as f64 * 30.0, el[i / 3]);
        i += 1;
    }
    r
}
/// six azimuths, level and from 25 degrees above
pub const RING: [Dir; 12] = ring([0.0, 25.0]);
/// the ring of fit_directions: level, and from 20, 40 and 60 degrees above (from below is the same outline)
pub const DOME: [Dir; 12] = four([0.0, 20.0, 40.0, 60.0], 10.0);
/// directions between those of DOME, to check a fit
pub const CHECK: [Dir; 12] = four([8.0, 30.0, 50.0, 75.0], 15.0);
const PI: f64 = std::f64::consts::PI;
/// 16 directions, even over the sphere
pub fn sphere_dirs() -> Vec<Axes> {
    (0..16).map(|i| ((i as f64 * 137.50776) % 360.0, ((i as f64 + 0.5) / 16.0).asin() * 180.0 / PI)).map(axes).collect()
}
/// the share of its optical depth that the runtime gives a voxel's square of 1.5 faces
const THIN: f64 = 2.0 / 3.0;
/// the two axes of the picture along a direction
pub type Axes = (V3, V3);
fn axes(d: Dir) -> Axes {
    let (a, e) = (d.0 * PI / 180.0, d.1 * PI / 180.0);
    ([a.cos(), 0.0, -a.sin()], [-a.sin() * e.sin(), e.cos(), -a.cos() * e.sin()])
}
fn towards(d: Dir) -> V3 {
    let (a, e) = (d.0 * PI / 180.0, d.1 * PI / 180.0);
    [a.sin() * e.cos(), e.sin(), a.cos() * e.cos()]
}
pub fn sum(l: &[f64]) -> f64 {
    l.iter().fold(0.0, |a, b| a + b)
}

/// the area (m^2) that triangles (nine numbers each) cover seen along one direction, on pixels of `px` metres
fn cover_of(tri: &[f32], px: f64, (u, v): Axes) -> f64 {
    let n = tri.len() / 3;
    if n == 0 {
        return 0.0;
    }
    let at = |i: usize| {
        let (a, b, c) = (tri[i * 3] as f64, tri[i * 3 + 1] as f64, tri[i * 3 + 2] as f64);
        ((a * u[0] + b * u[1] + c * u[2]) / px, (a * v[0] + b * v[1] + c * v[2]) / px)
    };
    let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for i in 0..n {
        let (x, y) = at(i);
        x0 = x0.min(x);
        x1 = x1.max(x);
        y0 = y0.min(y);
        y1 = y1.max(y);
    }
    let (ox, oy) = (x0.floor() - 1.0, y0.floor() - 1.0);
    let (w, h) = ((x1.ceil() - ox) as usize + 2, (y1.ceil() - oy) as usize + 2);
    // a bit for each pixel. A leaf's few triangles need no memory of their own
    let words = w.div_ceil(64);
    let (mut few, mut many) = ([0u64; 128], vec![]);
    let on: &mut [u64] = if words * h <= few.len() {
        &mut few[..words * h]
    } else {
        many.resize(words * h, 0);
        &mut many
    };
    for i in (0..n).step_by(3) {
        let [(ax, ay), (bx, by), (cx, cy)] = [at(i), at(i + 1), at(i + 2)].map(|(x, y)| (x as f32 as f64 - ox, y as f32 as f64 - oy));
        let s = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        if s == 0.0 {
            continue;
        }
        let g = if s > 0.0 { 1.0 } else { -1.0 };
        let (ja, jb) = ((ay.min(by).min(cy) - 0.5).ceil() as i64, (ay.max(by).max(cy) - 0.5).floor() as i64);
        let (ia, ib) = ((ax.min(bx).min(cx) - 0.5).ceil() as i64, (ax.max(bx).max(cx) - 0.5).floor() as i64);
        let edge = [(ax, ay, bx - ax, by - ay), (bx, by, cx - bx, cy - by), (cx, cy, ax - cx, ay - cy)].map(|(x, y, dx, dy)| (x, y, dx, dy, dx / dy));
        for j in ja..=jb {
            let y = j as f64 + 0.5;
            // each edge leaves a half of the row. The rounding keeps the order of the pixels, so its end is found near where it
            // should be, by the test itself
            let (mut from, mut to) = (ia, ib);
            for (px, py, dx, dy, slope) in edge {
                let row = dx * (y - py);
                let inside = |k: i64| g * (row - dy * (k as f64 + 0.5 - px)) >= 0.0;
                if dy == 0.0 {
                    if !inside(from) {
                        to = from - 1;
                    }
                    continue;
                }
                let mut k = ((px + slope * (y - py)) as i64).clamp(from, to + 1);
                if g * dy < 0.0 {
                    while k > from && inside(k - 1) {
                        k -= 1;
                    }
                    while k <= to && !inside(k) {
                        k += 1;
                    }
                    from = k;
                } else {
                    while k > from && !inside(k - 1) {
                        k -= 1;
                    }
                    while k <= to && inside(k) {
                        k += 1;
                    }
                    to = k - 1;
                }
                if from > to {
                    break;
                }
            }
            if from <= to {
                let (a, b) = (from as usize, to as usize);
                let row = &mut on[j as usize * words..];
                for k in a / 64..=b / 64 {
                    let low = if k == a / 64 { !0 << (a % 64) } else { !0 };
                    let high = if k == b / 64 { !0 >> (63 - b % 64) } else { !0 };
                    row[k] |= low & high;
                }
            }
        }
    }
    let sum: u64 = on.iter().map(|x| x.count_ones() as u64).sum();
    sum as f64 * px * px
}
pub fn true_cover(tri: &[f32], px: f64, ring: &[Dir]) -> Vec<f64> {
    cover_by(tri, px, &ring.iter().map(|&d| axes(d)).collect::<Vec<_>>())
}
pub fn cover_by(tri: &[f32], px: f64, ring: &[Axes]) -> Vec<f64> {
    over(tri.len() > 90_000, ring.len(), |i| cover_of(tri, px, ring[i]))
}

/// The optical depths of a level's voxels on pixels of a quarter voxel along one direction, and a pixel's area.
/// gain: a factor for each cluster, and each pixel takes the share of it that the voxel's square covers
fn depths<V: Deref<Target = Vox>>(vox: &[V], lo: V3, step: f64, d: Dir, gain: Option<&[f64]>) -> (Vec<f32>, f64) {
    let (u, v) = axes(d);
    // coverage 15 of 15 stands for 14.5 and more
    let full = -(0.5f64 / 15.0).ln();
    let mut px = 0.0;
    let mut at: Vec<(f64, f64, f64)> = Vec::with_capacity(vox.iter().map(|c| c.voxels()).sum());
    let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for (ci, c) in vox.iter().enumerate() {
        let e = step * exp2i(c.s);
        let thin = THIN * gain.map_or(1.0, |g| g[ci]);
        px = e / 4.0;
        for b in 0..c.bricks {
            let (w0, w1) = (c.word(b * 16), c.word(b * 16 + 4));
            let mask = c.word(b * 16 + 8) as u64 | ((c.word(b * 16 + 12) as u64) << 32);
            let o = [w0 & 65535, w0 >> 16, w1 & 65535].map(|x| x as f64);
            let mut k = (w1 >> 16) as usize;
            for i in 0..64u32 {
                if (mask >> i) & 1 == 0 {
                    continue;
                }
                let q = [i & 3, (i >> 2) & 3, i >> 4];
                let p = [0, 1, 2].map(|a| lo[a] + o[a] * step + (q[a] as f64 + 0.5) * e);
                let c4 = c.word(c.brick_bytes() + k * 4) >> 28;
                k += 1;
                let x = (p[0] * u[0] + p[1] * u[1] + p[2] * u[2]) / px;
                let y = (p[0] * v[0] + p[1] * v[1] + p[2] * v[2]) / px;
                at.push((x, y, thin * if c4 >= 15 { full } else { -(1.0 - c4 as f64 / 15.0).ln() }));
                x0 = x0.min(x);
                x1 = x1.max(x);
                y0 = y0.min(y);
                y1 = y1.max(y);
            }
        }
    }
    if at.is_empty() {
        return (vec![], px * px);
    }
    let h = 2.0 * 1.5f64.sqrt();
    let (ox, oy) = ((x0 - h).floor() - 1.0, (y0 - h).floor() - 1.0);
    let (w, hh) = (((x1 + h).ceil() - ox) as usize + 2, ((y1 + h).ceil() - oy) as usize + 2);
    let mut t = vec![0f32; w * hh];
    if gain.is_some() {
        for &(x, y, a) in &at {
            let (x, y) = (x - ox, y - oy);
            let mut share = [(0usize, 0f64); 8];
            let mut n = 0;
            let mut k = (x - h).floor();
            while k < x + h {
                share[n] = (k as usize, (k + 1.0).min(x + h) - k.max(x - h));
                n += 1;
                k += 1.0;
            }
            let mut j = (y - h).floor();
            while j < y + h {
                let b = (j + 1.0).min(y + h) - j.max(y - h);
                let row = j as usize * w;
                for &(k, s) in &share[..n] {
                    let c = &mut t[row + k];
                    *c = (*c as f64 + a * b * s) as f32;
                }
                j += 1.0;
            }
        }
    } else {
        for &(x, y, a) in &at {
            let (x, y) = (x - ox, y - oy);
            let (ka, kb) = ((x - h - 0.5).ceil() as usize, (x + h - 0.5).floor() as usize);
            for j in (y - h - 0.5).ceil() as usize..=(y + h - 0.5).floor() as usize {
                for c in &mut t[j * w + ka..=j * w + kb] {
                    *c = (*c as f64 + a) as f32;
                }
            }
        }
    }
    t.retain(|&x| x > 0.0);
    (t, px * px)
}
/// the share of light that depths stop, times the factor g
fn shown(t: &[f32], g: f64) -> f64 {
    let mut s = 0.0;
    for &x in t {
        s += 1.0 - (-g * x as f64).exp();
    }
    s
}
/// a small job stays on one thread
fn over<T: Send>(big: bool, n: usize, f: impl Fn(usize) -> T + Sync + Send) -> Vec<T> {
    if big {
        (0..n).into_par_iter().map(f).collect()
    } else {
        (0..n).map(f).collect()
    }
}
fn is_big<V: Deref<Target = Vox>>(vox: &[V]) -> bool {
    vox.iter().map(|c| c.voxels()).sum::<usize>() > 2000
}

pub struct Fit {
    pub gain: f64,
    pub before: f64,
    pub after: f64,
}
/// Fit a level: the factor on the optical depth of its voxels whose cover over the ring is that of the triangles. The voxels'
/// coverages are rewritten. rounds: the 15 steps of a coverage shift a small level's cover by some percent. Each round above
/// one fits again, with what the round before missed taken off the target. The round that ends nearest is kept
pub fn fit_level(vox: &mut [&mut Vox], lo: V3, step: f64, truth: &[f64], ring: &[Dir], rounds: usize) -> Fit {
    let big = is_big(vox);
    let d = over(big, ring.len(), |i| depths(vox, lo, step, ring[i], None));
    let want = sum(truth);
    let covers = |g: f64| sum(&over(big, d.len(), |i| shown(&d[i].0, g) * d[i].1));
    let factor = |goal: f64| {
        let (mut a, mut b) = (0.1f64, 20f64);
        for _ in 0..24 {
            let m = (a * b).sqrt();
            if covers(m) < goal {
                a = m
            } else {
                b = m
            }
        }
        (a * b).sqrt()
    };
    let before = covers(1.0) / want;
    let source: Vec<Vec<u8>> = vox.iter().map(|c| c.bytes.clone()).collect();
    let mut goal = want;
    let mut best: Option<(f64, f64, Vec<Vec<u8>>)> = None;
    for r in 1..=rounds {
        let gain = factor(goal);
        for (c, s) in vox.iter_mut().zip(&source) {
            c.bytes.copy_from_slice(s);
        }
        let by = apply(vox, lo, step, truth, ring, gain, big);
        let after = by.iter().zip(truth).fold(0.0, |s, (x, t)| s + x * t) / want;
        let miss = (after - 1.0).abs();
        // the last round is kept where it is as near as the best one
        if best.as_ref().is_none_or(|b| miss < (b.1 - 1.0).abs() || (r == rounds && miss == (b.1 - 1.0).abs())) {
            best = Some((gain, after, vox.iter().map(|c| c.bytes.clone()).collect()));
        }
        goal /= after;
    }
    let (gain, after, bytes) = best.expect("a fit has a round");
    for (c, b) in vox.iter_mut().zip(bytes) {
        c.bytes = b;
    }
    Fit { gain, before, after }
}
/// writes a level's coverages with the factor `gain` on their optical depth. 15 steps are coarse, so each voxel is rounded up
/// or down by chance (a fixed seed) and a level keeps its mean. Returns the cover over the true one by direction
fn apply(vox: &mut [&mut Vox], lo: V3, step: f64, truth: &[f64], ring: &[Dir], gain: f64, big: bool) -> Vec<f64> {
    let mut r = Rng::new(9);
    for c in vox.iter_mut() {
        let at = c.brick_bytes();
        for w in c.bytes[at..].chunks_exact_mut(4) {
            let x = u32::from_le_bytes(w.try_into().unwrap());
            let c4 = x >> 28;
            let n = if c4 >= 15 { 15 } else { (15.0 * (1.0 - (1.0 - c4 as f64 / 15.0).powf(gain)) + r.next()).floor().clamp(1.0, 15.0) as u32 };
            w.copy_from_slice(&((x & 0x0fff_ffff) | (n << 28)).to_le_bytes());
        }
    }
    let vox: &[&mut Vox] = vox;
    over(big, ring.len(), |i| {
        let (t, area) = depths(vox, lo, step, ring[i], None);
        shown(&t, 1.0) * area / truth[i]
    })
}

/// The factor of the optical depth along the unit vector v (y up) from those of the axes (lib-plant.shade.ts voxelGain)
fn facing(g: V3, v: V3) -> f64 {
    let flat = ((g[0] * g[0] + g[2] * g[2]) / 2.0).sqrt();
    let y = g[1];
    let p = 2.5 - 0.5 * flat.min(y) / flat.max(y);
    (hyp2(g[0] * v[0], g[2] * v[2]).powf(p) + (y * v[1].abs()).powf(p)).powf(1.0 / p)
}
/// the factor of one axis as 8 bits: 32 steps a doubling, 128 = 1, and back
pub fn gain_code(g: f64) -> u8 {
    round(128.0 + 32.0 * g.max(1e-9).log2()).clamp(1.0, 255.0) as u8
}
pub fn gain_of(code: u8) -> f64 {
    pow2((code as f64 - 128.0) / 32.0)
}
pub struct DirFit {
    pub codes: Vec<[u8; 3]>,
    pub gain: V3,
    pub before: Vec<f64>,
    pub by: Vec<f64>,
}
/// the projected cover of a level whose clusters have factors by axis, in each direction of a ring (m2)
pub fn directed_cover(vox: &[&Vox], codes: &[[u8; 3]], lo: V3, step: f64, ring: &[Dir]) -> Vec<f64> {
    let g: Vec<V3> = codes.iter().map(|c| c.map(gain_of)).collect();
    over(is_big(vox), ring.len(), |i| {
        let v = towards(ring[i]);
        let f: Vec<f64> = g.iter().map(|&g| facing(g, v)).collect();
        let (t, area) = depths(vox, lo, step, ring[i], Some(&f));
        shown(&t, 1.0) * area
    })
}
/// Fit a level by direction. ax: for each cluster, how much of its surface faces each axis, over the mean of all directions.
/// One correction for each axis is searched for the whole level, so that the cover of each direction of the ring is that of
/// the triangles
pub fn fit_directions(vox: &[&Vox], ax: &[V3], lo: V3, step: f64, truth: &[f64], ring: &[Dir]) -> DirFit {
    let big = is_big(vox);
    // a level sheet seen from its edge shows nothing: such a direction does not lead the fit
    let least = 0.05 * sum(truth) / truth.len() as f64;
    let cover = |g: Option<&[V3]>| {
        over(big, ring.len(), |i| {
            let v = towards(ring[i]);
            let f: Vec<f64> = (0..vox.len()).map(|c| g.map_or(1.0, |g| facing(g[c], v))).collect();
            let (t, area) = depths(vox, lo, step, ring[i], Some(&f));
            shown(&t, 1.0) * area / truth[i].max(least)
        })
    };
    let before = cover(None);
    let mut k = [0f64; 3];
    let at = |q: V3| -> Vec<V3> { ax.iter().map(|x| [x[0] * q[0].exp(), x[1] * q[1].exp(), x[2] * q[2].exp()]).collect() };
    let solve = |mut a: [[f64; 3]; 3], mut b: V3| {
        for i in 0..3 {
            for r in 0..3 {
                if r != i {
                    let f = a[r][i] / a[i][i];
                    for c in 0..3 {
                        a[r][c] -= f * a[i][c];
                    }
                    b[r] -= f * b[i];
                }
            }
        }
        [b[0] / a[0][0], b[1] / a[1][1], b[2] / a[2][2]]
    };
    // Gauss and Newton on the logarithms of the three corrections, with measured slopes
    const H: f64 = 0.05;
    let mut y = cover(Some(&at(k)));
    for _ in 0..5 {
        let j = [0, 1, 2].map(|a| {
            let mut q = k;
            q[a] += H;
            cover(Some(&at(q))).iter().zip(&y).map(|(v, y)| (v - y) / H).collect::<Vec<f64>>()
        });
        let a = [0, 1, 2].map(|a| [0, 1, 2].map(|b| j[a].iter().zip(&j[b]).fold(0.0, |s, (x, y)| s + x * y) + if a == b { 1e-4 } else { 0.0 }));
        let b = [0, 1, 2].map(|a| -j[a].iter().zip(&y).fold(0.0, |s, (v, y)| s + v * (y - 1.0)));
        let d = solve(a, b);
        k = [0, 1, 2].map(|i| (k[i] + d[i].clamp(-0.7, 0.7)).clamp(-3.0, 3.0));
        y = cover(Some(&at(k)));
        if d.iter().fold(0f64, |m, x| m.max(x.abs())) < 0.01 {
            break;
        }
    }
    let codes: Vec<[u8; 3]> = at(k).iter().map(|g| g.map(gain_code)).collect();
    let back: Vec<V3> = codes.iter().map(|c| c.map(gain_of)).collect();
    let by = cover(Some(&back));
    DirFit { codes, gain: k.map(f64::exp), before, by }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_row_ends_where_the_test_of_each_pixel_does() {
        let mut x = 1u64;
        let mut next = |n: u64| {
            x = x.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (x >> 33) % n
        };
        for i in 0..4000 {
            // corners on a lattice of half pixels as well, where edges pass through the middles of pixels
            let t: Vec<f32> = (0..18)
                .map(|k| {
                    if k % 3 == 2 {
                        0.0
                    } else if i % 2 == 0 {
                        next(40) as f32 / 2.0
                    } else {
                        next(1 << 20) as f32 / 50000.0
                    }
                })
                .collect();
            let mut n = 0;
            for j in -2..24 {
                for k in -2..24 {
                    n += t.chunks_exact(9).any(|t| {
                        let p = [0, 1, 2].map(|c| (t[c * 3] as f64 + 1.0, t[c * 3 + 1] as f64 + 1.0));
                        let (x, y) = (k as f64 + 0.5, j as f64 + 0.5);
                        let s = (p[1].0 - p[0].0) * (p[2].1 - p[0].1) - (p[1].1 - p[0].1) * (p[2].0 - p[0].0);
                        s != 0.0 && (0..3).all(|c| s.signum() * ((p[(c + 1) % 3].0 - p[c].0) * (y - p[c].1) - (p[(c + 1) % 3].1 - p[c].1) * (x - p[c].0)) >= 0.0)
                    }) as u32;
                }
            }
            assert_eq!(cover_by(&t, 1.0, &[([1.0, 0.0, 0.0], [0.0, 1.0, 0.0])]), [n as f64]);
        }
    }
    use crate::voxel::*;
    #[test]
    fn directions() {
        assert_eq!(RING[7], (30.0, 25.0));
        assert_eq!((DOME[0], DOME[4], DOME[11]), ((10.0, 0.0), (100.0, 20.0), (160.0, 60.0)));
        assert_eq!((CHECK[0], CHECK[5], CHECK[9]), ((15.0, 8.0), (165.0, 30.0), (45.0, 75.0)));
    }
    #[test]
    fn cover_of_a_square() {
        let t: Vec<f32> = [[0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 0., 0.], [1., 1., 0.], [0., 1., 0.]].concat();
        let c = true_cover(&t, 0.01, &[(0.0, 0.0), (60.0, 0.0), (0.0, 60.0)]);
        for (x, y) in c.iter().zip([1.0, 0.5, 0.5]) {
            assert!((x - y).abs() < 0.02, "{x} {y}");
        }
    }
    #[test]
    fn a_fit_reaches_its_cover() {
        let mut r = Rng::new(5);
        let mut s = Samples::default();
        for _ in 0..20000 {
            s.push([r.next(), r.next(), r.next()], 1e-4, [100.0, 200.0, 50.0, 255.0], [0.0, 1.0, 0.0]);
        }
        let idx: Vec<u32> = (0..20000).collect();
        let mut v = voxelize(&s, &idx, 6, Grid { lo: [0.0; 3], step: 0.001, bricks: 32 }, Solid::No, 6);
        let mut m: Vec<&mut Vox> = v.iter_mut().map(|p| &mut p.vox).collect();
        let f = fit_level(&mut m, [0.0; 3], 0.001, &[0.6; 12], &RING, 4);
        assert!((f.after - 1.0).abs() < 0.03, "{}", f.after);
        let vox: Vec<&Vox> = v.iter().map(|p| &p.vox).collect();
        let f = fit_directions(&vox, &vec![[0.5, 1.5, 0.5]; vox.len()], [0.0; 3], 0.001, &[0.5; 12], &DOME);
        assert!((sum(&f.by) / 12.0 - 1.0).abs() < 0.03, "{:?}", f.by);
    }
    #[test]
    fn gain_codes() {
        for c in 1..=255u8 {
            assert_eq!(gain_code(gain_of(c)), c);
        }
    }
}
