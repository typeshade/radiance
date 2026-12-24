//! The hierarchy of a part of one solid surface (tools/b3/build.ts): groups of adjacent clusters, each simplified by edge
//! collapse with its border locked, and voxel levels where the triangles stop going down.
use crate::geom::*;
use crate::mesh::*;
use crate::num::*;
use crate::pieces::{Heap, Lists, Wait};
use crate::voxel::*;
use rayon::prelude::*;

const GROUP_MIN: usize = 4;
const GROUP_MAX: usize = 8;
const STALL: f64 = 0.85;
pub const PAGE_BYTES: usize = 65536;
pub const HEADER: usize = 16;
pub const RECORD: usize = 64;
pub const VERTEX: usize = 12;
/// the bytes of a group of a tree's parts: a page without room for what its other groups need
pub const GROUP_BYTES: usize = PAGE_BYTES - HEADER - 2048;
/// flag of a voxel cluster whose error is one voxel edge
pub const FLAG_EDGE_ERR: u8 = 32;

/// groups of adjacent clusters (most shared border edges), and whether each shares no border edge with a cluster outside it
fn group_clusters(m: &Mesh, d: &Dag, ids: &[u32], gsize: usize) -> Vec<(Vec<u32>, bool)> {
    let n = ids.len();
    let c = |i: usize| &d.c[ids[i] as usize];
    let cen: Vec<Sphere> = (0..n).map(|i| if c(i).vox.is_some() { c(i).own } else { sphere_of_tris(m, &c(i).tris) }).collect();
    let mut owner: Ordered<u64, Vec<u32>> = Ordered::default();
    for i in 0..n {
        let p: Vec<u32> = c(i).tris.iter().map(|&v| m.pid(v)).collect();
        let e = edges(&p);
        let mut next = 0;
        for (k, &x) in e.of.iter().enumerate() {
            // the edges in the order of their first use, those of one triangle alone
            if x == next {
                next += 1;
                if e.on(x as usize).len() == 1 {
                    owner.entry(ek(p[k], p[k / 3 * 3 + (k % 3 + 1) % 3]), Vec::new).push(i as u32);
                }
            }
        }
    }
    let mut adj: Vec<Vec<(u32, u32)>> = vec![vec![]; n];
    let add = |l: &mut Vec<(u32, u32)>, b: u32, w: u32| match l.iter_mut().find(|x| x.0 == b) {
        Some(x) => x.1 += w,
        None => l.push((b, w)),
    };
    for (_, l) in &owner.items {
        for &a in l {
            for &b in l {
                if a != b {
                    add(&mut adj[a as usize], b, 1);
                }
            }
        }
    }
    let order = morton_order(&cen);
    let mean_r = cen.iter().fold(0.0, |s, c| s + c[3]) / n.max(1) as f64;
    let bytes: Vec<usize> = (0..n).map(|i| c(i).bytes()).collect();
    let mut free = vec![true; n];
    let mut groups = vec![];
    for s in order {
        if !free[s as usize] {
            continue;
        }
        let mut g = vec![s];
        free[s as usize] = false;
        let mut sum = bytes[s as usize];
        while g.len() < gsize {
            let mut cand: Vec<(u32, u32)> = vec![];
            for &a in &g {
                for &(b, w) in &adj[a as usize] {
                    if free[b as usize] {
                        add(&mut cand, b, w);
                    }
                }
            }
            let mut best = NONE;
            if !cand.is_empty() {
                let mut most = 0;
                for (b, w) in cand {
                    if w > most {
                        (most, best) = (w, b);
                    }
                }
            } else {
                // no free neighbour: the nearest free cluster, when it is near (loose pieces)
                let o = sphere_of_spheres(g.iter().map(|&i| cen[i as usize]));
                let mut far = o[3] + 3.0 * mean_r;
                for b in 0..n {
                    if free[b] {
                        let x = hyp3(cen[b][0] - o[0], cen[b][1] - o[1], cen[b][2] - o[2]) - cen[b][3];
                        if x < far {
                            (far, best) = (x, b as u32);
                        }
                    }
                }
            }
            if best == NONE || sum + bytes[best as usize] + HEADER > PAGE_BYTES {
                break;
            }
            g.push(best);
            free[best as usize] = false;
            sum += bytes[best as usize];
        }
        groups.push(g);
    }
    groups
        .into_iter()
        .map(|g| {
            let alone = g.iter().all(|&a| adj[a as usize].iter().all(|x| g.contains(&x.0)));
            (g.into_iter().map(|i| ids[i as usize]).collect(), alone)
        })
        .collect()
}
/// the order of spheres along the Morton curve of their box. Equal codes keep their order
pub fn morton_order(cen: &[Sphere]) -> Vec<u32> {
    let span = [0, 1, 2].map(|a| cen.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), s| (l.min(s[a]), h.max(s[a]))));
    let ext = span.iter().fold(1e-9f64, |e, s| e.max(s.1 - s.0));
    let mut o: Vec<(u32, u32)> = cen
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let q = [0, 1, 2].map(|a| ((s[a] - span[a].0) / ext * 1023.0).floor() as i32);
            (morton3(q[0], q[1], q[2]), i as u32)
        })
        .collect();
    o.sort_unstable();
    o.into_iter().map(|x| x.1).collect()
}

/// measured error: the two-sided distance between two triangle lists
fn measured_error(m: &Mesh, a: &[u32], b: &[u32]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    two_sided(&m.tris(a), &m.tris(b))
}

/// Edge collapse by quadric error until `target` triangles are left. Every position on an edge that is not used by exactly
/// two triangles is locked
pub fn simplify(m: &Mesh, t: &[u32], target: usize) -> (Vec<u32>, f64) {
    let nt = t.len() / 3;
    let mut loc: Map<u32, u32> = Map::default();
    let mut x: Vec<V3> = vec![];
    let mut tp: Vec<[u32; 3]> = t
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
    let mut tv: Vec<[u32; 3]> = t.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
    let np = x.len();
    let mut alive = vec![true; nt];
    let mut n = vec![0u32; np];
    tp.iter().flatten().for_each(|&p| n[p as usize] += 1);
    let mut ptris = Lists::with_room(&n);
    for (i, t) in tp.iter().enumerate() {
        t.iter().for_each(|&p| ptris.push(p, i as u32));
    }
    let e = edges(tp.as_flattened());
    let mut locked = vec![false; np];
    let mut by_use: Vec<(u32, u32)> = vec![(0, 0); e.len()];
    for i in (0..nt * 3).rev() {
        let (a, b) = (tp[i / 3][i % 3], tp[i / 3][(i % 3 + 1) % 3]);
        by_use[e.of[i] as usize] = (a.min(b), a.max(b));
        if e.on(e.of[i] as usize).len() != 2 {
            locked[a as usize] = true;
            locked[b as usize] = true;
        }
    }
    let (mut q, mut w) = (vec![[0f64; 10]; np], vec![0f64; np]);
    for p in &tp {
        let c = p.map(|i| x[i as usize]);
        let n = cross(sub(c[1], c[0]), sub(c[2], c[0]));
        let l = len(n);
        if l <= 0.0 {
            continue;
        }
        let area = l / 2.0;
        let n = n.map(|x| x / l);
        let d = -(n[0] * c[0][0] + n[1] * c[0][1] + n[2] * c[0][2]);
        let z = [n[0] * n[0], n[0] * n[1], n[0] * n[2], n[0] * d, n[1] * n[1], n[1] * n[2], n[1] * d, n[2] * n[2], n[2] * d, d * d];
        for &p in p {
            for j in 0..10 {
                q[p as usize][j] += z[j] * area;
            }
            w[p as usize] += area;
        }
    }
    let cost = |q: &[[f64; 10]], w: &[f64], a: u32, b: u32| {
        let ([x, y, z], qa, qb) = (x[b as usize], &q[a as usize], &q[b as usize]);
        let q = |j: usize| qa[j] + qb[j];
        let v = q(0) * x * x + 2.0 * q(1) * x * y + 2.0 * q(2) * x * z + 2.0 * q(3) * x + q(4) * y * y + 2.0 * q(5) * y * z + 2.0 * q(6) * y + q(7) * z * z + 2.0 * q(8) * z + q(9);
        (v.max(0.0) / (w[a as usize] + w[b as usize]).max(1e-30)).sqrt()
    };
    let mut ver = vec![0u32; np];
    let version = |ver: &[u32], a: u32, b: u32| ver[a as usize] as u64 + ver[b as usize] as u64 * 65536;
    let mut heap = Heap::default();
    let push = |heap: &mut Heap, q: &[[f64; 10]], w: &[f64], ver: &[u32], a: u32, b: u32| {
        if !locked[a as usize] {
            heap.push(Wait { c: cost(q, w, a, b), a, b, v: version(ver, a, b) });
        }
    };
    let next_to = |tp: &[[u32; 3]], ptris: &Lists, alive: &[bool], p: u32, out: &mut Vec<u32>| {
        out.clear();
        for &t in ptris.of(p) {
            if alive[t as usize] {
                for q in tp[t as usize] {
                    if q != p && !out.contains(&q) {
                        out.push(q);
                    }
                }
            }
        }
    };
    for &(a, b) in &by_use {
        push(&mut heap, &q, &w, &ver, a, b);
        push(&mut heap, &q, &w, &ver, b, a);
    }
    let (mut live, mut most) = (nt, 0f64);
    let (mut na, mut nb, mut ta, mut map) = (vec![], vec![], vec![], Vec::<(u32, u32)>::new());
    'next: while live > target {
        let Some(h) = heap.pop() else { break };
        let (a, b) = (h.a, h.b);
        if h.v != version(&ver, a, b) || locked[a as usize] {
            continue;
        }
        ta.clear();
        ta.extend(ptris.of(a).iter().copied().filter(|&t| alive[t as usize]));
        let shared = ta.iter().filter(|&&t| tp[t as usize].contains(&b)).count();
        if shared == 0 {
            continue;
        }
        // link condition: the positions next to both a and b are those of the shared triangles
        next_to(&tp, &ptris, &alive, a, &mut na);
        next_to(&tp, &ptris, &alive, b, &mut nb);
        if na.iter().filter(|x| nb.contains(x)).count() != shared {
            continue;
        }
        // uv seams: each copy of a goes to the copy of b of a triangle it shares with b, and to one only
        map.clear();
        for &t in ta.iter().filter(|&&t| tp[t as usize].contains(&b)) {
            let (p, v) = (tp[t as usize], tv[t as usize]);
            let (va, vb) = (v[p.iter().position(|&x| x == a).unwrap()], v[p.iter().position(|&x| x == b).unwrap()]);
            match map.iter().find(|m| m.0 == va) {
                Some(m) if m.1 != vb => continue 'next,
                Some(_) => {}
                None => map.push((va, vb)),
            }
        }
        if ta.iter().any(|&t| (0..3).any(|k| tp[t as usize][k] == a && !map.iter().any(|m| m.0 == tv[t as usize][k]))) {
            continue;
        }
        // no triangle may flip or fold to nothing
        for &t in &ta {
            let p = tp[t as usize];
            if p.contains(&b) {
                continue;
            }
            let norm = |p: [u32; 3]| {
                let c = p.map(|i| x[i as usize]);
                cross(sub(c[1], c[0]), sub(c[2], c[0]))
            };
            let (n0, n1) = (norm(p), norm(p.map(|x| if x == a { b } else { x })));
            let (l0, l1) = (len(n0), len(n1));
            if l1 <= 1e-14 * l0.max(1e-30) || dot(n0, n1) < 0.2 * l0 * l1 {
                continue 'next;
            }
        }
        for &t in &ta {
            if tp[t as usize].contains(&b) {
                alive[t as usize] = false;
                live -= 1;
                continue;
            }
            for k in 0..3 {
                if tp[t as usize][k] == a {
                    tp[t as usize][k] = b;
                    let v = &mut tv[t as usize][k];
                    *v = map.iter().find(|m| m.0 == *v).unwrap().1;
                }
            }
            ptris.push(b, t);
        }
        ptris.clear(a);
        let qa = q[a as usize];
        for (x, y) in q[b as usize].iter_mut().zip(qa) {
            *x += y;
        }
        w[b as usize] += w[a as usize];
        ver[a as usize] += 1;
        ver[b as usize] += 1;
        most = most.max(h.c);
        ptris.retain(b, |t| alive[t as usize]);
        next_to(&tp, &ptris, &alive, b, &mut nb);
        for &x in &nb {
            ver[x as usize] += 1;
            push(&mut heap, &q, &w, &ver, b, x);
            push(&mut heap, &q, &w, &ver, x, b);
            next_to(&tp, &ptris, &alive, x, &mut na);
            for &y in &na {
                if y != b {
                    push(&mut heap, &q, &w, &ver, x, y);
                }
            }
        }
    }
    (tv.iter().zip(&alive).filter(|x| *x.1).flat_map(|x| *x.0).collect(), most)
}

/// Vertex clustering (an isolated group only: it shares no border with any other cluster). Returns each corner as a point and
/// the vertex whose normal and uv it takes
fn cluster_simplify(m: &Mesh, t: &[u32], target: usize) -> Vec<(u32, u32)> {
    let tp: Vec<u32> = t.iter().map(|&v| m.pid(v)).collect();
    let pids = unique(tp.iter().copied());
    let span = [0, 1, 2].map(|a| pids.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &p| (l.min(m.p(p)[a]), h.max(m.p(p)[a]))));
    let ext = span.iter().fold(1e-9f64, |e, s| e.max(s.1 - s.0));
    let run = |s: f64| {
        let mut cell: Map<(i32, i32, i32), u32> = Map::default();
        let rep: Map<u32, u32> = pids
            .iter()
            .map(|&p| {
                let x = m.p(p);
                let k = [0, 1, 2].map(|a| ((x[a] - span[a].0) / s).floor() as i32);
                (p, *cell.entry((k[0], k[1], k[2])).or_insert(p))
            })
            .collect();
        let mut seen: Set<[u32; 3]> = Set::default();
        let mut out = vec![];
        for (p, v) in tp.chunks_exact(3).zip(t.chunks_exact(3)) {
            let r = [rep[&p[0]], rep[&p[1]], rep[&p[2]]];
            if r[0] == r[1] || r[1] == r[2] || r[0] == r[2] {
                continue;
            }
            let mut k = r;
            k.sort_unstable();
            if seen.insert(k) {
                out.extend([(r[0], v[0]), (r[1], v[1]), (r[2], v[2])]);
            }
        }
        out
    };
    let (mut a, mut b, mut best) = (ext / 4096.0, ext, None);
    for _ in 0..24 {
        let s = (a * b).sqrt();
        let o = run(s);
        if o.is_empty() {
            b = s;
        } else if o.len() / 3 <= target {
            best = Some(o);
            b = s;
        } else {
            a = s;
        }
    }
    best.unwrap_or_else(|| run(b))
}

/// how a part's hierarchy is made
#[derive(Clone, Debug, PartialEq)]
pub struct PartOpts {
    /// the clusters of a group at the start (it doubles to 8 where borders hold too much)
    pub group: usize,
    /// the share of the triangles that a group keeps
    pub keep: f64,
    /// a level that keeps more than this share of its group's triangles is not made
    pub stall: f64,
    /// the error of a voxel level, in voxel edges
    pub voxel_err: f64,
    /// a group goes on as voxels where they take at most half its bytes at a smaller error than its triangles
    pub better: bool,
    /// a solid part's voxel is covered by the share that its surface covers, not whole
    pub share: bool,
    /// the most bricks of a voxel cluster
    pub bricks: usize,
}
impl Default for PartOpts {
    fn default() -> Self {
        PartOpts { group: GROUP_MIN, keep: 0.5, stall: STALL, voxel_err: 4.0, better: false, share: false, bricks: BRICKS }
    }
}
pub struct PartOut {
    pub roots: Vec<u32>,
    pub levels: i32,
}
/// what a group becomes
enum Plan {
    /// a group of one cluster waits for the next level
    One,
    Stuck,
    Voxels(Vec<VoxPart>, f64, i32),
    /// the triangles by cluster (a corner: the point and the vertex that it looks like), their samples, the error
    Tris(Vec<Vec<u32>>, Vec<Vec<u32>>, f64, How),
    /// the corners of clustered vertices: their vertices are made in the mesh first
    Corners(Vec<(u32, u32)>, f64),
}
/// a voxel group and its products in the asset. `edge`: the sphere holds the voxels, which reach `edge` x sqrt(3) out
pub struct VoxelLevel {
    pub level: i32,
    pub part: u16,
    pub flags: u8,
    pub edge: f64,
    pub err: f64,
}
pub fn add_voxels(d: &mut Dag, mem: Vec<u32>, prods: Vec<VoxPart>, o: VoxelLevel) -> (Vec<u32>, f64) {
    let gs = enclose(mem.iter().map(|&c| d.c[c as usize].own), o.edge * 3f64.sqrt());
    let e = mem.iter().map(|&c| d.c[c as usize].own_err * 1.0001).fold(o.err, f64::max);
    let e = d.unique_key(gs, e);
    let gid = d.g.len() as i32;
    let products: Vec<u32> = prods.into_iter().map(|p| d.push(Cluster { vox: Some(p.vox), smp: p.smp, flags: o.flags, ..Cluster::tri(vec![], o.level, gs, e, gid, o.part) })).collect();
    d.group(Group { members: mem, products: products.clone(), sphere: gs, err: e, level: o.level - 1, how: How::Voxel, part: o.part });
    (products, e)
}

/// The hierarchy of one part, added to an asset that holds nothing else yet (only names)
pub fn build_part(m: &mut Mesh, t: &[u32], part: u16, d: &mut Dag, vox: Option<&Ctx>, aggregate: bool, o: &PartOpts) -> PartOut {
    let whole = if o.share { Solid::Share } else { Solid::Whole };
    let solid = if !aggregate || o.share { whole } else { Solid::No };
    let flags = if o.voxel_err == 1.0 { FLAG_EDGE_ERR } else { 0 };
    let level_of = |s: i32, step: f64, level: i32, err: f64| VoxelLevel { level, part, flags, edge: o.voxel_err * step * exp2i(s), err };
    for t in build_clusters(m, t, MAXV) {
        let mut c = Cluster::tri(t, 0, [0.0; 4], 0.0, -1, part);
        c.own = sphere_of_tris(m, &c.tris);
        if let Some(v) = vox {
            c.smp = v.of_tris(&c.tris);
        }
        d.push(c);
    }
    let mut cur: Vec<u32> = (0..d.c.len() as u32).collect();
    let (mut level, mut gsize) = (0, o.group);
    while cur.len() > 1 {
        let groups = group_clusters(m, d, &cur, gsize);
        let many = groups.len() > 1;
        let (md, dd) = (&*m, &*d);
        let plans: Vec<Plan> = groups
            .par_iter()
            .with_max_len(1)
            .map(|(mem, isolated)| {
                if mem.len() == 1 && many {
                    return Plan::One;
                }
                let t0: Vec<u32> = mem.iter().flat_map(|&c| dd.c[c as usize].tris.iter().copied()).collect();
                let n0 = t0.len() / 3;
                let target = (n0 as f64 * o.keep).floor() as usize;
                let any_vox = mem.iter().any(|&c| dd.c[c as usize].vox.is_some());
                let (mut r, mut err) = if any_vox { (vec![], 0.0) } else { simplify(md, &t0, target) };
                let over = |n: usize| n as f64 / 3.0 > o.stall * n0 as f64 || n == 0;
                let stalled = any_vox || over(r.len());
                let group = |v: &Ctx| voxel_group(v, md, dd, mem, solid, o.voxel_err, o.bricks);
                let mut vg = None;
                if let (false, true, Some(v)) = (stalled, o.better, vox) {
                    vg = group(v).filter(|g| g.1 < err.max(measured_error(md, &t0, &r)));
                }
                if let (true, Some(v)) = (stalled && (aggregate || (*isolated && n0 > 16)), vox) {
                    vg = group(v);
                    if let (Some(g), false) = (&vg, aggregate) {
                        let c = cluster_simplify(md, &t0, target);
                        if !over(c.len()) {
                            let p: Vec<[V3; 3]> = c.chunks_exact(3).map(|c| [md.p(c[0].0), md.p(c[1].0), md.p(c[2].0)]).collect();
                            let e = two_sided(&md.tris(&t0), &p);
                            if e <= g.1 {
                                return Plan::Corners(c, e);
                            }
                        }
                    }
                    if vg.is_none() && aggregate {
                        return Plan::Stuck;
                    }
                }
                if let Some((p, e, s)) = vg {
                    return Plan::Voxels(p, e, s);
                }
                if stalled && *isolated && n0 > 16 {
                    let c = cluster_simplify(md, &t0, target);
                    if over(c.len()) {
                        return Plan::Stuck;
                    }
                    let p: Vec<[V3; 3]> = c.chunks_exact(3).map(|c| [md.p(c[0].0), md.p(c[1].0), md.p(c[2].0)]).collect();
                    return Plan::Corners(c, two_sided(&md.tris(&t0), &p));
                }
                if over(r.len()) {
                    return Plan::Stuck;
                }
                err = err.max(measured_error(md, &t0, &r));
                r = std::mem::take(&mut r);
                let pt = build_clusters(md, &r, MAXV);
                let ps = parts_of(md, dd, mem, vox, &pt);
                Plan::Tris(pt, ps, err, How::Collapse)
            })
            .collect();
        let (mut nxt, mut stuck, n) = (vec![], 0usize, groups.len());
        for ((mem, _), plan) in groups.into_iter().zip(plans) {
            let (pt, ps, err, how) = match plan {
                Plan::One => {
                    nxt.extend(mem);
                    continue;
                }
                Plan::Stuck => {
                    stuck += 1;
                    nxt.extend(mem);
                    continue;
                }
                Plan::Voxels(p, e, s) => {
                    nxt.extend(add_voxels(d, mem, p, level_of(s, m.step, level + 1, e)).0);
                    continue;
                }
                Plan::Corners(c, e) => {
                    let t: Vec<u32> = c
                        .iter()
                        .map(|&(p, v)| {
                            let (oct, uv) = (m.oct(v), m.uv(v));
                            m.vertex(p, oct, uv)
                        })
                        .collect();
                    let pt = build_clusters(m, &t, MAXV);
                    let ps = parts_of(m, d, &mem, vox, &pt);
                    (pt, ps, e, How::Cluster)
                }
                Plan::Tris(pt, ps, e, how) => (pt, ps, e, how),
            };
            // strictly above every member's error: a group never shares (sphere, error) with its source group
            let gs = sphere_of_spheres(mem.iter().map(|&c| d.c[c as usize].own));
            let e = mem.iter().map(|&c| d.c[c as usize].own_err * 1.0001).fold(err, f64::max);
            let e = d.unique_key(gs, e);
            let gid = d.g.len() as i32;
            let products: Vec<u32> = pt.into_iter().zip(ps).map(|(t, smp)| d.push(Cluster { smp, ..Cluster::tri(t, level + 1, gs, e, gid, part) })).collect();
            nxt.extend(&products);
            d.group(Group { members: mem, products, sphere: gs, err: e, level, how, part });
        }
        if stuck as f64 > n as f64 / 2.0 || nxt.len() as f64 > 0.8 * cur.len() as f64 {
            // the top: small groups keep too much border locked. The whole rest of the part as one group when it fits a page
            let whole = d.bytes(&nxt) + HEADER <= PAGE_BYTES;
            if gsize < GROUP_MAX {
                gsize *= 2;
            } else if whole && gsize < nxt.len() {
                gsize = nxt.len();
            } else if !whole && gsize < 64 {
                gsize *= 2;
            } else if nxt.len() >= cur.len() {
                break;
            }
        }
        if nxt.is_empty() {
            break;
        }
        cur = nxt;
        level += 1;
    }
    // a solid part whose triangles end at their roots goes on as voxels above them: the roots in groups of at most 8, until
    // one cluster is left or the voxels stop paying
    if let (Some(v), false) = (vox, aggregate) {
        for round in 0..6 {
            let mut top: Vec<u32> = (0..d.c.len() as u32).filter(|&i| d.c[i as usize].member_of < 0).collect();
            if top.len() <= 1 && round > 0 {
                break;
            }
            top.sort_by(|&a, &b| {
                let (a, b) = (d.c[a as usize].own, d.c[b as usize].own);
                a[0].partial_cmp(&b[0]).unwrap().then(a[2].partial_cmp(&b[2]).unwrap())
            });
            let (md, dd) = (&*m, &*d);
            let made: Vec<_> = top.par_chunks(8).map(|mem| if dd.bytes(mem) + HEADER > PAGE_BYTES { None } else { voxel_group(v, md, dd, mem, whole, o.voxel_err, o.bricks) }).collect();
            let mut any = false;
            for (mem, g) in top.chunks(8).zip(made) {
                if let Some((p, e, s)) = g {
                    let lv = mem.iter().map(|&c| d.c[c as usize].level).max().unwrap();
                    add_voxels(d, mem.to_vec(), p, level_of(s, m.step, lv + 1, e));
                    any = true;
                }
            }
            if !any {
                break;
            }
        }
    }
    PartOut { roots: (0..d.c.len() as u32).filter(|&i| d.c[i as usize].member_of < 0).collect(), levels: d.c.iter().map(|c| c.level).max().unwrap_or(-1) + 1 }
}
fn parts_of(m: &Mesh, d: &Dag, mem: &[u32], vox: Option<&Ctx>, pt: &[Vec<u32>]) -> Vec<Vec<u32>> {
    match vox {
        Some(v) => partition_samples(m, &unique(mem.iter().flat_map(|&c| d.c[c as usize].smp.iter().copied())), &v.s, pt),
        None => vec![vec![]; pt.len()],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::tests::sheet;
    #[test]
    fn a_group_keeps_its_border_and_its_target() {
        let (m, t) = sheet(20, 3.0);
        let (r, err) = simplify(&m, &t, 200);
        assert!(r.len() / 3 <= 200 && err > 0.0);
        let border = |t: &[u32]| {
            let p: Vec<u32> = t.iter().map(|&v| m.pid(v)).collect();
            let e = edges(&p);
            let mut o: Vec<u64> = (0..p.len()).filter(|&i| e.on(e.of[i] as usize).len() == 1).map(|i| ek(p[i], p[i / 3 * 3 + (i % 3 + 1) % 3])).collect();
            o.sort();
            o
        };
        assert_eq!(border(&t), border(&r));
    }
    #[test]
    fn a_part_ends_in_few_roots_with_rising_errors() {
        let (mut m, t) = sheet(60, 3.0);
        let mut d = Dag::default();
        let o = build_part(&mut m, &t, 0, &mut d, None, false, &PartOpts::default());
        assert!(o.levels >= 4 && o.roots.len() <= 4, "{} levels, {} roots", o.levels, o.roots.len());
        for g in &d.g {
            assert!(g.members.iter().all(|&c| d.c[c as usize].own_err < g.err));
            assert!(g.products.iter().all(|&c| d.c[c as usize].own_err == g.err));
        }
        // the level's triangles lie within the error of the source
        let src = Bvh::new(m.tris(&t));
        for c in d.c.iter().filter(|c| c.level > 0) {
            let sum: f64 = c.own_err * c.level as f64;
            assert!(farthest(&m.tris(&c.tris), &src, 0.0) <= sum);
        }
    }
}
