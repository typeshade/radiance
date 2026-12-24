//! Reads a store back from its files alone and checks it against docs/scene.md: the checksums, the page layout, the
//! hierarchy (every cluster finds its products and its parent), the dependencies and the part instances.
use crate::codec::*;
use crate::simplify::{HEADER, PAGE_BYTES, RECORD, VERTEX};
use crate::tree::Res;
use rayon::prelude::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

const NONE: u32 = u32::MAX;
const ROOT: f32 = 3e38;
/// the cell of a part instance that no aggregate stands for
const NO_CELL: u32 = 0xff_ffff;
/// a cluster's record: own sphere and error, parent sphere and error (their bits), child page, group, flags, level
struct Rec {
    own: [u32; 5],
    par: [u32; 5],
    child: u32,
    group: u32,
    flags: u32,
    level: u32,
    part: u32,
    triangles: usize,
    voxels: usize,
}
fn slice<'a>(b: &'a [u8], r: &Value) -> Option<&'a [u8]> {
    match r["at"].as_u64() {
        None => Some(b),
        Some(at) => b.get(at as usize..at as usize + r["n"].as_u64()? as usize),
    }
}
/// the bytes of a stored file behind its checksum
fn open(b: &[u8], r: &Value) -> Result<Vec<u8>, String> {
    let s = slice(b, r).ok_or("the file is shorter than the index says")?;
    if r["n"].as_u64() != Some(s.len() as u64) {
        return Err(format!("{} B, the index names {}", s.len(), r["n"]));
    }
    if let Some(h) = r["h"].as_str() {
        if sum_of(s) != h {
            return Err(format!("the checksum is {}, the index names {h}", sum_of(s)));
        }
    }
    if r["z"].as_u64().unwrap_or(0) == 0 {
        return Ok(s.to_vec());
    }
    unfilter(&inflate(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn page(b: &[u8], r: &Value, parts: usize) -> Result<Vec<Rec>, String> {
    let size = if r["z"].as_u64().unwrap_or(0) > 0 { r["raw"].as_u64() } else { r["n"].as_u64() };
    if size != Some(b.len() as u64) || b.len() > PAGE_BYTES || b.len() < HEADER || u32_at(b, 0) != PAGE_MAGIC || u32_at(b, 12) as usize != b.len() {
        return Err(format!("a page of {} B, the index names {size:?}", b.len()));
    }
    let n = u32_at(b, 4) as usize;
    let body = HEADER + n * RECORD;
    if r["clusters"].as_u64() != Some(n as u64) || body > b.len() {
        return Err(format!("{n} clusters, the index names {}", r["clusters"]));
    }
    (0..n)
        .map(|c| {
            let w = |k: usize| u32_at(b, HEADER + c * RECORD + k * 4);
            let f = |k: usize| f32::from_bits(w(k));
            let (nv, nt, part, flags) = ((w(13) & 255) as usize, (w(13) >> 8 & 255) as usize, w(13) >> 16 & 255, w(13) >> 24);
            let (v, t) = (w(11) as usize, w(12) as usize);
            let bad = |s: String| Err(format!("cluster {c}: {s}"));
            if (0..10).any(|k| !f(k).is_finite()) || f(3) < 0.0 || f(4) < 0.0 || f(9) < f(4) || part as usize >= parts {
                return bad("its bounds, errors or part are not sound".into());
            }
            // the parent's sphere holds its own, within the rounding of f32
            let d = ((f(5) - f(0)) as f64).hypot((f(6) - f(1)) as f64).hypot((f(7) - f(2)) as f64);
            if f(9) < ROOT && d + f(3) as f64 > f(8) as f64 * (1.0 + 1e-5) + 1e-4 {
                return bad(format!("it reaches {} m out of its parent's sphere", d + (f(3) - f(8)) as f64));
            }
            let mut voxels = 0;
            if v < body || v % 4 != 0 {
                return bad("its data lie in the records".into());
            }
            if flags & 1 == 1 {
                if t != v + nv * 16 || t > b.len() {
                    return bad("its bricks are out of place".into());
                }
                for k in 0..nv {
                    if (u32_at(b, v + k * 16 + 4) >> 16) as usize != voxels {
                        return bad(format!("brick {k} names the wrong first voxel"));
                    }
                    voxels += (u32_at(b, v + k * 16 + 8).count_ones() + u32_at(b, v + k * 16 + 12).count_ones()) as usize;
                }
                if t + voxels * 4 > b.len() {
                    return bad("its voxels pass the page".into());
                }
            } else if flags & 8 == 0 && (nt > 128 || t < body || v + nv * VERTEX > b.len() || t + nt * 3 > b.len() || b[t..t + nt * 3].iter().any(|&i| i as usize >= nv)) {
                return bad("its vertices or triangles pass their bounds".into());
            }
            let five = |k: usize| [w(k), w(k + 1), w(k + 2), w(k + 3), w(k + 4)];
            Ok(Rec { own: five(0), par: five(5), child: w(10), group: w(15), flags, level: w(14) & 255, part, triangles: if flags & 9 == 0 { nt } else { 0 }, voxels })
        })
        .collect()
}
fn asset(a: &Value, dir: &Path) -> Vec<String> {
    let mut bad = vec![];
    let none = vec![];
    let (pages, parts) = (a["pages"].as_array().unwrap_or(&none), a["parts"].as_array().map_or(0, |p| p.len()));
    let read = |r: &Value| -> Result<Vec<u8>, String> {
        let p = r["p"].as_str().ok_or("a record without a file")?;
        open(&std::fs::read(dir.join(p)).map_err(|e| format!("{p}: {e}"))?, r).map_err(|e| format!("{p}: {e}"))
    };
    let made: Vec<Result<Vec<Rec>, String>> = pages.par_iter().enumerate().map(|(k, r)| page(&read(r)?, r, parts).map_err(|e| format!("page {k}: {e}"))).collect();
    let mut all = vec![];
    for r in made {
        match r {
            Ok(l) => all.push(l),
            Err(e) => {
                bad.push(e);
                all.push(vec![]);
            }
        }
    }
    if !bad.is_empty() {
        return bad;
    }
    let mut levels: HashMap<(bool, u32), (usize, usize, usize)> = HashMap::new();
    let roots: HashSet<u64> = a["roots"].as_array().map_or(vec![a["root"].as_u64().unwrap_or(0)], |l| l.iter().filter_map(Value::as_u64).collect()).into_iter().collect();
    // the groups of a page by their parent's sphere and error
    let groups: Vec<HashMap<[u32; 5], (u32, usize)>> = all
        .iter()
        .enumerate()
        .map(|(k, l)| {
            let mut m = HashMap::new();
            for c in l {
                let e = m.entry(c.par).or_insert((c.group, 0));
                e.1 += 1;
                if f32::from_bits(c.par[4]) < ROOT && e.0 != c.group {
                    bad.push(format!("page {k}: two groups share a name"));
                }
            }
            m
        })
        .collect();
    let mut fed: HashSet<(u32, [u32; 5])> = HashSet::new();
    for (k, l) in all.iter().enumerate() {
        let deps: HashSet<u64> = pages[k]["deps"].as_array().unwrap_or(&none).iter().filter_map(Value::as_u64).collect();
        if deps.iter().any(|&d| d >= k as u64) {
            bad.push(format!("page {k}: it depends on a later page"));
        }
        for (i, c) in l.iter().enumerate() {
            let e = levels.entry((c.flags & 1 == 1, c.level)).or_default();
            *e = (e.0 + 1, e.1 + c.triangles, e.2 + c.voxels);
            if f32::from_bits(c.par[4]) >= ROOT && !roots.contains(&(k as u64)) {
                bad.push(format!("page {k}: a root outside the root pages"));
            }
            if c.child == NONE {
                continue;
            }
            if !groups.get(c.child as usize).is_some_and(|g| g.contains_key(&c.own)) {
                bad.push(format!("page {k} cluster {i}: page {} does not hold what it stands for", c.child));
                continue;
            }
            // the finer page may be drawn only with this one there
            let finer: HashSet<u64> = pages[c.child as usize]["deps"].as_array().unwrap_or(&none).iter().filter_map(Value::as_u64).collect();
            if c.child as usize != k && !finer.contains(&(k as u64)) {
                bad.push(format!("page {}: it does not depend on page {k}, which holds what its group turns into", c.child));
            }
            fed.insert((c.child, c.own));
        }
    }
    for (k, g) in groups.iter().enumerate() {
        for (name, (id, _)) in g {
            if f32::from_bits(name[4]) < ROOT && !fed.contains(&(k as u32, *name)) {
                bad.push(format!("page {k}: group {id} turns into nothing"));
            }
        }
    }
    let lib: HashSet<u32> = a["parts"].as_array().unwrap_or(&none).iter().enumerate().filter(|(_, p)| p["lib"] == 1).map(|(i, _)| i as u32).collect();
    let drawn: HashSet<u32> = all.iter().flatten().map(|c| c.part).collect();
    for m in a["assembly"]["models"].as_array().unwrap_or(&none) {
        let r = &m["inst"];
        let b = match read(r) {
            Ok(b) => b,
            Err(e) => {
                bad.push(e);
                continue;
            }
        };
        let (n, cells) = (u32_at(&b, 4), u32_at(&b, 8));
        if u32_at(&b, 0) != INST_MAGIC || b.len() != 16 + n as usize * 16 + cells as usize * 32 || r["count"].as_u64() != Some(n as u64) || r["cells"].as_u64() != Some(cells as u64) {
            bad.push(format!("{}: {n} instances and {cells} cells in {} B", m["model"], b.len()));
            continue;
        }
        for i in 0..n as usize {
            let w = u32_at(&b, 16 + i * 16 + 12);
            if !lib.contains(&(w >> 24)) || !drawn.contains(&(w >> 24)) || (w & 0xff_ffff != NO_CELL && w & 0xff_ffff >= cells) {
                bad.push(format!("{} instance {i}: part {} or cell {} is not there", m["model"], w >> 24, w & 0xff_ffff));
            }
        }
    }
    let mut l: Vec<_> = levels.into_iter().collect();
    l.sort_unstable();
    let text: Vec<String> = l.iter().map(|((v, k), (c, t, x))| if *v { format!("{k}v {c} cl {x} vox") } else { format!("{k} {c} cl {t} tri") }).collect();
    println!("{}: {} pages, {} clusters, level: {}", a["id"].as_str().unwrap_or("?"), pages.len(), all.iter().map(|l| l.len()).sum::<usize>(), text.join(", "));
    bad
}

/// returns an error that counts the faults, after they are printed
pub fn run(dir: &Path) -> Res<()> {
    let p = dir.join("geo.json");
    let b = std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    let g: Value = serde_json::from_slice(&b)?;
    let mut n = 0;
    let mut tell = |s: String| {
        n += 1;
        if n <= 50 {
            println!("FAULT {s}");
        }
    };
    if let Some(s) = g["sum"].as_str() {
        let zero = String::from_utf8(b)?.replacen(&format!("\"sum\":\"{s}\""), "\"sum\":\"00000000\"", 1);
        if sum_of(zero.as_bytes()) != s {
            tell(format!("geo.json: its checksum is {}, it names {s}", sum_of(zero.as_bytes())));
        }
    }
    if let Some(f) = g["first"].as_object() {
        let r = Value::Object(f.clone());
        let p = f["p"].as_str().unwrap_or_default().to_string();
        if let Err(e) = std::fs::read(dir.join(&p)).map_err(|e| e.to_string()).and_then(|b| open(&b, &r)) {
            tell(format!("{p}: {e}"));
        }
    }
    let list: Vec<&Value> = g["assets"].as_object().map(|m| m.values().collect()).or(g["assets"].as_array().map(|l| l.iter().collect())).unwrap_or_default();
    for a in &list {
        asset(a, dir).into_iter().for_each(|s| tell(format!("{}: {s}", a["id"])));
    }
    if n > 0 {
        return Err(format!("{n} faults in {}", dir.display()).into());
    }
    println!("{} assets: no faults", list.len());
    Ok(())
}
