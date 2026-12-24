//! Every asset of the forest's store that is not a tree built from parts (tools/b3/forest.ts), from its LOD 0 in the store.
//! - solid parts (rock, wood, bark): simplify.rs with a level at a quarter of the triangles, voxels above it
//! - leaves (materials with alpha): the piece levels of pieces.rs, then voxel levels from the size where they cost half of
//!   the triangles. Their coverage is fitted to the outline of the alpha-tested source (cover.rs)
use crate::cache::Cache;
use crate::cover::*;
use crate::mesh::*;
use crate::num::*;
use crate::pages::*;
use crate::pieces::*;
use crate::sample::*;
use crate::simplify::*;
use crate::tree::{add, Res};
use crate::voxel::*;
use rayon::prelude::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// the errors of a leaf's triangle levels, metres
const LEAF: [f64; 1] = [0.004];
/// PIL reads the images, as the reference does: at most 256 texels a side
const IMAGE: &str = "import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert(\"RGBA\")\nim.thumbnail((256,256))\nsys.stdout.buffer.write(im.size[0].to_bytes(4,\"little\")+im.size[1].to_bytes(4,\"little\")+im.tobytes())";
const PYTHON: &str = "D:/poc/vtex/.venv/Scripts/python.exe";

/// metres a grid step by the model's kind: about half of the store's own
fn step_of(kind: &str) -> Option<f64> {
    match kind {
        "tree" | "small" | "rock" | "wood" => Some(exp2i(-11)),
        "plant" | "grass" => Some(exp2i(-12)),
        _ => None,
    }
}

/// the store that the models come from: its catalog, and its files as they were opened
pub struct Source {
    pub root: PathBuf,
    pub cat: Value,
    files: Mutex<HashMap<String, Arc<Vec<u8>>>>,
}
impl Source {
    pub fn open(root: &Path) -> Res<Source> {
        let p = root.join("assets/catalog.json");
        let cat = serde_json::from_slice(&std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?)?;
        Ok(Source { root: root.join("assets"), cat, files: Mutex::default() })
    }
    /// a file of an asset, inflated where the catalog says so
    pub fn file(&self, asset: &Value, at: usize) -> Res<Arc<Vec<u8>>> {
        let f = &asset["files"][at];
        let p = f["p"].as_str().ok_or("the catalog names no such file")?;
        if let Some(b) = self.files.lock().unwrap().get(p) {
            return Ok(b.clone());
        }
        let mut b = std::fs::read(self.root.join(p)).map_err(|e| format!("{p}: {e}"))?;
        if f["n"].as_u64() != Some(b.len() as u64) {
            return Err(format!("{p}: {} B on disk, the catalog names {}", b.len(), f["n"]).into());
        }
        if let Some(z) = f["z"].as_u64().filter(|&z| z > 0) {
            b = crate::codec::inflate(&b)?;
            if b.len() as u64 != z {
                return Err(format!("{p}: inflates to {} B, the catalog names {z}", b.len()).into());
            }
        }
        let b = Arc::new(b);
        self.files.lock().unwrap().insert(p.into(), b.clone());
        Ok(b)
    }
    pub fn forget(&self) {
        self.files.lock().unwrap().clear();
    }
    fn image(&self, asset: &Value, at: usize) -> Res<Tex> {
        let p = self.root.join(asset["files"][at]["p"].as_str().ok_or("the catalog names no such image")?);
        let r = std::process::Command::new(std::env::var("CONVERT_PYTHON").unwrap_or(PYTHON.into())).args(["-I", "-X", "utf8", "-c", IMAGE]).arg(&p).output()?;
        if !r.status.success() {
            return Err(format!("{}: {}", p.display(), String::from_utf8_lossy(&r.stderr)).into());
        }
        crate::input::texels(&r.stdout).map_err(|e| format!("{}: {e}", p.display()).into())
    }
}
fn three(v: &Value) -> V3 {
    [0, 1, 2].map(|a| v[a].as_f64().unwrap_or(0.0))
}
fn uint(v: &Value) -> usize {
    v.as_u64().unwrap_or(0) as usize
}

/// a model's part on the asset's grid, from its LOD 0. A triangle that the grid flattens, or that is there twice, is left out
fn read_part(s: &Source, asset: &Value, model: &Value, lod: &Value, lo: V3, step: f64) -> Res<(Mesh, Vec<u32>)> {
    let data = s.file(asset, uint(&lod["f"]))?;
    let name = &model["name"];
    let cut = |o: &Value| {
        let (at, n) = (uint(&o[0]), uint(&o[1]));
        data.get(at..at + n).ok_or_else(|| format!("{name}: a part's bytes {at} to {} are past the end of its file, {} B", at + n, data.len()))
    };
    let v: Vec<[u16; 6]> = meshopt::decode_vertex_buffer(cut(&lod["v"])?, uint(&lod["nv"])).map_err(|e| e.to_string())?;
    let idx: Vec<u32> = meshopt::decode_index_buffer(cut(&lod["i"])?, uint(&lod["ni"])).map_err(|e| e.to_string())?;
    crate::input::in_range(&idx, v.len()).map_err(|e| format!("{name}: {e}"))?;
    let (from, size, most) = (three(&model["lo"]), three(&model["size"]), model["pmax"].as_f64().ok_or("a model names its grid (pmax)")?);
    let mut m = Mesh::new(lo, step);
    let of: Vec<u32> = v
        .iter()
        .map(|v| {
            let p = m.pid_of([0, 1, 2].map(|a| round((from[a] + v[a] as f64 * (size[a] / most) - lo[a]) / step).max(0.0).min(65535.0) as u16));
            m.vertex(p, v[3], [v[4], v[5]])
        })
        .collect();
    let mut out = Vec::with_capacity(idx.len());
    let mut seen: Set<[u32; 3]> = Set::default();
    for t in idx.chunks_exact(3) {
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
    Ok((m, out))
}

/// The voxel levels over the clusters of a leaf part, until one cluster is left. Each group takes the smallest edge over its
/// members' error whose voxels cost at most half of them. Returns the voxel clusters by level edge (grid steps, log 2)
fn voxel_top(d: &mut Dag, smp: &Samples, g: Grid, part: u16, groups: Vec<Vec<u32>>, level: i32) -> BTreeMap<i32, Vec<u32>> {
    let mut by: BTreeMap<i32, Vec<u32>> = BTreeMap::new();
    let (mut groups, mut level) = (groups, level);
    let mut fine: Option<i32> = None;
    loop {
        let made: Vec<Option<(Vec<VoxPart>, i32)>> = groups
            .par_iter()
            .with_max_len(1)
            .map(|mem| {
                let idx = unique(mem.iter().flat_map(|&c| d.c[c as usize].smp.iter().copied()));
                if idx.is_empty() {
                    return None;
                }
                let e0 = mem.iter().map(|&c| d.c[c as usize].own_err).fold(f64::NEG_INFINITY, f64::max);
                let bytes = d.bytes(mem);
                for s in ((e0.max(1e-9) / g.step).log2().floor() as i32 + 1).max(0)..15 {
                    let pv = voxelize(smp, &idx, s, g, Solid::No, fine.map_or(s, |f| f.min(s)));
                    if pv.is_empty() {
                        break;
                    }
                    let b: usize = pv.iter().map(|p| RECORD + p.vox.bytes.len()).sum();
                    if b as f64 > 0.5 * bytes as f64 && !(pv.len() == 1 && pv[0].vox.bricks <= 2) {
                        continue;
                    }
                    return Some((pv, s));
                }
                None
            })
            .collect();
        let mut next = vec![];
        let mut new = false;
        for (mem, made) in groups.into_iter().zip(made) {
            let Some((pv, s)) = made else {
                next.extend(mem);
                continue;
            };
            new = true;
            let e = g.step * exp2i(s);
            let (p, _) = add_voxels(d, mem, pv, VoxelLevel { level: level + 1, part, flags: FLAG_EDGE_ERR, edge: e, err: e });
            by.entry(s).or_default().extend(&p);
            next.extend(p);
        }
        fine = fine.or(by.keys().next().copied());
        if next.len() <= 1 || !new {
            return by;
        }
        // the next groups: the clusters along the Morton order, at most eight and a page
        let own = |c: u32| d.c[c as usize].own;
        let span = [0, 1, 2].map(|a| next.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &c| (l.min(own(c)[a]), h.max(own(c)[a]))));
        let ext = span.iter().fold(1e-9f64, |e, s| e.max(s.1 - s.0));
        let mut order: Vec<(u32, u32)> = next
            .iter()
            .map(|&c| {
                let q = [0, 1, 2].map(|a| ((own(c)[a] - span[a].0) / ext * 1023.0).floor() as i32);
                (morton3(q[0], q[1], q[2]), c)
            })
            .collect();
        order.sort_unstable();
        groups = vec![];
        let mut bytes = 0;
        for (_, c) in order {
            let b = d.c[c as usize].bytes();
            match groups.last_mut() {
                Some(l) if l.len() < 8 && bytes + b <= GROUP_BYTES => {
                    l.push(c);
                    bytes += b;
                }
                _ => {
                    groups.push(vec![c]);
                    bytes = b;
                }
            }
        }
        level += 1;
    }
}

/// the triangles of a part that its texture leaves: cut into pieces of at most `size` metres, without those whose middle is
/// under the material's cutoff (nine numbers each)
fn solid_triangles(m: &Mesh, t: &[u32], r: &UvRange, tex: &Tex, cutoff: f64, size: f64) -> Vec<f32> {
    let cut = cutoff * 255.0;
    let mut out = vec![];
    for t in t.chunks_exact(3) {
        let v = [t[0], t[1], t[2]];
        let p = v.map(|v| m.at(v));
        let u = v.map(|v| {
            let u = m.uv(v);
            [0, 1].map(|a| r.uvo[a] + u[a] as f64 / r.umax * r.uvo[a + 2])
        });
        let l = (0..3).map(|k| len(sub(p[k], p[(k + 1) % 3]))).fold(f64::NEG_INFINITY, f64::max);
        let n = (l / size).ceil().max(1.0).min(64.0) as usize;
        let at = |a: f64, b: f64, c: f64, i: usize, j: usize| a + (b - a) * i as f64 / n as f64 + (c - a) * j as f64 / n as f64;
        let mut one = |c: [(usize, usize); 3]| {
            let [mu, mv] = [0, 1].map(|a| c.iter().fold(0.0, |s, &(i, j)| s + at(u[0][a], u[1][a], u[2][a], i, j)) / 3.0);
            if tex.at(mu, mv)[3] >= cut {
                for (i, j) in c {
                    out.extend([0, 1, 2].map(|a| at(p[0][a], p[1][a], p[2][a], i, j) as f32));
                }
            }
        };
        for i in 0..n {
            for j in 0..n - i {
                one([(i, j), (i + 1, j), (i, j + 1)]);
                if j + 1 < n - i {
                    one([(i + 1, j), (i + 1, j + 1), (i, j + 1)]);
                }
            }
        }
    }
    out
}

struct Part {
    mesh: Mesh,
    dag: Dag,
    note: Value,
}

/// the assets that this path makes: those with models, none of them with leaf cards
pub fn assets(s: &Source) -> Vec<String> {
    let l = s.cat["assets"].as_object().unwrap();
    let models = |a: &Value| a["models"].as_array().cloned().unwrap_or_default();
    let cards = |m: &Value| m["parts"].as_array().is_some_and(|p| p.iter().any(|p| p.get("cards").is_some_and(|c| !c.is_null())));
    l.iter().filter(|(_, a)| !models(a).is_empty() && !models(a).iter().any(cards)).map(|(k, _)| k.clone()).collect()
}

/// one asset: its pages in <out>/<id>, its record in <out>/<id>.json
pub fn build(s: &Source, id: &str, out: &Path) -> Res<()> {
    let start = Instant::now();
    let asset = s.cat["assets"].get(id).ok_or_else(|| format!("the store has no asset {id}"))?;
    let models = asset["models"].as_array().ok_or_else(|| format!("{id} has no models"))?;
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for m in models {
        let (l, z) = (three(&m["lo"]), three(&m["size"]));
        for a in 0..3 {
            lo[a] = lo[a].min(l[a]);
            hi[a] = hi[a].max(l[a] + z[a]);
        }
    }
    let kind = models[0]["kind"].as_str().unwrap_or_default();
    let step = step_of(kind).ok_or_else(|| format!("{id}: no grid step for a model of kind {kind}"))?.max((0..3).map(|a| hi[a] - lo[a]).fold(f64::NEG_INFINITY, f64::max) / 65535.0);
    let grid = Grid { lo, step, bricks: BRICKS };
    // the parts that have triangles
    let mut list = vec![];
    for m in models {
        for (k, p) in m["parts"].as_array().into_iter().flatten().enumerate() {
            if uint(&p["lods"][0]["ni"]) == 0 {
                continue;
            }
            if p.get("cards").is_some_and(|c| !c.is_null()) {
                return Err(format!("{id} {}: leaf cards are for a tree built from parts", m["name"]).into());
            }
            list.push((m, k, p));
        }
    }
    let mut images: BTreeMap<usize, Option<Tex>> = list.iter().map(|(_, _, p)| (uint(&asset["materials"][uint(&p["mat"])]["c"]), None)).collect();
    for (at, t) in images.iter_mut() {
        *t = Some(s.image(asset, *at)?);
    }
    let make = |part: usize, mut dag: Dag| -> Res<Part> {
        let (m, _, p) = list[part];
        let mat = &asset["materials"][uint(&p["mat"])];
        let tex = images[&uint(&mat["c"])].as_ref().unwrap();
        let alpha = mat["alpha"] == true;
        let (mut mesh, t) = read_part(s, asset, m, &p["lods"][0], lo, step)?;
        let range = UvRange { uvo: [0, 1, 2, 3].map(|k| p["uvo"][k].as_f64().unwrap()), umax: p["umax"].as_f64().ok_or("a part names its uv range (umax)")? };
        let ctx = sample_part(&mesh, &t, &range, tex, part as u32);
        let mut note = json!({ "triangles": t.len() / 3 });
        if alpha {
            let o = PieceOpts { opaque: None, errs: LEAF.to_vec(), floor: 0.0, double: true, coarse: false, group_tris: 2048, group_bytes: GROUP_BYTES };
            let pc = piece_levels(&mut mesh, &t, part as u16, &mut dag, &o);
            for b in &pc.blocks {
                dag.c[b.clusters[0] as usize].smp = b.pieces.iter().flat_map(|&k| ctx.of_tris(&pc.pieces[k as usize])).collect();
            }
            let groups = pc.blocks.iter().map(|b| b.clusters.clone()).collect();
            let by = voxel_top(&mut dag, &ctx.s, grid, part as u16, groups, LEAF.len() as i32);
            let truth = true_cover(&solid_triangles(&mesh, &t, &range, tex, mat["cutoff"].as_f64().unwrap_or(0.5), 0.004), 0.003, &RING);
            let mut l = vec![];
            for (s, ids) in by {
                let mut vox: Vec<Vox> = ids.iter().map(|&c| dag.c[c as usize].vox.take().unwrap()).collect();
                let f = fit_level(&mut vox.iter_mut().collect::<Vec<_>>(), lo, step, &truth, &RING, 4);
                l.push(json!({ "mm": step * exp2i(s) * 1000.0, "voxels": vox.iter().map(|v| v.voxels()).sum::<usize>(), "before": f.before, "after": f.after, "gain": f.gain }));
                for (c, v) in ids.into_iter().zip(vox) {
                    dag.c[c as usize].vox = Some(v);
                }
            }
            note["levels"] = pc.levels.iter().map(|l| json!({ "mm": l.mm, "triangles": l.triangles, "clusters": l.clusters, "bytes": l.bytes })).collect();
            note["cover"] = json!(l);
        } else {
            let o = PartOpts { group: 8, keep: 0.25, stall: 0.6, voxel_err: 1.0, share: true, ..Default::default() };
            let r = build_part(&mut mesh, &t, part as u16, &mut dag, Some(&ctx), false, &o);
            note["levels"] = json!(r.levels);
        }
        mesh.seal();
        dag.c.iter_mut().for_each(|c| c.smp = vec![]);
        let sum = |f: &dyn Fn(&Cluster) -> bool| dag.c.iter().filter(|c| f(c)).map(|c| c.bytes()).sum::<usize>();
        note["finest"] = json!(sum(&|c| c.level == 0));
        note["coarser"] = json!(sum(&|c| c.level > 0 && c.vox.is_none()));
        note["voxels"] = json!(sum(&|c| c.vox.is_some()));
        note["roots"] = json!(dag.c.iter().filter(|c| c.member_of < 0).count());
        Ok(Part { mesh, dag, note })
    };
    let made: Vec<Res<Part>> = (0..list.len()).into_par_iter().with_max_len(1).map(|i| make(i, Dag::default())).collect();
    let (mut dag, mut meshes, mut parts, mut notes) = (Dag::default(), vec![], vec![], vec![]);
    for (i, r) in made.into_iter().enumerate() {
        let (r, (m, k, p)) = (r?, list[i]);
        add(&mut dag, r.dag, |names| make(i, names).expect("a part that was made once").dag);
        let alpha = asset["materials"][uint(&p["mat"])]["alpha"] == true;
        let (u, most) = ([0, 1, 2, 3].map(|k| p["uvo"][k].as_f64().unwrap()), p["umax"].as_f64().unwrap());
        parts.push(json!({ "model": m["name"], "part": k, "mat": p["mat"], "alpha": alpha, "voxel": alpha, "uvo": [u[0], u[1], u[2] * 65535.0 / most, u[3] * 65535.0 / most] }));
        let mut n = r.note;
        n["model"] = m["name"].clone();
        n["part"] = json!(k);
        notes.push(n);
        meshes.push(r.mesh);
    }
    let pk = pack_asset(id, &dag, &meshes.iter().collect::<Vec<_>>(), lo, step, out, None)?;
    let seconds = start.elapsed().as_secs_f64();
    let r = json!({
        "rec": { "id": id, "step": step, "lo": lo, "parts": parts, "pages": pk.pages, "root": 0, "roots": pk.roots },
        "figures": { "id": id, "step": step, "parts": notes, "clusters": dag.c.len(), "pages": pk.pages.len(), "raw": pk.raw, "stored": pk.stored, "seconds": seconds },
    });
    std::fs::write(out.join(format!("{id}.json")), js_text(&r))?;
    let all = |k: &str| notes.iter().map(|n| uint(&n[k])).sum::<usize>();
    eprintln!("{id}: {} triangles, {} clusters, {} pages, {} B, stored {} B, {seconds:.1} s", all("triangles"), dag.c.len(), pk.pages.len(), pk.raw, pk.stored);
    Ok(())
}

/// all assets of this path, or those named. An asset that is done is kept: its record names what it was made from
pub fn run(store: &Path, out: &Path, ids: &[&str], cache: &Cache) -> Res<()> {
    let s = Source::open(store)?;
    let ids: Vec<String> = if ids.is_empty() { assets(&s) } else { ids.iter().map(|x| x.to_string()).collect() };
    std::fs::create_dir_all(out)?;
    for id in ids {
        let mut key = *crate::cache::Sum::default().bytes(s.cat["assets"][&id].to_string().as_bytes());
        key.word(crate::cache::VERSION);
        let name = format!("done_{id}");
        if cache.get(&name, key).is_some() && out.join(format!("{id}.json")).exists() {
            eprintln!("{id}: done before");
            continue;
        }
        build(&s, &id, out)?;
        cache.put(&name, key, vec![]);
        s.forget();
    }
    Ok(())
}
