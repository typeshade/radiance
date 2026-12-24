//! Trees built from parts (tools/hero/build.ts): one asset of a tree's variants from the full-resolution export.
//! - skeleton: each variant's trunk and branches at full resolution
//! - library: each unique part once, in its own frame: triangle levels and, where the tree asks for them, voxel levels
//! - assembly: for each variant, the table of part instances, and voxel levels over the placed parts by cells of the crown
use crate::cache::*;
use crate::codec::{filter_instances, put32, INST_MAGIC};
use crate::cover::*;
use crate::geom::*;
use crate::input::{self, Raw};
use crate::mesh::*;
use crate::num::*;
use crate::pages::*;
use crate::pieces::*;
use crate::sample::*;
use crate::simplify::*;
use crate::skeleton::*;
use crate::voxel::*;
use rayon::prelude::*;
use serde_json::{json, Map as Json, Value};
use std::error::Error;
use std::path::PathBuf;
use std::time::Instant;

const FLAG_INST_KIDS: u8 = 16;
/// a cluster whose source is nearer to the eye than itself: its products are drawn by instances
const FLAG_CHILD_TRIS: u8 = 4;
/// the error of the library's triangles that the cover of a crown is measured on: a pixel of the finest level is larger
const FIT_M: f64 = 0.004;
pub type Res<T> = Result<T, Box<dyn Error + Send + Sync>>;

/// a number of a configuration, or none
fn num(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64)
}
/// a count of the export's record
fn count(v: &Value, k: &str) -> Option<usize> {
    v.get(k).and_then(Value::as_u64).map(|x| x as usize)
}
fn text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}
fn is(v: &Value, k: &str) -> bool {
    v.get(k).and_then(Value::as_bool).unwrap_or(false)
}
fn nums(v: &Value) -> Vec<f64> {
    v.as_array().map_or(vec![], |l| l.iter().filter_map(Value::as_f64).collect())
}
fn strings(v: &Value) -> Vec<String> {
    v.as_array().map_or(vec![], |l| l.iter().filter_map(|x| x.as_str().map(String::from)).collect())
}
/// the options of buildPart that an entry names
pub fn part_opts(v: &Value, bricks: usize) -> PartOpts {
    let d = PartOpts::default();
    PartOpts {
        group: num(v, "group").map_or(d.group, |x| x as usize),
        keep: num(v, "keep").unwrap_or(d.keep),
        stall: num(v, "stall").unwrap_or(d.stall),
        voxel_err: num(v, "voxelErr").unwrap_or(d.voxel_err),
        better: is(v, "better"),
        share: is(v, "share"),
        bricks,
    }
}

/// a part of the library: one mesh that many instances place
struct Twig {
    mat: String,
    norm: f64,
    /// the point that its place in the tree must keep, in its frame at its stored size
    hold: V3,
    radius: f64,
    loose: bool,
}
struct Conf {
    id: String,
    tree: Value,
    crown: String,
    /// the store's number of each material
    mats: Json<String, Value>,
    voxel_levels: usize,
    aggregate: f64,
    cell_voxels: f64,
    floor: f64,
    lib_floor: f64,
    own_cells: bool,
    bricks: usize,
}
impl Conf {
    fn mat(&self, name: &str) -> Res<i64> {
        self.mats.get(name).and_then(Value::as_i64).ok_or_else(|| format!("{}: the store has no material {name}", self.id).into())
    }
    fn library(&self, mat: &str) -> Res<&Value> {
        self.tree["library"].get(mat).ok_or_else(|| format!("{}: the library has no material {mat}", self.id).into())
    }
    /// the materials of a model's parts, in the store's order
    fn parts(&self, model: &str) -> Res<Vec<String>> {
        let l = strings(&self.tree["models"][model]);
        if l.is_empty() {
            return Err(format!("{}: no parts for the model {model}", self.id).into());
        }
        Ok(l)
    }
}
/// a finished step: its clusters and groups, its mesh and the figures and lists that go with it
struct Lib {
    dag: Dag,
    mesh: Mesh,
    red: Samples,
    root_err: f64,
    uvo: [f64; 4],
    cut: usize,
    note: Value,
}

/// a mesh of the asset grid from the arrays of an export, moved by `shift`. A triangle that the grid flattens, or that is
/// there twice, is left out. Returns the uv's range too: origin and size
fn grid_mesh(r: &Raw, lo: V3, step: f64, shift: V3) -> (Mesh, Vec<u32>, [f64; 4]) {
    let mut m = Mesh::new(lo, step);
    let nv = r.pos.len() / 3;
    let span = |a: usize| (0..nv).fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), i| (l.min(r.uv[i * 2 + a] as f64), h.max(r.uv[i * 2 + a] as f64)));
    let (u, v) = (span(0), span(1));
    let uvo = [u.0, v.0, (u.1 - u.0).max(1e-6), (v.1 - v.0).max(1e-6)];
    let of: Vec<u32> = (0..nv)
        .map(|i| {
            let q = [0, 1, 2].map(|a| round((r.pos[i * 3 + a] as f64 + shift[a] - lo[a]) / step).max(0.0).min(65535.0) as u16);
            let p = m.pid_of(q);
            let uv = [0, 1].map(|a| round((r.uv[i * 2 + a] as f64 - uvo[a]) / uvo[2 + a] * 65535.0) as u16);
            m.vertex(p, oct_of([0, 1, 2].map(|a| r.nrm[i * 3 + a] as f64)), uv)
        })
        .collect();
    let mut out = Vec::with_capacity(r.idx.len());
    let mut seen: Set<[u32; 3]> = Set::default();
    for t in r.idx.chunks_exact(3) {
        let v = [0, 1, 2].map(|k| of[t[k] as usize]);
        let q = v.map(|x| m.pid(x));
        if q[0] == q[1] || q[1] == q[2] || q[0] == q[2] {
            continue;
        }
        let k = (0..3).min_by_key(|&k| q[k]).unwrap();
        if seen.insert([q[k], q[(k + 1) % 3], q[(k + 2) % 3]]) {
            out.extend(v);
        }
    }
    (m, out, uvo)
}

/// spatial chunks of clusters: Morton order of their sphere centres, at most `max` members and GROUP_BYTES bytes each
fn chunks(d: &Dag, ids: &[u32], max: usize) -> Vec<Vec<u32>> {
    if ids.is_empty() {
        return vec![];
    }
    let own = |i: u32| d.c[i as usize].own;
    let span = [0, 1, 2].map(|a| ids.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &i| (l.min(own(i)[a]), h.max(own(i)[a]))));
    let ext = span.iter().fold(1e-9f64, |e, s| e.max(s.1 - s.0));
    let mut order: Vec<(u32, u32)> = ids
        .iter()
        .map(|&i| {
            let q = [0, 1, 2].map(|a| ((own(i)[a] - span[a].0) / ext * 1023.0).floor() as i32);
            (morton3(q[0], q[1], q[2]), i)
        })
        .collect();
    order.sort_by_key(|x| x.0);
    let (mut out, mut cur, mut bytes): (Vec<Vec<u32>>, Vec<u32>, usize) = (vec![], vec![], 0);
    for (_, i) in order {
        let b = d.c[i as usize].bytes();
        if !cur.is_empty() && (cur.len() >= max || bytes + b > GROUP_BYTES) {
            out.push(std::mem::take(&mut cur));
            bytes = 0;
        }
        cur.push(i);
        bytes += b;
    }
    out.push(cur);
    out
}
/// voxel groups over lists of clusters at the edge step x 2^s. Returns the products of each group
fn voxel_levels<S: Smp + ?Sized>(d: &mut Dag, smp: &S, groups: Vec<Vec<u32>>, s: i32, g: Grid, o: &VoxelLevel, fine: i32) -> (Vec<u32>, f64) {
    let made: Vec<Vec<VoxPart>> = groups
        .par_iter()
        .with_max_len(1)
        .map(|mem| {
            let all = unique(mem.iter().flat_map(|&c| d.c[c as usize].smp.iter().copied()));
            if all.is_empty() {
                return vec![];
            }
            voxelize(smp, &all, s, g, Solid::No, fine)
        })
        .collect();
    let (mut out, mut err) = (vec![], 0f64);
    for (mem, prods) in groups.into_iter().zip(made) {
        if !prods.is_empty() {
            let (p, e) = add_voxels(d, mem, prods, VoxelLevel { ..*o });
            out.extend(p);
            err = err.max(e);
        }
    }
    (out, err)
}

/// the samples of a crown in 32 B each: a place, a weight and a normal in f32 (as the reference keeps them), and the colour
/// by the sample of the library that it comes from
struct Crown {
    s: Vec<([f32; 3], f32, [f32; 3], u32)>,
    colours: Vec<[f32; 3]>,
}
impl Smp for Crown {
    #[inline]
    fn p(&self, i: u32) -> V3 {
        self.s[i as usize].0.map(|x| x as f64)
    }
    #[inline]
    fn wa(&self, i: u32) -> f64 {
        self.s[i as usize].1 as f64
    }
    #[inline]
    fn rgb(&self, i: u32) -> V3 {
        self.colours[self.s[i as usize].3 as usize].map(|x| x as f64)
    }
    #[inline]
    fn n(&self, i: u32) -> V3 {
        self.s[i as usize].2.map(|x| x as f64)
    }
}
/// an instance of a library part. The stored place `p` puts the part's holding point right with the stored turn and size
struct Inst {
    twig: usize,
    s: f64,
    q: [f64; 4],
    t: V3,
    p: V3,
    cell: u32,
}
struct CrownOut {
    dag: Dag,
    cells: Vec<([f64; 4], f64)>,
    cell_of: Vec<u32>,
    note: Value,
}

/// what the voxel levels of a crown need of the asset
struct Assembly<'a> {
    conf: &'a Conf,
    grid: Grid,
    anchor: V3,
    s_twig: i32,
    twigs: &'a [Twig],
    libs: &'a [LibRef<'a>],
    dag: &'a Dag,
}
/// a library part as a crown reads it
struct LibRef<'a> {
    part: u16,
    mesh: &'a Mesh,
    red: &'a Samples,
    root_err: f64,
}
fn cell_of(p: V3, lo: V3, size: f64) -> [i64; 3] {
    [0, 1, 2].map(|a| ((p[a] - lo[a]) / size).floor() as i64)
}
/// the cells in the order of their names as text, as the reference sorts them
fn by_name<T>(l: Ordered<[i64; 3], T>) -> Vec<T> {
    let mut l: Vec<(String, T)> = l.items.into_iter().map(|(k, x)| (format!("{},{},{},", k[0], k[1], k[2]), x)).collect();
    l.sort_by(|a, b| a.0.cmp(&b.0));
    l.into_iter().map(|x| x.1).collect()
}

fn crown(a: &Assembly, inst: &[Inst], part: u16, mut dag: Dag) -> CrownOut {
    let Grid { lo, step, .. } = a.grid;
    let edge = |s: i32| step * exp2i(s);
    // the first level's edge is the smallest above every instance's root error
    let root_max = inst.iter().map(|x| a.libs[x.twig].root_err * x.s).fold(f64::NEG_INFINITY, f64::max);
    let mut s_a = a.s_twig.max(if a.conf.aggregate > 0.0 { round((a.conf.aggregate / step).log2()) as i32 } else { 0 });
    while edge(s_a) <= root_max {
        s_a += 1;
    }
    let s_fine = if a.conf.voxel_levels > 0 { a.s_twig + 1 } else { a.s_twig };
    // the library's samples, placed by each instance
    let mut first = vec![0u32];
    for x in inst {
        first.push(first.last().unwrap() + a.libs[x.twig].red.len());
    }
    let colour_at: Vec<u32> = a
        .libs
        .iter()
        .scan(0, |n, l| {
            *n += l.red.len();
            Some(*n - l.red.len())
        })
        .collect();
    let mut smp = Crown { s: vec![], colours: a.libs.iter().flat_map(|l| l.red.0.iter().map(|s| s.c.map(|x| x as f32))).collect() };
    smp.s.reserve_exact(*first.last().unwrap() as usize);
    for x in inst {
        let from = colour_at[x.twig];
        smp.s.par_extend(a.libs[x.twig].red.0.par_iter().enumerate().map(|(k, r)| {
            let w = qrot(x.q, [0, 1, 2].map(|i| (r.p[i] - a.anchor[i]) * x.s));
            let n = qrot(x.q, r.n);
            ([0, 1, 2].map(|i| (x.t[i] + w[i]) as f32), (r.w * x.s * x.s) as f32, n.map(|x| x as f32), from + k as u32)
        }));
    }
    let smp = &smp;
    // level 1: a cell's group is its instances, by the place of the part's middle
    let edge1 = edge(s_a);
    let c1 = edge1 * a.conf.cell_voxels;
    let mut cells: Ordered<[i64; 3], Vec<u32>> = Ordered::default();
    for (i, x) in inst.iter().enumerate() {
        cells.entry(cell_of(x.t, lo, c1), Vec::new).push(i as u32);
    }
    let cells = by_name(cells);
    let mut lists: Vec<Vec<u32>> = cells.iter().map(|ids| ids.iter().flat_map(|&i| first[i as usize]..first[i as usize + 1]).collect()).collect();
    if a.conf.own_cells {
        lists = own_cells(smp, lists, s_a, a.grid);
    }
    let made: Vec<Vec<VoxPart>> = lists.into_par_iter().with_max_len(1).map(|l| voxelize(smp, &l, s_a, a.grid, Solid::No, s_fine)).collect();
    let mut out = CrownOut { dag: Dag::default(), cells: vec![], cell_of: vec![0; inst.len()], note: json!(null) };
    let mut level = 10;
    let mut cur = vec![];
    for (ids, prods) in cells.iter().zip(made) {
        let gs = enclose(
            ids.iter().map(|&i| {
                let x = &inst[i as usize];
                [x.t[0], x.t[1], x.t[2], a.twigs[x.twig].radius * a.twigs[x.twig].norm * x.s]
            }),
            edge1 * 3f64.sqrt(),
        );
        let err = edge1.max(root_max * 1.0001);
        ids.iter().for_each(|&i| out.cell_of[i as usize] = out.cells.len() as u32);
        out.cells.push((gs, err));
        for p in prods {
            let flags = FLAG_INST_KIDS | FLAG_EDGE_ERR | FLAG_CHILD_TRIS;
            cur.push(dag.push(Cluster { vox: Some(p.vox), smp: p.smp, flags, ..Cluster::tri(vec![], level, gs, err, -1, part) }));
        }
    }
    let directions = a.conf.tree["fit_cover"] == "directions";
    // how much of a cluster's surface faces each axis, over the mean of all directions. Then its samples are done with
    let axes_of = |d: &mut Dag, ids: &[u32]| -> Vec<V3> {
        let r = ids
            .par_iter()
            .map(|&c| {
                let (mut w, mut sum) = ([0f64; 3], 0f64);
                for &i in &d.c[c as usize].smp {
                    let (x, n) = (smp.wa(i), smp.n(i));
                    sum += x;
                    for k in 0..3 {
                        w[k] += x * n[k].abs();
                    }
                }
                w.map(|x| if sum > 0.0 { (2.0 * x / sum).max(0.05) } else { 1.0 })
            })
            .collect();
        ids.iter().for_each(|&c| d.c[c as usize].smp = vec![]);
        r
    };
    // the levels above: parents of the cells, the edge doubled each level, to one cluster
    let mut levels: Vec<(f64, Vec<u32>)> = vec![(edge1, cur.clone())];
    let mut axes: Vec<Vec<V3>> = vec![];
    let (mut s_l, mut size) = (s_a, c1);
    while cur.len() > 1 && s_l < s_a + 8 {
        (s_l, size, level) = (s_l + 1, size * 2.0, level + 1);
        let mut by: Ordered<[i64; 3], Vec<u32>> = Ordered::default();
        for &c in &cur {
            let o = dag.c[c as usize].own;
            by.entry(cell_of([o[0], o[1], o[2]], lo, size), Vec::new).push(c);
        }
        let groups: Vec<Vec<u32>> = by_name(by).iter().flat_map(|ids| chunks(&dag, ids, 64)).collect();
        if a.conf.own_cells {
            let l = groups.iter().map(|g| g.iter().flat_map(|&c| dag.c[c as usize].smp.iter().copied()).collect()).collect();
            for (g, l) in groups.iter().zip(own_cells(smp, l, s_l, a.grid)) {
                g.iter().for_each(|&c| dag.c[c as usize].smp = vec![]);
                dag.c[g[0] as usize].smp = l;
            }
        }
        let e = edge(s_l);
        let (next, _) = voxel_levels(&mut dag, smp, groups, s_l, a.grid, &VoxelLevel { level, part, flags: FLAG_EDGE_ERR, edge: e, err: e }, s_fine);
        axes.push(axes_of(&mut dag, &cur));
        if next.is_empty() {
            break;
        }
        levels.push((e, next.clone()));
        if next.len() >= cur.len() && size > 64.0 {
            break;
        }
        cur = next;
    }
    if axes.len() < levels.len() {
        let l = levels.len() - 1;
        axes.push(axes_of(&mut dag, &levels[l].1));
    }
    let mut cover = json!(null);
    let fit = &a.conf.tree["fit_cover"];
    if directions || *fit == json!(true) {
        // the placed parts' triangles at the error FIT_M
        let own: Vec<Vec<V3>> = a
            .libs
            .iter()
            .map(|l| {
                let c = a.dag.c.iter().filter(|c| c.part == l.part && c.vox.is_none() && c.own_err <= FIT_M && a.dag.par_err(c) > FIT_M);
                c.flat_map(|c| c.tris.iter().map(|&v| l.mesh.at(v))).collect()
            })
            .collect();
        let mut tri: Vec<f32> = Vec::with_capacity(inst.iter().map(|x| own[x.twig].len() * 3).sum());
        for x in inst {
            for p in &own[x.twig] {
                let w = qrot(x.q, [0, 1, 2].map(|k| (p[k] - a.anchor[k]) * x.s));
                tri.extend([0, 1, 2].map(|k| (x.t[k] + w[k]) as f32));
            }
        }
        let ring = if directions { DOME } else { RING };
        let truth = true_cover(&tri, 0.01, &ring);
        let mut l = vec![];
        if directions {
            let seen = true_cover(&tri, 0.01, &CHECK);
            for ((edge, ids), ax) in levels.iter().zip(&axes) {
                let vox: Vec<&Vox> = ids.iter().map(|&c| dag.c[c as usize].vox.as_ref().unwrap()).collect();
                let f = fit_directions(&vox, ax, lo, step, &truth, &ring);
                let check: Vec<f64> = directed_cover(&vox, &f.codes, lo, step, &CHECK).iter().zip(&seen).map(|(x, s)| x / s).collect();
                l.push(json!({ "edge": edge, "gain": f.gain, "before": f.before, "by": f.by, "check": check }));
                for (&c, g) in ids.iter().zip(f.codes) {
                    dag.c[c as usize].gain = Some(g);
                }
            }
        } else {
            for (edge, ids) in &levels {
                let mut vox: Vec<Vox> = ids.iter().map(|&c| dag.c[c as usize].vox.take().unwrap()).collect();
                let f = fit_level(&mut vox.iter_mut().collect::<Vec<_>>(), lo, step, &truth, &ring, 1);
                l.push(json!({ "edge": edge, "gain": f.gain, "before": f.before, "after": f.after }));
                for (&c, v) in ids.iter().zip(vox) {
                    dag.c[c as usize].vox = Some(v);
                }
            }
        }
        cover = json!({ "trueArea_m2": truth, "levels": l });
    }
    let stat = |ids: &[u32], f: &dyn Fn(&Vox) -> usize| ids.iter().map(|&c| f(dag.c[c as usize].vox.as_ref().unwrap())).sum::<usize>();
    let notes: Vec<Value> =
        levels.iter().map(|(e, ids)| json!({ "edge": e, "clusters": ids.len(), "bricks": stat(ids, &|v| v.bricks), "voxels": stat(ids, &|v| v.voxels()), "bytes": dag.bytes(ids) })).collect();
    out.note = json!({ "rootMax": root_max, "levels": notes, "cover": cover });
    out.dag = dag;
    out
}

/// adds a step's clusters and groups to the asset. Where one of its groups has the name of one that is there, the step is
/// made again with the names of the asset, which moves its errors by 2^-20
pub fn add(all: &mut Dag, d: Dag, again: impl FnOnce(Dag) -> Dag) {
    if let Err(d) = all.join(d) {
        drop(d);
        let d = again(all.names()).own_names(all);
        assert!(all.join(d).is_ok(), "a group's name is taken twice");
    }
}

/// the figures of a step as text in the cache
fn put_note(e: &mut Enc, v: &Value) {
    e.list(v.to_string().as_bytes());
}
fn get_note(d: &mut Dec) -> Value {
    serde_json::from_slice(&d.list::<u8>()).unwrap_or(Value::Null)
}

pub struct TreeJob {
    pub src: PathBuf,
    pub out: PathBuf,
    pub tree: Value,
    pub name: String,
    pub cache: Cache,
}

pub fn build(job: &TreeJob) -> Res<()> {
    let start = Instant::now();
    let log = |s: String| eprintln!("{:7.1} s  {s}", start.elapsed().as_secs_f64());
    let t = &job.tree;
    let crown_mat = text(t, "crown").ok_or("a tree names its crown's material")?.to_string();
    let floor = num(t, "floor_mm").unwrap_or(0.0) / 1000.0;
    let conf = Conf {
        id: text(t, "id").ok_or("a tree names its asset (id)")?.to_string(),
        crown: crown_mat.clone(),
        mats: t["materials"].as_object().cloned().unwrap_or_default(),
        voxel_levels: num(t, "voxel_levels").unwrap_or(0.0) as usize,
        aggregate: num(t, "aggregate_m").unwrap_or(0.0),
        cell_voxels: num(t, "cell_voxels").unwrap_or(16.0),
        floor,
        lib_floor: num(t, "library_floor_mm").map_or(floor, |x| x / 1000.0),
        own_cells: is(t, "own_cells"),
        bricks: num(t, "voxel_bricks").map_or(BRICKS, |x| x as usize),
        tree: t.clone(),
    };
    let at = job.src.join("meta.json");
    let meta: Value = serde_json::from_slice(&std::fs::read(&at).map_err(|e| format!("{}: {e}", at.display()))?).map_err(|e| format!("{}: {e}", at.display()))?;
    let variants = meta["variants"].as_array().ok_or("meta.json has no variants")?;
    // the grid: each variant with x and z in the middle of its box and its lowest point at y = 0
    for v in variants {
        input::corner(&v["lo"], "a variant's lo")?;
        input::corner(&v["hi"], "a variant's hi")?;
    }
    let corner = |v: &Value, k: &str| -> V3 { input::corner(&v[k], k).unwrap() };
    let off: Vec<V3> = variants
        .iter()
        .map(|v| {
            let (l, h) = (corner(v, "lo"), corner(v, "hi"));
            [-(l[0] + h[0]) / 2.0, -l[1], -(l[2] + h[2]) / 2.0]
        })
        .collect();
    let ends = |k: &str, a: usize| variants.iter().zip(&off).map(move |(v, o)| corner(v, k)[a] + o[a]).collect::<Vec<_>>();
    let lo = [0, 1, 2].map(|a| ends("lo", a).into_iter().fold(f64::INFINITY, f64::min));
    let hi = [0, 1, 2].map(|a| ends("hi", a).into_iter().fold(f64::NEG_INFINITY, f64::max));
    let step = (hi[0] - lo[0]).max(hi[1] - lo[1]).max(hi[2] - lo[2]) / 65535.0;
    let grid = Grid { lo, step, bricks: conf.bricks };
    let anchor: V3 = match nums(&t["anchor"])[..] {
        [a, b, c] => [a, b, c],
        _ => lo.map(|x| x + 32768.0 * step),
    };
    let voxel_m = num(t, "voxel_m").ok_or("a tree names its finest voxel (voxel_m)")?;
    let s_twig = (round((voxel_m / step).log2()) as i32).max(0);

    let textures = |mat: &str| -> Res<Tex> {
        let named = text(&meta["textures"], mat);
        let stand = t.get("standin").and_then(|s| s.get(mat));
        if let (None, Some(c)) = (named, stand) {
            let c = nums(c);
            return Ok(Tex { w: 1, h: 1, px: vec![c[0] as u8, c[1] as u8, c[2] as u8, 255] });
        }
        let name = if mat == conf.crown && t.get("standin").is_none() { mat } else { named.unwrap_or(mat) };
        let p = job.src.join(format!("tex_{name}.rgba"));
        input::image(&p)
    };

    // each model's parts (its skeleton and the aggregate's), then the library
    let twig_meta = meta["twigs"].as_array().ok_or("meta.json has no twigs")?;
    let model_of = |v: &Value| text(v, "node").unwrap_or_default().to_string();
    let mut base = vec![0usize];
    for v in variants {
        base.push(base.last().unwrap() + conf.parts(&model_of(v))?.len());
    }
    let lib_first = *base.last().unwrap();
    if lib_first + twig_meta.len() > 256 {
        return Err(format!("{}: {} parts, an instance names at most 256", conf.id, lib_first + twig_meta.len()).into());
    }
    let twig_file = |id: usize| job.src.join(format!("twig{id}"));
    let mat_of = |x: &Value| text(x, "mat").unwrap_or(&crown_mat).to_string();
    let mut twigs = vec![];
    for (i, x) in twig_meta.iter().enumerate() {
        let norm = if is(t, "normalise") { nums(&x["scale"])[1] } else { 1.0 };
        // a branch grows up the y axis of its frame: the middle of its bark's lowest hundredth is where it leaves the trunk.
        // The leaves of a branch take the point of its bark. A part without bark takes its middle
        let bark = x.get("sig").and_then(|s| twig_meta.iter().position(|y| y.get("sig") == Some(s) && mat_of(y) != conf.crown));
        let hold = match bark {
            None => [0.0; 3],
            Some(b) => {
                let p = input::floats(&twig_file(b).with_extension("pos"), 3, "position", count(&twig_meta[b], "nv"))?;
                let (y0, y1) = p.chunks_exact(3).fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), p| (l.min(p[1] as f64), h.max(p[1] as f64)));
                let (mut c, mut n) = ([0f64; 3], 0f64);
                for p in p.chunks_exact(3).filter(|p| p[1] as f64 <= y0 + 0.01 * (y1 - y0)) {
                    n += 1.0;
                    (0..3).for_each(|a| c[a] += p[a] as f64);
                }
                c.map(|x| x / n * norm)
            }
        };
        if num(x, "id") != Some(i as f64) {
            return Err("meta.json: a library part's id is not its place in the list".into());
        }
        twigs.push(Twig { mat: mat_of(x), norm, hold, radius: num(x, "radius").unwrap_or(0.0), loose: num(x, "loose") == Some(1.0) });
    }

    // every file of the export is read once before the first step, so that a fault ends the run at once
    let t0 = Instant::now();
    let library: Vec<Res<Raw>> = (0..twigs.len()).into_par_iter().map(|i| Raw::read(&twig_file(i), count(&twig_meta[i], "nv"), count(&twig_meta[i], "nt"))).collect();
    library.into_iter().collect::<Res<Vec<Raw>>>()?;
    for v in variants {
        input::instances(&job.src.join(format!("{}_inst.f32", model_of(v))), twigs.len(), count(v, "instances"))?;
        for p in v["parts"].as_array().into_iter().flatten().filter(|p| text(p, "mat") != Some(&conf.crown)) {
            Raw::read(&job.src.join(text(p, "file").unwrap_or_default()), count(p, "nv"), count(p, "nt"))?;
        }
    }
    log(format!("the export is sound, {:.0} ms", t0.elapsed().as_secs_f64() * 1000.0));

    // the library: its parts side by side
    let s_red = if conf.voxel_levels > 0 { s_twig + 1 } else { s_twig };
    let lib = |i: usize, dag: Dag, cache: &Cache| -> Res<Lib> {
        let (tw, part, t0) = (&twigs[i], (lib_first + i) as u16, Instant::now());
        let c = conf.library(&tw.mat)?;
        let tex = textures(&tw.mat)?;
        let mut raw = Raw::read(&twig_file(i), count(&twig_meta[i], "nv"), count(&twig_meta[i], "nt"))?;
        let mut key = raw.sum();
        key.add(Sum::of(&tex.px)).bytes(c.to_string().as_bytes()).num(&lo).num(&anchor).num(&[
            step,
            tw.norm,
            conf.lib_floor,
            tw.loose as u8 as f64,
            conf.voxel_levels as f64,
            s_twig as f64,
            conf.bricks as f64,
            part as f64,
        ]);
        let name = format!("{}_part{i}", job.name);
        if let Some(b) = cache.get(&name, key) {
            let mut d = Dec(&b);
            let (mesh, dag) = (get_mesh(&mut d), get_dag(&mut d));
            let red = Samples(d.list::<[f64; 11]>().iter().map(|x| Sample { p: [x[0], x[1], x[2]], w: x[3], a: x[4], c: [x[5], x[6], x[7]], n: [x[8], x[9], x[10]] }).collect());
            return Ok(Lib { mesh, dag, red, root_err: d.one(), uvo: d.one(), cut: d.one::<u32>() as usize, note: get_note(&mut d) });
        }
        raw.pos.iter_mut().for_each(|x| *x = (*x as f64 * tw.norm) as f32);
        let (mut m, tris, uvo) = grid_mesh(&raw, lo, step, anchor);
        drop(raw);
        let ctx = sample_mesh(&m, &tris, uvo, &tex, step * exp2i(s_twig), 2, 77 + i as u32, false);
        let cut = if tex.w > 1 { cut_level(&ctx, &m, &tris, uvo, &tex) } else { 0 };
        let red = reduce_samples(&ctx.s, lo, step * exp2i(s_red));
        let mut dag = dag;
        let mut root_err = 0f64;
        let mut note = json!({ "part": part, "twig": i, "mat": tw.mat, "size": tw.norm, "triangles": tris.len() / 3 });
        let (mut groups, mut top): (Option<Vec<Vec<u32>>>, i32) = (None, 0);
        let mut cur: Vec<u32>;
        let errs = nums(&c["triangles_mm"]);
        if !errs.is_empty() {
            let floor = num(c, "loose_floor_mm").filter(|_| tw.loose).map_or(conf.lib_floor, |x| x / 1000.0);
            let opaque = |u: f64, v: f64| tex.at(uvo[0] + u / 65535.0 * uvo[2], uvo[1] + v / 65535.0 * uvo[3])[3] >= 128.0;
            let o = PieceOpts {
                opaque: if is(c, "strips") { Some(&opaque) } else { None },
                errs: errs.iter().map(|x| x / 1000.0).filter(|&x| x > floor).collect(),
                floor,
                double: is(c, "alpha"),
                coarse: is(c, "coarse"),
                group_tris: 2048,
                group_bytes: GROUP_BYTES,
            };
            let p = piece_levels(&mut m, &tris, part, &mut dag, &o);
            root_err = p.root_err;
            cur = p.blocks.iter().flat_map(|b| b.clusters.iter().copied()).collect();
            top = p.levels.len() as i32 - 1;
            if conf.voxel_levels > 0 {
                // the samples of whole pieces go to the first cluster of their block: a voxel group takes whole blocks
                for b in &p.blocks {
                    dag.c[b.clusters[0] as usize].smp = b.pieces.iter().flat_map(|&p_| ctx.of_tris(&p.pieces[p_ as usize])).collect();
                }
                groups = Some(p.blocks.iter().map(|b| b.clusters.clone()).collect());
            }
            note["pieces"] = json!(p.pieces.len());
            note["triangleLevels"] = p.levels.iter().map(|l| json!({ "mm": l.mm, "triangles": l.triangles, "clusters": l.clusters, "bytes": l.bytes })).collect();
        } else {
            cur = build_clusters(&m, &tris, MAXV)
                .into_iter()
                .map(|t| {
                    let own = sphere_of_tris(&m, &t);
                    let smp = ctx.of_tris(&t);
                    dag.push(Cluster { smp, ..Cluster::tri(t, 0, own, 0.0, -1, part) })
                })
                .collect();
        }
        let (mut edges, mut bytes) = (vec![], vec![dag.bytes(&cur)]);
        for k in 0..conf.voxel_levels as i32 {
            let g = groups.take().unwrap_or_else(|| chunks(&dag, &cur, 8));
            let e = step * exp2i(s_twig + k);
            let o = VoxelLevel { level: top + k + 1, part, flags: FLAG_EDGE_ERR, edge: e, err: e };
            let (next, err) = voxel_levels(&mut dag, &ctx.s, g, s_twig + k, grid, &o, s_twig);
            root_err = root_err.max(err);
            edges.push(e);
            bytes.push(dag.bytes(&next));
            cur = next;
            if cur.len() <= 1 {
                break;
            }
        }
        dag.c.iter_mut().for_each(|c| c.smp = vec![]);
        m.seal();
        note["levels_m"] = json!(edges);
        note["bytes"] = json!(bytes);
        note["rootErr"] = json!(root_err);
        note["roots"] = json!(cur.len());
        log(format!("part {i} {}: {} triangles, {} roots, {:.1} s", tw.mat, tris.len() / 3, cur.len(), t0.elapsed().as_secs_f64()));
        if cache.on() {
            let mut e = Enc::default();
            put_mesh(&mut e, &m);
            put_dag(&mut e, &dag);
            e.list(&red.0.iter().map(|s| [s.p[0], s.p[1], s.p[2], s.w, s.a, s.c[0], s.c[1], s.c[2], s.n[0], s.n[1], s.n[2]]).collect::<Vec<[f64; 11]>>());
            e.one(root_err).one(uvo).one(cut as u32);
            put_note(&mut e, &note);
            cache.put(&name, key, e.0);
        }
        Ok(Lib { dag, mesh: m, red, root_err, uvo, cut, note })
    };
    let made: Vec<Res<Lib>> = (0..twigs.len()).into_par_iter().with_max_len(1).map(|i| lib(i, Dag::default(), &job.cache)).collect();
    let empty = || Mesh::new(lo, step);
    let mut meshes: Vec<Mesh> = (0..lib_first + twigs.len()).map(|_| empty()).collect();
    let mut parts: Vec<Value> = vec![Value::Null; meshes.len()];
    let mut notes = vec![];
    let mut dag = Dag::default();
    let mut libs = vec![];
    let first_model = conf.parts(&model_of(&variants[0]))?;
    for (i, l) in made.into_iter().enumerate() {
        let l = l?;
        let (tw, part) = (&twigs[i], lib_first + i);
        add(&mut dag, l.dag, |names| lib(i, names, &Cache(None)).expect("a part that was made once").dag);
        let c = conf.library(&tw.mat)?;
        let mut p = json!({ "model": "", "part": i, "mat": conf.mat(&tw.mat)?, "alpha": is(c, "alpha"), "uvo": l.uvo, "lib": 1 });
        if is(c, "coarse") && !is(c, "alpha") {
            p["sheets"] = json!(1);
        }
        if tw.mat != conf.crown {
            let k = first_model.iter().position(|x| *x == tw.mat).ok_or_else(|| format!("{}: library part {i} is of {}, which the model does not have", job.name, tw.mat))?;
            p["matPart"] = json!(k);
        }
        if l.cut > 0 {
            p["cut"] = json!(l.cut);
        }
        parts[part] = p;
        notes.push(l.note);
        meshes[part] = l.mesh;
        libs.push((l.red, l.root_err, l.uvo));
    }
    log(format!("the library: {} parts, {} clusters", twigs.len(), dag.c.len()));

    // each variant's skeleton and assembly
    let (mut assembly, mut asm, mut covers) = (vec![], vec![], Json::new());
    let dir = job.out.join(&conf.id);
    let mut files: Vec<(String, Vec<u8>)> = vec![];
    for (vi, v) in variants.iter().enumerate() {
        let model = model_of(v);
        let names = conf.parts(&model)?;
        let crown_at = names.iter().rposition(|m| *m == conf.crown).ok_or_else(|| format!("{model} has no part of {}", conf.crown))?;
        for (k, mat) in names.iter().enumerate() {
            let part = base[vi] + k;
            if *mat == conf.crown {
                continue;
            }
            let t0 = Instant::now();
            let id = conf.mat(mat)?;
            let Some(p) = v["parts"].as_array().and_then(|l| l.iter().rfind(|p| conf.mat(text(p, "mat").unwrap_or_default()).ok() == Some(id))) else {
                // the material is the library's alone
                parts[part] = json!({ "model": model, "part": k, "mat": id, "alpha": false, "uvo": [0, 0, 1, 1] });
                continue;
            };
            let name = text(p, "mat").unwrap_or_default();
            let raw = Raw::read(&job.src.join(text(p, "file").unwrap_or_default()), count(p, "nv"), count(p, "nt"))?;
            let opts = t.get("skeleton").map(|o| part_opts(o, conf.bricks)).unwrap_or(PartOpts { bricks: conf.bricks, ..Default::default() });
            let aggregate = strings(&t["skeleton"]["voxels"]).iter().any(|x| x == name);
            let mm = nums(&t["skeleton_mm"]);
            let errs: Vec<f64> = if mm.is_empty() { vec![] } else { [conf.floor].into_iter().chain(mm.iter().map(|x| x / 1000.0).filter(|&x| x > conf.floor)).collect() };
            let stretch = num(t, "skeleton_stretch");
            let tex = if errs.is_empty() { Some(textures(name)?) } else { None };
            let mut key = raw.sum();
            key.num(&off[vi])
                .num(&lo)
                .num(&[step, part as f64, stretch.unwrap_or(0.0)])
                .num(&errs)
                .bytes(format!("{opts:?} {aggregate}").as_bytes())
                .add(Sum::of(tex.as_ref().map_or(&[], |t| &t.px[..])));
            let file = format!("{}_{model}_{name}", job.name);
            let make = |d: Dag| -> (Mesh, Dag, [f64; 4], Value) {
                let mut d = d;
                let (mut m, tris, uvo) = grid_mesh(&raw, lo, step, off[vi]);
                let mut note = json!({ "part": part, "model": model, "mat": name, "triangles": tris.len() / 3 });
                let roots = if errs.is_empty() {
                    let ctx = sample_mesh(&m, &tris, uvo, tex.as_ref().unwrap(), 0.02, 1, 1000 + part as u32, true);
                    let r = build_part(&mut m, &tris, part as u16, &mut d, Some(&ctx), aggregate, &opts);
                    note["levels"] = json!(r.levels);
                    r.roots
                } else {
                    let tubes = pieces_of(&m, &tris);
                    let look = stretch.map(|most| Look { size: [uvo[2], uvo[3]], most });
                    let mut l = tube_levels(&m, &tubes, &errs, look, &job.cache, &log);
                    all_prisms(&mut m, &mut l, &errs);
                    let r = skeleton_levels(&m, &l, &errs, part as u16, &mut d, GROUP_BYTES);
                    note["tubes"] = json!(tubes.len());
                    note["levels"] = r.levels.iter().map(|l| json!({ "mm": l.mm, "triangles": l.triangles, "clusters": l.clusters })).collect();
                    r.roots
                };
                d.c.iter_mut().for_each(|c| c.smp = vec![]);
                m.seal();
                note["clusters"] = json!(d.c.len());
                note["roots"] = json!(roots.len());
                note["rootTris"] = json!(roots.iter().map(|&r| d.c[r as usize].tris.len() / 3).sum::<usize>());
                (m, d, uvo, note)
            };
            let (m, d, uvo, note) = match job.cache.get(&file, key) {
                Some(b) => {
                    let mut d = Dec(&b);
                    (get_mesh(&mut d), get_dag(&mut d), d.one(), get_note(&mut d))
                }
                None => {
                    let r = make(Dag::default());
                    if job.cache.on() {
                        let mut e = Enc::default();
                        put_mesh(&mut e, &r.0);
                        put_dag(&mut e, &r.1);
                        e.one(r.2);
                        put_note(&mut e, &r.3);
                        job.cache.put(&file, key, e.0);
                    }
                    r
                }
            };
            add(&mut dag, d, |names| make(names).1);
            meshes[part] = m;
            parts[part] = json!({ "model": model, "part": k, "mat": id, "alpha": false, "uvo": uvo });
            log(format!("{model} {name}: {} triangles, {} clusters, {} roots, {:.1} s", note["triangles"], note["clusters"], note["roots"], t0.elapsed().as_secs_f64()));
            notes.push(note);
        }
        let t0 = Instant::now();
        let crown_part = base[vi] + crown_at;
        let first_crown = names.iter().position(|m| *m == conf.crown).unwrap();
        parts[crown_part] = json!({ "model": model, "part": first_crown, "mat": conf.mat(&conf.crown)?, "alpha": is(conf.library(&conf.crown)?, "alpha"), "uvo": libs[0].2 });
        // The instances: model = t + R (s x) for x in the part's own frame. The table keeps R in 10 bits a component and s in
        // 16, and a small turn about a far corner is a large move. So the stored place takes the stored R and s, and puts the
        // part's holding point right
        let rows = input::instances(&job.src.join(format!("{model}_inst.f32")), twigs.len(), count(v, "instances"))?;
        let mut inst = vec![];
        for r in rows.chunks_exact(9) {
            let r: Vec<f64> = r.iter().map(|&x| x as f64).collect();
            let twig = r[0] as usize;
            let c = twigs[twig].hold;
            let (q, s) = ([r[2], r[3], r[4], r[5]], r[1] / twigs[twig].norm);
            let t = [0, 1, 2].map(|a| r[6 + a] + off[vi][a]);
            let (qs, ss) = (quat_decode(quat_encode(q)), scale_decode(scale_encode(s)?));
            let at = qrot(q, c.map(|x| x * s));
            let ra = qrot(qs, [0, 1, 2].map(|a| (anchor[a] + c[a]) * ss));
            inst.push(Inst { twig, s, q, t, p: [0, 1, 2].map(|a| t[a] + at[a] - ra[a]), cell: 0 });
        }
        let refs: Vec<LibRef> = libs.iter().enumerate().map(|(i, l)| LibRef { part: (lib_first + i) as u16, mesh: &meshes[lib_first + i], red: &l.0, root_err: l.1 }).collect();
        let a = Assembly { conf: &conf, grid, anchor, s_twig, twigs: &twigs, libs: &refs, dag: &dag };
        let mut key = Sum::of(&rows);
        // the library's own part of the key: its samples, and the triangles that the cover is measured on
        for l in &refs {
            key.add(Sum::of(&l.red.0.iter().map(|s| [s.p[0], s.p[1], s.p[2], s.w, s.c[0], s.c[1], s.c[2], s.n[0], s.n[1], s.n[2]]).collect::<Vec<[f64; 10]>>())).num(&[l.root_err]);
        }
        for c in dag.c.iter().filter(|c| c.part as usize >= lib_first && c.vox.is_none() && c.own_err <= FIT_M && dag.par_err(c) > FIT_M) {
            let m = &meshes[c.part as usize];
            key.add(Sum::of(&c.tris.iter().map(|&v| m.q(m.pid(v))).collect::<Vec<_>>()));
        }
        key.num(&off[vi])
            .num(&lo)
            .num(&anchor)
            .num(&[step, crown_part as f64, conf.aggregate, conf.cell_voxels, conf.voxel_levels as f64, s_twig as f64, conf.bricks as f64, conf.own_cells as u8 as f64])
            .bytes(t["fit_cover"].to_string().as_bytes());
        let file = format!("{}_{model}_crown", job.name);
        let made = match job.cache.get(&file, key) {
            Some(b) => {
                let mut d = Dec(&b);
                CrownOut { dag: get_dag(&mut d), cells: d.list::<[f64; 5]>().iter().map(|c| ([c[0], c[1], c[2], c[3]], c[4])).collect(), cell_of: d.list(), note: get_note(&mut d) }
            }
            None => {
                let r = crown(&a, &inst, crown_part as u16, Dag::default());
                if job.cache.on() {
                    let mut e = Enc::default();
                    put_dag(&mut e, &r.dag);
                    e.list(&r.cells.iter().map(|c| [c.0[0], c.0[1], c.0[2], c.0[3], c.1]).collect::<Vec<_>>()).list(&r.cell_of);
                    put_note(&mut e, &r.note);
                    job.cache.put(&file, key, e.0);
                }
                r
            }
        };
        let CrownOut { dag: d, cells, cell_of, note } = made;
        // the crown reads the asset, so a crown that must be made again is made before it is added
        let d = if d.all_names().iter().any(|k| dag.all_names().contains(k)) { crown(&a, &inst, crown_part as u16, dag.names()).dag.own_names(&dag) } else { d };
        drop(refs);
        assert!(dag.join(d).is_ok(), "a group's name is taken twice");
        for (x, c) in inst.iter_mut().zip(cell_of) {
            x.cell = c;
        }
        // the instance file
        let ends = [0, 1, 2].map(|a| inst.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), x| (l.min(x.p[a]), h.max(x.p[a]))));
        let (plo, size) = (ends.map(|e| e.0), ends.map(|e| (e.1 - e.0).max(1e-6)));
        let mut b = vec![0u8; 16 + inst.len() * 16 + cells.len() * 32];
        for (i, w) in [INST_MAGIC, inst.len() as u32, cells.len() as u32].into_iter().enumerate() {
            put32(&mut b, i * 4, w);
        }
        for (i, x) in inst.iter().enumerate() {
            let q = [0, 1, 2].map(|a| round((x.p[a] - plo[a]) / size[a] * 65535.0) as u32);
            for (k, w) in [q[0] | (q[1] << 16), q[2] | (scale_encode(x.s)? << 16), quat_encode(x.q), x.cell | (((lib_first + x.twig) as u32) << 24)].into_iter().enumerate() {
                put32(&mut b, 16 + i * 16 + k * 4, w);
            }
        }
        for (i, (s, e)) in cells.iter().enumerate() {
            for (k, x) in s.iter().chain([e]).enumerate() {
                put32(&mut b, 16 + inst.len() * 16 + i * 32 + k * 4, (*x as f32).to_bits());
            }
        }
        debug_assert_eq!(crate::codec::unfilter(&filter_instances(&b)).unwrap(), b);
        let path = format!("{}/{model}.inst", conf.id);
        assembly.push(json!({ "model": model, "part": first_crown, "inst": { "p": path, "n": b.len(), "count": inst.len(), "cells": cells.len(), "lo": plo, "size": size } }));
        log(format!("{model}: {} instances, {} cells, {} voxel levels, {:.1} s", inst.len(), cells.len(), note["levels"].as_array().map_or(0, |l| l.len()), t0.elapsed().as_secs_f64()));
        if !note["cover"].is_null() {
            covers.insert(model.clone(), note["cover"].clone());
        }
        asm.push(json!({ "model": model, "instances": inst.len(), "cells": cells.len(), "instBytes": b.len(), "rootMax": note["rootMax"], "levels": note["levels"] }));
        files.push((path, b));
    }

    // the finest triangle levels under the floor are left out: their products become the finest there are
    let (groups, clusters) = (dag.g.len(), dag.c.len());
    drop_fine(&mut dag, |part| if part as usize >= lib_first { conf.lib_floor } else { conf.floor });
    let floor = json!({ "mm": conf.floor * 1000.0, "groups": groups - dag.g.len(), "clusters": clusters - dag.c.len() });
    // a shelf for each tree, and one for each library part (it serves several trees)
    let shelf = |part: u16| if part as usize >= lib_first { part as u32 } else { base.iter().rposition(|&b| b <= part as usize).unwrap() as u32 };
    let pk = pack_asset(&conf.id, &dag, &meshes.iter().collect::<Vec<_>>(), lo, step, &job.out, if is(t, "shelves") { Some(&shelf) } else { None })?;
    for (p, b) in &files {
        std::fs::write(job.out.join(p), b)?;
    }
    let models_bytes: usize = files.iter().map(|f| f.1.len()).sum();
    let mut assets = Json::new();
    assets.insert(conf.id.clone(), json!({ "id": conf.id, "step": step, "lo": lo, "parts": parts, "pages": pk.pages, "root": 0, "roots": pk.roots, "assembly": { "models": assembly } }));
    std::fs::write(job.out.join("geo.json"), index_text(assets, None, &|p| std::fs::read(job.out.join(p)))?)?;
    let deps: Json<String, Value> = pk.deps.iter().map(|(k, n)| (k.to_string(), json!(n))).collect();
    let figs = json!({
        "step_mm": step * 1000.0, "lo": lo, "parts": notes, "cover": covers, "floor": floor, "pages": pk.pages.len(), "pageBytes": pk.raw,
        "fill": pk.raw as f64 / (pk.pages.len() * PAGE_BYTES) as f64, "deps": deps, "storedPages": pk.stored, "instBytes": models_bytes,
        "clusters": dag.c.len(), "groups": dag.g.len(), "assembly": asm, "seconds": start.elapsed().as_secs_f64(),
    });
    std::fs::write(job.out.join("build.json"), serde_json::to_string_pretty(&figs)?)?;
    log(format!("{}: {} pages, {} B, stored {} B, in {}", conf.id, pk.pages.len(), pk.raw, pk.stored, dir.display()));
    Ok(())
}

/// takes out the triangle groups whose error is under the floor of their part, with their members
fn drop_fine(d: &mut Dag, floor: impl Fn(u16) -> f64) {
    let gone_g: Vec<bool> = d.g.iter().map(|g| g.how != How::Voxel && g.err <= floor(g.part)).collect();
    let gone_c: Vec<bool> = d.c.iter().map(|c| c.member_of >= 0 && gone_g[c.member_of as usize]).collect();
    let number = |gone: &[bool]| -> Vec<i32> {
        gone.iter()
            .scan(0, |n, &x| {
                *n += !x as i32;
                Some(if x { -1 } else { *n - 1 })
            })
            .collect()
    };
    let (g_at, c_at) = (number(&gone_g), number(&gone_c));
    let mut i = 0;
    d.c.retain_mut(|c| {
        i += 1;
        if c.src >= 0 {
            if gone_g[c.src as usize] {
                c.own_err = 0.0;
            }
            c.src = g_at[c.src as usize];
        }
        if c.member_of >= 0 {
            c.member_of = g_at[c.member_of as usize];
        }
        !gone_c[i - 1]
    });
    let mut i = 0;
    d.g.retain_mut(|g| {
        i += 1;
        if gone_g[i - 1] {
            return false;
        }
        for x in g.members.iter_mut().chain(&mut g.products) {
            assert!(!gone_c[*x as usize], "a dropped cluster in a kept group");
            *x = c_at[*x as usize] as u32;
        }
        true
    });
}
