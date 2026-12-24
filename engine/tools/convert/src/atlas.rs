//! The pictures of a scanned mesh, ready to be cut into tiles (docs/convert.md "The textures of the rocks"): the colour, the
//! normal and the occlusion of its texture atlas at every level down to 4 x 4, one plain file a level.
//! - The atlas of a scan has empty places between its charts, black in most pictures. The triangles are drawn into the atlas, so
//!   what is under none is known: it takes the mean of what is round it. A level is the mean of the texels that hold a surface.
//! - The normal is that of the source surface in the model's space: the mesh's normal at the texel with the scan's normal map on
//!   it. So a coarse level of the mesh, whose own normals are smooth, still shows the relief of the source.
//! - Where the finest texels are shown the mesh is at its source, so the scan's own map, in the frame of the surface, is nearer
//!   and smaller there. Its two finest levels are written too.
use crate::gltf::Gltf;
use crate::num::*;
use crate::tree::Res;
use rayon::prelude::*;
use std::path::{Path, PathBuf};

/// a square picture, `C` channels a texel, and how much of the texel holds a surface (255: all of it)
pub struct Img<const C: usize> {
    pub n: usize,
    pub px: Vec<[u8; C]>,
    pub cover: Vec<u8>,
}
/// how the texels of a picture are averaged
#[derive(Clone, Copy, PartialEq)]
pub enum Mean {
    /// gamma-encoded colour: in linear light
    Light,
    /// a direction: the mean is made a unit again
    Way,
    /// a plain number
    Plain,
}
/// a component of a unit vector as a byte
fn byte(x: f64) -> u8 {
    (128.0 + 127.5 * x).round().clamp(0.0, 255.0) as u8
}
struct Sum<const C: usize> {
    s: [f32; C],
    w: f32,
}
struct Coder {
    mean: Mean,
    light: Vec<f32>,
}
impl Coder {
    fn new(mean: Mean) -> Coder {
        Coder { mean, light: (0..256).map(|i| (i as f32 / 255.0).powf(2.2)).collect() }
    }
    fn add<const C: usize>(&self, t: &mut Sum<C>, p: [u8; C], w: f32) {
        for k in 0..C {
            t.s[k] += w * if self.mean == Mean::Light { self.light[p[k] as usize] } else { p[k] as f32 };
        }
        t.w += w;
    }
    fn end<const C: usize>(&self, t: Sum<C>) -> [u8; C] {
        let m = t.s.map(|x| x / t.w.max(1e-9));
        match self.mean {
            Mean::Light => m.map(|x| (x.powf(1.0 / 2.2) * 255.0).round() as u8),
            Mean::Plain => m.map(|x| x.round() as u8),
            Mean::Way => {
                let v = m.map(|x| (x as f64 - 128.0) / 127.5);
                let l = v.iter().map(|x| x * x).sum::<f64>().sqrt().max(1e-9);
                v.map(|x| byte(x / l))
            }
        }
    }
}
impl<const C: usize> Img<C> {
    /// the texels round the charts, `turns` rings: each the mean of its neighbours that hold a surface
    fn grow(&mut self, turns: usize, c: &Coder) {
        let n = self.n;
        for _ in 0..turns {
            let add: Vec<(usize, [u8; C])> = (0..n)
                .into_par_iter()
                .flat_map_iter(|y| {
                    let (px, cover) = (&self.px, &self.cover);
                    let line = &cover[y * n..(y + 1) * n];
                    (0..n).filter(move |&x| line[x] == 0).filter_map(move |x| {
                        let mut t = Sum { s: [0.0; C], w: 0.0 };
                        for v in y.saturating_sub(1)..(y + 2).min(n) {
                            for u in x.saturating_sub(1)..(x + 2).min(n) {
                                if cover[v * n + u] > 0 {
                                    c.add(&mut t, px[v * n + u], 1.0);
                                }
                            }
                        }
                        (t.w > 0.0).then(|| (y * n + x, c.end(t)))
                    })
                })
                .collect();
            for (i, p) in add {
                self.px[i] = p;
                self.cover[i] = 1; // (a surface, but of no weight to speak of in the coarser levels)
            }
        }
    }
    fn half(&self, c: &Coder) -> Img<C> {
        let (n, h) = (self.n, self.n / 2);
        let (px, cover) = (0..h * h)
            .into_par_iter()
            .with_min_len(1 << 14)
            .map(|i| {
                let (x, y) = (i % h * 2, i / h * 2);
                let (mut t, mut w) = (Sum { s: [0.0; C], w: 0.0 }, 0u32);
                for at in [y * n + x, y * n + x + 1, (y + 1) * n + x, (y + 1) * n + x + 1] {
                    c.add(&mut t, self.px[at], self.cover[at] as f32);
                    w += self.cover[at] as u32;
                }
                if w == 0 {
                    ([0; C], 0)
                } else {
                    (c.end(t), w.div_ceil(4) as u8)
                }
            })
            .unzip();
        Img { n: h, px, cover }
    }
    /// what holds no surface takes the coarser level's texels, smoothly
    fn fill(&mut self, up: &Img<C>) {
        let (n, h) = (self.n, up.n);
        self.px.par_chunks_mut(n).zip(self.cover.par_chunks(n)).enumerate().for_each(|(y, (line, cover))| {
            let v = ((y as f32 + 0.5) / 2.0 - 0.5).clamp(0.0, (h - 1) as f32);
            let (v0, fv) = (v as usize, v.fract());
            for x in (0..n).filter(|&x| cover[x] == 0) {
                let u = ((x as f32 + 0.5) / 2.0 - 0.5).clamp(0.0, (h - 1) as f32);
                let (u0, fu) = (u as usize, u.fract());
                let at = |a: usize, b: usize| up.px[(v0 + b).min(h - 1) * h + (u0 + a).min(h - 1)];
                let (p, q, r, s) = (at(0, 0), at(1, 0), at(0, 1), at(1, 1));
                line[x] = std::array::from_fn(|k| {
                    let (a, b) = (p[k] as f32 * (1.0 - fu) + q[k] as f32 * fu, r[k] as f32 * (1.0 - fu) + s[k] as f32 * fu);
                    (a * (1.0 - fv) + b * fv).round() as u8
                });
            }
        });
    }
    /// the `keep` finest levels down to 4 x 4, each filled, into <at>.<level>.npy (numpy's plain format)
    pub fn levels(mut self, at: &Path, mean: Mean, keep: usize) -> Res<usize> {
        let c = Coder::new(mean);
        self.grow(4, &c);
        let mut all = vec![self];
        while all[all.len() - 1].n > 1 {
            all.push(all[all.len() - 1].half(&c));
        }
        for l in (0..all.len() - 1).rev() {
            let (fine, coarse) = all.split_at_mut(l + 1);
            fine[l].fill(&coarse[0]);
        }
        all.retain(|x| x.n >= 4);
        all.truncate(keep);
        for (l, x) in all.iter().enumerate() {
            let mut h = format!("{{'descr': '|u1', 'fortran_order': False, 'shape': ({}, {}, {C}), }}", x.n, x.n);
            while (h.len() + 11) % 64 != 0 {
                h.push(' ');
            }
            h.push('\n');
            let mut b = b"\x93NUMPY\x01\x00".to_vec();
            b.extend((h.len() as u16).to_le_bytes());
            b.extend(h.as_bytes());
            let p = PathBuf::from(format!("{}.{l}.npy", at.display()));
            let write = |p: &Path| -> std::io::Result<()> {
                use std::io::Write;
                let mut f = std::fs::File::create(p)?;
                f.write_all(&b)?;
                f.write_all(x.px.as_flattened())
            };
            write(&p).map_err(|e| format!("{}: {e}", p.display()))?;
        }
        Ok(all.len())
    }
}

/// the first `C` channels of a square PNG file, a row at a time
pub fn png<const C: usize>(p: &Path) -> Res<(usize, Vec<[u8; C]>)> {
    let bad = |s: String| -> Box<dyn std::error::Error + Send + Sync> { format!("{}: {s}", p.display()).into() };
    let mut d = png::Decoder::new(std::io::BufReader::new(std::fs::File::open(p).map_err(|e| bad(e.to_string()))?));
    d.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut r = d.read_info().map_err(|e| bad(e.to_string()))?;
    let (w, h) = (r.info().width as usize, r.info().height as usize);
    if w != h || !w.is_power_of_two() || w < 8 {
        return Err(bad(format!("{w} x {h} texels: a square of a power of two is needed")));
    }
    let have = r.output_color_type().0.samples();
    let mut px = Vec::with_capacity(w * w);
    while let Some(row) = r.next_row().map_err(|e| bad(e.to_string()))? {
        // (a grey picture gives its one channel to all)
        px.extend(row.data().chunks_exact(have).map(|t| std::array::from_fn::<u8, C, _>(|k| t[if have < C { 0 } else { k }])));
    }
    if px.len() != w * w {
        return Err(bad("it ends early".into()));
    }
    Ok((w, px))
}

/// one triangle in the atlas: its corners in uv, and what the normal of a texel takes from it
struct Tri {
    uv: [[f64; 2]; 3],
    nrm: [V3; 3],
    /// the edges to the second and the third corner
    e: [V3; 2],
}
/// The triangles of the mesh drawn into its atlas of `n` texels a side: `at` gives each texel's bytes from its triangle, the
/// weights of the corners and the texel's index. Where charts overlap the triangle that is later in the file stays
fn draw<const C: usize>(tri: &[Tri], n: usize, at: impl Fn(&Tri, [f64; 3], usize) -> [u8; C] + Sync) -> Img<C> {
    const BAND: usize = 64;
    let bands = n.div_ceil(BAND);
    let row = |v: f64| ((v * n as f64).floor().clamp(0.0, (n - 1) as f64)) as usize;
    let mut by: Vec<Vec<u32>> = vec![vec![]; bands];
    for (i, t) in tri.iter().enumerate() {
        let (lo, hi) = t.uv.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), u| (l.min(u[1]), h.max(u[1])));
        for list in &mut by[row(lo) / BAND..=row(hi) / BAND] {
            list.push(i as u32);
        }
    }
    let mut o = Img { n, px: vec![[0; C]; n * n], cover: vec![0; n * n] };
    o.px.par_chunks_mut(n * BAND).zip(o.cover.par_chunks_mut(n * BAND)).zip(&by).enumerate().for_each(|(b, ((px, cover), list))| {
        let (top, rows) = (b * BAND, px.len() / n);
        for &i in list {
            let t = &tri[i as usize];
            let p = t.uv.map(|u| [u[0] * n as f64 - 0.5, u[1] * n as f64 - 0.5]);
            let area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0]);
            if area == 0.0 || !area.is_finite() {
                continue;
            }
            let span = |k: usize, max: usize| {
                let (l, h) = p.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), q| (l.min(q[k]), h.max(q[k])));
                (l.ceil().max(0.0) as usize, (h.floor().min(max as f64 - 1.0) + 1.0).max(0.0) as usize)
            };
            let ((x0, x1), (y0, y1)) = (span(0, n), span(1, n));
            for y in y0.max(top)..y1.min(top + rows) {
                for x in x0..x1 {
                    let edge = |a: [f64; 2], b: [f64; 2]| ((b[0] - a[0]) * (y as f64 - a[1]) - (b[1] - a[1]) * (x as f64 - a[0])) / area;
                    let w = [edge(p[1], p[2]), edge(p[2], p[0]), edge(p[0], p[1])];
                    if w.iter().all(|&x| x >= -1e-9) {
                        let k = (y - top) * n + x;
                        px[k] = at(t, w, y * n + x);
                        cover[k] = 255;
                    }
                }
            }
        }
    });
    o
}
/// The normal of a texel: the corners' normals mixed, and the map's slope (GL: green points up the picture, v goes down it) in the
/// frame that the triangle's uv gives, as mesh.shade.ts `bumped` makes it from the screen's derivatives
fn bumped(t: &Tri, w: [f64; 3], b: [u8; 2]) -> V3 {
    let n = unit([0, 1, 2].map(|k| (0..3).map(|c| t.nrm[c][k] * w[c]).sum()));
    let d = |c: usize| [t.uv[c][0] - t.uv[0][0], t.uv[c][1] - t.uv[0][1]];
    let (d1, d2, p2, p1) = (d(1), d(2), cross(t.e[1], n), cross(n, t.e[0]));
    let s = if dot(t.e[0], p2) >= 0.0 { 1.0 } else { -1.0 };
    let mix = |a: f64, b: f64| [0, 1, 2].map(|k| (p2[k] * a + p1[k] * b) * s);
    let (tt, tb) = (mix(d1[0], d2[0]), mix(d1[1], d2[1]));
    let inv = 1.0 / dot(tt, tt).max(dot(tb, tb)).max(1e-60).sqrt();
    let [x, y] = b.map(|x| (x as f64 - 128.0) / 127.5);
    let z = (1.0 - x * x - y * y).max(0.05).sqrt();
    unit([0, 1, 2].map(|k| (tt[k] * x - tb[k] * y) * inv + n[k] * z))
}

/// the mean of `of` a texel's value over the texels of the charts, by channel
fn tally<const C: usize>(i: &Img<C>, of: impl Fn(u8) -> f64) -> [f64; C] {
    let mut o = [[0u64; 256]; C];
    for (p, _) in i.px.iter().zip(&i.cover).filter(|(_, &c)| c > 0) {
        (0..C).for_each(|k| o[k][p[k] as usize] += 1);
    }
    o.map(|l| (0..256).map(|v| of(v as u8) * l[v] as f64).sum::<f64>() / l.iter().sum::<u64>().max(1) as f64)
}

pub struct AtlasJob {
    pub mesh: PathBuf,
    pub out: PathBuf,
    pub colour: PathBuf,
    pub normal: PathBuf,
    /// occlusion in its first channel
    pub open: Option<PathBuf>,
}
fn triangles(p: &Path) -> Res<Vec<Tri>> {
    let g = Gltf::open(p)?;
    let mut o = vec![];
    for q in &g.prims {
        let a = g.arrays(q)?;
        let at: Vec<V3> = a.pos.iter().map(|&x| q.place(x)).collect();
        let flat = |t: &[u32]| cross(sub(at[t[1] as usize], at[t[0] as usize]), sub(at[t[2] as usize], at[t[0] as usize]));
        // a file without normals: the mean of the triangles round a vertex, by their area
        let nrm: Vec<V3> = match &a.nrm {
            Some(l) => l.iter().map(|&x| q.turn(x)).collect(),
            None => {
                let mut l = vec![[0.0; 3]; at.len()];
                for t in a.idx.chunks_exact(3) {
                    let f = flat(t);
                    t.iter().for_each(|&i| (0..3).for_each(|k| l[i as usize][k] += f[k]));
                }
                l.into_iter().map(unit).collect()
            }
        };
        o.par_extend(a.idx.par_chunks_exact(3).map(|t| {
            let i = [0, 1, 2].map(|k| t[k] as usize);
            Tri { uv: i.map(|k| a.uv[k].map(|x| x as f64)), nrm: i.map(|k| nrm[k]), e: [sub(at[i[1]], at[i[0]]), sub(at[i[2]], at[i[0]])] }
        }));
    }
    Ok(o)
}
pub fn build(job: &AtlasJob) -> Res<()> {
    let t0 = std::time::Instant::now();
    let tri = triangles(&job.mesh)?;
    std::fs::create_dir_all(&job.out)?;
    let say = |what: &str, n: usize| eprintln!("{what} {n} at {:.1} s", t0.elapsed().as_secs_f64());
    say("triangles", tri.len());
    // the figures of the piece for the index of its pictures
    let (area, wide) = tri.iter().fold((0.0, 0.0), |(a, w), t| {
        let d = |k: usize| [t.uv[k][0] - t.uv[0][0], t.uv[k][1] - t.uv[0][1]];
        let (p, q) = (d(1), d(2));
        (a + len(cross(t.e[0], t.e[1])), w + (p[0] * q[1] - p[1] * q[0]).abs())
    });
    let mut fig = format!("\"side\":{}", (area / wide.max(1e-30)).sqrt());
    {
        let (n, map) = png::<2>(&job.normal)?;
        let i = draw(&tri, n, |t, w, k| bumped(t, w, map[k]).map(byte));
        draw(&tri, n, |_, _, k| map[k]).levels(&job.out.join("t"), Mean::Plain, 2)?;
        drop(map);
        say("the empty share of the atlas in thousandths:", i.cover.par_iter().filter(|&&c| c == 0).count() * 1000 / (n * n));
        i.levels(&job.out.join("n"), Mean::Way, usize::MAX)?;
        say("normal", n);
    }
    {
        let (n, map) = png::<3>(&job.colour)?;
        let i = draw(&tri, n, |_, _, k| map[k]);
        let m = tally(&i, |v| (v as f64 / 255.0).powf(2.2));
        fig += &format!(",\"colour\":{n},\"mean\":[{:.5},{:.5},{:.5}]", m[0], m[1], m[2]);
        i.levels(&job.out.join("c"), Mean::Light, usize::MAX)?;
        say("colour", n);
    }
    if let Some(p) = &job.open {
        let (n, map) = png::<2>(p)?;
        let i = draw(&tri, n, |_, _, k| map[k]);
        let m = tally(&i, |v| v as f64 / 255.0);
        fig += &format!(",\"open\":{:.4},\"second\":{:.4}", m[0], m[1]);
        Img { n, px: i.px.into_par_iter().map(|p| [p[0]]).collect(), cover: i.cover }.levels(&job.out.join("o"), Mean::Plain, usize::MAX)?;
        say("occlusion", n);
    }
    std::fs::write(job.out.join("atlas.json"), format!("{{{fig}}}\n"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// a square of the xz plane that looks up, its uv the whole atlas or half of it
    fn square(size: f64) -> Vec<Tri> {
        let at = |i: usize| [(i & 1) as f64, 0.0, (i >> 1) as f64];
        [[0usize, 2, 1], [1, 2, 3]]
            .iter()
            .map(|t| Tri { uv: t.map(|i| [at(i)[0] * size, at(i)[2] * size]), nrm: [[0.0, 1.0, 0.0]; 3], e: [sub(at(t[1]), at(t[0])), sub(at(t[2]), at(t[0]))] })
            .collect()
    }
    #[test]
    fn a_flat_map_gives_the_mesh_normal_and_a_slope_leans_with_u_and_against_v() {
        let t = square(1.0);
        let near = |a: V3, b: V3| assert!(len(sub(a, b)) < 0.02, "{a:?} {b:?}");
        for s in &t {
            near(bumped(s, [0.3, 0.3, 0.4], [128, 128]), [0.0, 1.0, 0.0]);
            near(bumped(s, [0.3, 0.3, 0.4], [128 + 64, 128]), [0.502, 0.865, 0.0]);
            near(bumped(s, [0.3, 0.3, 0.4], [128, 128 + 64]), [0.0, 0.865, -0.502]);
        }
    }
    #[test]
    fn every_texel_of_the_chart_is_drawn_and_the_empty_ones_take_the_colour_round_them() {
        let i = draw(&square(0.5), 64, |_, _, _| [200u8]);
        assert_eq!(i.cover.iter().filter(|&&c| c == 255).count(), 32 * 32);
        let d = std::env::temp_dir().join(format!("atlas{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert_eq!(i.levels(&d.join("x"), Mean::Plain, usize::MAX).unwrap(), 5);
        for l in 0..5 {
            let b = std::fs::read(d.join(format!("x.{l}.npy"))).unwrap();
            let n = 64usize >> l;
            assert!(b.len() % 64 == (n * n) % 64 && b[b.len() - n * n..].iter().all(|&x| x == 200), "level {l}");
        }
        std::fs::remove_dir_all(d).unwrap();
    }
}
