//! One store from the assets built apart (tools/b3/store.ts): the pages that a view fetches together lie in one file.
//! - first: the first image of every material of the assets here and of the store's grounds
//! - roots-<k>: the root pages of every asset, in runs of at most FIRST_BYTES
//! - inst-<k>: the part-instance tables, sorted by cell, ordered and deflated
//! - <asset>-<k>: the other pages, in runs of at most PACK_BYTES, the page that is seen from the farthest first
//! A voxel's normal is rounded to 4 bits a component, a vertex's texture coordinates to a quarter of a texel.
use crate::codec::*;
use crate::forest::Source;
use crate::num::{exp2i, round};
use crate::pages::index_text;
use crate::tree::Res;
use rayon::prelude::*;
use serde_json::{json, Map as Json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const FIRST_BYTES: usize = 1024 * 1024;
const PACK_BYTES: usize = 256 * 1024;
const NORMAL_BITS: u32 = 4;
/// the parts of a texel that a texture coordinate keeps
const TEXEL: f64 = 4.0;

/// a component of a voxel's normal (6 bits) at NORMAL_BITS
fn round6(x: u32) -> u32 {
    let q = 1 << (6 - NORMAL_BITS);
    ((x + q / 2) / q * q).min(64 - q)
}
fn round_normals(b: &mut [u8]) {
    for c in 0..u32_at(b, 4) as usize {
        let o = 16 + c * 64;
        let (w, at, v) = (u32_at(b, o + 52), u32_at(b, o + 44) as usize, u32_at(b, o + 48) as usize);
        if (w >> 24) & 1 == 0 {
            continue;
        }
        let n: usize = (0..(w & 255) as usize).map(|k| (u32_at(b, at + k * 16 + 8).count_ones() + u32_at(b, at + k * 16 + 12).count_ones()) as usize).sum();
        for i in 0..n {
            let x = u32_at(b, v + i * 4);
            put32(b, v + i * 4, (x & 0xf000_ffff) | (round6((x >> 16) & 63) << 16) | (round6((x >> 22) & 63) << 22));
        }
    }
}
/// steps: the step of u and of v by part
fn round_uv(b: &mut [u8], steps: &[[f64; 2]]) {
    let mut seen = HashSet::new();
    for c in 0..u32_at(b, 4) as usize {
        let o = 16 + c * 64;
        let (w, at) = (u32_at(b, o + 52), u32_at(b, o + 44) as usize);
        let Some(q) = steps.get(((w >> 16) & 255) as usize).filter(|_| (w >> 24) & 9 == 0) else { continue };
        for i in 0..(w & 255) as usize {
            let v = at + i * 12;
            if seen.insert(v) {
                let x = u32_at(b, v + 8);
                let r = |x: u32, q: f64| (round(x as f64 / q) * q).min(65535.0) as u32;
                put32(b, v + 8, r(x & 65535, q[0]) | (r(x >> 16, q[1]) << 16));
            }
        }
    }
}
fn uv_steps(cat: &Value, rec: &Value) -> Vec<[f64; 2]> {
    let mats = &cat["assets"][rec["id"].as_str().unwrap_or_default()]["materials"];
    let step = |p: &Value| {
        let size = mats[p["mat"].as_u64().unwrap_or(u64::MAX) as usize]["size"].as_f64().unwrap_or(4096.0);
        [2, 3].map(|a| exp2i((65535.0 / (size * TEXEL * p["uvo"][a].as_f64().unwrap_or(0.0).max(1e-6))).log2().floor().max(0.0) as i32))
    };
    rec["parts"].as_array().map_or(vec![], |l| l.iter().map(step).collect())
}
/// the largest error that a page's clusters take the place of
fn reach(b: &[u8]) -> f32 {
    (0..u32_at(b, 4) as usize).map(|c| f32_at(b, 16 + c * 64 + 36)).fold(0.0, f32::max)
}
/// a part-instance table sorted by cell and part (the engine draws runs of one cell)
fn sorted_table(b: &[u8]) -> Vec<u8> {
    let n = u32_at(b, 4) as usize;
    let mut o: Vec<(u32, u32, usize)> = (0..n)
        .map(|i| {
            let w = u32_at(b, 16 + i * 16 + 12);
            (w & 0xff_ffff, w >> 24, i)
        })
        .collect();
    o.sort_unstable();
    let mut s = b.to_vec();
    for (k, (_, _, i)) in o.into_iter().enumerate() {
        s[16 + k * 16..32 + k * 16].copy_from_slice(&b[16 + i * 16..32 + i * 16]);
    }
    s
}
/// the order of names of the reference (localeCompare): the underscore before the digits, these before the letters
fn by_locale(x: &str) -> Vec<u8> {
    x.bytes()
        .map(|c| {
            if c == b'_' {
                1
            } else if c == b'-' {
                2
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect()
}

/// where an item's place in its file is written
enum At {
    Page(usize, usize),
    Inst(usize, usize),
    Image(String, usize, usize),
}
type Item = (Vec<u8>, At);
/// runs of at most `max` bytes
fn runs(items: Vec<Item>, max: usize) -> Vec<Vec<Item>> {
    let mut o: Vec<Vec<Item>> = vec![];
    let mut bytes = 0;
    for x in items {
        match o.last_mut() {
            Some(l) if bytes + x.0.len() <= max => {
                bytes += x.0.len();
                l.push(x);
            }
            _ => {
                bytes = x.0.len();
                o.push(vec![x]);
            }
        }
    }
    o
}

struct Asset {
    id: String,
    rec: Value,
    dir: PathBuf,
}
/// the records of a folder of built assets: geo.json, or <asset>.json for each
fn read_folder(dir: &Path) -> Res<Vec<Asset>> {
    let read = |p: &Path| -> Res<Value> { Ok(serde_json::from_slice(&std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?)?) };
    let one = |id: String, mut rec: Value| {
        rec["id"] = json!(id);
        Asset { id, rec, dir: dir.into() }
    };
    let geo = dir.join("geo.json");
    if geo.exists() {
        return Ok(read(&geo)?["assets"].as_object().into_iter().flatten().map(|(k, a)| one(a["id"].as_str().unwrap_or(k).into(), a.clone())).collect());
    }
    let mut l = vec![];
    for f in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let p = f?.path();
        if p.extension().is_some_and(|e| e == "json") {
            let rec = read(&p)?["rec"].take();
            l.push(one(rec["id"].as_str().ok_or_else(|| format!("{}: no record of an asset", p.display()))?.into(), rec));
        }
    }
    Ok(l)
}
/// a stored file's own bytes
fn open(dir: &Path, r: &Value) -> Res<Vec<u8>> {
    let p = dir.join(r["p"].as_str().ok_or("a record names no file")?);
    let mut b = std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?;
    if let (Some(at), Some(n)) = (r["at"].as_u64(), r["n"].as_u64()) {
        b = b[at as usize..(at + n) as usize].to_vec();
    }
    Ok(if r["z"].as_u64().unwrap_or(0) > 0 { unfilter(&inflate(&b)?)? } else { b })
}

pub fn build(source: &Path, out: &Path, from: &[&str]) -> Res<()> {
    let s = Source::open(source)?;
    let mut list: Vec<Asset> = vec![];
    for dir in from {
        for a in read_folder(Path::new(dir))? {
            // a later folder's asset takes the place of an earlier one's
            list.retain(|x| x.id != a.id);
            list.push(a);
        }
    }
    list.sort_by_key(|a| by_locale(&a.id));
    let packs = out.join("packs");
    if packs.exists() {
        std::fs::remove_dir_all(&packs)?;
    }
    std::fs::create_dir_all(&packs)?;
    let (mut first, mut inst, mut rest): (Vec<Item>, Vec<Item>, Vec<(String, Vec<Item>)>) = (vec![], vec![], vec![]);
    for (ai, a) in list.iter_mut().enumerate() {
        let steps = uv_steps(&s.cat, &a.rec);
        let dir = a.dir.clone();
        let pages = a.rec["pages"].as_array_mut().ok_or_else(|| format!("{}: no pages", a.id))?;
        let made: Vec<Res<(Vec<u8>, f32)>> = pages
            .par_iter()
            .map(|r| {
                let mut b = open(&dir, r)?;
                let far = reach(&b);
                round_normals(&mut b);
                round_uv(&mut b, &steps);
                let f = filter_page(&b, true);
                if unfilter(&f)? != b {
                    return Err(format!("{}: the stored order does not give the page back", r["p"]).into());
                }
                Ok((deflate(&f), far))
            })
            .collect();
        let mut others: Vec<(f32, usize, Vec<u8>)> = vec![];
        for (k, (r, m)) in pages.iter_mut().zip(made).enumerate() {
            let (b, far) = m?;
            if r["raw"].is_null() {
                r["raw"] = r["n"].clone();
            }
            r["n"] = json!(b.len());
            r["z"] = json!(1);
            if r["deps"].as_array().is_none_or(|d| d.is_empty()) {
                first.push((b, At::Page(ai, k)));
            } else {
                others.push((far, k, b));
            }
        }
        others.sort_by(|x, y| y.0.total_cmp(&x.0).then(x.1.cmp(&y.1)));
        rest.push((a.id.clone(), others.into_iter().map(|(_, k, b)| (b, At::Page(ai, k))).collect()));
        for (k, m) in a.rec.get_mut("assembly").and_then(|x| x["models"].as_array_mut()).into_iter().flatten().enumerate() {
            let r = &mut m["inst"];
            let t = sorted_table(&open(&dir, r)?);
            let f = filter_instances(&t);
            if unfilter(&f)? != t {
                return Err(format!("{}: the stored order does not give the part-instance table back", r["p"]).into());
            }
            let b = deflate(&f);
            r["n"] = json!(b.len());
            r["z"] = json!(1);
            inst.push((b, At::Inst(ai, k)));
        }
    }
    // the first images: a file holds each once
    let mut images = Json::new();
    let mut img = vec![];
    let mut ids: Vec<(&String, &Value)> = s.cat["assets"].as_object().unwrap().iter().collect();
    ids.sort_by_key(|x| by_locale(x.0));
    for (id, a) in ids {
        if !list.iter().any(|x| x.id == *id) && a["kind"] != "ground" {
            continue;
        }
        let mut l = vec![];
        for (k, m) in a["materials"].as_array().into_iter().flatten().enumerate() {
            let f = &m["first"];
            if f.is_null() {
                l.push(Value::Null);
                continue;
            }
            let b = s.file(a, f["f"].as_u64().unwrap() as usize)?;
            l.push(json!([0, f["c"][1], 0, f["n"][1]]));
            for (j, c) in ["c", "n"].iter().enumerate() {
                let (o, n) = (f[c][0].as_u64().unwrap() as usize, f[c][1].as_u64().unwrap() as usize);
                img.push((b[o..o + n].to_vec(), At::Image(id.clone(), k, j * 2)));
            }
        }
        images.insert(id.clone(), json!(l));
    }
    let mut files = vec![];
    let mut img_at = json!({ "p": "", "n": 0 });
    // a run of items as one file, named by its checksum (the host caches a file for good)
    let mut pack = |name: String, items: Vec<Item>| -> Res<()> {
        if items.is_empty() {
            return Ok(());
        }
        let b: Vec<u8> = items.iter().flat_map(|x| x.0.iter().copied()).collect();
        let p = format!("packs/{name}-{}.bin", sum_of(&b));
        let mut at = 0;
        for (x, to) in &items {
            match to {
                At::Page(a, k) => {
                    let r = &mut list[*a].rec["pages"][*k];
                    r["p"] = json!(p);
                    r["at"] = json!(at);
                }
                At::Inst(a, k) => {
                    let r = &mut list[*a].rec["assembly"]["models"][*k]["inst"];
                    r["p"] = json!(p);
                    r["at"] = json!(at);
                }
                At::Image(id, k, j) => images[id][*k][*j] = json!(at),
            }
            at += x.len();
        }
        if name == "first" {
            img_at = json!({ "p": p, "n": b.len() });
        }
        std::fs::write(out.join(&p), &b)?;
        files.push((p, b.len()));
        Ok(())
    };
    for (k, r) in runs(first, FIRST_BYTES).into_iter().enumerate() {
        pack(format!("roots-{k}"), r)?;
    }
    for (k, r) in runs(inst, FIRST_BYTES).into_iter().enumerate() {
        pack(format!("inst-{k}"), r)?;
    }
    for (id, items) in rest {
        for (k, r) in runs(items, PACK_BYTES).into_iter().enumerate() {
            pack(format!("{id}-{k}"), r)?;
        }
    }
    pack("first".into(), img)?;
    img_at["images"] = Value::Object(images);
    let assets: Json<String, Value> = list.into_iter().map(|a| (a.id, a.rec)).collect();
    let (n, pages) = (assets.len(), assets.values().map(|a| a["pages"].as_array().map_or(0, |p| p.len())).sum::<usize>());
    let text = index_text(assets, Some(img_at), &|p| std::fs::read(out.join(p)))?;
    std::fs::write(out.join("geo.json"), &text)?;
    eprintln!("{n} assets, {pages} pages in {} files, {} B; geo.json {} B", files.len(), files.iter().map(|f| f.1).sum::<usize>(), text.len());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rounding() {
        assert_eq!([0, 1, 2, 3, 61, 62, 63].map(round6), [0, 0, 4, 4, 60, 60, 60]);
        assert!(by_locale("tree_01") < by_locale("tree1") && by_locale("a_b") < by_locale("aa"));
    }
    #[test]
    fn a_run_holds_its_bound() {
        let l = runs((0..10).map(|i| (vec![0; i * 10], At::Page(0, i))).collect(), 100);
        assert!(l.iter().all(|r| r.len() == 1 || r.iter().map(|x| x.0.len()).sum::<usize>() <= 100));
        assert_eq!(l.iter().map(|r| r.len()).sum::<usize>(), 10);
    }
}
