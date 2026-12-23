//! A part's vertices on the asset's grid, and its clusters and groups (tools/b3/build.ts Mesh, buildClusters).
use crate::geom::*;
use crate::num::*;
use crate::voxel::Vox;

pub const MAXV: usize = 128;
pub const MAXT: usize = 128;
pub const NONE: u32 = u32::MAX;
pub const ROOT_ERR: f64 = 3.4e38;

/// Vertices: a point of the grid (one for each distinct place), an octahedral normal, uv of 16 bits
pub struct Mesh {
    pub lo: V3,
    pub step: f64,
    pub vpid: Vec<u32>,
    pub voct: Vec<u16>,
    pub vuv: Vec<[u16; 2]>,
    pub pidq: Vec<[u16; 3]>,
    pid_at: Map<u64, u32>,
    v_at: Map<(u32, u64), u32>,
}
/// what reads a mesh, or a mesh with the points that a piece adds (Over)
pub trait Verts: Sync {
    fn lo(&self) -> V3;
    fn step(&self) -> f64;
    fn pid(&self, v: u32) -> u32;
    fn oct(&self, v: u32) -> u16;
    fn uv(&self, v: u32) -> [u16; 2];
    fn q(&self, pid: u32) -> [u16; 3];
    #[inline]
    fn p(&self, pid: u32) -> V3 {
        let (q, l, s) = (self.q(pid), self.lo(), self.step());
        [l[0] + q[0] as f64 * s, l[1] + q[1] as f64 * s, l[2] + q[2] as f64 * s]
    }
    #[inline]
    fn at(&self, v: u32) -> V3 {
        self.p(self.pid(v))
    }
    /// the corners of a list of triangles
    fn tris(&self, t: &[u32]) -> Vec<[V3; 3]> {
        t.chunks_exact(3).map(|c| [self.at(c[0]), self.at(c[1]), self.at(c[2])]).collect()
    }
    /// the grid's point nearest to p, before the limits of 16 bits
    fn grid(&self, p: V3) -> V3 {
        let (l, s) = (self.lo(), self.step());
        [round((p[0] - l[0]) / s), round((p[1] - l[1]) / s), round((p[2] - l[2]) / s)]
    }
}
/// a grid point as 16 bits a component, or None outside the grid
pub fn inside16(q: V3) -> Option<[u16; 3]> {
    if q.iter().any(|&c| !(0.0..=65535.0).contains(&c)) {
        return None;
    }
    Some([q[0] as u16, q[1] as u16, q[2] as u16])
}
const fn key3(q: [u16; 3]) -> u64 {
    ((q[0] as u64) << 32) | ((q[1] as u64) << 16) | q[2] as u64
}
const fn key_look(oct: u16, uv: [u16; 2]) -> u64 {
    ((oct as u64) << 32) | ((uv[0] as u64) << 16) | uv[1] as u64
}
impl Mesh {
    pub fn new(lo: V3, step: f64) -> Mesh {
        Mesh { lo, step, vpid: vec![], voct: vec![], vuv: vec![], pidq: vec![], pid_at: Map::default(), v_at: Map::default() }
    }
    /// a mesh from its arrays (cache.rs)
    pub fn from_parts(lo: V3, step: f64, vpid: Vec<u32>, voct: Vec<u16>, vuv: Vec<[u16; 2]>, pidq: Vec<[u16; 3]>) -> Mesh {
        let pid_at = pidq.iter().enumerate().map(|(i, &q)| (key3(q), i as u32)).collect();
        let v_at = (0..vpid.len()).map(|i| ((vpid[i], key_look(voct[i], vuv[i])), i as u32)).collect();
        Mesh { lo, step, vpid, voct, vuv, pidq, pid_at, v_at }
    }
    /// what only an added vertex needs, given back
    pub fn seal(&mut self) {
        self.pid_at = Map::default();
        self.v_at = Map::default();
    }
    pub fn pid_of(&mut self, q: [u16; 3]) -> u32 {
        let n = self.pidq.len() as u32;
        let p = *self.pid_at.entry(key3(q)).or_insert(n);
        if p == n {
            self.pidq.push(q);
        }
        p
    }
    pub fn vertex(&mut self, pid: u32, oct: u16, uv: [u16; 2]) -> u32 {
        let n = self.vpid.len() as u32;
        let v = *self.v_at.entry((pid, key_look(oct, uv))).or_insert(n);
        if v == n {
            self.vpid.push(pid);
            self.voct.push(oct);
            self.vuv.push(uv);
        }
        v
    }
}
impl Verts for Mesh {
    fn lo(&self) -> V3 {
        self.lo
    }
    fn step(&self) -> f64 {
        self.step
    }
    #[inline]
    fn pid(&self, v: u32) -> u32 {
        self.vpid[v as usize]
    }
    fn oct(&self, v: u32) -> u16 {
        self.voct[v as usize]
    }
    fn uv(&self, v: u32) -> [u16; 2] {
        self.vuv[v as usize]
    }
    #[inline]
    fn q(&self, pid: u32) -> [u16; 3] {
        self.pidq[pid as usize]
    }
}
/// A mesh and the points and vertices that one piece adds, so that pieces can work at the same time. Numbers past the
/// mesh's own are the added ones; `commit` puts them into the mesh, piece by piece
pub struct Over<'a> {
    pub base: &'a Mesh,
    pidq: Vec<[u16; 3]>,
    verts: Vec<(u32, u16, [u16; 2])>,
}
pub struct Added {
    base: (u32, u32),
    pidq: Vec<[u16; 3]>,
    verts: Vec<(u32, u16, [u16; 2])>,
}
impl<'a> Over<'a> {
    pub fn new(base: &'a Mesh) -> Over<'a> {
        Over { base, pidq: vec![], verts: vec![] }
    }
    pub fn pid_of(&mut self, q: [u16; 3]) -> u32 {
        if let Some(&p) = self.base.pid_at.get(&key3(q)) {
            return p;
        }
        let n = self.base.pidq.len() as u32;
        if let Some(i) = self.pidq.iter().position(|x| *x == q) {
            return n + i as u32;
        }
        self.pidq.push(q);
        n + self.pidq.len() as u32 - 1
    }
    pub fn vertex(&mut self, pid: u32, oct: u16, uv: [u16; 2]) -> u32 {
        if let Some(&v) = self.base.v_at.get(&(pid, key_look(oct, uv))) {
            return v;
        }
        let n = self.base.vpid.len() as u32;
        if let Some(i) = self.verts.iter().position(|x| *x == (pid, oct, uv)) {
            return n + i as u32;
        }
        self.verts.push((pid, oct, uv));
        n + self.verts.len() as u32 - 1
    }
    pub fn done(self) -> Added {
        Added { base: (self.base.vpid.len() as u32, self.base.pidq.len() as u32), pidq: self.pidq, verts: self.verts }
    }
}
impl Added {
    /// the added vertices that the lists use go into the mesh
    pub fn commit<'l>(self, m: &mut Mesh, lists: impl Iterator<Item = &'l [u32]>) -> Renumber {
        let mut to = vec![NONE; self.verts.len()];
        for &v in lists.flatten() {
            if v >= self.base.0 && to[(v - self.base.0) as usize] == NONE {
                let i = (v - self.base.0) as usize;
                let (p, o, uv) = self.verts[i];
                let p = if p < self.base.1 { p } else { m.pid_of(self.pidq[(p - self.base.1) as usize]) };
                to[i] = m.vertex(p, o, uv);
            }
        }
        Renumber { first: self.base.0, to }
    }
}
/// the numbers in the mesh of the vertices that a piece added
pub struct Renumber {
    first: u32,
    to: Vec<u32>,
}
impl Renumber {
    /// a list with the mesh's numbers, or None where it names no added vertex
    pub fn list(&self, l: &[u32]) -> Option<Vec<u32>> {
        l.iter().any(|&v| v >= self.first).then(|| l.iter().map(|&v| if v < self.first { v } else { self.to[(v - self.first) as usize] }).collect())
    }
}
impl Verts for Over<'_> {
    fn lo(&self) -> V3 {
        self.base.lo
    }
    fn step(&self) -> f64 {
        self.base.step
    }
    #[inline]
    fn pid(&self, v: u32) -> u32 {
        let n = self.base.vpid.len();
        if (v as usize) < n {
            self.base.vpid[v as usize]
        } else {
            self.verts[v as usize - n].0
        }
    }
    fn oct(&self, v: u32) -> u16 {
        let n = self.base.vpid.len();
        if (v as usize) < n {
            self.base.voct[v as usize]
        } else {
            self.verts[v as usize - n].1
        }
    }
    fn uv(&self, v: u32) -> [u16; 2] {
        let n = self.base.vpid.len();
        if (v as usize) < n {
            self.base.vuv[v as usize]
        } else {
            self.verts[v as usize - n].2
        }
    }
    #[inline]
    fn q(&self, pid: u32) -> [u16; 3] {
        let n = self.base.pidq.len();
        if (pid as usize) < n {
            self.base.pidq[pid as usize]
        } else {
            self.pidq[pid as usize - n]
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum How {
    Collapse,
    Cluster,
    Voxel,
}
pub struct Cluster {
    pub tris: Vec<u32>,
    pub level: i32,
    pub own: Sphere,
    pub own_err: f64,
    /// the group that this cluster is a member of, and the one that made it; -1: none
    pub member_of: i32,
    pub src: i32,
    pub part: u16,
    pub vox: Option<Vox>,
    /// record flags beside those that the page writer sets
    pub flags: u8,
    /// the factors of a voxel cluster's opacity along the axes
    pub gain: Option<[u8; 3]>,
    /// the samples that this cluster stands for
    pub smp: Vec<u32>,
}
pub struct Group {
    pub members: Vec<u32>,
    pub products: Vec<u32>,
    pub sphere: Sphere,
    pub err: f64,
    pub level: i32,
    pub how: How,
    pub part: u16,
}
/// the clusters and groups of an asset, or of a piece of work that `join` adds to one
#[derive(Default)]
pub struct Dag {
    pub c: Vec<Cluster>,
    pub g: Vec<Group>,
    keys: Set<[u32; 5]>,
}
fn key_of(s: Sphere, e: f64) -> [u32; 5] {
    [s[0], s[1], s[2], s[3], e].map(|v| (v as f32).to_bits())
}
impl Dag {
    pub fn push(&mut self, c: Cluster) -> u32 {
        self.c.push(c);
        self.c.len() as u32 - 1
    }
    /// (sphere, error) in f32 names a group in its page, so the error is raised by 2^-20 until the pair is new
    pub fn unique_key(&mut self, s: Sphere, mut e: f64) -> f64 {
        while !self.keys.insert(key_of(s, e)) {
            e *= 1.0 + 9.5367431640625e-7;
        }
        e
    }
    /// a group over `members`: they get it as their parent
    pub fn group(&mut self, g: Group) {
        let id = self.g.len() as i32;
        for &m in &g.members {
            self.c[m as usize].member_of = id;
        }
        self.g.push(g);
    }
    pub fn bytes(&self, ids: &[u32]) -> usize {
        ids.iter().map(|&c| self.c[c as usize].bytes()).sum()
    }
    /// adds the clusters and groups of `d`. Returns the numbers that its own ones are moved by, or `d` again where one of its
    /// names is taken: it must then be made again on `self.names()`
    pub fn join(&mut self, d: Dag) -> Result<(u32, u32), Dag> {
        if d.keys.iter().any(|k| self.keys.contains(k)) {
            return Err(d);
        }
        let (dc, dg) = (self.c.len() as u32, self.g.len() as u32);
        self.keys.extend(d.keys);
        self.c.extend(d.c.into_iter().map(|mut c| {
            if c.member_of >= 0 {
                c.member_of += dg as i32;
            }
            if c.src >= 0 {
                c.src += dg as i32;
            }
            c
        }));
        self.g.extend(d.g.into_iter().map(|mut g| {
            g.members.iter_mut().for_each(|x| *x += dc);
            g.products.iter_mut().for_each(|x| *x += dc);
            g
        }));
        Ok((dc, dg))
    }
    /// an empty asset that holds the names of this one
    pub fn names(&self) -> Dag {
        Dag { c: vec![], g: vec![], keys: self.keys.clone() }
    }
    /// the names that a Dag made on `names()` has beside them
    pub fn own_names(mut self, of: &Dag) -> Dag {
        self.keys.retain(|k| !of.keys.contains(k));
        self
    }
    pub fn all_names(&self) -> &Set<[u32; 5]> {
        &self.keys
    }
    pub fn set_names(&mut self, k: Set<[u32; 5]>) {
        self.keys = k;
    }
    pub fn par(&self, c: &Cluster) -> Option<&Group> {
        (c.member_of >= 0).then(|| &self.g[c.member_of as usize])
    }
    pub fn par_err(&self, c: &Cluster) -> f64 {
        self.par(c).map_or(ROOT_ERR, |g| g.err)
    }
}
pub fn unique_count(t: &[u32]) -> usize {
    let mut v = t.to_vec();
    v.sort_unstable();
    v.dedup();
    v.len()
}
impl Cluster {
    pub fn tri(tris: Vec<u32>, level: i32, own: Sphere, own_err: f64, src: i32, part: u16) -> Cluster {
        Cluster { tris, level, own, own_err, member_of: -1, src, part, vox: None, flags: 0, gain: None, smp: vec![] }
    }
    /// the cluster's bytes in a page, with no vertex shared
    pub fn bytes(&self) -> usize {
        match &self.vox {
            Some(v) => 64 + v.bytes.len(),
            None => 64 + unique_count(&self.tris) * 12 + ((self.tris.len() + 3) & !3),
        }
    }
}
pub fn sphere_of_tris<M: Verts + ?Sized>(m: &M, t: &[u32]) -> Sphere {
    sphere_of_points(t.iter().map(|&v| m.at(v)))
}

/// the lists of the triangles on each edge: numbers of edges by corner, and the edges' triangles one after another
pub struct Edges {
    pub of: Vec<u32>,
    pub first: Vec<u32>,
    pub tris: Vec<u32>,
}
pub fn edges(pids: &[u32]) -> Edges {
    let mut at: Map<u64, u32> = Map::with_capacity_and_hasher(pids.len() / 2 + 1, Default::default());
    let mut of = Vec::with_capacity(pids.len());
    let mut count: Vec<u32> = vec![];
    for t in pids.chunks_exact(3) {
        for k in 0..3 {
            let n = count.len() as u32;
            let e = *at.entry(ek(t[k], t[(k + 1) % 3])).or_insert(n);
            if e == n {
                count.push(0);
            }
            count[e as usize] += 1;
            of.push(e);
        }
    }
    let mut first = Vec::with_capacity(count.len() + 1);
    let mut s = 0;
    for c in &count {
        first.push(s);
        s += c;
    }
    first.push(s);
    let mut fill = first.clone();
    let mut tris = vec![0; of.len()];
    for (i, &e) in of.iter().enumerate() {
        tris[fill[e as usize] as usize] = i as u32 / 3;
        fill[e as usize] += 1;
    }
    Edges { of, first, tris }
}
impl Edges {
    pub fn len(&self) -> usize {
        self.first.len() - 1
    }
    pub fn on(&self, e: usize) -> &[u32] {
        &self.tris[self.first[e] as usize..self.first[e + 1] as usize]
    }
}

/// Clusters that grow over the triangles' neighbours: at most 128 triangles and `maxv` vertices each. A triangle is chosen by
/// the vertices that it adds and by its distance to the cluster's middle, and a loose piece near by where no neighbour fits
pub fn build_clusters<M: Verts + ?Sized>(m: &M, t: &[u32], maxv: usize) -> Vec<Vec<u32>> {
    let nt = t.len() / 3;
    if nt == 0 {
        return vec![];
    }
    let mut cen = vec![[0f64; 3]; nt];
    let (mut lo, mut hi, mut edge_sum) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3], 0f64);
    for (c, q) in cen.iter_mut().zip(t.chunks_exact(3)) {
        let (a, b, d) = (m.at(q[0]), m.at(q[1]), m.at(q[2]));
        for k in 0..3 {
            let v = (a[k] + b[k] + d[k]) / 3.0;
            c[k] = v;
            lo[k] = lo[k].min(v);
            hi[k] = hi[k].max(v);
        }
        edge_sum += len(sub(a, b));
    }
    let edge = (edge_sum / nt as f64).max(1e-6);
    // the neighbours of each triangle, in the order of the edges' first use
    let (nb_at, nb) = {
        let pids: Vec<u32> = t.iter().map(|&v| m.pid(v)).collect();
        let e = edges(&pids);
        let mut n = vec![0u32; nt + 1];
        for i in 0..e.len() {
            let l = e.on(i);
            for &a in l {
                n[a as usize + 1] += l.iter().filter(|&&b| b != a).count() as u32;
            }
        }
        for i in 0..nt {
            n[i + 1] += n[i];
        }
        let mut fill = n.clone();
        let mut nb = vec![0u32; n[nt] as usize];
        for i in 0..e.len() {
            let l = e.on(i);
            for &a in l {
                for &b in l {
                    if a != b {
                        nb[fill[a as usize] as usize] = b;
                        fill[a as usize] += 1;
                    }
                }
            }
        }
        (n, nb)
    };
    let ext = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]).max(1e-9);
    let code = |c: &V3| {
        let q = [0, 1, 2].map(|a| ((c[a] - lo[a]) / ext * 1023.0).floor() as i32);
        morton3(q[0], q[1], q[2])
    };
    let mut order: Vec<(u32, u32)> = cen.iter().enumerate().map(|(i, c)| (code(c), i as u32)).collect();
    order.sort_unstable();
    let cell = (edge * 4.0).max(ext / 256.0);
    let mut grid: Map<(i32, i32, i32), Vec<u32>> = Map::default();
    for (i, c) in cen.iter().enumerate() {
        let k = [0, 1, 2].map(|a| ((c[a] - lo[a]) / cell).floor() as i32);
        grid.entry((k[0], k[1], k[2])).or_default().push(i as u32);
    }
    let mut done = vec![false; nt];
    let mut front_of = vec![NONE; nt];
    let mut out: Vec<Vec<u32>> = vec![];
    let mut ptr = 0;
    let (mut verts, mut tris, mut front): (Vec<u32>, Vec<u32>, Vec<u32>) = (vec![], vec![], vec![]);
    loop {
        while ptr < nt && done[order[ptr].1 as usize] {
            ptr += 1;
        }
        if ptr >= nt {
            break;
        }
        let me = out.len() as u32;
        verts.clear();
        tris.clear();
        front.clear();
        let mut c = [0f64; 3];
        let new_v = |verts: &[u32], i: u32| t[i as usize * 3..i as usize * 3 + 3].iter().filter(|v| !verts.contains(v)).count();
        let mut next = order[ptr].1;
        loop {
            // add the triangle
            let i = next as usize;
            done[i] = true;
            tris.push(next);
            if let Some(k) = front.iter().position(|&x| x == next) {
                front.remove(k);
            }
            for &v in &t[i * 3..i * 3 + 3] {
                if !verts.contains(&v) {
                    verts.push(v);
                }
            }
            for a in 0..3 {
                c[a] += cen[i][a];
            }
            for &n in &nb[nb_at[i] as usize..nb_at[i + 1] as usize] {
                if !done[n as usize] && front_of[n as usize] != me {
                    front_of[n as usize] = me;
                    front.push(n);
                }
            }
            if tris.len() >= MAXT {
                break;
            }
            let n = tris.len() as f64;
            let mid = [c[0] / n, c[1] / n, c[2] / n];
            let off = |i: u32| len(sub(cen[i as usize], mid));
            let mut r = 0f64;
            for &i in &tris {
                r = r.max(off(i));
            }
            let (mut best, mut bs) = (NONE, f64::INFINITY);
            for &i in &front {
                let n = new_v(&verts, i);
                if verts.len() + n > maxv {
                    continue;
                }
                let s = n as f64 + 2.0 * off(i) / (r + edge);
                if s < bs {
                    bs = s;
                    best = i;
                }
            }
            if best == NONE {
                // no connected triangle fits: the nearest free triangle within reach
                let reach = r * 1.5 + edge * 4.0;
                let rc = (reach / cell).ceil() as i32;
                let o = [0, 1, 2].map(|a| ((mid[a] - lo[a]) / cell).floor() as i32);
                let mut bd = reach;
                for x in o[0] - rc..=o[0] + rc {
                    for y in o[1] - rc..=o[1] + rc {
                        for z in o[2] - rc..=o[2] + rc {
                            let Some(l) = grid.get(&(x, y, z)) else { continue };
                            for &i in l {
                                if done[i as usize] {
                                    continue;
                                }
                                let d = off(i);
                                if d < bd && verts.len() + new_v(&verts, i) <= maxv {
                                    bd = d;
                                    best = i;
                                }
                            }
                        }
                    }
                }
                if best == NONE {
                    break;
                }
            }
            next = best;
        }
        let mut o = Vec::with_capacity(tris.len() * 3);
        for &i in &tris {
            o.extend_from_slice(&t[i as usize * 3..i as usize * 3 + 3]);
        }
        out.push(o);
    }
    out
}

#[cfg(test)]
pub mod tests {
    use super::*;
    /// a sheet of n x n squares with a wave, on a grid of 1 mm
    pub fn sheet(n: u32, high: f64) -> (Mesh, Vec<u32>) {
        let mut m = Mesh::new([0.0; 3], 0.001);
        let mut at = vec![];
        for y in 0..=n {
            for x in 0..=n {
                let h = 200.0 + high * ((x as f64 * 0.7).sin() + (y as f64 * 0.5).cos());
                let p = m.pid_of([(x * 20) as u16, round(h) as u16, (y * 20) as u16]);
                at.push(m.vertex(p, 0x8080, [(x * 100) as u16, (y * 100) as u16]));
            }
        }
        let mut t = vec![];
        for y in 0..n {
            for x in 0..n {
                let i = |a: u32, b: u32| at[((y + b) * (n + 1) + x + a) as usize];
                t.extend([i(0, 0), i(0, 1), i(1, 1), i(0, 0), i(1, 1), i(1, 0)]);
            }
        }
        (m, t)
    }
    #[test]
    fn clusters_hold_every_triangle_once_within_their_limits() {
        let (m, t) = sheet(30, 3.0);
        let c = build_clusters(&m, &t, MAXV);
        let mut all: Vec<[u32; 3]> = c.iter().flat_map(|c| c.chunks(3).map(|x| [x[0], x[1], x[2]])).collect();
        let mut src: Vec<[u32; 3]> = t.chunks(3).map(|x| [x[0], x[1], x[2]]).collect();
        all.sort();
        src.sort();
        assert_eq!(all, src);
        assert!(c.iter().all(|c| c.len() <= 384 && unique_count(c) <= MAXV));
        assert!(c.len() < 30, "{} clusters for {} triangles", c.len(), t.len() / 3);
    }
    #[test]
    fn added_vertices_go_into_the_mesh_once() {
        let (mut m, _) = sheet(2, 0.0);
        let n = m.vpid.len() as u32;
        let make = |m: &Mesh| {
            let mut o = Over::new(m);
            let p = o.pid_of([5, 5, 5]);
            let v = o.vertex(p, 7, [1, 2]);
            assert_eq!(o.vertex(p, 7, [1, 2]), v);
            assert!(v >= n && o.q(o.pid(v)) == [5, 5, 5]);
            (o.done(), vec![0, v, v])
        };
        let ((a, x), (b, y)) = (make(&m), make(&m));
        let x = a.commit(&mut m, [&x[..]].into_iter()).list(&x).unwrap();
        let y = b.commit(&mut m, [&y[..]].into_iter()).list(&y).unwrap();
        assert_eq!(x, y);
        assert_eq!((m.vpid.len() as u32, m.q(m.pid(x[1]))), (n + 1, [5, 5, 5]));
    }
}
