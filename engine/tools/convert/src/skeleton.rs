//! The trunk and the branches of a broad-leaved tree as cluster levels (tools/hero/skeleton.ts): each tube is simplified as
//! a whole. A group is a box of space, the boxes are a tree of halves, and a level joins two halves when a group may hold
//! both. A long tube is cut by the boxes: a triangle that lies in two boxes is drawn by both, so no gap opens between them.
use crate::cache::*;
use crate::coarse::{coarse_tube, same_areas, tube_line};
use crate::geom::*;
use crate::mesh::*;
use crate::num::*;
use crate::pieces::*;
use rayon::prelude::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

/// the most triangles of a tube whose middle line is measured, and of a group's members
const LINE_TRIS: usize = 3000;
const GROUP_TRIS: usize = 2048;
const LEAF_TRIS: usize = 1024;

/// The levels of every tube of a skeleton at the errors `errs`, in the order of pieces_of. The large tubes come first, a few
/// at a time: each one spreads its own tests over the threads. The small ones run side by side
pub fn tube_levels(m: &Mesh, pieces: &[Vec<u32>], errs: &[f64], look: Option<Look>, cache: &Cache, log: &(dyn Fn(String) + Sync)) -> Vec<Vec<Level>> {
    let one = |p: &[u32]| {
        let large = p.len() / 3 > LARGE;
        if !large || !cache.on() {
            return simplify_piece(m, p, errs, AREA_TUBE, false, look, None);
        }
        let t0 = std::time::Instant::now();
        // the tube by its content: corners, texture and normals, and the options
        let mut key = Sum::of(&p.iter().map(|&v| m.q(m.pid(v))).collect::<Vec<_>>());
        key.add(Sum::of(&p.iter().map(|&v| [m.uv(v)[0], m.uv(v)[1], m.oct(v)]).collect::<Vec<_>>()));
        key.add(Sum::of(p)).num(&m.lo).num(&[m.step]).num(errs).num(&look.map_or(vec![], |l| vec![l.size[0], l.size[1], l.most]));
        if let Some(b) = cache.get("tube", key) {
            return read_levels(&mut Dec(&b));
        }
        let l = simplify_piece(m, p, errs, AREA_TUBE, false, look, Some((cache, key)));
        let mut e = Enc::default();
        write_levels(&mut e, &l);
        cache.put("tube", key, e.0);
        cache.drop("tube_state", key);
        log(format!("a tube of {} triangles: {:.1} s", p.len() / 3, t0.elapsed().as_secs_f64()));
        l
    };
    let mut order: Vec<usize> = (0..pieces.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(pieces[i].len()));
    let (large, small): (Vec<usize>, Vec<usize>) = order.into_iter().partition(|&i| pieces[i].len() / 3 > LARGE);
    let out: Vec<Mutex<Vec<Level>>> = pieces.iter().map(|_| Mutex::default()).collect();
    let next = AtomicUsize::new(0);
    // a thread of its own for each large tube: it only waits while the pool tests collapses
    let work = || {
        while let Some(&i) = large.get(next.fetch_add(1, Ordering::Relaxed)) {
            *out[i].lock().unwrap() = one(&pieces[i]);
        }
    };
    let n = rayon::current_num_threads();
    if n == 1 {
        work();
    } else {
        std::thread::scope(|s| {
            for _ in 0..large.len().min(n.div_ceil(3)) {
                s.spawn(work);
            }
        });
    }
    small.par_iter().with_max_len(1).for_each(|&i| *out[i].lock().unwrap() = one(&pieces[i]));
    out.into_iter().map(|x| x.into_inner().unwrap()).collect()
}

/// each level at the area of its tube, and where a prism of three sides is within a level's error and has fewer triangles, it
/// takes the level's place
pub fn prisms(m: &mut Over, l: &mut [Level], errs: &[f64]) {
    let Some(b) = l.iter().position(|x| x.tris.len() / 3 <= LINE_TRIS) else { return };
    let from = l[b].clone();
    let Some(f) = tube_line(m, &from.tris) else { return };
    let source = Source::new(m, &from.tris);
    same_areas(m, &f, l, b + 1, &|m, t| source.dist(m, t, f64::INFINITY) + from.err);
    for k in b + 1..l.len() {
        let Some(s) = coarse_tube(m, &f, errs[k] - from.err, &|m, t, most| source.dist(m, t, most), false) else { continue };
        let made = Level { err: (s.err + from.err).max(l[k - 1].err), tris: s.tris };
        for j in k..l.len() {
            if made.err <= errs[j] && made.tris.len() < l[j].tris.len() {
                l[j] = made.clone();
            }
        }
    }
}
pub fn all_prisms(m: &mut Mesh, l: &mut [Vec<Level>], errs: &[f64]) {
    let base = &*m;
    let added: Vec<Added> = l
        .par_iter_mut()
        .with_max_len(1)
        .map(|l| {
            let mut o = Over::new(base);
            prisms(&mut o, l, errs);
            o.done()
        })
        .collect();
    for (l, a) in l.iter_mut().zip(added) {
        commit_levels(m, l, a);
    }
}

struct Box3 {
    lo: V3,
    hi: V3,
    small: Vec<u32>,
    /// the two halves and the axis that parts them
    kids: Option<([u32; 2], usize)>,
    block: Option<(Vec<u32>, usize)>,
}
/// whether a triangle has a part inside a box
fn meets(p: &[V3; 3], lo: V3, hi: V3) -> bool {
    let mut poly = [[0f64; 3]; 12];
    poly[..3].copy_from_slice(p);
    let mut n = 3;
    for a in 0..3 {
        for s in [true, false] {
            let d = |q: V3| if s { q[a] - lo[a] } else { hi[a] - q[a] };
            let (mut out, mut m) = ([[0f64; 3]; 12], 0);
            for i in 0..n {
                let (q, r) = (poly[i], poly[(i + 1) % n]);
                let (x, y) = (d(q), d(r));
                if x >= 0.0 {
                    out[m] = q;
                    m += 1;
                }
                if (x >= 0.0) != (y >= 0.0) {
                    out[m] = [0, 1, 2].map(|k| q[k] + (r[k] - q[k]) * x / (x - y));
                    m += 1;
                }
            }
            (poly, n) = (out, m);
            if s && n == 0 {
                return false;
            }
        }
        if n == 0 {
            return false;
        }
    }
    n > 2
}
struct Item {
    c: V3,
    n: usize,
    small: u32,
}
fn halves(b: &mut Vec<Box3>, mut it: Vec<Item>, lo: V3, hi: V3) -> u32 {
    let me = b.len();
    let n: usize = it.iter().map(|x| x.n).sum();
    b.push(Box3 { lo, hi, small: vec![], kids: None, block: None });
    if n <= LEAF_TRIS || it.len() < 2 {
        b[me].small = it.iter().filter(|x| x.small != NONE).map(|x| x.small).collect();
        return me as u32;
    }
    let span = [0, 1, 2].map(|a| {
        let (l, h) = it.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), x| (l.min(x.c[a]), h.max(x.c[a])));
        h - l
    });
    let a = (0..3).find(|&a| span[a] == span[0].max(span[1]).max(span[2])).unwrap();
    // equal middles keep their order
    it.sort_by(|x, y| x.c[a].partial_cmp(&y.c[a]).unwrap());
    let (mut k, mut s) = (0, 0f64);
    while k < it.len() - 1 && s + it[k].n as f64 / 2.0 < n as f64 / 2.0 {
        s += it[k].n as f64;
        k += 1;
    }
    let k = k.max(1);
    let at = (it[k - 1].c[a] + it[k].c[a]) / 2.0;
    let right = it.split_off(k);
    let (mut mid_hi, mut mid_lo) = (hi, lo);
    mid_hi[a] = at;
    mid_lo[a] = at;
    let x = halves(b, it, lo, mid_hi);
    let y = halves(b, right, mid_lo, hi);
    b[me].kids = Some(([x, y], a));
    me as u32
}
pub struct SkeletonNote {
    pub mm: f64,
    pub triangles: usize,
    pub clusters: usize,
}
pub struct SkeletonOut {
    pub levels: Vec<SkeletonNote>,
    pub roots: Vec<u32>,
}

/// The clusters and groups of a skeleton from its tubes' levels. Level 0 is drawn as error 0, errs[k] is the bound of level k
pub fn skeleton_levels(m: &Mesh, lv: &[Vec<Level>], errs: &[f64], part: u16, dag: &mut Dag, group_bytes: usize) -> SkeletonOut {
    let is_big = |i: usize| lv[i][0].tris.len() / 3 > LEAF_TRIS;
    let big: Vec<u32> = (0..lv.len()).filter(|&i| is_big(i)).map(|i| i as u32).collect();
    // what the halves are made of: the middles of the small tubes and of the long tubes' triangles, with their triangles
    let mut items = vec![];
    for (i, l) in lv.iter().enumerate() {
        let t = &l[0].tris;
        if !is_big(i) {
            let s = sphere_of_tris(m, t);
            items.push(Item { c: [s[0], s[1], s[2]], n: t.len() / 3, small: i as u32 });
            continue;
        }
        items.extend(t.chunks_exact(3).map(|t| {
            let [a, b, c] = [m.at(t[0]), m.at(t[1]), m.at(t[2])];
            Item { c: [0, 1, 2].map(|x| (a[x] + b[x] + c[x]) / 3.0), n: 1, small: NONE }
        }));
    }
    let mut b: Vec<Box3> = vec![];
    halves(&mut b, items, [-1e9; 3], [1e9; 3]);
    fn small_of(b: &[Box3], i: u32, o: &mut Vec<u32>) {
        let x = &b[i as usize];
        match x.kids {
            Some((k, _)) => k.iter().for_each(|&k| small_of(b, k, o)),
            None => o.extend(&x.small),
        }
    }
    /// the boxes that hold a block, or that `leaf` names, in the tree's order
    fn open(b: &[Box3], i: u32, leaf: bool, o: &mut Vec<u32>) {
        let x = &b[i as usize];
        if if leaf { x.kids.is_none() } else { x.block.is_some() } {
            o.push(i);
        } else if let Some((k, _)) = x.kids {
            k.iter().for_each(|&k| open(b, k, leaf, o));
        }
    }
    // the triangles of level k in each of the open boxes: the small tubes', then those of the long tubes that meet the box
    let tris_of = |b: &[Box3], of: &[u32], k: usize| -> Vec<Vec<u32>> {
        let mut slot = vec![NONE; b.len()];
        of.iter().enumerate().for_each(|(i, &x)| slot[x as usize] = i as u32);
        let mut out: Vec<Vec<u32>> = of
            .iter()
            .map(|&x| {
                let mut s = vec![];
                small_of(b, x, &mut s);
                s.iter().flat_map(|&i| lv[i as usize][k].tris.iter().copied()).collect()
            })
            .collect();
        for &i in &big {
            let t = &lv[i as usize][k].tris;
            let found: Vec<Vec<(u32, u32)>> = t
                .par_chunks(3 * 2048)
                .enumerate()
                .map(|(c, t)| {
                    let mut o = vec![];
                    let mut stack = vec![];
                    for (j, t) in t.chunks_exact(3).enumerate() {
                        let p = [m.at(t[0]), m.at(t[1]), m.at(t[2])];
                        let lo = [0, 1, 2].map(|a| p[0][a].min(p[1][a]).min(p[2][a]));
                        let hi = [0, 1, 2].map(|a| p[0][a].max(p[1][a]).max(p[2][a]));
                        stack.push(0u32);
                        while let Some(x) = stack.pop() {
                            let q = &b[x as usize];
                            if slot[x as usize] != NONE {
                                // a triangle whose corners all lie in the box needs no cut
                                let whole = (0..3).all(|a| lo[a] >= q.lo[a] && hi[a] <= q.hi[a]);
                                if whole || meets(&p, q.lo, q.hi) {
                                    o.push((slot[x as usize], (c * 2048 + j) as u32));
                                }
                                continue;
                            }
                            // more room than the rounding of a cut takes
                            const ROOM: f64 = 1e-7;
                            if let Some((k, a)) = q.kids {
                                let at = b[k[0] as usize].hi[a];
                                if hi[a] >= at - ROOM {
                                    stack.push(k[1]);
                                }
                                if lo[a] <= at + ROOM {
                                    stack.push(k[0]);
                                }
                            }
                        }
                    }
                    o
                })
                .collect();
            for (s, j) in found.into_iter().flatten() {
                out[s as usize].extend_from_slice(&t[j as usize * 3..j as usize * 3 + 3]);
            }
        }
        out
    };
    let mut leaves = vec![];
    open(&b, 0, true, &mut leaves);
    let t0 = tris_of(&b, &leaves, 0);
    let made: Vec<Vec<Vec<u32>>> = t0.par_iter().map(|t| build_clusters(m, t, 255)).collect();
    for ((&x, t), made) in leaves.iter().zip(&t0).zip(made) {
        let c = made
            .into_iter()
            .map(|x| {
                let own = sphere_of_tris(m, &x);
                dag.push(Cluster::tri(x, 0, own, 0.0, -1, part))
            })
            .collect();
        b[x as usize].block = Some((c, t.len() / 3));
    }
    drop(t0);
    /// two halves that a group may hold are one block
    fn join(b: &mut [Box3], i: u32, d: &Dag, most: usize) {
        if b[i as usize].block.is_some() {
            return;
        }
        let Some((k, _)) = b[i as usize].kids else { return };
        k.iter().for_each(|&k| join(b, k, d, most));
        let [Some(x), Some(y)] = k.map(|k| b[k as usize].block.as_ref()) else { return };
        if x.1 + y.1 > GROUP_TRIS || d.bytes(&x.0) + d.bytes(&y.0) > most {
            return;
        }
        let [Some(mut x), Some(y)] = k.map(|k| b[k as usize].block.take()) else { unreachable!() };
        x.0.extend(y.0);
        x.1 += y.1;
        b[i as usize].block = Some(x);
    }
    let mut levels = vec![];
    let mut note = |b: &[Box3], d: &Dag, k: usize| {
        let mut o = vec![];
        open(b, 0, false, &mut o);
        let c: Vec<u32> = o.iter().flat_map(|&x| b[x as usize].block.as_ref().unwrap().0.iter().copied()).collect();
        levels.push(SkeletonNote { mm: errs[k] * 1000.0, clusters: c.len(), triangles: c.iter().map(|&c| d.c[c as usize].tris.len() / 3).sum() });
        c
    };
    let mut roots = note(&b, dag, 0);
    for k in 1..errs.len() {
        join(&mut b, 0, dag, group_bytes);
        let mut at = vec![];
        open(&b, 0, false, &mut at);
        let big_err = big.iter().map(|&i| lv[i as usize][k].err).fold(0.0, f64::max);
        let tris = tris_of(&b, &at, k);
        // too few less: the block waits for the next level
        let made: Vec<Option<Vec<Vec<u32>>>> =
            at.par_iter().zip(&tris).map(|(&x, t)| (t.len() as f64 / 3.0 <= 0.85 * b[x as usize].block.as_ref().unwrap().1 as f64).then(|| build_clusters(m, t, 255))).collect();
        for ((&x, t), made) in at.iter().zip(&tris).zip(made) {
            let Some(made) = made else { continue };
            let (was, n) = b[x as usize].block.take().unwrap();
            assert!(dag.bytes(&was) <= group_bytes, "part {part}: a group of {n} triangles is over a page");
            let mut gs = sphere_of_spheres(was.iter().map(|&c| dag.c[c as usize].own));
            let mut s = vec![];
            small_of(&b, x, &mut s);
            let err = s.iter().map(|&i| lv[i as usize][k].err).chain(was.iter().map(|&c| dag.c[c as usize].own_err * 1.0001)).fold(big_err.max(1e-6), f64::max);
            // a triangle that reaches into the next box
            let far = t.iter().map(|&v| len(sub(m.at(v), [gs[0], gs[1], gs[2]])) - gs[3]).fold(0.0, f64::max);
            gs[3] += far;
            let gid = dag.g.len() as i32;
            let products: Vec<u32> = made.into_iter().map(|x| dag.push(Cluster::tri(x, k as i32, gs, err, gid, part))).collect();
            dag.group(Group { members: was, products: products.clone(), sphere: gs, err, level: k as i32 - 1, how: How::Collapse, part });
            b[x as usize].block = Some((products, t.len() / 3));
        }
        roots = note(&b, dag, k);
    }
    SkeletonOut { levels, roots }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    #[test]
    fn a_triangle_meets_the_boxes_that_it_reaches() {
        let t = [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        assert!(meets(&t, [0.5, 0.5, -1.0], [1.0, 1.0, 1.0]));
        assert!(!meets(&t, [1.5, 1.5, -1.0], [2.0, 2.0, 1.0]));
        assert!(!meets(&t, [0.0, 0.0, 0.1], [2.0, 2.0, 1.0]));
    }
    #[test]
    fn levels_hold_every_triangle_of_their_error() {
        let (m, t) = crate::mesh::tests::sheet(60, 2.0);
        let l = vec![vec![Level { tris: Arc::new(t.clone()), err: 0.0 }, Level { tris: Arc::new(t.chunks(6).flat_map(|x| x[..3].to_vec()).collect()), err: 0.01 }]];
        let mut d = Dag::default();
        let o = skeleton_levels(&m, &l, &[0.001, 0.01], 0, &mut d, 60000);
        let of = |level: i32| d.c.iter().filter(|c| c.level == level).flat_map(|c| c.tris.chunks(3)).map(|t| [t[0], t[1], t[2]]).collect::<Set<_>>().len();
        assert_eq!(of(0), t.len() / 3);
        assert_eq!(of(1), t.len() / 6);
        assert!(o.roots.iter().all(|&c| d.c[c as usize].member_of < 0));
        assert!(d.g.iter().all(|g| g.members.iter().all(|&c| d.c[c as usize].member_of >= 0)));
    }
}
