//! Voxel clusters (tools/b3/voxel.ts): the source is sampled once, and every voxel level is made from those samples.
//! A voxel is an edge of step x 2^s. A brick holds 4 x 4 x 4 of them. The layout of the bytes: docs/scene.md.
use crate::cover::{fit_level, true_cover, RING};
use crate::geom::*;
use crate::mesh::*;
use crate::num::*;

/// the bricks (16 B each), then the voxels (4 B each) of a voxel cluster, as the page holds them
#[derive(Clone)]
pub struct Vox {
    pub bytes: Vec<u8>,
    pub bricks: usize,
    pub s: i32,
}
impl Vox {
    pub fn brick_bytes(&self) -> usize {
        self.bricks * 16
    }
    pub fn voxels(&self) -> usize {
        (self.bytes.len() - self.brick_bytes()) / 4
    }
    #[inline]
    pub fn word(&self, at: usize) -> u32 {
        u32::from_le_bytes(self.bytes[at..at + 4].try_into().unwrap())
    }
}

/// points of a surface: place (m), area (m^2) times opacity, colour (0..255), normal
pub trait Smp: Sync {
    fn p(&self, i: u32) -> V3;
    fn wa(&self, i: u32) -> f64;
    fn rgb(&self, i: u32) -> V3;
    fn n(&self, i: u32) -> V3;
}
#[derive(Clone, Copy)]
pub struct Sample {
    pub p: V3,
    pub w: f64,
    pub a: f64,
    pub c: V3,
    pub n: V3,
}
#[derive(Default)]
pub struct Samples(pub Vec<Sample>);
impl Samples {
    pub fn push(&mut self, p: V3, w: f64, c: [f64; 4], n: V3) {
        self.0.push(Sample { p, w, a: c[3] / 255.0, c: [c[0], c[1], c[2]], n });
    }
    pub fn len(&self) -> u32 {
        self.0.len() as u32
    }
}
impl Smp for Samples {
    #[inline]
    fn p(&self, i: u32) -> V3 {
        self.0[i as usize].p
    }
    #[inline]
    fn wa(&self, i: u32) -> f64 {
        self.0[i as usize].w * self.0[i as usize].a
    }
    #[inline]
    fn rgb(&self, i: u32) -> V3 {
        self.0[i as usize].c
    }
    #[inline]
    fn n(&self, i: u32) -> V3 {
        self.0[i as usize].n
    }
}

/// the samples of a part, and which of them lie on each source triangle (by its three vertices): first, count
#[derive(Default)]
pub struct Ctx {
    pub s: Samples,
    pub of: Map<[u32; 3], (u32, u32)>,
    /// the source triangle of each triangle's first sample
    pub first: Map<u32, [u32; 3]>,
}
impl Ctx {
    pub fn put(&mut self, t: [u32; 3], first: u32) {
        self.of.insert(t, (first, self.s.len() - first));
        self.first.insert(first, t);
    }
    pub fn on(&self, t: &[u32]) -> std::ops::Range<u32> {
        let (a, n) = self.of.get(&[t[0], t[1], t[2]]).copied().unwrap_or((0, 0));
        a..a + n
    }
    pub fn of_tris(&self, t: &[u32]) -> Vec<u32> {
        t.chunks_exact(3).flat_map(|t| self.on(t)).collect()
    }
}

/// how a voxel's coverage comes from the surface in it: scattered evenly, whole (a closed surface), or by the share of the
/// voxel's faces that a closed surface covers
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Solid {
    No,
    Whole,
    Share,
}
pub struct VoxPart {
    pub vox: Vox,
    pub smp: Vec<u32>,
}
/// how voxels are cut into clusters, and the grid they lie on
#[derive(Clone, Copy)]
pub struct Grid {
    pub lo: V3,
    pub step: f64,
    /// the most bricks of a voxel cluster
    pub bricks: usize,
}
/// the most bricks of a voxel cluster where an asset names no other
pub const BRICKS: usize = 32;
const K: u64 = 1 << 16;
#[inline]
fn cell_key(p: V3, lo: V3, inv: f64) -> u64 {
    let v = [0, 1, 2].map(|a| ((p[a] - lo[a]) * inv).floor().max(0.0) as u64);
    (v[0] * K + v[1]) * K + v[2]
}

/// The voxels of a sample set at the edge step x 2^s, cut into clusters of at most `bricks` bricks (Morton order).
/// fine: with s above it, a voxel's coverage is measured on the columns of edge step x 2^fine through it (the mean of the
/// three axes), so content that lies in clumps keeps the gaps between them
pub fn voxelize<S: Smp + ?Sized>(smp: &S, idx: &[u32], s: i32, g: Grid, solid: Solid, fine: i32) -> Vec<VoxPart> {
    let Grid { lo, step, bricks: max_bricks } = g;
    let v = step * exp2i(s);
    let inv = 1.0 / v;
    let cols = s > fine && solid == Solid::No;
    let (fi, nf) = (1.0 / (step * exp2i(fine)), 1i64 << (s - fine).max(0));
    // the samples by voxel, the voxels in the order of their first sample
    let mut keys: Vec<u64> = vec![];
    let mut count: Vec<u32> = vec![];
    let vid: Vec<u32> = {
        let mut at: Map<u64, u32> = Map::default();
        idx.iter()
            .map(|&i| {
                let n = keys.len() as u32;
                let k = cell_key(smp.p(i), lo, inv);
                let e = *at.entry(k).or_insert(n);
                if e == n {
                    keys.push(k);
                    count.push(0);
                }
                count[e as usize] += 1;
                e
            })
            .collect()
    };
    let mut first = vec![0u32; keys.len() + 1];
    for i in 0..keys.len() {
        first[i + 1] = first[i] + count[i];
    }
    let mut list = vec![0u32; idx.len()];
    {
        let mut fill = first.clone();
        for (j, &e) in vid.iter().enumerate() {
            list[fill[e as usize] as usize] = idx[j];
            fill[e as usize] += 1;
        }
    }
    drop(vid);
    struct Brick {
        b: [u32; 3],
        /// bit, word, voxel
        vox: Vec<(u32, u32, u32)>,
    }
    let mut at: Map<u64, u32> = Map::default();
    let mut bricks: Vec<Brick> = vec![];
    let dense = cols && nf <= 256;
    let mut table = vec![0f64; if dense { (3 * nf * nf) as usize } else { 0 }];
    let mut used: Vec<u32> = vec![];
    for (e, &key) in keys.iter().enumerate() {
        let mine = &list[first[e] as usize..first[e + 1] as usize];
        let (mut area, mut c, mut n) = (0f64, [0f64; 3], [0f64; 3]);
        let (mut pp, mut nn, mut qq) = ([0f64; 3], [0f64; 3], [0f64; 3]);
        let mut sparse: Ordered<u64, f64> = Ordered::default();
        for &i in mine {
            let (wa, rgb, d) = (smp.wa(i), smp.rgb(i), smp.n(i));
            area += wa;
            for a in 0..3 {
                c[a] += wa * rgb[a];
            }
            if solid == Solid::Share {
                for a in 0..3 {
                    let x = d[a] * wa;
                    pp[a] += d[a].abs() * wa;
                    nn[a] += x;
                    qq[a] += x * x;
                }
            }
            if cols && wa != 0.0 {
                let p = smp.p(i);
                let u = [0, 1, 2].map(|a| (((p[a] - lo[a]) * fi).floor() as i64).rem_euclid(nf));
                for a in 0..3 {
                    let k = (a as i64 * nf + u[(a + 1) % 3]) * nf + u[(a + 2) % 3];
                    if dense {
                        let t = &mut table[k as usize];
                        if *t == 0.0 {
                            used.push(k as u32);
                        }
                        *t += wa;
                    } else {
                        *sparse.entry(k as u64, || 0.0) += wa;
                    }
                }
            }
            // normals of two-sided leaves: added with the sign that agrees with the sum so far
            let sg = if n[0] * d[0] + n[1] * d[1] + n[2] * d[2] < 0.0 { -1.0 } else { 1.0 };
            for a in 0..3 {
                n[a] += sg * wa * d[a];
            }
        }
        let cov = match solid {
            Solid::Share => {
                // the sum of a few samples' normals is not zero by chance: their own squares are taken off
                let net = [0, 1, 2].map(|a| (nn[a] * nn[a] - qq[a]).max(0.0).sqrt());
                let most = net[0].max(net[1]).max(net[2]).max((net[0] + pp[0] + net[2] + pp[2]) / 4.0);
                (most / (v * v)).min(1.0)
            }
            Solid::Whole => 1.0,
            Solid::No if cols => {
                let mut open = 0f64;
                if dense {
                    for &k in &used {
                        open += 1.0 - (-0.5 * table[k as usize] * fi * fi).exp();
                        table[k as usize] = 0.0;
                    }
                    used.clear();
                } else {
                    for (_, a) in &sparse.items {
                        open += 1.0 - (-0.5 * a * fi * fi).exp();
                    }
                }
                open / (3 * nf * nf) as f64
            }
            Solid::No => 1.0 - (-0.5 * area / (v * v)).exp(),
        };
        let c4 = round(cov * 15.0);
        if c4 < 1.0 {
            continue;
        }
        let p = [(key >> 32) as u32, (key >> 16) as u32 & 0xffff, key as u32 & 0xffff];
        let rgb = [c[0] / area, c[1] / area, c[2] / area];
        let o = oct_enc(if n[0] != 0.0 || n[1] != 0.0 || n[2] != 0.0 { n } else { [0.0, 1.0, 0.0] }, 6);
        let word =
            ((round(rgb[0] / 255.0 * 31.0) as u32) << 11) | ((round(rgb[1] / 255.0 * 63.0) as u32) << 5) | round(rgb[2] / 255.0 * 31.0) as u32 | (o[0] << 16) | (o[1] << 22) | ((c4 as u32) << 28);
        let b = p.map(|x| x >> 2);
        let nb = bricks.len() as u32;
        let k = *at.entry(((b[0] as u64) << 32) | ((b[1] as u64) << 16) | b[2] as u64).or_insert(nb);
        if k == nb {
            bricks.push(Brick { b, vox: vec![] });
        }
        bricks[k as usize].vox.push(((p[0] & 3) + 4 * (p[1] & 3) + 16 * (p[2] & 3), word, e as u32));
    }
    if bricks.is_empty() {
        return vec![];
    }
    let mx = bricks.iter().map(|b| b.b[0].max(b.b[1]).max(b.b[2])).max().unwrap().max(1) as f64;
    bricks.sort_by_cached_key(|b| {
        let q = b.b.map(|x| (x as f64 / mx * 1023.0).floor() as i32);
        morton3(q[0], q[1], q[2])
    });
    let per = bricks.len().div_ceil(bricks.len().div_ceil(max_bricks));
    bricks
        .chunks(per)
        .map(|bs| {
            let nv: usize = bs.iter().map(|b| b.vox.len()).sum();
            assert!(nv <= 65535, "a voxel cluster with more than 65535 voxels");
            let mut head: Vec<u8> = Vec::with_capacity(bs.len() * 16 + nv * 4);
            let mut words: Vec<u8> = Vec::with_capacity(nv * 4);
            let mut own = vec![];
            let mut before = 0u32;
            for b in bs {
                let mut order: Vec<(u32, u32)> = b.vox.iter().map(|x| (x.0, x.1)).collect();
                order.sort_unstable();
                let o = b.b.map(|c| (c * 4) << s);
                assert!(o.iter().all(|&c| c <= 65535), "a brick corner {o:?} beyond the grid");
                let mask = order.iter().fold(0u64, |m, x| m | (1 << x.0));
                for w in [o[0] | (o[1] << 16), o[2] | (before << 16), mask as u32, (mask >> 32) as u32] {
                    head.extend(w.to_le_bytes());
                }
                for x in &order {
                    words.extend(x.1.to_le_bytes());
                }
                before += order.len() as u32;
                for x in &b.vox {
                    own.extend_from_slice(&list[first[x.2 as usize] as usize..first[x.2 as usize + 1] as usize]);
                }
            }
            head.extend(words);
            VoxPart { vox: Vox { bytes: head, bricks: bs.len(), s }, smp: own }
        })
        .collect()
}

/// The groups of one voxel level (edge step x 2^s) as sample lists: a grid cell that several groups reach goes whole to the
/// group with the most area in it, so no cell is written twice. A group keeps its lists where it would lose all of them
pub fn own_cells<S: Smp + ?Sized>(smp: &S, groups: Vec<Vec<u32>>, s: i32, g: Grid) -> Vec<Vec<u32>> {
    let inv = 1.0 / (g.step * exp2i(s));
    let mut own: Map<u64, (u32, f64)> = Map::default();
    for (gi, l) in groups.iter().enumerate() {
        let mut mine: Ordered<u64, f64> = Ordered::default();
        for &i in l {
            *mine.entry(cell_key(smp.p(i), g.lo, inv), || 0.0) += smp.wa(i);
        }
        for (k, a) in mine.items {
            let o = own.entry(k).or_insert((gi as u32, a));
            if a > o.1 {
                *o = (gi as u32, a);
            }
        }
    }
    let mut out: Vec<Vec<u32>> = groups.iter().map(|_| vec![]).collect();
    for l in &groups {
        for &i in l {
            out[own[&cell_key(smp.p(i), g.lo, inv)].0 as usize].push(i);
        }
    }
    out.into_iter().zip(groups).map(|(l, g)| if l.is_empty() { g } else { l }).collect()
}

/// A voxel group: the members' samples at the smallest s whose error is above the members' and whose bytes are at most half
/// the members'. Solid::Share: the coverages are then fitted to the outline of the group's source triangles. A triangle
/// belongs to the group that holds its first sample. Returns the clusters, the error and s
pub fn voxel_group(ctx: &Ctx, m: &Mesh, d: &Dag, mem: &[u32], solid: Solid, err_per_voxel: f64, bricks: usize) -> Option<(Vec<VoxPart>, f64, i32)> {
    let idx = unique(mem.iter().flat_map(|&c| d.c[c as usize].smp.iter().copied()));
    if idx.is_empty() {
        return None;
    }
    let g = Grid { lo: m.lo, step: m.step, bricks };
    let bytes = d.bytes(mem);
    let max_err = mem.iter().map(|&c| d.c[c as usize].own_err).fold(f64::NEG_INFINITY, f64::max);
    let mut s = ((max_err * 1.0001 / (err_per_voxel * m.step)).log2() + 1e-9).ceil().max(0.0) as i32;
    if err_per_voxel * m.step * exp2i(s) <= max_err {
        s += 1;
    }
    while s < 16 {
        let mut prods = voxelize(&ctx.s, &idx, s, g, solid, s);
        let b: usize = prods.iter().map(|p| 64 + p.vox.bytes.len()).sum();
        if !prods.is_empty() && (b as f64 <= bytes as f64 * 0.5 || (prods.len() == 1 && prods[0].vox.bricks <= 2)) {
            let e = m.step * exp2i(s);
            if solid == Solid::Share {
                let tri: Vec<f64> = idx.iter().filter_map(|i| ctx.first.get(i)).flat_map(|t| t.iter().flat_map(|&v| m.at(v))).collect();
                let size = (0..3)
                    .map(|a| {
                        let (mut l, mut h) = (f64::INFINITY, f64::NEG_INFINITY);
                        for x in tri.iter().skip(a).step_by(3) {
                            l = l.min(*x);
                            h = h.max(*x);
                        }
                        h - l
                    })
                    .fold(f64::NEG_INFINITY, f64::max);
                // a group that is thin and long keeps its shares
                if size > 0.0 && size < 400.0 * e {
                    let ring: Vec<_> = RING.iter().step_by(2).copied().collect();
                    let tri: Vec<f32> = tri.iter().map(|&x| x as f32).collect();
                    let truth = true_cover(&tri, (e / 6.0).max(size / 1000.0), &ring);
                    if truth.iter().all(|&x| x > 0.0) {
                        let mut v: Vec<&mut Vox> = prods.iter_mut().map(|p| &mut p.vox).collect();
                        fit_level(&mut v, m.lo, m.step, &truth, &ring, 3);
                    }
                }
            }
            return Some((prods, err_per_voxel * m.step * exp2i(s), s));
        }
        s += 1;
    }
    None
}

/// each sample of a group goes to the product triangle nearest it
pub fn partition_samples(m: &Mesh, smp: &[u32], s: &Samples, prods: &[Vec<u32>]) -> Vec<Vec<u32>> {
    let mut out: Vec<Vec<u32>> = prods.iter().map(|_| vec![]).collect();
    let mut tris = vec![];
    let mut owner = vec![];
    for (k, t) in prods.iter().enumerate() {
        tris.extend(m.tris(t));
        owner.resize(tris.len(), k);
    }
    if tris.is_empty() {
        return out;
    }
    let g = TriGrid::new(tris);
    for &i in smp {
        out[owner[g.nearest(s.p(i)) as usize]].push(i);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn voxels_hold_every_sample_and_their_coverage() {
        let mut r = Rng::new(5);
        let mut s = Samples::default();
        for _ in 0..5000 {
            s.push([r.next(), r.next() * 0.5, r.next()], 1e-2, [100.0, 200.0, 50.0, 255.0], [0.0, 1.0, 0.0]);
        }
        let idx: Vec<u32> = (0..5000).collect();
        let v = voxelize(&s, &idx, 6, Grid { lo: [0.0; 3], step: 0.001, bricks: 32 }, Solid::No, 6);
        let mut all: Vec<u32> = v.iter().flat_map(|p| p.smp.iter().copied()).collect();
        all.sort();
        assert_eq!(all, idx);
        for p in &v {
            assert!(p.vox.bricks <= 32 && p.vox.s == 6);
            let mut n = 0;
            for b in 0..p.vox.bricks {
                assert_eq!(p.vox.word(b * 16 + 4) >> 16, n);
                n += p.vox.word(b * 16 + 8).count_ones() + p.vox.word(b * 16 + 12).count_ones();
            }
            assert_eq!(n as usize, p.vox.voxels());
            for i in 0..p.vox.voxels() {
                let w = p.vox.word(p.vox.brick_bytes() + i * 4);
                assert!(w >> 28 >= 1 && (w >> 11) & 31 == 12 && (w >> 5) & 63 == 49);
            }
        }
    }
    #[test]
    fn a_cell_belongs_to_one_group() {
        let mut s = Samples::default();
        for i in 0..40 {
            s.push([i as f64 * 0.01, 0.0, 0.0], if i < 20 { 1.0 } else { 2.0 }, [0.0, 0.0, 0.0, 255.0], [0.0, 1.0, 0.0]);
        }
        let l = own_cells(&s, vec![(0..22).collect(), (18..40).collect()], 6, Grid { lo: [0.0; 3], step: 0.001, bricks: 32 });
        let cell = |i: u32| (i as f64 * 0.01 / 0.064) as u32;
        assert!(l[0].iter().all(|&a| l[1].iter().all(|&b| cell(a) != cell(b))));
    }
}
