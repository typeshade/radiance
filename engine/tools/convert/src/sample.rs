//! Samples of surfaces with the colours of their textures: tools/hero/build.ts sampleMesh, cutLevel and reduceSamples, and
//! tools/b3/voxel.ts voxelContext.
use crate::mesh::*;
use crate::num::*;
use crate::voxel::*;

/// an image of 8 bits a channel, RGBA
pub struct Tex {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}
impl Tex {
    /// width, height, then the texels
    pub fn read(b: &[u8]) -> Tex {
        let n = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap()) as usize;
        Tex { w: n(0), h: n(4), px: b[8..].to_vec() }
    }
    /// the texel at (u, v): the image repeats
    pub fn at(&self, u: f64, v: f64) -> [f64; 4] {
        let (x, y) = (place(u, self.w), place(v, self.h));
        let o = (y * self.w + x) * 4;
        [0, 1, 2, 3].map(|k| self.px[o + k] as f64)
    }
}
fn place(u: f64, n: usize) -> usize {
    (((u - u.floor()) * n as f64).floor() as usize).min(n - 1)
}
/// two random numbers as the weights of a point of a triangle
fn weights(r: &mut Rng) -> V3 {
    let (mut a, mut b) = (r.next(), r.next());
    if a + b > 1.0 {
        (a, b) = (1.0 - a, 1.0 - b);
    }
    [1.0 - a - b, a, b]
}
fn mix(w: V3, x: [f64; 3]) -> f64 {
    w[0] * x[0] + w[1] * x[1] + w[2] * x[2]
}
/// a vertex's normal before its length is taken off, and the length
fn normal(o: u16) -> (V3, f64) {
    let (mut x, mut y) = (((o & 255) as f64 - 128.0) / 127.0, ((o >> 8) as f64 - 128.0) / 127.0);
    let z = 1.0 - x.abs() - y.abs();
    let t = (-z).max(0.0);
    x += if x >= 0.0 { -t } else { t };
    y += if y >= 0.0 { -t } else { t };
    let l = hyp3(x, y, z);
    ([x, y, z], if l == 0.0 { 1.0 } else { l })
}
/// the place of the texture that belongs to a point of a triangle: `uvo` is the origin and the size of the uv's range
fn uv_at(m: &Mesh, t: &[u32], w: V3, uvo: [f64; 4]) -> [f64; 2] {
    [0, 1].map(|a| mix(w, [t[0], t[1], t[2]].map(|v| m.uv(v)[a] as f64)) / 65535.0 * uvo[2 + a] + uvo[a])
}

/// samples of a mesh's triangles: at least `min` a triangle, about one for each (cell / 2)^2 of area
pub fn sample_mesh(m: &Mesh, t: &[u32], uvo: [f64; 4], tex: &Tex, cell: f64, min: usize, seed: u32, opaque: bool) -> Ctx {
    let mut c = Ctx::default();
    let mut r = Rng::new(seed);
    let per = (cell / 2.0) * (cell / 2.0);
    for t in t.chunks_exact(3) {
        let p = [m.at(t[0]), m.at(t[1]), m.at(t[2])];
        let area = len(cross(sub(p[1], p[0]), sub(p[2], p[0]))) / 2.0;
        let n = ((area / per).ceil().max(min as f64)).min(256.0) as usize;
        let first = c.s.len();
        let nv = [t[0], t[1], t[2]].map(|v| normal(m.oct(v)));
        for _ in 0..n {
            let w = weights(&mut r);
            let [u, v] = uv_at(m, t, w, uvo);
            let mut col = tex.at(u, v);
            if opaque {
                col[3] = 255.0;
            }
            let mut nn = [0f64; 3];
            for j in 0..3 {
                for a in 0..3 {
                    nn[a] += w[j] * nv[j].0[a] / nv[j].1;
                }
            }
            c.s.push([0, 1, 2].map(|a| mix(w, [p[0][a], p[1][a], p[2][a]])), area / n as f64, col, nn);
        }
        c.put([t[0], t[1], t[2]], first);
    }
    c
}

/// a stored uv's meaning in the store of the forest: the origin and the size of its range, and the number that is its end
pub struct UvRange {
    pub uvo: [f64; 4],
    pub umax: f64,
}
/// samples of a part of the forest's store: about two a triangle of mean area, at least one each
pub fn sample_part(m: &Mesh, t: &[u32], range: &UvRange, tex: &Tex, part: u32) -> Ctx {
    let mut c = Ctx::default();
    let mut r = Rng::new(1234 + part);
    let area: Vec<f64> = t.chunks_exact(3).map(|t| len(cross(sub(m.at(t[1]), m.at(t[0])), sub(m.at(t[2]), m.at(t[0])))) / 2.0).collect();
    let mean = if area.is_empty() { 1.0 } else { area.iter().fold(0.0, |s, a| s + a) / area.len() as f64 };
    for (t, area) in t.chunks_exact(3).zip(area) {
        let k = round(2.0 * area / mean).max(1.0) as usize;
        let p = [m.at(t[0]), m.at(t[1]), m.at(t[2])];
        let nv = [t[0], t[1], t[2]].map(|v| oct_vert(m.oct(v)));
        let first = c.s.len();
        for _ in 0..k {
            let w = weights(&mut r);
            let uv = [0, 1].map(|a| range.uvo[a] + mix(w, [t[0], t[1], t[2]].map(|v| m.uv(v)[a] as f64)) / range.umax * range.uvo[2 + a]);
            c.s.push([0, 1, 2].map(|a| mix(w, [p[0][a], p[1][a], p[2][a]])), area / k as f64, tex.at(uv[0], uv[1]), [0, 1, 2].map(|a| mix(w, [nv[0][a], nv[1][a], nv[2][a]])));
        }
        c.put([t[0], t[1], t[2]], first);
    }
    c
}

/// the coarsest level of a texture (texels a side) whose mean opacity on the mesh's surface is within 5 % of the finest's
pub fn cut_level(c: &Ctx, m: &Mesh, t: &[u32], uvo: [f64; 4], tex: &Tex) -> usize {
    let mut r = Rng::new(5);
    let mut at = vec![];
    for t in t.chunks_exact(3) {
        let area = c.on(t).fold(0.0, |s, i| s + c.s.0[i as usize].w);
        for _ in 0..8 {
            let uv = uv_at(m, t, weights(&mut r), uvo);
            at.push((uv, area / 8.0));
        }
    }
    let (mut w, mut h) = (tex.w, tex.h);
    let mut lv: Vec<f32> = tex.px.chunks_exact(4).map(|p| (p[3] as f64 / 255.0) as f32).collect();
    let (mut first, mut best) = (0.0, w);
    loop {
        let (mut sum, mut all) = (0f64, 0f64);
        for ([u, v], a) in &at {
            sum += a * lv[place(*v, h) * w + place(*u, w)] as f64;
            all += a;
        }
        let mean = sum / all;
        if first == 0.0 {
            first = mean;
        }
        if mean < 0.95 * first {
            return best;
        }
        best = w;
        if w < 8 || h < 8 {
            return best;
        }
        let half = w / 2;
        let mut n = vec![0f32; w * h / 4];
        for y in 0..h / 2 {
            for x in 0..half {
                let p = |a: usize, b: usize| lv[(2 * y + b) * w + 2 * x + a] as f64;
                n[y * half + x] = ((p(0, 0) + p(1, 0) + p(0, 1) + p(1, 1)) / 4.0) as f32;
            }
        }
        (lv, w, h) = (n, half, h / 2);
    }
}

/// a sample set reduced to a voxel grid of edge e: for each voxel the area times opacity (opacity 1), the middle, the mean
/// colour and the normal
pub fn reduce_samples(s: &Samples, lo: V3, e: f64) -> Samples {
    let mut acc: Ordered<(i32, i32, i32), [f64; 10]> = Ordered::default();
    for x in &s.0 {
        let wa = x.w * x.a;
        if wa <= 0.0 {
            continue;
        }
        let k = [0, 1, 2].map(|a| ((x.p[a] - lo[a]) / e).floor() as i32);
        let a = acc.entry((k[0], k[1], k[2]), || [0.0; 10]);
        let sg = if a[7] * x.n[0] + a[8] * x.n[1] + a[9] * x.n[2] < 0.0 { -1.0 } else { 1.0 };
        a[0] += wa;
        for j in 0..3 {
            a[1 + j] += wa * x.p[j];
            a[4 + j] += wa * x.c[j];
            a[7 + j] += sg * wa * x.n[j];
        }
    }
    let mut o = Samples::default();
    for (_, a) in acc.items {
        let l = hyp3(a[7], a[8], a[9]);
        let l = if l == 0.0 { 1.0 } else { l };
        o.push([a[1] / a[0], a[2] / a[0], a[3] / a[0]], a[0], [a[4] / a[0], a[5] / a[0], a[6] / a[0], 255.0], [a[7] / l, a[8] / l, a[9] / l]);
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn samples_hold_the_area_and_the_colour() {
        let (m, t) = crate::mesh::tests::sheet(10, 0.0);
        let tex = Tex { w: 2, h: 2, px: [[10, 20, 30, 255], [10, 20, 30, 255], [10, 20, 30, 0], [10, 20, 30, 0]].concat() };
        let c = sample_mesh(&m, &t, [0.0, 0.0, 65.535, 65.535], &tex, 0.01, 2, 1, false);
        let area: f64 = c.s.0.iter().map(|s| s.w).sum();
        let seen: f64 = c.s.0.iter().map(|s| s.w * s.a).sum();
        assert!((area - 0.04).abs() < 1e-9 && (seen / area - 0.5).abs() < 0.05, "{area} {seen}");
        assert_eq!(c.of_tris(&t).len(), c.s.len() as usize);
        let r = reduce_samples(&c.s, m.lo, 0.016);
        let kept: f64 = r.0.iter().map(|s| s.w * s.a).sum();
        assert!((kept - seen).abs() < 1e-9 && r.len() < c.s.len());
        assert!(cut_level(&c, &m, &t, [0.0, 0.0, 1.0, 1.0], &tex) == 2);
    }
}
