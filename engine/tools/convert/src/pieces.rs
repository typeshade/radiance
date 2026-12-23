//! Triangle levels of loose pieces: leaves (open sheets) and branch tubes (tools/hero/pieces.ts).
//! A piece is simplified by edge collapse onto its own vertices. Each level is measured against the source, both ways.
//!
//! The collapses are those of one thread, cheapest first. What takes the time is to test whether a collapse is allowed. The
//! tests of the collapses that wait next run on several threads, and a result is used when the collapse's turn comes and
//! nothing that it read has changed. So the result does not depend on the number of threads.
use crate::cache::*;
use crate::coarse::{coarse_leaf, coarse_tube, leaf_frame, same_areas, same_cover, tube_line};
use crate::geom::*;
use crate::mesh::*;
use crate::num::*;
use rayon::prelude::*;
use std::collections::BinaryHeap;
use std::sync::Arc;

/// the share of its area a leaf may gain or lose at least, and a branch tube. A curled leaf loses area where it turns flat,
/// so the bound rises with the error over the piece's size, to AREA_MAX
pub const AREA: f64 = 0.01;
pub const AREA_TUBE: f64 = 0.05;
const AREA_RISE: f64 = 0.3;
const AREA_MAX: f64 = 0.08;
/// a piece of more triangles than this tests its collapses on several threads and keeps its state after each level
pub const LARGE: usize = 20_000;
/// a piece of more triangles than this takes a waiting collapse back as soon as its area has room for it (Later). The
/// TypeScript converter tries every waiting one again whenever the area turns, which takes hours on such a piece
const LONG: usize = 300_000;

#[derive(Clone)]
pub struct Level {
    pub tris: Arc<Vec<u32>>,
    pub err: f64,
}
/// how far a collapse may stretch the picture on a tube: the size of the uv's square, and the most that the longer scale of
/// a triangle may be over the shorter one at the first error
#[derive(Clone, Copy)]
pub struct Look {
    pub size: [f64; 2],
    pub most: f64,
}

/// a triangle list without the triangles that lie on another one (the same three positions, either way round)
pub fn without_twins(m: &Mesh, t: &[u32]) -> Vec<u32> {
    let mut seen: Set<[u32; 3]> = Set::default();
    t.chunks_exact(3)
        .filter(|c| {
            let mut k = [m.vpid[c[0] as usize], m.vpid[c[1] as usize], m.vpid[c[2] as usize]];
            k.sort_unstable();
            seen.insert(k)
        })
        .flatten()
        .copied()
        .collect()
}
/// the surfaces of a triangle list in the order of their first triangle: joined through edges of exactly two triangles
pub fn pieces_of(m: &Mesh, t: &[u32]) -> Vec<Vec<u32>> {
    let nt = t.len() / 3;
    let mut up: Vec<u32> = (0..nt as u32).collect();
    fn find(up: &mut [u32], mut x: u32) -> u32 {
        while up[x as usize] != x {
            up[x as usize] = up[up[x as usize] as usize];
            x = up[x as usize];
        }
        x
    }
    let pids: Vec<u32> = t.iter().map(|&v| m.vpid[v as usize]).collect();
    let e = edges(&pids);
    for i in 0..e.len() {
        if let &[a, b] = e.on(i) {
            let (a, b) = (find(&mut up, a), find(&mut up, b));
            if a != b {
                up[a.max(b) as usize] = a.min(b);
            }
        }
    }
    let mut out: Ordered<u32, Vec<u32>> = Ordered::default();
    for i in 0..nt {
        let r = find(&mut up, i as u32);
        out.entry(r, Vec::new).extend_from_slice(&t[i * 3..i * 3 + 3]);
    }
    out.items.into_iter().map(|x| x.1).collect()
}

/// lists of numbers in one buffer
#[derive(Default)]
pub struct Lists {
    /// first, length, room
    at: Vec<[u32; 3]>,
    pool: Vec<u32>,
    waste: usize,
}
impl Lists {
    /// empty lists with room for `n` numbers each
    pub(crate) fn with_room(n: &[u32]) -> Lists {
        let mut at = Vec::with_capacity(n.len());
        let mut s = 0;
        for &r in n {
            at.push([s, 0, r]);
            s += r;
        }
        Lists { at, pool: vec![0; s as usize], waste: 0 }
    }
    #[inline]
    pub(crate) fn of(&self, i: u32) -> &[u32] {
        let [f, n, _] = self.at[i as usize];
        &self.pool[f as usize..(f + n) as usize]
    }
    pub(crate) fn push(&mut self, i: u32, x: u32) {
        let [f, n, room] = self.at[i as usize];
        if n < room {
            self.pool[(f + n) as usize] = x;
            self.at[i as usize][1] += 1;
            return;
        }
        if self.waste > self.pool.len() / 2 + 4096 {
            self.pack();
            return self.push(i, x);
        }
        let (to, more) = (self.pool.len() as u32, (n + 2).max(n * 3 / 2));
        self.pool.extend_from_within(f as usize..(f + n) as usize);
        self.pool.push(x);
        self.pool.resize((to + more) as usize, 0);
        self.waste += room as usize;
        self.at[i as usize] = [to, n + 1, more];
    }
    pub(crate) fn clear(&mut self, i: u32) {
        self.at[i as usize][1] = 0;
    }
    pub(crate) fn retain(&mut self, i: u32, keep: impl Fn(u32) -> bool) {
        let [f, n, _] = self.at[i as usize];
        let mut k = f;
        for j in f..f + n {
            let x = self.pool[j as usize];
            if keep(x) {
                self.pool[k as usize] = x;
                k += 1;
            }
        }
        self.at[i as usize][1] = k - f;
    }
    pub(crate) fn pack(&mut self) {
        let mut pool = Vec::with_capacity(self.at.iter().map(|a| a[1] as usize).sum());
        for a in &mut self.at {
            let f = pool.len() as u32;
            pool.extend_from_slice(&self.pool[a[0] as usize..(a[0] + a[1]) as usize]);
            *a = [f, a[1], a[1]];
        }
        *self = Lists { at: std::mem::take(&mut self.at), pool, waste: 0 };
    }
    pub(crate) fn write(&self, e: &mut Enc) {
        e.list(&self.at.iter().map(|a| a[1]).collect::<Vec<_>>());
        e.list(&(0..self.at.len() as u32).flat_map(|i| self.of(i).iter().copied()).collect::<Vec<_>>());
    }
    pub(crate) fn read(d: &mut Dec) -> Lists {
        let n: Vec<u32> = d.list();
        let mut l = Lists::with_room(&n);
        for (a, n) in l.at.iter_mut().zip(&n) {
            a[1] = *n;
        }
        l.pool = d.list();
        l
    }
}

/// the collapses that wait, the cheapest first. Where two cost the same, the order is that of the heap of the TypeScript
#[derive(Default)]
pub(crate) struct Heap(pub(crate) Vec<Wait>);
#[derive(Clone, Copy)]
pub(crate) struct Wait {
    pub(crate) c: f64,
    pub(crate) a: u32,
    pub(crate) b: u32,
    pub(crate) v: u64,
}
impl Heap {
    pub(crate) fn push(&mut self, x: Wait) {
        let h = &mut self.0;
        let mut i = h.len();
        h.push(x);
        while i > 0 {
            let p = (i - 1) >> 1;
            if !(x.c < h[p].c) {
                break;
            }
            h[i] = h[p];
            i = p;
        }
        h[i] = x;
    }
    pub(crate) fn pop(&mut self) -> Option<Wait> {
        let h = &mut self.0;
        let x = h.pop()?;
        let Some(&r) = h.first() else { return Some(x) };
        let n = h.len();
        let mut i = 0;
        loop {
            let l = 2 * i + 1;
            let (mut m, mut least) = (usize::MAX, x.c);
            if l < n && h[l].c < least {
                m = l;
                least = h[l].c;
            }
            if l + 1 < n && h[l + 1].c < least {
                m = l + 1;
            }
            if m == usize::MAX {
                break;
            }
            h[i] = h[m];
            i = m;
        }
        h[i] = x;
        Some(r)
    }
}
/// The collapses that the piece's area made wait, the smallest change of the area first: those that add, those that take
#[derive(Default)]
struct Later([BinaryHeap<Change>; 2]);
/// a number that orders, the smallest first, and a collapse
struct Change(f64, Wait);
impl PartialEq for Change {
    fn eq(&self, o: &Change) -> bool {
        self.cmp(o).is_eq()
    }
}
impl Eq for Change {}
impl PartialOrd for Change {
    fn partial_cmp(&self, o: &Change) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Change {
    fn cmp(&self, o: &Change) -> std::cmp::Ordering {
        o.0.total_cmp(&self.0).then((o.1.a, o.1.b).cmp(&(self.1.a, self.1.b)))
    }
}
impl Later {
    fn push(&mut self, grow: f64, x: Wait) {
        self.0[(grow < 0.0) as usize].push(Change(grow.abs(), x));
    }
    /// the next one that changes the area by at most `room` (what may be added, what may be taken)
    fn pop(&mut self, room: [f64; 2]) -> Option<Wait> {
        let k = (0..2).find(|&k| self.0[k].peek().is_some_and(|x| x.0 <= room[k]))?;
        self.0[k].pop().map(|x| x.1)
    }
}

/// the longer scale of the uv on a triangle over the shorter one
pub fn stretch_of(p: [V3; 3], u: [[f64; 2]; 3]) -> f64 {
    let e = [sub(p[1], p[0]), sub(p[2], p[0])];
    let d = [[u[1][0] - u[0][0], u[1][1] - u[0][1]], [u[2][0] - u[0][0], u[2][1] - u[0][1]]];
    let det = d[0][0] * d[1][1] - d[0][1] * d[1][0];
    if det.abs() < 1e-14 {
        return f64::INFINITY;
    }
    let s = [0, 1, 2].map(|a| (e[0][a] * d[1][1] - e[1][a] * d[0][1]) / det);
    let t = [0, 1, 2].map(|a| (e[1][a] * d[0][0] - e[0][a] * d[1][0]) / det);
    let (m, h) = ((dot(s, s) + dot(t, t)) / 2.0, hyp2((dot(s, s) - dot(t, t)) / 2.0, dot(s, t)));
    if m > h {
        ((m + h) / (m - h)).sqrt()
    } else {
        f64::INFINITY
    }
}

/// what a test of a collapse found. `at`: the number of collapses before it
struct Test {
    at: u32,
    ok: bool,
    n: u8,
    /// the copy of b that takes the place of each copy of a
    map: [(u32, u32); 2],
    grow: f64,
    near: Near,
}
enum Near {
    /// not looked at: the piece's area made the collapse wait
    Unknown,
    No,
    /// the samples' new triangles
    Yes(Vec<(u32, u32)>),
}
#[derive(Default)]
struct Room {
    ring: Vec<(u32, [V3; 3], [f32; 3], [f32; 3])>,
    a: Vec<u32>,
    b: Vec<u32>,
}
/// the bounds that a level asks for
struct Ask {
    e: f64,
    /// the most area to gain or lose
    area: f64,
    stretch: f64,
}

struct Piece<'a, M: Verts + ?Sized> {
    m: &'a M,
    look: Option<Look>,
    x: Vec<V3>,
    tp: Vec<[u32; 3]>,
    tv: Vec<[u32; 3]>,
    alive: Vec<bool>,
    ptris: Lists,
    held: Lists,
    /// the source's samples, and the source
    smp: Vec<V3>,
    src: Bvh,
    q: Vec<[f64; 10]>,
    w: Vec<f64>,
    border: Vec<bool>,
    locked: Vec<bool>,
    ver: Vec<u32>,
    /// the collapse that last changed something about a point
    touched: Vec<u32>,
    heap: Heap,
    /// a large piece's collapses in the heap that no thread has tested: those up to the cost `horizon`, and the others
    near: Vec<Wait>,
    far: Vec<Wait>,
    horizon: f64,
    live: usize,
    grown: f64,
}
impl<'a, M: Verts + ?Sized> Piece<'a, M> {
    fn new(m: &'a M, t: &[u32], look: Option<Look>) -> Piece<'a, M> {
        let nt = t.len() / 3;
        let mut loc: Map<u32, u32> = Map::default();
        let mut x = vec![];
        let tp: Vec<[u32; 3]> = t
            .chunks_exact(3)
            .map(|c| {
                [0, 1, 2].map(|k| {
                    let g = m.pid(c[k]);
                    *loc.entry(g).or_insert_with(|| {
                        x.push(m.p(g));
                        x.len() as u32 - 1
                    })
                })
            })
            .collect();
        drop(loc);
        let tv: Vec<[u32; 3]> = t.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
        let np = x.len();
        let mut n = vec![0u32; np];
        tp.iter().flatten().for_each(|&p| n[p as usize] += 1);
        let mut ptris = Lists::with_room(&n);
        for (i, t) in tp.iter().enumerate() {
            for &p in t {
                ptris.push(p, i as u32);
            }
        }
        let e = edges(tp.as_flattened());
        // border points, and locked ones: on an edge of more than two triangles
        let (mut border, mut locked) = (vec![false; np], vec![false; np]);
        for i in 0..nt * 3 {
            let n = e.on(e.of[i] as usize).len();
            for p in [tp[i / 3][i % 3], tp[i / 3][(i % 3 + 1) % 3]] {
                if n == 1 {
                    border[p as usize] = true;
                } else if n > 2 {
                    locked[p as usize] = true;
                }
            }
        }
        let (mut q, mut w) = (vec![[0f64; 10]; np], vec![0f64; np]);
        let mut plane = |ps: &[u32], n: V3, at: u32, by: f64| {
            let o = x[at as usize];
            let d = -(n[0] * o[0] + n[1] * o[1] + n[2] * o[2]);
            let z = [n[0] * n[0], n[0] * n[1], n[0] * n[2], n[0] * d, n[1] * n[1], n[1] * n[2], n[1] * d, n[2] * n[2], n[2] * d, d * d];
            for &p in ps {
                for j in 0..10 {
                    q[p as usize][j] += z[j] * by;
                }
                w[p as usize] += by;
            }
        };
        for (i, p) in tp.iter().enumerate() {
            let c = p.map(|i| x[i as usize]);
            let n = cross(sub(c[1], c[0]), sub(c[2], c[0]));
            let l = len(n);
            if l <= 0.0 {
                continue;
            }
            let u = n.map(|x| x / l);
            plane(p, u, p[0], l / 2.0);
            for k in 0..3 {
                if e.on(e.of[i * 3 + k] as usize).len() != 1 {
                    continue;
                }
                let d = sub(c[(k + 1) % 3], c[k]);
                let l = len(d);
                if l <= 0.0 {
                    continue;
                }
                plane(&[p[k], p[(k + 1) % 3]], cross(u, d).map(|x| x / l), p[k], l * l);
            }
        }
        // the source's samples, each held by the live triangle nearest to it
        let mut n = vec![1u32; nt];
        let (mut sp, mut se) = (vec![NONE; np], vec![NONE; e.len()]);
        for i in 0..nt * 3 {
            let (t, p, e) = (i as u32 / 3, tp[i / 3][i % 3] as usize, e.of[i] as usize);
            for s in [&mut sp[p], &mut se[e]] {
                if *s == NONE {
                    *s = i as u32;
                    n[t as usize] += 1;
                }
            }
        }
        let mut held = Lists::with_room(&n);
        let mut smp = Vec::with_capacity(n.iter().sum::<u32>() as usize);
        for (t, p) in tp.iter().enumerate() {
            let c = p.map(|i| x[i as usize]);
            let mut add = |w: V3| {
                held.push(t as u32, smp.len() as u32);
                smp.push(blend(w, &c));
            };
            add(MIDDLES[0]);
            for k in 0..3 {
                let i = (t * 3 + k) as u32;
                let mut w = [0.0; 3];
                if sp[p[k] as usize] == i {
                    w[k] = 1.0;
                    add(w);
                }
                if se[e.of[i as usize] as usize] == i {
                    w = [0.0; 3];
                    w[k] = 0.5;
                    w[(k + 1) % 3] = 0.5;
                    add(w);
                }
            }
        }
        let src = Bvh::new(tp.iter().map(|p| p.map(|i| x[i as usize])).collect());
        Piece {
            m,
            look,
            tp,
            tv,
            alive: vec![true; nt],
            ptris,
            held,
            smp,
            src,
            q,
            w,
            border,
            locked,
            ver: vec![0; np],
            touched: vec![0; np],
            heap: Heap::default(),
            near: vec![],
            far: vec![],
            horizon: 0.0,
            live: nt,
            grown: 0.0,
            x,
        }
    }
    #[inline]
    fn has(&self, t: u32, p: u32) -> bool {
        self.tp[t as usize].contains(&p)
    }
    #[inline]
    fn corners(&self, p: [u32; 3]) -> [V3; 3] {
        p.map(|i| self.x[i as usize])
    }
    /// the points next to p, in the order in which its triangles name them
    fn next_to(&self, p: u32, out: &mut Vec<u32>) {
        out.clear();
        for &t in self.ptris.of(p) {
            for q in self.tp[t as usize] {
                if q != p && !out.contains(&q) {
                    out.push(q);
                }
            }
        }
    }
    fn cost(&self, a: u32, b: u32) -> f64 {
        let ([x, y, z], qa, qb) = (self.x[b as usize], &self.q[a as usize], &self.q[b as usize]);
        let q = |j: usize| qa[j] + qb[j];
        let v = q(0) * x * x + 2.0 * q(1) * x * y + 2.0 * q(2) * x * z + 2.0 * q(3) * x + q(4) * y * y + 2.0 * q(5) * y * z + 2.0 * q(6) * y + q(7) * z * z + 2.0 * q(8) * z + q(9);
        v.max(0.0) / (self.w[a as usize] + self.w[b as usize]).max(1e-30)
    }
    fn version(&self, a: u32, b: u32) -> u64 {
        self.ver[a as usize] as u64 | ((self.ver[b as usize] as u64) << 20)
    }
    fn push(&mut self, a: u32, b: u32) {
        if !self.locked[a as usize] {
            let x = Wait { c: self.cost(a, b), a, b, v: self.version(a, b) };
            self.heap.push(x);
            if self.tp.len() > LARGE {
                if x.c <= self.horizon {
                    self.near.push(x);
                } else {
                    self.far.push(x);
                }
            }
        }
    }
    /// what the collapse of a onto b does to the uv copies of a, and whether it is allowed
    fn allowed(&self, a: u32, b: u32, r: &mut Room, map: &mut [(u32, u32); 2]) -> Option<u8> {
        let ta = self.ptris.of(a);
        let shared = ta.iter().filter(|&&t| self.has(t, b)).count();
        if shared == 0 || shared > 2 || (self.border[a as usize] && !(self.border[b as usize] && shared == 1)) || (!self.border[a as usize] && shared != 2) {
            return None;
        }
        self.next_to(a, &mut r.a);
        self.next_to(b, &mut r.b);
        if r.b.iter().filter(|x| r.a.contains(x)).count() != shared {
            return None;
        }
        let mut n = 0;
        for &t in ta.iter().filter(|&&t| self.has(t, b)) {
            let (p, v) = (self.tp[t as usize], self.tv[t as usize]);
            let (va, vb) = (v[p.iter().position(|&x| x == a).unwrap()], v[p.iter().position(|&x| x == b).unwrap()]);
            match map[..n].iter().find(|m| m.0 == va) {
                Some(m) if m.1 != vb => return None,
                Some(_) => {}
                None => {
                    map[n] = (va, vb);
                    n += 1;
                }
            }
        }
        for &t in ta {
            let (p, v) = (self.tp[t as usize], self.tv[t as usize]);
            for k in 0..3 {
                if p[k] == a && !map[..n].iter().any(|m| m.0 == v[k]) {
                    return None;
                }
            }
            if p.contains(&b) {
                continue;
            }
            let norm = |p: [u32; 3]| {
                let c = self.corners(p);
                cross(sub(c[1], c[0]), sub(c[2], c[0]))
            };
            let (n0, n1) = (norm(p), norm(p.map(|x| if x == a { b } else { x })));
            let (l0, l1) = (len(n0), len(n1));
            if l1 <= 1e-6 * l0 || dot(n0, n1) < 0.3 * l0 * l1 {
                return None;
            }
        }
        Some(n as u8)
    }
    /// whether the picture stays within the bound on every triangle that a leaves behind, or no worse than it is there now
    fn even(&self, a: u32, b: u32, map: &[(u32, u32)], most: f64, look: Look) -> bool {
        let scale = |p: [u32; 3], v: [u32; 3]| {
            stretch_of(
                self.corners(p),
                v.map(|v| {
                    let u = self.m.uv(v);
                    [u[0] as f64 / 65535.0 * look.size[0], u[1] as f64 / 65535.0 * look.size[1]]
                }),
            )
        };
        let (mut was, mut now) = (most, 0f64);
        for &t in self.ptris.of(a) {
            let (p, v) = (self.tp[t as usize], self.tv[t as usize]);
            was = was.max(scale(p, v));
            if !p.contains(&b) {
                now = now.max(scale(p.map(|x| if x == a { b } else { x }), [0, 1, 2].map(|k| if p[k] == a { map.iter().find(|m| m.0 == v[k]).unwrap().1 } else { v[k] })));
            }
        }
        now <= was
    }
    fn size(&self, p: [u32; 3]) -> f64 {
        let c = self.corners(p);
        len(cross(sub(c[1], c[0]), sub(c[2], c[0]))) / 2.0
    }
    fn growth(&self, a: u32, b: u32) -> f64 {
        self.ptris.of(a).iter().fold(0.0, |s, &t| {
            let p = self.tp[t as usize];
            s - self.size(p) + if p.contains(&b) { 0.0 } else { self.size(p.map(|x| if x == a { b } else { x })) }
        })
    }
    /// the samples' new places when a goes onto b, or No where one is over `e`, or a new triangle is
    fn within(&self, a: u32, b: u32, e: f64, r: &mut Room) -> Near {
        r.ring.clear();
        let put = |t: u32, c: [V3; 3], ring: &mut Vec<_>| {
            let (lo, hi) = outward([0, 1, 2].map(|k| c[0][k].min(c[1][k]).min(c[2][k])), [0, 1, 2].map(|k| c[0][k].max(c[1][k]).max(c[2][k])));
            ring.push((t, c, lo, hi));
        };
        for &t in self.ptris.of(a) {
            let p = self.tp[t as usize];
            if !p.contains(&b) {
                put(t, self.corners(p.map(|x| if x == a { b } else { x })), &mut r.ring);
            }
        }
        for (_, c, ..) in &r.ring {
            if MIDDLES.iter().any(|&w| !self.src.near(blend(w, c), e)) {
                return Near::No;
            }
        }
        for &t in self.ptris.of(b) {
            if !self.has(t, a) {
                put(t, self.corners(self.tp[t as usize]), &mut r.ring);
            }
        }
        let e2 = e * e;
        let mut got = Vec::new();
        let mut last = 0;
        for &t in self.ptris.of(a) {
            for &s in self.held.of(t) {
                let p = self.smp[s as usize];
                // the nearest triangle, and of two at one distance the first in the ring
                let mut best = f64::INFINITY;
                let mut at = last;
                if let Some((_, c, ..)) = r.ring.get(last) {
                    best = point_tri2(p, c[0], c[1], c[2]);
                }
                for (i, (_, c, lo, hi)) in r.ring.iter().enumerate() {
                    if i == last || box2(p, *lo, *hi) > best {
                        continue;
                    }
                    let d = point_tri2(p, c[0], c[1], c[2]);
                    if d < best || (d == best && i < at) {
                        best = d;
                        at = i;
                    }
                }
                if !(best <= e2) {
                    return Near::No;
                }
                last = at;
                got.push((s, r.ring[at].0));
            }
        }
        Near::Yes(got)
    }
    fn waits(&self, grow: f64, most: f64) -> bool {
        let to = (self.grown + grow).abs();
        to > most && to > self.grown.abs()
    }
    fn test(&self, a: u32, b: u32, ask: &Ask, now: u32, r: &mut Room) -> Test {
        let mut x = Test { at: now, ok: false, n: 0, map: [(0, 0); 2], grow: 0.0, near: Near::Unknown };
        let Some(n) = self.allowed(a, b, r, &mut x.map) else { return x };
        x.n = n;
        if self.look.is_some_and(|l| !self.even(a, b, &x.map[..n as usize], ask.stretch, l)) {
            return x;
        }
        x.ok = true;
        x.grow = self.growth(a, b);
        if !self.waits(x.grow, ask.area) {
            x.near = self.within(a, b, ask.e, r);
        }
        x
    }
    /// The collapses to test together when the heap comes to one of the cost `c` that has no test: those that the collapses
    /// have put in below the cost `horizon`. Past it the next `k` are taken as well, and the horizon moves on
    fn ahead(&mut self, c: f64, k: usize, known: &Map<u64, Test>) -> Vec<(u32, u32)> {
        let ver = |x: &Wait| self.ver[x.a as usize] as u64 + ((self.ver[x.b as usize] as u64) << 20) == x.v;
        let mut out: Vec<(u32, u32)> = self.near.drain(..).filter(|x| ver(x)).map(|x| (x.a, x.b)).collect();
        if !(c < self.horizon) {
            self.far.retain(ver);
            self.horizon = f64::INFINITY;
            if self.far.len() > k {
                self.horizon = self.far.select_nth_unstable_by(k, |x, y| x.c.total_cmp(&y.c)).1.c;
            }
            let (horizon, out) = (self.horizon, &mut out);
            self.far.retain(|x| {
                let far = x.c > horizon;
                if !far {
                    out.push((x.a, x.b));
                }
                far
            });
        }
        out.retain(|&(a, b)| !known.get(&pair(a, b)).is_some_and(|t| self.fresh(t, a, b)));
        out
    }
    fn fresh(&self, t: &Test, a: u32, b: u32) -> bool {
        self.touched[a as usize] <= t.at && self.touched[b as usize] <= t.at
    }
    /// a goes onto b. `now`: the number of this collapse
    fn collapse(&mut self, a: u32, b: u32, map: &[(u32, u32)], got: &[(u32, u32)], now: u32, r: &mut Room) {
        let ta = self.ptris.of(a).to_vec();
        let ring = unique(ta.iter().flat_map(|&t| self.tp[t as usize]));
        for &t in &ta {
            self.held.clear(t);
            if self.has(t, b) {
                self.alive[t as usize] = false;
                self.live -= 1;
            } else {
                for k in 0..3 {
                    if self.tp[t as usize][k] == a {
                        self.tp[t as usize][k] = b;
                        let v = &mut self.tv[t as usize][k];
                        *v = map.iter().find(|m| m.0 == *v).unwrap().1;
                    }
                }
                self.ptris.push(b, t);
            }
        }
        for &(s, t) in got {
            self.held.push(t, s);
        }
        self.ptris.clear(a);
        for &p in &ring {
            self.ptris.retain(p, |t| self.alive[t as usize]);
            self.touched[p as usize] = now;
        }
        let qa = self.q[a as usize];
        for (x, y) in self.q[b as usize].iter_mut().zip(qa) {
            *x += y;
        }
        self.w[b as usize] += self.w[a as usize];
        let mut nb = std::mem::take(&mut r.a);
        self.next_to(b, &mut nb);
        for &x in [a, b].iter().chain(&nb) {
            self.ver[x as usize] = (self.ver[x as usize] + 1) % (1 << 20);
            self.touched[x as usize] = now;
        }
        for &x in &nb {
            self.push(b, x);
            self.push(x, b);
            self.next_to(x, &mut r.b);
            for i in 0..r.b.len() {
                let y = r.b[i];
                if y != b {
                    self.push(x, y);
                    if !nb.contains(&y) {
                        self.push(y, x);
                    }
                }
            }
        }
        r.a = nb;
    }
    /// every collapse that the bounds allow. Returns whether there was one
    fn level(&mut self, ask: &Ask) -> bool {
        // every edge again: a collapse over the last error may be under this one
        self.heap.0.clear();
        self.near.clear();
        self.far.clear();
        self.horizon = f64::NEG_INFINITY;
        for t in 0..self.tp.len() as u32 {
            if !self.alive[t as usize] {
                continue;
            }
            for k in 0..3 {
                let p = self.tp[t as usize];
                let (a, b) = (p[k], p[(k + 1) % 3]);
                if !self.ptris.of(a).iter().any(|&o| o < t && self.has(o, b)) {
                    self.push(a, b);
                    self.push(b, a);
                }
            }
        }
        let large = self.tp.len() > LARGE && rayon::current_num_threads() > 1;
        self.touched.fill(0);
        let long = self.tp.len() > LONG;
        let (mut now, mut wait, mut later): (u32, Vec<(u32, u32)>, Later) = (0, vec![], Later::default());
        let mut known: Map<u64, Test> = Map::default();
        let mut r = Room::default();
        while let Some(x) = self.heap.pop() {
            let (a, b) = (x.a, x.b);
            if x.v != self.version(a, b) {
                continue;
            }
            let mut t = known.remove(&pair(a, b)).filter(|t| self.fresh(t, a, b));
            if t.is_none() && large {
                if known.len() > 1 << 20 {
                    known.retain(|&k, t| self.fresh(t, (k >> 32) as u32, k as u32));
                    if known.len() > 3 << 18 {
                        known.clear();
                    }
                }
                let mut l = self.ahead(x.c, (self.live / 64).clamp(64, 4096), &known);
                l.push((a, b));
                l.sort_unstable();
                l.dedup();
                let found: Vec<Test> = l.par_iter().with_min_len(4).map_init(Room::default, |r, &(a, b)| self.test(a, b, ask, now, r)).collect();
                known.extend(l.iter().map(|&(a, b)| pair(a, b)).zip(found));
                t = known.remove(&pair(a, b));
            }
            let mut t = t.unwrap_or_else(|| self.test(a, b, ask, now, &mut r));
            if !t.ok {
                // the same collapse may wait more than once
                known.insert(pair(a, b), t);
                continue;
            }
            if self.waits(t.grow, ask.area) {
                if long {
                    later.push(t.grow, x);
                } else {
                    wait.push((a, b));
                }
                known.insert(pair(a, b), t);
                continue;
            }
            if let Near::Unknown = t.near {
                t.near = self.within(a, b, ask.e, &mut r);
            }
            let Near::Yes(got) = &t.near else {
                known.insert(pair(a, b), t);
                continue;
            };
            if t.grow * self.grown < 0.0 {
                for (x, y) in std::mem::take(&mut wait) {
                    if !self.ptris.of(x).is_empty() {
                        self.push(x, y);
                    }
                }
            }
            self.grown += t.grow;
            now += 1;
            self.collapse(a, b, &t.map[..t.n as usize], got, now, &mut r);
            if long {
                let most = ask.area.max(self.grown.abs());
                while let Some(x) = later.pop([most - self.grown, most + self.grown]) {
                    // one whose neighbourhood has changed is in the heap again already
                    if x.v == self.version(x.a, x.b) {
                        self.heap.push(x);
                    }
                }
            }
        }
        now > 0
    }
    fn tris(&self) -> Vec<u32> {
        self.tv.iter().zip(&self.alive).filter(|x| *x.1).flat_map(|x| *x.0).collect()
    }
    fn write(&self, out: &[Level], small: bool) -> Vec<u8> {
        let mut e = Enc::default();
        e.list(&self.tp).list(&self.tv).list(&self.alive.iter().map(|&x| x as u8).collect::<Vec<_>>());
        self.ptris.write(&mut e);
        self.held.write(&mut e);
        e.list(&self.q).list(&self.w).one(self.grown).one(small as u8);
        write_levels(&mut e, out);
        e.0
    }
    fn read(&mut self, b: &[u8]) -> (Vec<Level>, bool) {
        let mut d = Dec(b);
        self.tp = d.list();
        self.tv = d.list();
        self.alive = d.list::<u8>().iter().map(|&x| x > 0).collect();
        self.live = self.alive.iter().filter(|&&x| x).count();
        self.ptris = Lists::read(&mut d);
        self.held = Lists::read(&mut d);
        self.q = d.list();
        self.w = d.list();
        self.grown = d.one();
        let small = d.one::<u8>() > 0;
        (read_levels(&mut d), small)
    }
}
fn pair(a: u32, b: u32) -> u64 {
    ((a as u64) << 32) | b as u64
}
/// levels that share a list of triangles keep on sharing it
pub fn write_levels(e: &mut Enc, l: &[Level]) {
    e.one(l.len() as u64);
    for (i, x) in l.iter().enumerate() {
        let same = i > 0 && Arc::ptr_eq(&x.tris, &l[i - 1].tris);
        e.one(x.err).one(same as u8);
        if !same {
            e.list(&x.tris);
        }
    }
}
pub fn read_levels(d: &mut Dec) -> Vec<Level> {
    let mut l: Vec<Level> = vec![];
    for _ in 0..d.one::<u64>() {
        let err = d.one();
        let tris = if d.one::<u8>() > 0 { l.last().unwrap().tris.clone() } else { Arc::new(d.list()) };
        l.push(Level { tris, err });
    }
    l
}

/// the longest side of the points' box
fn extent(x: &[V3]) -> f64 {
    (0..3)
        .map(|a| {
            let (l, h) = x.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), p| (l.min(p[a]), h.max(p[a])));
            h - l
        })
        .fold(1e-9, f64::max)
}

/// The levels of one piece: for each error of `errs` (rising), the triangles left when no collapse keeps every sample of the
/// source (corners, edge middles, centres) within the error of the surface that takes its place, and every new triangle
/// within it of the source. `err`: the two-sided distance to the source, measured on the finished level
pub fn simplify_piece<M: Verts + ?Sized>(m: &M, t: &[u32], errs: &[f64], share: f64, double: bool, look: Option<Look>, keep: Option<(&Cache, Sum)>) -> Vec<Level> {
    let nt = t.len() / 3;
    let mut p = Piece::new(m, t, look);
    let source = Source::new(m, t);
    let area0 = p.tp.iter().fold(0.0, |s, &t| s + p.size(t));
    let ext = extent(&p.x);
    let mut out: Vec<Level> = Vec::with_capacity(errs.len());
    let mut small = false;
    let keep = keep.filter(|k| nt > LARGE && k.0.on());
    if let Some(b) = keep.and_then(|(c, k)| c.get("tube_state", k)) {
        (out, small) = p.read(&b);
    }
    for &e in &errs[out.len()..] {
        let ask = Ask { e, area: area0 * share.max((AREA_RISE * e / ext).min(AREA_MAX)), stretch: look.map_or(0.0, |l| l.most * e / errs[0]) };
        let changed = p.level(&ask);
        let bud = double && p.live > 2 && ext <= e;
        if small || (!changed && !out.is_empty() && !bud) {
            out.push(out.last().unwrap().clone());
            continue;
        }
        // a bud that is smaller than the error: every point of it is within the error of any other
        if bud {
            let o = sliver(m, t);
            if !o.is_empty() {
                let err = source.dist(m, &o, f64::INFINITY).max(out.last().map_or(0.0, |l| l.err));
                out.push(Level { tris: Arc::new(o), err });
                small = true;
                continue;
            }
        }
        let o = p.tris();
        let err = source.dist(m, &o, f64::INFINITY);
        out.push(Level { tris: Arc::new(o), err });
        if let Some((c, k)) = keep {
            if out.len() < errs.len() {
                c.put("tube_state", k, p.write(&out, small));
            }
        }
    }
    out
}

/// a small piece as two triangles on four of its own points: its longest line and the points farthest to either side of it
fn sliver<M: Verts + ?Sized>(m: &M, t: &[u32]) -> Vec<u32> {
    let vs = unique(t.iter().copied());
    let farthest = |f: &dyn Fn(V3) -> f64| {
        let (mut v, mut d) = (vs[0], f64::NEG_INFINITY);
        for &x in &vs {
            let y = f(m.at(x));
            if y > d {
                (v, d) = (x, y);
            }
        }
        v
    };
    let sq = |a: V3| dot(a, a);
    let p0 = m.at(vs[0]);
    let a = farthest(&|p| sq(sub(p, p0)));
    let pa = m.at(a);
    let b = farthest(&|p| sq(sub(p, pa)));
    let d = sub(m.at(b), pa);
    let dd = sq(d).max(1e-30);
    let across = |p: V3| {
        let q = sub(p, pa);
        let t = dot(q, d) / dd;
        [q[0] - t * d[0], q[1] - t * d[1], q[2] - t * d[2]]
    };
    let c = farthest(&|p| sq(across(p)));
    let qc = across(m.at(c));
    let e = farthest(&|p| -dot(across(p), qc));
    let same = |x: u32, y: u32| m.pid(x) == m.pid(y);
    let mut o = vec![];
    if !(same(c, a) || same(c, b)) {
        o.extend([a, b, c]);
    }
    if !(same(e, a) || same(e, b) || same(e, c)) {
        o.extend([b, a, e]);
    }
    o
}

/// a piece that its levels are measured against
pub struct Source {
    tris: Vec<[V3; 3]>,
    tree: Bvh,
}
impl Source {
    pub fn new<M: Verts + ?Sized>(m: &M, t: &[u32]) -> Source {
        let tris = m.tris(t);
        Source { tree: Bvh::new(tris.clone()), tris }
    }
    /// the two-sided distance to a triangle list: corners, edge middles and centres of each to the surface of the other.
    /// Over `most` it is any number over `most`
    pub fn dist<M: Verts + ?Sized>(&self, m: &M, t: &[u32], most: f64) -> f64 {
        if t.is_empty() {
            return f64::INFINITY;
        }
        let b = m.tris(t);
        let e = farthest(&b, &self.tree, 0.0);
        if e > most {
            return e;
        }
        farthest(&self.tris, &Bvh::new(b), e)
    }
}

/// the segments of a leaf strip, and how much more of the texture than the source's outline shows it may show
const STRIP_MAX: usize = 3;
const STRIP_MORE: f64 = 1.12;
/// the same for a polygon, which shrinks about its middle until it covers what the source covers
const POLY_MORE: f64 = 1.7;

type Uv = [f64; 2];
fn inside(poly: &[Uv], u: f64, v: f64) -> bool {
    let (mut p, mut m) = (false, false);
    for k in 0..poly.len() {
        let (a, b) = (poly[k], poly[(k + 1) % poly.len()]);
        let e = (b[0] - a[0]) * (v - a[1]) - (b[1] - a[1]) * (u - a[0]);
        if e > 0.0 {
            p = true
        } else if e < 0.0 {
            m = true
        }
    }
    !(p && m)
}
/// A flat piece as the smallest polygon of 3 to 6 corners about its outline in the texture, or None
fn polygon(m: &mut Over, smp: &[[f64; 5]], shown: &[Uv], own: f64, turn: f64, oct: u16, e: f64) -> Option<Level> {
    // the plane: P = X0 + u X1 + v X2, least squares about the middle
    let n = smp.len() as f64;
    let c = [0, 1, 2, 3, 4].map(|a| smp.iter().fold(0.0, |s, q| s + q[a]) / n);
    let (mut uu, mut uv, mut vv, mut pu, mut pv) = (0.0, 0.0, 0.0, [0.0; 3], [0.0; 3]);
    for q in smp {
        let (u, v) = (q[0] - c[0], q[1] - c[1]);
        uu += u * u;
        uv += u * v;
        vv += v * v;
        for a in 0..3 {
            let x = q[2 + a] - c[2 + a];
            pu[a] += u * x;
            pv[a] += v * x;
        }
    }
    let det: f64 = uu * vv - uv * uv;
    if !(det > 1e-9 * uu * vv) {
        return None;
    }
    let x1: V3 = [0, 1, 2].map(|a| (pu[a] * vv - pv[a] * uv) / det);
    let x2: V3 = [0, 1, 2].map(|a| (pv[a] * uu - pu[a] * uv) / det);
    let place = |u: f64, v: f64| -> V3 { [0, 1, 2].map(|a| c[2 + a] + (u - c[0]) * x1[a] + (v - c[1]) * x2[a]) };
    // the farthest move of the source's points when the plane shrinks to `s` about the middle
    let off = |s: f64| {
        smp.iter().fold(0f64, |e, q| {
            let p = place(c[0] + (q[0] - c[0]) * s, c[1] + (q[1] - c[1]) * s);
            e.max(len(sub(p, [q[2], q[3], q[4]])))
        })
    };
    if off(1.0) > e {
        return None;
    }
    // the outline's hull (counter-clockwise), then the edges go whose loss adds the least area, their neighbours meeting beyond
    let mut pts: Vec<Uv> = smp.iter().map(|q| [q[0], q[1]]).collect();
    pts.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
    pts.dedup();
    let area = |a: Uv, b: Uv, c: Uv| (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    let half = |l: &mut dyn Iterator<Item = Uv>| {
        let mut o: Vec<Uv> = vec![];
        for p in l {
            while o.len() > 1 && area(o[o.len() - 2], o[o.len() - 1], p) <= 0.0 {
                o.pop();
            }
            o.push(p);
        }
        o.pop();
        o
    };
    let mut hull = half(&mut pts.iter().copied());
    hull.extend(half(&mut pts.iter().rev().copied()));
    if hull.len() < 3 {
        return None;
    }
    let mut fits: Vec<Vec<Uv>> = vec![];
    if hull.len() <= 6 {
        fits.push(hull.clone());
    }
    while hull.len() > 3 {
        let k = hull.len();
        let (mut best, mut to) = (f64::INFINITY, None);
        for i in 0..k {
            let (a, b, c, d) = (hull[(i + k - 1) % k], hull[i], hull[(i + 1) % k], hull[(i + 2) % k]);
            let (r, s) = ([b[0] - a[0], b[1] - a[1]], [c[0] - d[0], c[1] - d[1]]);
            let x = r[0] * s[1] - r[1] * s[0];
            if !(x > 1e-9) {
                continue;
            }
            let t = ((d[0] - a[0]) * s[1] - (d[1] - a[1]) * s[0]) / x;
            let p = [a[0] + t * r[0], a[1] + t * r[1]];
            if t < 1.0 || p.iter().any(|&z| z < 0.0 || z > 65535.0) {
                continue;
            }
            let more = area(b, p, c);
            if more >= -1e-6 && more < best {
                best = more;
                to = Some((i, p));
            }
        }
        let Some((i, p)) = to else { break };
        hull[i] = p;
        hull.remove((i + 1) % k);
        if hull.len() <= 6 {
            fits.push(hull.clone());
        }
    }
    let span = |a: usize| pts.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), p| (l.min(p[a]), h.max(p[a])));
    let ((u0, u1), (v0, v1)) = (span(0), span(1));
    fits.push(vec![[u0, v0], [u1, v0], [u1, v1], [u0, v1]]);
    fits.reverse();
    fits.sort_by_key(|f| f.len());
    for h in fits {
        let more = shown.iter().filter(|q| inside(&h, q[0], q[1])).count() as f64 / own;
        if more > POLY_MORE {
            continue;
        }
        let s = 1.0 / more.max(1.0).sqrt();
        let err = off(s);
        if err > e {
            continue;
        }
        let Some(g) = h.iter().map(|q| inside16(m.grid(place(c[0] + (q[0] - c[0]) * s, c[1] + (q[1] - c[1]) * s)))).collect::<Option<Vec<_>>>() else { continue };
        let at: Vec<u32> = g
            .iter()
            .zip(&h)
            .map(|(&x, h)| {
                let p = m.pid_of(x);
                m.vertex(p, oct, [round(h[0]) as u16, round(h[1]) as u16])
            })
            .collect();
        if unique(at.iter().map(|&v| m.pid(v))).len() < at.len() {
            continue;
        }
        let mut tris = vec![];
        for i in 1..at.len() - 1 {
            tris.extend(if turn < 0.0 { [at[0], at[i + 1], at[i]] } else { [at[0], at[i], at[i + 1]] });
        }
        return Some(Level { tris: Arc::new(tris), err: err + m.step() });
    }
    None
}

/// A flat or bent leaf piece as a strip of 1 to 3 quads over the rectangle of the texture that the piece uses. Its points are
/// the least-squares surface of the piece over (u, v). None where no strip is within `e`, or where the rectangle shows more
/// than the piece did
pub fn strip_piece(m: &mut Over, t: &[u32], e: f64, opaque: &(dyn Fn(f64, f64) -> bool + Sync)) -> Option<Level> {
    let mut smp: Vec<[f64; 5]> = vec![];
    let (mut lo, mut hi, mut n, mut turn) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2], [0f64; 3], 0f64);
    let at = |m: &Over, v: u32| {
        let (u, p) = (m.uv(v), m.at(v));
        [u[0] as f64, u[1] as f64, p[0], p[1], p[2]]
    };
    for q in t.chunks_exact(3) {
        let c = [at(m, q[0]), at(m, q[1]), at(m, q[2])];
        for k in 0..3 {
            smp.push(c[k]);
            let mut h = c[k];
            for a in 0..5 {
                h[a] = (h[a] + c[(k + 1) % 3][a]) / 2.0;
            }
            smp.push(h);
            for a in 0..2 {
                lo[a] = lo[a].min(c[k][a]);
                hi[a] = hi[a].max(c[k][a]);
            }
        }
        turn += (c[1][0] - c[0][0]) * (c[2][1] - c[0][1]) - (c[2][0] - c[0][0]) * (c[1][1] - c[0][1]);
        for &v in q {
            let d = oct_unit(m.oct(v));
            for a in 0..3 {
                n[a] += d[a];
            }
        }
    }
    let ext = [hi[0] - lo[0], hi[1] - lo[1]];
    if ext[0] < 2.0 || ext[1] < 2.0 {
        return None;
    }
    // the places of the rectangle where the texture shows, and how many of them the piece itself shows
    const N: usize = 32;
    let mut shown: Vec<Uv> = vec![];
    for j in 0..N {
        for i in 0..N {
            let (u, v) = (lo[0] + (i as f64 + 0.5) / N as f64 * ext[0], lo[1] + (j as f64 + 0.5) / N as f64 * ext[1]);
            if opaque(u, v) {
                shown.push([u, v]);
            }
        }
    }
    let src: Vec<[Uv; 3]> = t.chunks_exact(3).map(|q| [q[0], q[1], q[2]].map(|v| m.uv(v).map(|x| x as f64))).collect();
    let own = shown.iter().filter(|q| src.iter().any(|t| inside(t, q[0], q[1]))).count();
    if own == 0 {
        return None;
    }
    if let Some(p) = polygon(m, &smp, &shown, own as f64, turn, oct_of(n), e) {
        return Some(p);
    }
    if shown.len() as f64 > STRIP_MORE * own as f64 {
        return None;
    }
    for seg in 1..=STRIP_MAX {
        for ax in 0..if seg == 1 { 1 } else { 2 } {
            // unknowns: a point at each end of each cross line
            const MOST: usize = (STRIP_MAX + 1) * 2;
            let k = (seg + 1) * 2;
            let s = seg as f64;
            let mut a = [[0f64; MOST + 3]; MOST];
            let basis = |q: &[f64; 5]| {
                let t = ((q[ax] - lo[ax]) / ext[ax] * s).max(0.0).min(s);
                let x = (q[1 - ax] - lo[1 - ax]) / ext[1 - ax];
                let i = (t.floor() as usize).min(seg - 1);
                let f = t - i as f64;
                let mut b = [0f64; MOST];
                b[i * 2] = (1.0 - f) * (1.0 - x);
                b[i * 2 + 1] = (1.0 - f) * x;
                b[i * 2 + 2] = f * (1.0 - x);
                b[i * 2 + 3] = f * x;
                b
            };
            let mid = [2, 3, 4].map(|a| smp.iter().fold(0.0, |x, q| x + q[a]) / smp.len() as f64);
            for q in &smp {
                let b = basis(q);
                for i in 0..k {
                    if b[i] == 0.0 {
                        continue;
                    }
                    for j in 0..k {
                        a[i][j] += b[i] * b[j];
                    }
                    for c in 0..3 {
                        a[i][k + c] += b[i] * (q[2 + c] - mid[c]);
                    }
                }
            }
            for i in 0..k {
                a[i][i] += 1e-4;
            }
            let mut sound = true;
            for i in 0..k {
                let mut p = i;
                for r in i + 1..k {
                    if a[r][i].abs() > a[p][i].abs() {
                        p = r;
                    }
                }
                a.swap(i, p);
                if a[i][i].abs() < 1e-12 {
                    sound = false;
                    break;
                }
                for r in 0..k {
                    if r != i {
                        let f = a[r][i] / a[i][i];
                        if f != 0.0 {
                            for c in i..k + 3 {
                                a[r][c] -= f * a[i][c];
                            }
                        }
                    }
                }
            }
            if !sound {
                continue;
            }
            let Some(q) = (0..k).map(|i| inside16(m.grid([0, 1, 2].map(|c| a[i][k + c] / a[i][i] + mid[c])))).collect::<Option<Vec<_>>>() else { continue };
            let (l, st) = (m.lo(), m.step());
            let y: Vec<V3> = q.iter().map(|x| [0, 1, 2].map(|a| l[a] + x[a] as f64 * st)).collect();
            let mut err = 0f64;
            for s in &smp {
                let b = basis(s);
                err = err.max(len([0, 1, 2].map(|a| (0..k).fold(0.0, |x, i| x + b[i] * y[i][a]) - s[2 + a])));
                if err > e {
                    break;
                }
            }
            if err > e {
                continue;
            }
            let oct = oct_of(n);
            let vs: Vec<u32> = q
                .iter()
                .enumerate()
                .map(|(i, &x)| {
                    let mut uv = [0u16; 2];
                    uv[ax] = round(lo[ax] + (i >> 1) as f64 / s * ext[ax]) as u16;
                    uv[1 - ax] = if i & 1 == 1 { hi[1 - ax] } else { lo[1 - ax] } as u16;
                    let p = m.pid_of(x);
                    m.vertex(p, oct, uv)
                })
                .collect();
            // the same side up as the piece's triangles
            let flip = (ax == 1) != (turn < 0.0);
            let mut tris = vec![];
            for i in 0..seg {
                let [a, b, c, d] = [vs[i * 2], vs[i * 2 + 2], vs[i * 2 + 3], vs[i * 2 + 1]];
                tris.extend(if flip { [a, c, b, a, d, c] } else { [a, b, c, a, c, d] });
            }
            if unique(tris.iter().map(|&v| m.pid(v))).len() < vs.len() {
                continue;
            }
            return Some(Level { tris: Arc::new(tris), err });
        }
    }
    None
}

pub struct PieceOpts<'a> {
    /// whether the texture shows at a stored (u, v): a level may then draw a leaf as a strip of quads
    pub opaque: Option<&'a (dyn Fn(f64, f64) -> bool + Sync)>,
    /// the errors of the levels, metres, rising. With `floor` over 0, level 0 is the piece at that error, drawn as error 0
    pub errs: Vec<f64>,
    pub floor: f64,
    /// a leaf: seen from both sides, coincident triangles once
    pub double: bool,
    /// the coarse levels: a leaf as four triangles, two or one, a tube as a prism (coarse.rs)
    pub coarse: bool,
    pub group_tris: usize,
    pub group_bytes: usize,
}
pub struct Block {
    pub clusters: Vec<u32>,
    pub pieces: Vec<u32>,
    pub tris: usize,
}
pub struct LevelNote {
    pub mm: f64,
    pub triangles: usize,
    pub clusters: usize,
    pub bytes: usize,
}
pub struct PieceOut {
    pub blocks: Vec<Block>,
    pub pieces: Vec<Vec<u32>>,
    pub levels: Vec<LevelNote>,
    pub root_err: f64,
}
/// where a piece's coarse shape is within a level's error and has fewer triangles, it takes the level's place
fn coarser(m: &mut Over, t: &[u32], l: &mut [Level], errs: &[f64], double: bool) {
    fn put(l: &mut [Level], errs: &[f64], made: Option<Level>, from: usize) {
        if let Some(x) = made {
            for k in from..l.len() {
                if x.err <= errs[k] && x.tris.len() < l[k].tris.len() {
                    l[k] = x.clone();
                }
            }
        }
    }
    let source = Source::new(m, t);
    if double {
        let Some(f) = leaf_frame(m, t) else { return };
        for k in 1..l.len() {
            if Arc::ptr_eq(&l[k].tris, &l[k - 1].tris) {
                continue;
            }
            if let Some(s) = same_cover(m, &f, &l[k].tris) {
                let was = l[k].clone();
                let now = Level { err: source.dist(m, &s, f64::INFINITY).max(l[k - 1].err), tris: Arc::new(s) };
                for x in l[k..].iter_mut() {
                    if !Arc::ptr_eq(&x.tris, &was.tris) {
                        break;
                    }
                    *x = now.clone();
                }
            }
        }
        if t.len() > 6 {
            for n in [4, 2, 1] {
                let made = coarse_leaf(m, &f, n, &|m, t| source.dist(m, t, f64::INFINITY));
                put(l, errs, made, 1);
            }
        }
    } else {
        let Some(f) = tube_line(m, t) else { return };
        let wide = 2.0 * f.at.iter().map(|x| x.1).fold(f64::NEG_INFINITY, f64::max);
        same_areas(m, &f, l, 1, &|m, t| source.dist(m, t, f64::INFINITY));
        // under half a pixel wide it is a sheet: seen from its edge it is gone, which shows on nothing wider
        for k in 1..l.len() {
            let to = |m: &Over, t: &[u32], most: f64| source.dist(m, t, most);
            let made = coarse_tube(m, &f, errs[k], &to, false);
            put(l, errs, made, k);
            if wide < errs[k] / 2.0 {
                let made = coarse_tube(m, &f, errs[k], &to, true);
                put(l, errs, made, k);
            }
        }
    }
}
/// what a piece added goes into the mesh, and its levels name it there. Levels that shared a list go on sharing it
pub fn commit_levels(m: &mut Mesh, l: &mut [Level], added: Added) {
    let to = added.commit(m, l.iter().map(|x| &x.tris[..]));
    let old: Vec<_> = l.iter().map(|x| x.tris.clone()).collect();
    for k in 0..l.len() {
        if let Some(j) = (0..k).find(|&j| Arc::ptr_eq(&old[j], &old[k])) {
            l[k].tris = l[j].tris.clone();
        } else if let Some(t) = to.list(&old[k]) {
            l[k].tris = Arc::new(t);
        }
    }
}

/// The triangle levels of a library part made of loose pieces, as clusters and groups. The blocks it returns are the last
/// level's: whole pieces, so voxel levels may go on over them
pub fn piece_levels(m: &mut Mesh, t: &[u32], part: u16, dag: &mut Dag, o: &PieceOpts) -> PieceOut {
    let pieces = if o.double { pieces_of(m, &without_twins(m, t)) } else { pieces_of(m, t) };
    let floor = o.floor > 0.0;
    let errs: Vec<f64> = if floor { [o.floor].iter().chain(&o.errs).copied().collect() } else { o.errs.clone() };
    let made: Vec<(Vec<Level>, Added)> = pieces
        .par_iter()
        .with_max_len(1)
        .map(|p| {
            let mut l = simplify_piece(&*m, p, &errs, if o.double { AREA } else { AREA_TUBE }, o.double, None, None);
            if floor {
                l[0].err = 0.0;
            } else {
                l.insert(0, Level { tris: Arc::new(p.clone()), err: 0.0 });
            }
            let mut over = Over::new(m);
            // where a strip of quads is within the level's error and has fewer triangles, it takes the piece's place
            if let (true, Some(f)) = (o.double, o.opaque) {
                for k in 1..l.len() {
                    if let Some(s) = strip_piece(&mut over, p, errs[if floor { k } else { k - 1 }], f) {
                        if s.tris.len() < l[k].tris.len() {
                            l[k] = s;
                        }
                    }
                }
            }
            if o.coarse {
                if floor {
                    coarser(&mut over, p, &mut l, &errs, o.double);
                } else {
                    let e: Vec<f64> = [0.0].iter().chain(&errs).copied().collect();
                    coarser(&mut over, p, &mut l, &e, o.double);
                }
            }
            (l, over.done())
        })
        .collect();
    let lv: Vec<Vec<Level>> = made
        .into_iter()
        .map(|(mut l, a)| {
            commit_levels(m, &mut l, a);
            l
        })
        .collect();
    let m = &*m;
    // the pieces in Morton order of their centres
    let cen: Vec<Sphere> = pieces.iter().map(|p| sphere_of_tris(m, p)).collect();
    let span = |a: usize| cen.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), s| (l.min(s[a]), h.max(s[a])));
    let span = [span(0), span(1), span(2)];
    let ext = span.iter().fold(1e-9f64, |e, s| e.max(s.1 - s.0));
    let mut order: Vec<(u32, u32)> = cen
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let q = [0, 1, 2].map(|a| ((s[a] - span[a].0) / ext * 1023.0).floor() as i32);
            (morton3(q[0], q[1], q[2]), i as u32)
        })
        .collect();
    order.sort_unstable();
    let max = o.group_tris;
    let tri = |ps: &[u32], k: usize| ps.iter().map(|&p| lv[p as usize][k].tris.len() / 3).sum::<usize>();
    let cut = |ps: &[u32], k: usize| {
        let t: Vec<u32> = ps.iter().flat_map(|&p| lv[p as usize][k].tris.iter().copied()).collect();
        build_clusters(m, &t, if o.coarse { 255 } else { MAXV })
    };
    /// whole blocks joined along the order until a group is full
    fn join(d: &Dag, bs: Vec<Block>, max: usize, most: usize) -> Vec<Block> {
        let mut out: Vec<Block> = vec![];
        let mut bytes = 0;
        for b in bs {
            let n = d.bytes(&b.clusters);
            match out.last_mut() {
                Some(l) if l.tris + b.tris <= max && bytes + n <= most => {
                    l.clusters.extend(b.clusters);
                    l.pieces.extend(b.pieces);
                    l.tris += b.tris;
                    bytes += n;
                }
                _ => {
                    out.push(b);
                    bytes = n;
                }
            }
        }
        out
    }
    // level 0: runs of pieces, clusters inside a run
    let mut runs: Vec<Vec<u32>> = vec![];
    for (_, p) in order {
        match runs.last_mut() {
            Some(l) if tri(l, 0) + tri(&[p], 0) <= max => l.push(p),
            _ => runs.push(vec![p]),
        }
    }
    let first: Vec<Vec<Vec<u32>>> = runs.par_iter().map(|r| cut(r, 0)).collect();
    let mut blocks: Vec<Block> = runs
        .into_iter()
        .zip(first)
        .map(|(r, c)| Block {
            tris: tri(&r, 0),
            pieces: r,
            clusters: c
                .into_iter()
                .map(|x| {
                    let own = sphere_of_tris(m, &x);
                    dag.push(Cluster::tri(x, 0, own, 0.0, -1, part))
                })
                .collect(),
        })
        .collect();
    let mut levels = vec![];
    let mut note = |d: &Dag, mm: f64, bs: &[Block]| {
        let ids: Vec<u32> = bs.iter().flat_map(|b| b.clusters.iter().copied()).collect();
        levels.push(LevelNote { mm, triangles: ids.iter().map(|&c| d.c[c as usize].tris.len() / 3).sum(), clusters: ids.len(), bytes: d.bytes(&ids) });
    };
    note(dag, o.floor * 1000.0, &blocks);
    let mut root_err = 0f64;
    for k in 1..=o.errs.len() {
        blocks = join(dag, blocks, max, o.group_bytes);
        // too few less: the block waits for the next level
        let new: Vec<Option<Vec<Vec<u32>>>> = blocks.par_iter().map(|b| (tri(&b.pieces, k) as f64 <= 0.85 * b.tris as f64).then(|| cut(&b.pieces, k))).collect();
        blocks = blocks
            .into_iter()
            .zip(new)
            .map(|(b, c)| {
                let Some(c) = c else { return b };
                let bytes = dag.bytes(&b.clusters);
                assert!(bytes <= o.group_bytes, "part {part}: a group of {} pieces, {} triangles, {bytes} B is over a page", b.pieces.len(), b.tris);
                let mut gs = sphere_of_spheres(b.clusters.iter().map(|&c| dag.c[c as usize].own));
                let err = b.pieces.iter().map(|&p| lv[p as usize][k].err).chain(b.clusters.iter().map(|&c| dag.c[c as usize].own_err * 1.0001)).fold(1e-6, f64::max);
                // a leaf's polygon may reach out of its triangles by more than the level's error: the sphere holds it
                let far = c.iter().flatten().map(|&v| len(sub(m.at(v), [gs[0], gs[1], gs[2]]))).fold(f64::NEG_INFINITY, f64::max) - gs[3] - err;
                if far > 0.0 {
                    gs[3] += far;
                }
                let gid = dag.g.len() as i32;
                let products: Vec<u32> = c.into_iter().map(|x| dag.push(Cluster::tri(x, k as i32, gs, err, gid, part))).collect();
                dag.group(Group { members: b.clusters, products: products.clone(), sphere: gs, err, level: k as i32 - 1, how: How::Collapse, part });
                root_err = root_err.max(err);
                Block { clusters: products, tris: tri(&b.pieces, k), pieces: b.pieces }
            })
            .collect();
        note(dag, o.errs[k - 1] * 1000.0, &blocks);
    }
    let blocks = join(dag, blocks, max, o.group_bytes);
    PieceOut { blocks, pieces, levels, root_err }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::tests::sheet;
    fn tube(n: u32, sides: u32) -> (Mesh, Vec<u32>) {
        let mut m = Mesh::new([0.0; 3], 0.0005);
        let mut r = Rng::new(2);
        let mut at = vec![];
        for i in 0..=n {
            for s in 0..sides {
                let a = s as f64 / sides as f64 * 2.0 * std::f64::consts::PI;
                let w = 0.1 + 0.004 * r.next();
                let q = m.grid([0.5 + w * a.cos() + 0.1 * (i as f64 * 0.05).sin(), i as f64 * 0.02, 0.5 + w * a.sin()]);
                let p = m.pid_of(inside16(q).unwrap());
                at.push(m.vertex(p, oct_of([a.cos(), 0.0, a.sin()]), [(s * 1000) as u16, (i * 10) as u16]));
            }
        }
        let mut t = vec![];
        for i in 0..n {
            for s in 0..sides {
                let v = |i: u32, s: u32| at[(i * sides + s % sides) as usize];
                t.extend([v(i, s), v(i + 1, s), v(i + 1, s + 1), v(i, s), v(i + 1, s + 1), v(i, s + 1)]);
            }
        }
        (m, t)
    }
    /// the distance over every pair, with no tree
    fn plain(a: &[[V3; 3]], b: &[[V3; 3]]) -> f64 {
        let mut e = 0f64;
        for (x, y) in [(a, b), (b, a)] {
            for t in x {
                for p in t.iter().copied().chain(MIDDLES.iter().map(|&w| blend(w, t))) {
                    e = e.max(y.iter().map(|q| point_tri2(p, q[0], q[1], q[2])).fold(f64::INFINITY, f64::min).sqrt());
                }
            }
        }
        e
    }
    #[test]
    fn each_level_is_within_its_error_of_the_source() {
        let errs = [0.002, 0.004, 0.008, 0.016];
        for (m, t, double) in [sheet(24, 6.0), tube(40, 16)].into_iter().zip([true, false]).map(|((m, t), d)| (m, t, d)) {
            let l = simplify_piece(&m, &t, &errs, 0.05, double, None, None);
            let mut last = t.len();
            for (l, e) in l.iter().zip(errs) {
                assert!(l.err <= e * 1.5 && l.tris.len() <= last, "{} over {e}", l.err);
                assert_eq!(l.err, plain(&m.tris(&t), &m.tris(&l.tris)));
                last = l.tris.len();
            }
            assert!(last < t.len() / 8, "{last} of {}", t.len());
        }
    }
    #[test]
    fn threads_do_not_change_a_large_piece_and_neither_does_a_stop() {
        let (m, t) = tube(400, 30);
        assert!(t.len() / 3 > LARGE);
        let errs = [0.001, 0.002, 0.006];
        let run = |n: usize, k: Option<(&Cache, Sum)>, errs: &[f64]| {
            let pool = rayon::ThreadPoolBuilder::new().num_threads(n).build().unwrap();
            pool.install(|| simplify_piece(&m, &t, errs, AREA_TUBE, false, Some(Look { size: [1.0, 1.0], most: 4.0 }), k))
        };
        let (a, b) = (run(1, None, &errs), run(6, None, &errs));
        let same = |a: &[Level], b: &[Level]| a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.tris == y.tris && x.err == y.err);
        assert!(same(&a, &b));
        let dir = std::env::temp_dir().join(format!("convert_pieces_{}", std::process::id()));
        let (c, key) = (Cache(Some(dir.clone())), Sum::default());
        run(6, Some((&c, key)), &errs);
        // the state after two of the three levels is kept: the second run makes only the third one
        assert!(c.get("tube_state", key).is_some());
        assert!(same(&a, &run(6, Some((&c, key)), &errs)));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn heap_gives_the_cheapest() {
        let mut r = Rng::new(1);
        let mut h = Heap::default();
        let mut c: Vec<f64> = (0..500).map(|_| (r.next() * 50.0).floor()).collect();
        for &c in &c {
            h.push(Wait { c, a: 0, b: 0, v: 0 });
        }
        c.sort_by(f64::total_cmp);
        assert!(c.iter().all(|&c| h.pop().unwrap().c == c) && h.pop().is_none());
    }
}
