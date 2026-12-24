//! A solid scanned mesh (rock, cave wall) as one asset: a hierarchy of triangle clusters down to a coarse root.
//! - The vertices are welded on the asset's grid. Every primitive of the file is a part with a material of its own. A group may
//!   hold clusters of several parts, so that a border between two materials has no crack at any level.
//! - One level: neighbouring clusters form groups of about 16. A group is simplified to half its triangles with its border to
//!   the other groups held, by meshoptimizer's edge collapse with the best place for each vertex that is left.
//! - The error of a group is measured, not estimated: the farthest that its new triangles lie from the source, and that the
//!   source's vertices lie from them. So the bound in pixels of the engine's cut (`tau`) holds.
use crate::geom::*;
use crate::gltf::Gltf;
use crate::mesh::*;
use crate::near::*;
use crate::num::*;
use crate::pages::*;
use crate::simplify::{GROUP_BYTES, PAGE_BYTES};
use crate::tree::Res;
use meshopt::{SimplifyOptions, VertexDataAdapter};
use rayon::prelude::*;
use serde_json::{json, Map as Json, Value};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Clone)]
pub struct SolidOpts {
    /// the vertices that are left move to the place of the least error
    pub update: bool,
    /// a vertex of an open border of the mesh is never moved or removed. Without it a border moves within the level's error
    pub lock_borders: bool,
    /// the weight of a normal's change, as a share of the group's size
    pub normal: f32,
    /// the weight of a slide of the texture along the surface, against a distance from it
    pub slide: f32,
    /// how much of the texture's slide along the surface counts as error: with 1/8 a level whose texture lies 8 pixels off is a
    /// level that lies a pixel off
    pub drift: f64,
    /// how often a group is simplified again where the collapse lost something
    pub again: usize,
    /// clusters of a group
    pub group: usize,
    /// the hierarchy of meshoptimizer's clusterlod: its options, and its own estimate as the error (for a comparison)
    pub clusterlod: bool,
    /// measure the levels against the source after the build
    pub measure: bool,
}
impl Default for SolidOpts {
    fn default() -> Self {
        SolidOpts { update: true, lock_borders: false, normal: 0.1, slide: 0.25, drift: 0.0, again: 3, group: 16, clusterlod: false, measure: false }
    }
}
/// the share of the triangles that a step may leave; more is no progress
const STALL: f64 = 0.85;
/// a step that leaves this share or less has done its work: other ways are not tried
const SHARE: f64 = 0.55;
/// two or more groups use the point
const MANY: u32 = NONE - 1;

/// a vertex of a simplified group: a vertex of the mesh that did not change (`old`), or a new one
struct New {
    q: [u16; 3],
    oct: u16,
    uv: [u16; 2],
    old: u32,
}
struct Made {
    verts: Vec<New>,
    /// the part and the corners of each cluster, as numbers in `verts`
    clusters: Vec<(u16, Vec<u32>)>,
    /// the source points that each cluster stands for
    carry: Vec<Vec<u32>>,
    /// grid steps
    err: f32,
    /// source points that lie much farther from the new surface than the collapse says: the squared distance and the place
    lost: Vec<(f32, P3)>,
}
/// holds the triangles nearest to the lost places, the farthest first and none within its distance of another. False: none was free
fn hold_lost(l: &Local, lost: &[(f32, P3)], lock: &mut [u8]) -> bool {
    let d2 = |a: P3, b: P3| (0..3).map(|k| (a[k] - b[k]).powi(2)).sum::<f32>();
    let mut order: Vec<usize> = (0..lost.len()).collect();
    order.sort_by(|&a, &b| lost[b].0.total_cmp(&lost[a].0).then(a.cmp(&b)));
    let (mut done, mut some): (Vec<(f32, P3)>, bool) = (vec![], false);
    for i in order {
        let (d, p) = lost[i];
        if done.len() == 32 {
            break;
        }
        if done.iter().any(|x| d2(x.1, p) < x.0) {
            continue;
        }
        done.push((d, p));
        let q = [0, 1, 2].map(|a| p[a] - l.min[a]);
        // the whole triangle: a loose piece would fall together on a single vertex
        let dist = |t: &[u32]| {
            let t = [t[0], t[1], t[2]].map(|i| l.pos[i as usize]);
            dist2_at(q, &t, nearest_on(q, &t))
        };
        let (far, t) = l.idx.chunks_exact(3).map(|t| (dist(t), t)).min_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
        // a place that an earlier level lost does not come back
        if far < d * 0.5 {
            for at in [t[0], t[1], t[2]].map(|i| l.pos[i as usize]) {
                for (_, x) in l.pos.iter().zip(lock.iter_mut()).filter(|x| *x.0 == at) {
                    some |= *x & 1 == 0;
                    *x |= 1;
                }
            }
        }
    }
    some
}
impl Made {
    fn count(&self) -> f64 {
        self.clusters.iter().map(|c| c.1.len() / 3).sum::<usize>() as f64
    }
}
/// some triangles with vertices of their own, their places about the least corner `min`
struct Local {
    v: Vec<(u32, u16)>,
    idx: Vec<u32>,
    pos: Vec<P3>,
    min: P3,
    ext: f32,
}
fn local(m: &Mesh, lists: &[(u16, &[u32])]) -> Local {
    let n: usize = lists.iter().map(|l| l.1.len()).sum();
    let mut at: Map<(u32, u32), u32> = Map::with_capacity_and_hasher(n / 4, Default::default());
    let (mut v, mut idx) = (Vec::with_capacity(n / 4), Vec::with_capacity(n));
    for &(part, l) in lists {
        for &x in l {
            idx.push(*at.entry((x, part as u32)).or_insert_with(|| {
                v.push((x, part));
                v.len() as u32 - 1
            }));
        }
    }
    let (mut lo, mut hi) = ([u16::MAX; 3], [0u16; 3]);
    for (x, _) in &v {
        let q = m.q(m.pid(*x));
        for a in 0..3 {
            lo[a] = lo[a].min(q[a]);
            hi[a] = hi[a].max(q[a]);
        }
    }
    let pos = v.iter().map(|(x, _)| m.q(m.pid(*x))).map(|q| [0, 1, 2].map(|a| (q[a] - lo[a]) as f32)).collect();
    let ext = (0..3).map(|a| hi[a] - lo[a]).max().unwrap().max(1) as f32;
    Local { v, idx, pos, min: lo.map(|x| x as f32), ext }
}
fn vertices(pos: &[P3]) -> VertexDataAdapter<'_> {
    VertexDataAdapter::new(meshopt::typed_to_bytes(pos), 12, 0).expect("places of 12 B")
}
/// clusters of at most 128 triangles and vertices, as numbers of the vertices of `pos`
fn clusters_of(pos: &[P3], idx: &[u32], flex: bool) -> Vec<Vec<u32>> {
    let v = vertices(pos);
    let l = if flex { meshopt::build_meshlets_flex(idx, &v, MAXV, MAXT / 3 / 4 * 4, MAXT, 0.0, 2.0) } else { meshopt::build_meshlets(idx, &v, MAXV, MAXT, 0.0) };
    l.iter().map(|c| c.triangles.iter().map(|&i| c.vertices[i as usize]).collect()).collect()
}
struct Collapse<'a> {
    lock: &'a [u8],
    weights: [f32; 5],
    target: usize,
    options: SimplifyOptions,
    /// the kept vertices move
    update: bool,
}
/// meshoptimizer's edge collapse. The crate has no safe call for one that moves vertices, or for protected seams
fn collapse(idx: &mut Vec<u32>, pos: &mut [P3], look: &mut [[f32; 5]], c: &Collapse) -> f32 {
    let n = pos.len();
    assert!(look.len() == n && c.lock.len() == n && idx.iter().all(|&i| (i as usize) < n));
    let mut err = 0f32;
    let options = c.options.bits();
    let (count, target) = (idx.len(), c.target * 3);
    let k = if c.update {
        // SAFETY: each list has `n` elements of the stated stride and each index is under `n` (asserted). The call writes the
        // three lists in place, and leaves at most `count` indices
        unsafe {
            meshopt::ffi::meshopt_simplifyWithUpdate(
                idx.as_mut_ptr(),
                count,
                pos.as_mut_ptr().cast(),
                n,
                12,
                look.as_mut_ptr().cast(),
                20,
                c.weights.as_ptr(),
                5,
                c.lock.as_ptr(),
                target,
                f32::MAX,
                options,
                &mut err,
            )
        }
    } else {
        let from = idx.clone();
        // SAFETY: as above; the result goes to `idx`, which has room for `count` indices
        unsafe {
            meshopt::ffi::meshopt_simplifyWithAttributes(
                idx.as_mut_ptr(),
                from.as_ptr(),
                count,
                pos.as_ptr().cast(),
                n,
                12,
                look.as_ptr().cast(),
                20,
                c.weights.as_ptr(),
                5,
                c.lock.as_ptr(),
                target,
                f32::MAX,
                options,
                &mut err,
            )
        }
    };
    idx.truncate(k);
    err
}

/// the middle of a triangle, and the farthest corner from it
fn middle(t: &Tri) -> (P3, f32) {
    let c = [0, 1, 2].map(|a| (t[0][a] + t[1][a] + t[2][a]) / 3.0);
    (c, t.iter().map(|v| (0..3).map(|a| (v[a] - c[a]).powi(2)).sum::<f32>()).fold(0.0, f32::max).sqrt())
}
/// Raises `e2` to the largest squared distance from a triangle to the source, at its middle and the middles of its edges. No point
/// lies farther than the middle does by more than the radius: a part that can still pass the bound is split while it is larger
/// than `size`
fn farther(src: &Near, t: &Tri, size: f32, e2: &mut f32) {
    let (c, r) = middle(t);
    let d = src.find(c, *e2).0;
    *e2 = e2.max(d);
    let m = [[0, 1], [1, 2], [2, 0]].map(|[i, j]| [0, 1, 2].map(|a| (t[i][a] + t[j][a]) * 0.5));
    for p in m {
        *e2 = e2.max(src.find(p, *e2).0);
    }
    if r > size && d.sqrt() + r > e2.sqrt() {
        for t in [[t[0], m[0], m[2]], [m[0], t[1], m[1]], [m[2], m[1], t[2]], [m[0], m[1], m[2]]] {
            farther(src, &t, size, e2);
        }
    }
}

struct Work<'a> {
    m: &'a Mesh,
    /// each part's uv: origin and size
    uvo: &'a [[f64; 4]],
    src: &'a Near,
    /// the source's triangles in the order that `src` names them: the part and the corners
    list: &'a [(u16, [u32; 3])],
    o: &'a SolidOpts,
}
impl Work<'_> {
    /// a group with half its triangles, or None where that does not work
    fn reduce(&self, mem: &[(u16, &[u32])], hold: &(dyn Fn(u32) -> bool + Sync), carry: &[u32]) -> Option<Made> {
        let (m, o) = (self.m, self.o);
        let l = local(m, mem);
        let n0 = l.idx.len() / 3;
        // a vertex is held (1) on the border of the group. It keeps to its seam (2) where the texture or the material breaks
        let mut at: Map<u32, u32> = Map::default();
        let (mut seam, mut edge) = (vec![false; l.v.len()], vec![false; l.v.len()]);
        for (i, &(v, p)) in l.v.iter().enumerate() {
            let first = *at.entry(m.pid(v)).or_insert(i as u32) as usize;
            if first != i && (l.v[first].1 != p || m.uv(l.v[first].0) != m.uv(v)) {
                seam[first] = true;
                edge[first] |= l.v[first].1 != p;
            }
        }
        let lock: Vec<u8> = l.v.iter().map(|&(v, _)| m.pid(v)).map(|p| hold(p) as u8 | (seam[at[&p] as usize] as u8) << 1).collect();
        let look0: Vec<[f32; 5]> =
            l.v.iter()
                .map(|&(v, p)| {
                    let (n, uv, r) = (oct_vert(m.oct(v)), m.uv(v), self.uvo[p as usize]);
                    [n[0] as f32, n[1] as f32, n[2] as f32, (uv[0] as f64 / 65535.0 * r[2]) as f32, (uv[1] as f64 / 65535.0 * r[3]) as f32]
                })
                .collect();
        // grid steps to a unit of uv, over the group
        let (mut a3, mut a2) = (0f64, 0f64);
        for t in l.idx.chunks_exact(3) {
            let [a, b, c] = [t[0], t[1], t[2]].map(|i| l.pos[i as usize].map(|x| x as f64));
            let [d, e, f] = [t[0], t[1], t[2]].map(|i| [3, 4].map(|k| look0[i as usize][k] as f64));
            a3 += len(cross(sub(b, a), sub(c, a)));
            a2 += ((e[0] - d[0]) * (f[1] - d[1]) - (f[0] - d[0]) * (e[1] - d[1])).abs();
        }
        let size = if a2 > 0.0 { (a3 / a2).sqrt() as f32 } else { 0.0 };
        let (wn, wt) = (o.normal, o.slide * size / l.ext);
        let target = n0 / 2;
        let base = SimplifyOptions::ErrorAbsolute | SimplifyOptions::Permissive;
        // A small piece of the texture's atlas has seams that no collapse may leave. A group that they stop may cross the seams of
        // the texture, and then lose loose pieces, but it never crosses a border of two materials
        let mut best: Option<Made> = None;
        for (seams, options) in [(true, base), (false, base), (false, base | SimplifyOptions::Prune)] {
            let first: Vec<u8> = if seams { lock.clone() } else { lock.iter().zip(&l.v).map(|(&x, v)| x & 1 | (edge[at[&m.pid(v.0)] as usize] as u8) << 1).collect() };
            // a moved vertex is better in the mean, but at a sharp edge it can land far away: the one that measures better wins
            for update in [true, false] {
                if update && !o.update {
                    continue;
                }
                let mut lock = first.clone();
                for _ in 0..=o.again {
                    let (mut idx, mut pos, mut look) = (l.idx.clone(), l.pos.clone(), look0.clone());
                    let e = collapse(&mut idx, &mut pos, &mut look, &Collapse { lock: &lock, weights: [wn, wn, wn, wt, wt], target, options, update });
                    if idx.len() as f64 / 3.0 > STALL * n0 as f64 {
                        break;
                    }
                    let Some(r) = self.finish(&l, idx, &pos, &look, &look0, carry, e, size) else { break };
                    // A thin fin costs the collapse next to nothing, and it is gone. The triangles at the lost places are held then
                    let held = hold_lost(&l, &r.lost, &mut lock);
                    if best.as_ref().is_none_or(|b| r.err as f64 * r.count() < b.err as f64 * b.count()) {
                        best = Some(r);
                    }
                    if !held {
                        break;
                    }
                }
            }
            if best.as_ref().is_some_and(|b| b.count() <= SHARE * n0 as f64) {
                break;
            }
        }
        if best.is_some() {
            return best;
        }
        // the topology holds it: vertex clustering, which keeps the border of the group alone
        let held: Vec<bool> = lock.iter().map(|&x| x & 1 == 1).collect();
        let mut e = 0f32;
        let idx = meshopt::simplify_sloppy_with_locks(&l.idx, &vertices(&l.pos), &held, target * 3, f32::MAX, Some(&mut e));
        if idx.is_empty() || idx.len() as f64 / 3.0 > STALL * n0 as f64 {
            return None;
        }
        self.finish(&l, idx, &l.pos, &look0, &look0, carry, 2.0 * e * l.ext, size)
    }
    /// the vertices on the grid, the clusters, the measured error
    #[allow(clippy::too_many_arguments)]
    fn finish(&self, l: &Local, idx: Vec<u32>, pos: &[P3], look: &[[f32; 5]], look0: &[[f32; 5]], carry: &[u32], estimate: f32, scale: f32) -> Option<Made> {
        let m = self.m;
        let mut number = vec![NONE; l.v.len()];
        let mut verts: Vec<New> = vec![];
        let mut of: Vec<u16> = vec![];
        let mut idx: Vec<u32> = idx
            .iter()
            .map(|&i| {
                let k = i as usize;
                if number[k] == NONE {
                    number[k] = verts.len() as u32;
                    let (old, p) = l.v[k];
                    of.push(p);
                    verts.push(if pos[k] == l.pos[k] && look[k] == look0[k] {
                        New { q: m.q(m.pid(old)), oct: m.oct(old), uv: m.uv(old), old }
                    } else {
                        let (n, r) = (look[k], self.uvo[p as usize]);
                        New {
                            q: [0, 1, 2].map(|a| (pos[k][a] + l.min[a]).round().clamp(0.0, 65535.0) as u16),
                            oct: oct_of(unit([n[0] as f64, n[1] as f64, n[2] as f64])),
                            uv: [0, 1].map(|a| round(n[3 + a] as f64 / r[2 + a] * 65535.0).clamp(0.0, 65535.0) as u16),
                            old: NONE,
                        }
                    });
                }
                number[k]
            })
            .collect();
        // a triangle over two materials has no texture
        if idx.chunks_exact(3).any(|t| of[t[0] as usize] != of[t[1] as usize] || of[t[0] as usize] != of[t[2] as usize]) {
            return None;
        }
        let q = |i: u32| verts[i as usize].q;
        idx = idx.chunks_exact(3).filter(|t| q(t[0]) != q(t[1]) && q(t[1]) != q(t[2]) && q(t[0]) != q(t[2])).flatten().copied().collect();
        if idx.is_empty() {
            return None;
        }
        let grid: Vec<P3> = verts.iter().map(|v| v.q.map(|x| x as f32)).collect();
        let mut clusters: Vec<(u16, Vec<u32>)> = vec![];
        for p in unique(idx.chunks_exact(3).map(|t| of[t[0] as usize])) {
            let own: Vec<u32> = idx.chunks_exact(3).filter(|t| of[t[0] as usize] == p).flatten().copied().collect();
            clusters.extend(clusters_of(&grid, &own, self.o.clusterlod).into_iter().map(|c| (p, c)));
        }
        if self.o.clusterlod {
            return Some(Made { verts, carry: vec![vec![]; clusters.len()], clusters, err: estimate, lost: vec![] });
        }
        let tris: Vec<Tri> = clusters.iter().flat_map(|c| c.1.chunks_exact(3)).map(|t| [0, 1, 2].map(|k| grid[t[k] as usize])).collect();
        let mut e2 = 0f32;
        // from the source's points to the new surface. Each goes on with the cluster that is nearest
        let near = Near::new(&tris);
        let owner: Vec<u32> = clusters.iter().enumerate().flat_map(|(k, c)| std::iter::repeat_n(k as u32, c.1.len() / 3)).collect();
        let mut to = vec![vec![]; clusters.len()];
        let mut lost = vec![];
        for &p in carry {
            let (d, k) = near.find(m.q(p).map(|x| x as f32), -1.0);
            e2 = e2.max(d);
            if d > (2.0 * estimate).powi(2).max(4.0) {
                lost.push((d, m.q(p).map(|x| x as f32)));
            }
            to[owner[near.id[k as usize] as usize] as usize].push(p);
        }
        // from the new surface to the source, with the error so far, so that most searches end early
        let size = tris.iter().map(|t| middle(t).1).sum::<f32>() / tris.len() as f32 * 1.5;
        for v in &grid {
            e2 = e2.max(self.src.find(*v, e2).0);
        }
        for t in &tris {
            farther(self.src, t, size, &mut e2);
        }
        let slide = if self.o.drift > 0.0 { self.slide(&verts, &clusters) * scale as f64 * self.o.drift } else { 0.0 };
        Some(Made { verts, clusters, carry: to, err: e2.sqrt().max(slide as f32), lost })
    }
    /// How far the texture of the new triangles lies from that of the source at the same place, in uv: 98 % of the area lies
    /// nearer. (Beside a seam the nearest place of the source may be on the seam's other side: a few triangles always differ.)
    fn slide(&self, verts: &[New], clusters: &[(u16, Vec<u32>)]) -> f64 {
        let (mut l, mut sum) = (vec![], 0f64);
        for (p, idx) in clusters {
            let r = self.uvo[*p as usize];
            let real = |uv: [u16; 2]| [0, 1].map(|a| uv[a] as f64 / 65535.0 * r[2 + a]);
            for t in idx.chunks_exact(3) {
                let v = [0, 1, 2].map(|k| &verts[t[k] as usize]);
                let g = v.map(|v| v.q.map(|x| x as f32));
                let (c, _) = middle(&g);
                let j = self.src.find(c, -1.0).1 as usize;
                let (sp, sv) = self.list[self.src.id[j] as usize];
                if sp != *p {
                    continue;
                }
                let w = nearest_on(c, &self.src.tris[j]);
                let own = v.map(|v| real(v.uv));
                let was = sv.map(|v| real(self.m.uv(v)));
                let d = [0, 1].map(|a| (0..3).map(|k| own[k][a] / 3.0 - was[k][a] * w[k] as f64).sum::<f64>());
                let e = [1, 2].map(|k| sub(g[k].map(|x| x as f64), g[0].map(|x| x as f64)));
                let area = len(cross(e[0], e[1]));
                sum += area;
                l.push((d[0].hypot(d[1]), area));
            }
        }
        l.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut left = sum * 0.02;
        l.iter()
            .find(|x| {
                left -= x.1;
                left <= 0.0
            })
            .map_or(0.0, |x| x.0)
    }
}

/// what the reader makes of the file
struct Source {
    m: Mesh,
    /// the triangles of each part
    parts: Vec<Vec<u32>>,
    uvo: Vec<[f64; 4]>,
    mats: Vec<(usize, String)>,
    triangles: usize,
    flat: usize,
    corners: usize,
}
/// normals where the file has none: the vertices at one place take the mean of their triangles' normals, by area
fn normals(pos: &[[f32; 3]], idx: &[u32]) -> Vec<[f32; 3]> {
    let mut at: Map<(u64, u32), u32> = Map::with_capacity_and_hasher(pos.len() / 4, Default::default());
    let of: Vec<u32> = pos
        .iter()
        .map(|p| {
            // -0 and 0 are one place
            let b = p.map(|x| (x + 0.0).to_bits());
            let n = at.len() as u32;
            *at.entry(((b[0] as u64) << 32 | b[1] as u64, b[2])).or_insert(n)
        })
        .collect();
    let mut sum = vec![[0f64; 3]; at.len()];
    for t in idx.chunks_exact(3) {
        let [a, b, c] = [t[0], t[1], t[2]].map(|i| pos[i as usize].map(|x| x as f64));
        let n = cross(sub(b, a), sub(c, a));
        for &i in t {
            let s = &mut sum[of[i as usize] as usize];
            *s = [s[0] + n[0], s[1] + n[1], s[2] + n[2]];
        }
    }
    of.iter().map(|&i| sum[i as usize]).map(|n| if len(n) > 0.0 { unit(n).map(|x| x as f32) } else { [0.0, 1.0, 0.0] }).collect()
}
fn read(p: &Path) -> Res<Source> {
    let g = Gltf::open(p)?;
    if g.prims.len() > 256 {
        return Err(format!("{}: {} primitives, at most 256 are read", p.display(), g.prims.len()).into());
    }
    let none = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    let ends = |a: (V3, V3), b: (V3, V3)| ([0, 1, 2].map(|k| a.0[k].min(b.0[k])), [0, 1, 2].map(|k| a.1[k].max(b.1[k])));
    let mut e = none;
    for q in &g.prims {
        e = ends(e, g.positions(q)?.par_iter().map(|&v| (q.place(v), q.place(v))).reduce(|| none, ends));
    }
    let (lo, hi) = e;
    let step = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]) / 65535.0;
    if !(step > 0.0 && step.is_finite()) {
        return Err(format!("{}: its points lie at one place", p.display()).into());
    }
    let mut s = Source { m: Mesh::new(lo, step), parts: vec![], uvo: vec![], mats: vec![], triangles: 0, flat: 0, corners: 0 };
    for q in &g.prims {
        let a = g.arrays(q)?;
        let made;
        let nrm = match &a.nrm {
            Some(n) => n,
            None => {
                made = normals(&a.pos, &a.idx);
                &made
            }
        };
        let span = |k: usize| a.uv.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), u| (l.min(u[k] as f64), h.max(u[k] as f64)));
        let (u, v) = (span(0), span(1));
        let uvo = [u.0, v.0, (u.1 - u.0).max(1e-6), (v.1 - v.0).max(1e-6)];
        let keys: Vec<([u16; 3], u16, [u16; 2])> = (0..a.pos.len())
            .into_par_iter()
            .with_min_len(1 << 13)
            .map(|i| {
                let w = q.place(a.pos[i]);
                let at = [0, 1, 2].map(|k| round((w[k] - lo[k]) / step).clamp(0.0, 65535.0) as u16);
                (at, oct_of(q.turn(nrm[i])), [0, 1].map(|k| round((a.uv[i][k] as f64 - uvo[k]) / uvo[2 + k] * 65535.0) as u16))
            })
            .collect();
        s.triangles += a.idx.len() / 3;
        s.corners += a.pos.len();
        let idx = a.idx;
        drop((a.pos, a.nrm, a.uv));
        let of: Vec<u32> = keys
            .iter()
            .map(|&(at, oct, uv)| {
                let p = s.m.pid_of(at);
                s.m.vertex(p, oct, uv)
            })
            .collect();
        drop(keys);
        // a triangle that the grid flattens, or that is there twice, is left out
        let m = &s.m;
        let mut turn: Vec<([u32; 3], u32)> = idx
            .par_chunks_exact(3)
            .enumerate()
            .with_min_len(1 << 13)
            .filter_map(|(i, t)| {
                let q = [t[0], t[1], t[2]].map(|c| m.pid(of[c as usize]));
                let k = (0..3).min_by_key(|&k| q[k]).unwrap();
                (q[0] != q[1] && q[1] != q[2] && q[0] != q[2]).then(|| ([q[k], q[(k + 1) % 3], q[(k + 2) % 3]], i as u32))
            })
            .collect();
        turn.par_sort_unstable();
        turn.dedup_by_key(|x| x.0);
        let mut keep: Vec<u32> = turn.into_iter().map(|x| x.1).collect();
        keep.par_sort_unstable();
        s.flat += idx.len() / 3 - keep.len();
        s.parts.push(keep.iter().flat_map(|&i| [0, 1, 2].map(|k| of[idx[i as usize * 3 + k] as usize])).collect());
        s.uvo.push(uvo);
        s.mats.push((q.mat, q.mat_name.clone()));
    }
    Ok(s)
}

type Mid = ([u32; 3], u32);
fn cut(l: &mut [Mid], most: usize) -> Vec<&mut [Mid]> {
    if l.len() <= most {
        return vec![l];
    }
    let ends = |a: usize| l.iter().fold((u32::MAX, 0), |(x, y), c| (x.min(c.0[a]), y.max(c.0[a])));
    let size = [0, 1, 2].map(|a| ends(a).1 - ends(a).0);
    let ax = (0..3).max_by_key(|&a| size[a]).unwrap();
    let k = l.len() / 2;
    l.select_nth_unstable_by_key(k, |c| (c.0[ax], c.1));
    let (x, y) = l.split_at_mut(k);
    let (mut x, y) = rayon::join(|| cut(x, most), || cut(y, most));
    x.extend(y);
    x
}
/// runs of near triangles of at most `most`, so that threads can cluster them
fn regions(m: &Mesh, t: &[u32], most: usize) -> Vec<Vec<u32>> {
    let mid = |t: &[u32]| [0, 1, 2].map(|a| t.iter().map(|&v| m.q(m.pid(v))[a] as u32).sum::<u32>());
    let mut l: Vec<Mid> = t.par_chunks_exact(3).with_min_len(1 << 13).enumerate().map(|(i, t)| (mid(t), i as u32)).collect();
    cut(&mut l, most)
        .into_par_iter()
        .map(|r| {
            r.sort_unstable_by_key(|x| x.1);
            r.iter().flat_map(|&(_, i)| t[i as usize * 3..i as usize * 3 + 3].iter().copied()).collect()
        })
        .collect()
}

/// a level of the hierarchy, as it was made
struct Level {
    clusters: usize,
    triangles: usize,
    groups: usize,
    /// the groups that did not get smaller
    stuck: usize,
    errs: Vec<f32>,
}

/// the groups of the clusters `cur`: neighbours by the points that they share, each within a page
fn group(m: &Mesh, d: &Dag, cur: &[u32], size: usize) -> Vec<Vec<u32>> {
    let count: Vec<u32> = cur.iter().map(|&c| d.c[c as usize].tris.len() as u32).collect();
    let flat: Vec<u32> = cur.iter().flat_map(|&c| d.c[c as usize].tris.iter().map(|&v| m.pid(v))).collect();
    let pos: Vec<P3> = m.pidq.iter().map(|q| q.map(|x| x as f32)).collect();
    let mut to = vec![0u32; cur.len()];
    let n = meshopt::partition_clusters_with_positions(&mut to, &flat, &count, &vertices(&pos), size);
    let mut out = vec![vec![]; n];
    for (&c, &g) in cur.iter().zip(&to) {
        out[g as usize].push(c);
    }
    let mut fit = vec![];
    while let Some(mut g) = out.pop() {
        if d.bytes(&g) > GROUP_BYTES && g.len() > 1 {
            let half = g.split_off(g.len() / 2);
            out.push(half);
            out.push(g);
        } else if !g.is_empty() {
            fit.push(g);
        }
    }
    fit.reverse();
    fit
}
/// the edges that one triangle alone has, as pairs of points
fn open_edges(p: &[u32]) -> Vec<[u32; 2]> {
    let e = edges(p);
    e.of.iter().enumerate().filter(|(_, &k)| e.on(k as usize).len() == 1).map(|(i, _)| [p[i], p[i / 3 * 3 + (i % 3 + 1) % 3]]).collect()
}

struct Built {
    dag: Dag,
    levels: Vec<Level>,
}
fn levels(s: &mut Source, src: &Near, list: &[(u16, [u32; 3])], o: &SolidOpts, log: &dyn Fn(String)) -> Built {
    let mut d = Dag::default();
    for (p, t) in s.parts.iter().enumerate() {
        let m = &s.m;
        let made: Vec<Vec<(Vec<u32>, Sphere)>> = regions(m, t, 1 << 15)
            .into_par_iter()
            .with_max_len(1)
            .map(|r| {
                let l = local(m, &[(p as u16, &r[..])]);
                let c = clusters_of(&l.pos, &l.idx, o.clusterlod);
                c.into_iter().map(|c| c.iter().map(|&i| l.v[i as usize].0).collect::<Vec<u32>>()).map(|c| (sphere_of_tris(m, &c), c)).map(|(s, c)| (c, s)).collect()
            })
            .collect();
        for (c, own) in made.into_iter().flatten() {
            d.push(Cluster::tri(c, 0, own, 0.0, -1, p as u16));
        }
    }
    // each source point goes with one cluster
    let sources = s.m.pidq.len();
    let mut carry: Vec<Vec<u32>> = vec![vec![]; d.c.len()];
    if !o.clusterlod {
        let mut taken = vec![false; sources];
        for (c, l) in d.c.iter().zip(&mut carry) {
            for &v in &c.tris {
                let p = s.m.pid(v);
                if !std::mem::replace(&mut taken[p as usize], true) {
                    l.push(p);
                }
            }
        }
    }
    // the open borders of the whole mesh, its parts together
    let mut border = vec![false; if o.lock_borders { sources } else { 0 }];
    if o.lock_borders {
        let p: Vec<u32> = s.parts.iter().flatten().map(|&v| s.m.pid(v)).collect();
        open_edges(&p).into_iter().flatten().for_each(|p| border[p as usize] = true);
    }
    s.parts = vec![];
    let count = |d: &Dag, l: &[u32]| l.iter().map(|&c| d.c[c as usize].tris.len() / 3).sum::<usize>();
    let mut cur: Vec<u32> = (0..d.c.len() as u32).collect();
    let mut out = vec![Level { clusters: cur.len(), triangles: count(&d, &cur), groups: 0, stuck: 0, errs: vec![] }];
    let mut size = o.group;
    log(format!("level 0: {} triangles, {} clusters", out[0].triangles, out[0].clusters));
    while cur.len() > 1 && out.len() < 40 {
        let groups = group(&s.m, &d, &cur, size);
        let mut owner = vec![NONE; s.m.pidq.len()];
        for (g, l) in groups.iter().enumerate() {
            for &v in l.iter().flat_map(|&c| &d.c[c as usize].tris) {
                let x = &mut owner[s.m.pid(v) as usize];
                *x = if *x == NONE || *x == g as u32 { g as u32 } else { MANY };
            }
        }
        let w = Work { m: &s.m, uvo: &s.uvo, src, list, o };
        let hold = |p: u32| owner[p as usize] == MANY || border.get(p as usize) == Some(&true);
        let made: Vec<Option<Made>> = groups
            .par_iter()
            .with_max_len(1)
            .map(|g| {
                let mem: Vec<(u16, &[u32])> = g.iter().map(|&c| &d.c[c as usize]).map(|c| (c.part, &c.tris[..])).collect();
                let own: Vec<u32> = g.iter().flat_map(|&c| carry[c as usize].iter().copied()).collect();
                w.reduce(&mem, &hold, &own)
            })
            .collect();
        let mut l = Level { clusters: 0, triangles: 0, groups: groups.len(), stuck: 0, errs: vec![] };
        let mut next = vec![];
        for (g, r) in groups.into_iter().zip(made) {
            let Some(r) = r else {
                l.stuck += 1;
                next.extend(g);
                continue;
            };
            let to: Vec<u32> = r
                .verts
                .iter()
                .map(|v| {
                    if v.old != NONE {
                        return v.old;
                    }
                    let p = s.m.pid_of(v.q);
                    s.m.vertex(p, v.oct, v.uv)
                })
                .collect();
            let level = g.iter().map(|&c| d.c[c as usize].level).max().unwrap();
            let least = g.iter().map(|&c| d.c[c as usize].own_err).fold(0.0, f64::max);
            let e = (r.err as f64 * s.m.step).max(least * 1.0001).max(s.m.step * 0.01);
            // the sphere holds the members' spheres and the new triangles: a vertex may have moved out
            let mut own: Vec<Sphere> = g.iter().map(|&c| d.c[c as usize].own).collect();
            own.push(sphere_of_points(to.iter().map(|&v| s.m.at(v))));
            let gs = enclose(own.iter().copied(), 0.0);
            let e = d.unique_key(gs, e);
            let id = d.g.len() as i32;
            let part = d.c[g[0] as usize].part;
            let mut products = vec![];
            for ((p, t), c) in r.clusters.into_iter().zip(r.carry) {
                products.push(d.push(Cluster::tri(t.iter().map(|&i| to[i as usize]).collect(), level + 1, gs, e, id, p)));
                carry.push(c);
            }
            for &c in &g {
                carry[c as usize] = vec![];
            }
            l.errs.push(e as f32);
            next.extend(&products);
            d.group(Group { members: g, products, sphere: gs, err: e, level, how: How::Collapse, part });
        }
        (l.clusters, l.triangles) = (next.len(), count(&d, &next));
        let mid = figures(l.errs.clone())[1] * 1000.0;
        log(format!("level {}: {} triangles, {} clusters, {} groups, {} stuck, error {mid:.3} mm", out.len(), l.triangles, l.clusters, l.groups, l.stuck));
        let done = l.stuck == l.groups;
        cur = next;
        out.push(l);
        if done {
            // a wider group may still move
            if size >= 64 {
                break;
            }
            size *= 2;
        }
    }
    Built { dag: d, levels: out }
}

/// `n` points spread by area over some triangles: the triangle, the weights and the place
fn spread(t: &[Tri], seed: u32, n: usize) -> Vec<(u32, P3, P3)> {
    let mut sum = 0f64;
    let area: Vec<f64> = t
        .iter()
        .map(|t| {
            let [a, b, c] = t.map(|v| v.map(|x| x as f64));
            sum += len(cross(sub(b, a), sub(c, a)));
            sum
        })
        .collect();
    (0..n)
        .into_par_iter()
        .with_min_len(4096)
        .map(|i| {
            let mut r = Rng::new(seed ^ (i as u32).wrapping_mul(0x9e37_79b9));
            r.next();
            let at = (i as f64 + r.next()) / n as f64 * sum;
            let k = area.partition_point(|&a| a < at).min(t.len() - 1);
            let (mut u, mut v) = (r.next(), r.next());
            if u + v > 1.0 {
                (u, v) = (1.0 - u, 1.0 - v);
            }
            let w = [(1.0 - u - v) as f32, u as f32, v as f32];
            (k as u32, w, [0, 1, 2].map(|a| t[k][0][a] * w[0] + t[k][1][a] * w[1] + t[k][2][a] * w[2]))
        })
        .collect()
}
/// The figures of the cut at an error: what the engine draws where that error is a pixel. Points spread by area over the cut and
/// over the source, each against the nearest place of the other. The open borders are compared as lines, both ways, so that a
/// crack in the cut shows as a border far from every border of the source
fn measure(s: &Source, d: &Dag, src: &Near, look: &[(u16, [u32; 3])], errs: &[f64]) -> Vec<Value> {
    const N: usize = 1 << 18;
    let m = &s.m;
    let place = |p: u32| m.q(p).map(|x| x as f32);
    let corner = |v: u32| place(m.pid(v));
    let from = spread(&src.tris, 7, N);
    let lines = |t: &mut dyn Iterator<Item = &[u32; 3]>| -> Vec<Tri> {
        let p: Vec<u32> = t.flatten().map(|&v| m.pid(v)).collect();
        open_edges(&p).into_iter().map(|e| [place(e[0]), place(e[1]), place(e[1])]).collect()
    };
    let rim = lines(&mut look.iter().map(|t| &t.1));
    let rim_near = Near::new(&rim);
    let along = |l: &[Tri]| -> Vec<P3> { l.iter().flat_map(|t| [t[0], [0, 1, 2].map(|a| (t[0][a] + t[1][a]) * 0.5)]).collect() };
    let far = |p: &[P3], to: &Near| -> f64 { p.par_iter().with_min_len(256).map(|&p| to.find(p, -1.0).0.sqrt()).reduce(|| 0.0, f32::max) as f64 };
    let uv = |p: u16, v: [u32; 3], w: P3| {
        let r = s.uvo[p as usize];
        [0, 1].map(|a| (0..3).map(|k| m.uv(v[k])[a] as f64 / 65535.0 * w[k] as f64).sum::<f64>() * r[2 + a])
    };
    let normal = |v: [u32; 3], w: P3| {
        let n = v.map(|v| oct_vert(m.oct(v)));
        unit([0, 1, 2].map(|a| (0..3).map(|k| n[k][a] * w[k] as f64).sum()))
    };
    errs.iter()
        .map(|&e| {
            let cut: Vec<&Cluster> = d.c.iter().filter(|c| c.own_err <= e && d.par_err(c) > e).collect();
            let t: Vec<(u16, [u32; 3])> = cut.iter().flat_map(|c| c.tris.chunks_exact(3).map(|t| (c.part, [t[0], t[1], t[2]]))).collect();
            let soup: Vec<Tri> = t.iter().map(|t| t.1.map(corner)).collect();
            let there: Vec<(f32, Option<(f32, f32)>)> = spread(&soup, 11, N)
                .par_iter()
                .with_min_len(1024)
                .map(|&(k, w, p)| {
                    let (d, j) = src.find(p, -1.0);
                    let (at, v) = t[k as usize];
                    let (sp, sv) = look[src.id[j as usize] as usize];
                    let sw = nearest_on(p, &src.tris[j as usize]);
                    let (a, b) = (uv(at, v, w), uv(sp, sv, sw));
                    let turn = dot(normal(v, w), normal(sv, sw)).clamp(-1.0, 1.0).acos().to_degrees();
                    (d.sqrt(), (sp == at).then_some(((a[0] - b[0]).hypot(a[1] - b[1]) as f32, turn as f32)))
                })
                .collect();
            let near = Near::new(&soup);
            let mut all: Vec<f32> = from.par_iter().with_min_len(1024).map(|x| near.find(x.2, -1.0).0.sqrt()).collect();
            all.extend(there.iter().map(|x| x.0));
            let mm = |x: f64| (x * m.step * 1e6).round() / 1e3;
            let q = |f: &dyn Fn(&(f32, f32)) -> f32, unit: f64| {
                let mut v: Vec<f32> = there.iter().filter_map(|x| x.1.as_ref().map(f)).collect();
                v.par_sort_unstable_by(f32::total_cmp);
                [0.5, 0.95].map(|q| v.get(((v.len().max(1) - 1) as f64 * q) as usize).map_or(0.0, |&x| (x as f64 * unit * 100.0).round() / 100.0))
            };
            let f = figures(all).map(mm);
            let own = lines(&mut t.iter().map(|t| &t.1));
            let edge = if rim.is_empty() || own.is_empty() { [0.0; 2] } else { [far(&along(&rim), &Near::new(&own)), far(&along(&own), &rim_near)].map(mm) };
            json!({ "error_mm": e * 1000.0, "clusters": cut.len(), "triangles": t.len(), "mean_mm": f[0], "p50_mm": f[1], "p99_mm": f[2], "max_mm": f[3],
                "border_edges": own.len(), "border_max_mm": edge, "slide_texels_8k_p50_p95": q(&|x| x.0, 8192.0), "normal_degrees_p50_p95": q(&|x| x.1, 1.0) })
        })
        .collect()
}

pub struct SolidJob {
    pub src: PathBuf,
    pub out: PathBuf,
    pub id: String,
    pub o: SolidOpts,
}
pub fn build(job: &SolidJob) -> Res<()> {
    let start = Instant::now();
    let log = |s: String| eprintln!("{:7.1} s  {s}", start.elapsed().as_secs_f64());
    let mut s = read(&job.src)?;
    if s.parts.iter().all(|p| p.is_empty()) {
        return Err(format!("{}: no triangle has an area", job.src.display()).into());
    }
    log(format!("{}: {} triangles in {} parts, {} vertices of {} corners, {} triangles flat or twice", job.id, s.triangles, s.parts.len(), s.m.vpid.len(), s.corners, s.flat));
    let list: Vec<(u16, [u32; 3])> = s.parts.iter().enumerate().flat_map(|(p, t)| t.chunks_exact(3).map(move |t| (p as u16, [t[0], t[1], t[2]]))).collect();
    let src = Near::new(&list.par_iter().with_min_len(1 << 13).map(|t| t.1.map(|v| s.m.q(s.m.pid(v)).map(|x| x as f32))).collect::<Vec<Tri>>());
    log("the search tree of the source".into());
    let b = levels(&mut s, &src, &list, &job.o, &log);
    let d = b.dag;
    let made = start.elapsed().as_secs_f64();
    let cuts = if job.o.measure {
        let errs: Vec<f64> = (0..15).map(|k| s.m.step * 65535.0 * pow2(-16.0 + k as f64)).collect();
        measure(&s, &d, &src, &list, &errs)
    } else {
        vec![]
    };
    if let Ok(f) = std::env::var("DUMP") {
        let mut b: Vec<u8> = vec![];
        for c in d.c.iter().filter(|c| c.member_of < 0) {
            for &v in &c.tris {
                b.extend(s.m.pid(v).to_le_bytes());
                b.extend(v.to_le_bytes());
                b.extend((c.part as u32).to_le_bytes());
                s.m.q(s.m.pid(v)).iter().for_each(|x| b.extend((*x as u32).to_le_bytes()));
            }
        }
        std::fs::write(f, b)?;
    }
    drop((src, list));
    let t0 = Instant::now();
    s.m.seal();
    let meshes: Vec<&Mesh> = vec![&s.m; s.uvo.len()];
    let pk = pack_asset(&job.id, &d, &meshes, s.m.lo, s.m.step, &job.out, None)?;
    let packed = t0.elapsed().as_secs_f64();
    let parts: Vec<Value> = s.uvo.iter().zip(&s.mats).enumerate().map(|(k, (u, (mat, _)))| json!({ "model": job.id, "part": k, "mat": mat, "alpha": false, "uvo": u })).collect();
    let mut assets = Json::new();
    assets.insert(job.id.clone(), json!({ "id": job.id, "step": s.m.step, "lo": s.m.lo, "parts": parts, "pages": pk.pages, "root": 0, "roots": pk.roots }));
    std::fs::write(job.out.join("geo.json"), index_text(assets, None, &|p| std::fs::read(job.out.join(p)))?)?;
    let roots: Vec<&Cluster> = d.c.iter().filter(|c| c.member_of < 0).collect();
    let fill = |f: &dyn Fn(&Cluster) -> usize| d.c.iter().map(f).sum::<usize>() as f64 / d.c.len() as f64;
    let shown: Vec<Value> = b
        .levels
        .iter()
        .map(|l| {
            let f = figures(l.errs.clone());
            json!({ "triangles": l.triangles, "clusters": l.clusters, "groups": l.groups, "stuck": l.stuck, "group_error_mm": { "p50": f[1] * 1e3, "max": f[3] * 1e3 } })
        })
        .collect();
    let figs = json!({
        "source": job.src.file_name().and_then(|x| x.to_str()), "triangles": s.triangles, "flat_or_twice": s.flat, "corners": s.corners, "step_mm": s.m.step * 1000.0,
        "materials": s.mats.iter().map(|m| &m.1).collect::<Vec<_>>(), "levels": shown,
        "roots": { "clusters": roots.len(), "triangles": roots.iter().map(|c| c.tris.len() / 3).sum::<usize>(), "error_mm": roots.iter().map(|c| c.own_err).fold(0.0, f64::max) * 1e3 },
        "cuts": cuts, "clusters": d.c.len(), "groups": d.g.len(), "triangles_a_cluster": fill(&|c| c.tris.len() / 3), "vertices_a_cluster": fill(&|c| unique_count(&c.tris)),
        "pages": pk.pages.len(), "pageBytes": pk.raw, "storedPages": pk.stored, "page_fill": pk.raw as f64 / (pk.pages.len() * PAGE_BYTES) as f64,
        "bytes_a_source_triangle": pk.stored as f64 / s.triangles as f64, "seconds_levels": made, "seconds_pages": packed, "seconds": start.elapsed().as_secs_f64(),
    });
    std::fs::write(job.out.join("build.json"), serde_json::to_string_pretty(&figs)?)?;
    log(format!(
        "{}: {} pages, {} B, stored {} B ({:.2} B a source triangle), {} root triangles",
        job.id,
        pk.pages.len(),
        pk.raw,
        pk.stored,
        pk.stored as f64 / s.triangles as f64,
        figs["roots"]["triangles"]
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gltf::tests::glb;

    /// a rough sheet of 2 n^2 triangles in two materials, split along x = n / 2, and a thin fin of two layers on it
    fn sheet(n: usize, fin: bool) -> Source {
        let mut s =
            Source { m: Mesh::new([0.0; 3], 0.001), parts: vec![vec![], vec![]], uvo: vec![[0.0, 0.0, 1.0, 1.0]; 2], mats: vec![(0, "a".into()), (1, "b".into())], triangles: 0, flat: 0, corners: 0 };
        let mut r = Rng::new(3);
        let high: Vec<u16> = (0..=n).flat_map(|_| (0..=n).map(|_| 0).collect::<Vec<u16>>()).map(|_| 3000 + (r.next() * 60.0) as u16).collect();
        let at = |s: &mut Source, x: usize, z: usize| {
            let p = s.m.pid_of([(x * 100) as u16, high[z * (n + 1) + x], (z * 100) as u16]);
            s.m.vertex(p, oct_of([0.0, 1.0, 0.0]), [(x * 65535 / n) as u16, (z * 65535 / n) as u16])
        };
        for z in 0..n {
            for x in 0..n {
                let v = [[x, z], [x, z + 1], [x + 1, z], [x + 1, z + 1]].map(|[x, z]| at(&mut s, x, z));
                s.parts[(x >= n / 2) as usize].extend([v[0], v[1], v[2], v[2], v[1], v[3]]);
            }
        }
        if fin {
            // it stands apart from the sheet, so that no edge of the sheet holds it: 3 m high, two layers back to back
            let mut v = |x: u16, k: u16| {
                let p = s.m.pid_of([2000 + x, 4000 + k * 100, 2000]);
                s.m.vertex(p, oct_of([0.0, 0.0, 1.0]), [9, 9])
            };
            let rows: Vec<[u32; 2]> = (0..=30).map(|k| [v(0, k), v(100, k)]).collect();
            for w in rows.windows(2) {
                let ([a, b], [c, d]) = (w[0], w[1]);
                s.parts[0].extend([a, b, c, c, b, d, b, a, c, b, c, d]);
            }
        }
        s.triangles = s.parts.iter().map(|p| p.len() / 3).sum();
        s
    }
    fn run(mut s: Source, o: &SolidOpts, errs: &[f64]) -> (Built, Vec<Value>) {
        let list: Vec<(u16, [u32; 3])> = s.parts.iter().enumerate().flat_map(|(p, t)| t.chunks_exact(3).map(move |t| (p as u16, [t[0], t[1], t[2]]))).collect();
        let src = Near::new(&list.iter().map(|t| t.1.map(|v| s.m.q(s.m.pid(v)).map(|x| x as f32))).collect::<Vec<Tri>>());
        let b = levels(&mut s, &src, &list, o, &|_| ());
        let cuts = measure(&s, &b.dag, &src, &list, errs);
        (b, cuts)
    }
    const ERRS: [f64; 5] = [0.02, 0.04, 0.06, 0.08, 0.1];

    #[test]
    fn a_cut_keeps_its_error_and_has_no_crack() {
        for lock_borders in [true, false] {
            let (b, cuts) = run(sheet(80, false), &SolidOpts { lock_borders, drift: 0.125, ..Default::default() }, &ERRS);
            assert!(b.levels.last().unwrap().triangles < 1500, "{}", b.levels.last().unwrap().triangles);
            for c in &cuts {
                let f = |k: &str| c[k].as_f64().unwrap();
                assert!(f("max_mm") <= f("error_mm") * 1.1, "{c}");
                // an open edge inside the sheet would lie far from the border of the source: 80 edges of 100 mm to a side
                let rim: Vec<f64> = c["border_max_mm"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
                assert!(rim[1] <= if lock_borders { 0.01 } else { f("error_mm") * 1.1 }, "{c}");
                assert!(rim[0] <= f("error_mm") * 1.1);
                if lock_borders {
                    assert_eq!(f("border_edges"), 320.0);
                }
            }
            assert!(cuts[4]["triangles"].as_u64().unwrap() < 12800 / 4);
        }
    }
    #[test]
    fn a_thin_fin_is_not_lost() {
        // the fin is 3 m high. The collapse alone counts next to nothing for it
        let (_, cuts) = run(sheet(80, true), &SolidOpts::default(), &ERRS);
        assert!(cuts.iter().all(|c| c["max_mm"].as_f64().unwrap() <= 110.0), "{cuts:?}");
        assert!(cuts[4]["triangles"].as_u64().unwrap() < 12800 / 4, "{}", cuts[4]);
        let (b, _) = run(sheet(80, true), &SolidOpts { again: 0, ..Default::default() }, &ERRS);
        assert!(b.dag.g.iter().any(|g| g.err > 0.5), "without it the fin goes, and the error says so");
    }
    #[test]
    fn threads_do_not_change_the_result() {
        let on = |n: usize| rayon::ThreadPoolBuilder::new().num_threads(n).build().unwrap().install(|| run(sheet(60, true), &SolidOpts::default(), &[]).0.dag);
        let (a, b) = (on(1), on(5));
        assert!(a.c.len() == b.c.len() && a.c.iter().zip(&b.c).all(|(a, b)| a.tris == b.tris && a.own == b.own && a.own_err == b.own_err && a.member_of == b.member_of));
    }
    #[test]
    fn a_file_without_normals_is_welded_by_place() {
        let p = std::env::temp_dir().join(format!("convert_solid_{}.glb", std::process::id()));
        // a square of two triangles with corners of their own, and the first triangle once more
        let pos = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [0.0, 1.0, 0.0]];
        let uv = pos.map(|p| [p[0], p[1]]);
        std::fs::write(&p, glb(&pos, None, &uv, &[0, 1, 2, 3, 4, 5, 1, 2, 0], "")).unwrap();
        let s = read(&p).unwrap();
        std::fs::remove_file(&p).unwrap();
        assert_eq!((s.triangles, s.flat, s.m.pidq.len(), s.m.vpid.len(), s.parts[0].len()), (3, 1, 4, 4, 6));
        assert!((0..4).all(|v| dot(oct_vert(s.m.oct(v)), [0.0, 0.0, 1.0]) > 0.9999));
        assert_eq!(s.m.uv(s.parts[0][4]), [65535, 65535]);
    }
}
