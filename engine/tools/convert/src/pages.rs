//! Pages of 64 KiB (tools/b3/build.ts packAsset): the groups of an asset, from the top level down, in Morton order inside a
//! level. A page's clusters share its vertices: a cluster names a window of up to 255 of them.
use crate::codec::*;
use crate::mesh::*;
use crate::num::*;
use crate::simplify::{HEADER, PAGE_BYTES, RECORD, VERTEX};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// the pages that wait for more groups
const OPEN: usize = 3;

struct Unit {
    members: Vec<u32>,
    level: i32,
    shelf: u32,
    key: u32,
}
/// where a cluster's vertices lie in its page: the first one, and each corner's place after it
struct Window {
    off: u32,
    idx: Vec<u8>,
    nv: usize,
}
#[derive(Default)]
struct Page {
    units: Vec<u32>,
    bytes: usize,
    deps: BTreeSet<u32>,
    voxel: bool,
    /// the newest copy of each vertex (part, vertex)
    pool: Map<u64, u32>,
    verts: Vec<(u16, u32)>,
    win: Vec<Window>,
}
/// what an asset's pages come to
pub struct Packed {
    pub pages: Vec<Value>,
    pub roots: Vec<u32>,
    pub raw: usize,
    pub stored: usize,
    /// the pages by their number of dependencies
    pub deps: BTreeMap<usize, usize>,
}

/// The vertices that a cluster adds to a page of `len` of them. The window begins where the most of the page's vertices are
/// used again and the new ones still fall inside it
fn window(tris: &[u32], len: &mut u32, get: impl Fn(u32) -> Option<u32>, mut add: impl FnMut(u32, u32)) -> (Window, usize) {
    let uniq = unique(tris.iter().copied());
    let mut have: Vec<i64> = uniq.iter().map(|&v| get(v).map_or(-1, |g| g as i64)).collect();
    have.sort_unstable();
    let n = *len as i64;
    let mut off = (n - 127.min(255 - uniq.len() as i64)).max(0);
    let top = *have.last().unwrap();
    for (i, &c) in have.iter().enumerate() {
        if c >= off {
            break;
        }
        if c < 0 || (i > 0 && have[i - 1] == c) {
            continue;
        }
        // i of the vertices lie before the window that begins at c: they are stored again
        if n + i as i64 - 1 - c <= 254 && top - c <= 254 {
            off = c;
            break;
        }
    }
    let off = off as u32;
    let mut fresh = 0;
    let local: Map<u32, u32> = uniq
        .iter()
        .map(|&v| {
            let g = get(v).filter(|&g| g >= off).unwrap_or_else(|| {
                add(v, *len);
                fresh += 1;
                *len += 1;
                *len - 1
            });
            (v, g - off)
        })
        .collect();
    let nv = *local.values().max().unwrap() as usize + 1;
    assert!(nv <= 255, "a vertex window of {nv}");
    (Window { off, idx: tris.iter().map(|v| local[v] as u8).collect(), nv }, RECORD + fresh * VERTEX + ((tris.len() + 3) & !3))
}
fn key(part: u16, v: u32) -> u64 {
    ((part as u64) << 32) | v as u64
}
impl Page {
    /// the bytes that a unit adds
    fn cost(&self, d: &Dag, u: &Unit) -> usize {
        let mut over: Map<u64, u32> = Map::default();
        let mut len = self.verts.len() as u32;
        u.members
            .iter()
            .map(|&c| {
                let c = &d.c[c as usize];
                if c.vox.is_some() {
                    return c.bytes();
                }
                let mut new = vec![];
                let n = window(&c.tris, &mut len, |v| over.get(&key(c.part, v)).or_else(|| self.pool.get(&key(c.part, v))).copied(), |v, g| new.push((key(c.part, v), g))).1;
                over.extend(new);
                n
            })
            .sum()
    }
    fn put(&mut self, d: &Dag, u: &Unit) {
        for &c in &u.members {
            let c = &d.c[c as usize];
            if c.vox.is_some() {
                self.bytes += c.bytes();
                self.win.push(Window { off: 0, idx: vec![], nv: 0 });
                continue;
            }
            let mut new = vec![];
            let mut len = self.verts.len() as u32;
            let (w, n) = window(&c.tris, &mut len, |v| self.pool.get(&key(c.part, v)).copied(), |v, g| new.push((v, g)));
            for (v, g) in new {
                self.pool.insert(key(c.part, v), g);
                self.verts.push((c.part, v));
            }
            self.win.push(w);
            self.bytes += n;
        }
    }
}

/// The pages of an asset, written to <dir>/<id>/p<k>.bin in the stored order, deflated. shelf: inside a level the units of one
/// shelf come together, so a page does not mix trees that stand on one spot
pub fn pack_asset(id: &str, d: &Dag, meshes: &[&Mesh], lo: V3, step: f64, dir: &Path, shelf: Option<&dyn Fn(u16) -> u32>) -> std::io::Result<Packed> {
    let code = |s: [f64; 4]| {
        let q = [0, 1, 2].map(|a| ((s[a] - lo[a]) / (step * 65535.0) * 1023.0).floor().max(0.0).min(1023.0) as i32);
        morton3(q[0], q[1], q[2])
    };
    // units: each group's members (a group is never split), then the roots of each part in units of at most 8
    let on = |members: &[u32]| shelf.map_or(0, |f| f(d.c[members[0] as usize].part));
    let mut units: Vec<Unit> = d.g.iter().map(|g| Unit { members: g.members.clone(), level: g.level, shelf: on(&g.members), key: code(g.sphere) }).collect();
    let mut roots: Ordered<u16, Vec<u32>> = Ordered::default();
    for (i, c) in d.c.iter().enumerate() {
        if c.member_of < 0 {
            roots.entry(c.part, Vec::new).push(i as u32);
        }
    }
    for (_, l) in &roots.items {
        units.extend(l.chunks(8).map(|m| Unit { members: m.to_vec(), level: i32::MAX, shelf: on(m), key: code(d.c[m[0] as usize].own) }));
    }
    let mut unit_of = vec![NONE; d.c.len()];
    for (i, u) in units.iter().enumerate() {
        let bytes = d.bytes(&u.members);
        assert!(bytes + HEADER <= PAGE_BYTES, "{id}: a group of {bytes} B does not fit a page");
        u.members.iter().for_each(|&c| unit_of[c as usize] = i as u32);
    }
    // the units that hold a unit's products come before it
    let needs: Vec<Vec<u32>> = units
        .iter()
        .enumerate()
        .map(|(i, _)| {
            let mut s: Vec<u32> = d.g.get(i).map_or(vec![], |g| g.products.iter().map(|&c| unit_of[c as usize]).collect());
            s.sort_unstable();
            s.dedup();
            s
        })
        .collect();
    let mut order: Vec<u32> = (0..units.len() as u32).collect();
    order.sort_by_key(|&i| {
        let u = &units[i as usize];
        let first = needs[i as usize].iter().any(|&x| x != i);
        (first, std::cmp::Reverse(u.level), if first { u.shelf } else { 0 }, u.key, i)
    });
    let mut pages: Vec<Page> = vec![];
    let mut open: Vec<usize> = vec![];
    let mut page_of = vec![NONE; units.len()];
    for ui in order {
        let u = &units[ui as usize];
        let deps: BTreeSet<u32> = needs[ui as usize].iter().map(|&x| page_of[x as usize]).collect();
        assert!(!deps.contains(&NONE), "{id}: a unit placed before its products");
        let last = deps.last().map_or(-1, |&x| x as i64);
        let (mut best, mut bs) = (usize::MAX, f64::INFINITY);
        for &p in &open {
            if (p as i64) < last {
                continue;
            }
            let q = &pages[p];
            if q.bytes + q.cost(d, u) > PAGE_BYTES {
                continue;
            }
            let add = deps.iter().filter(|&&x| x as usize != p && !q.deps.contains(&x)).count();
            let s = (add * 2) as f64 + if q.deps.len() + add > 1 { 1.0 } else { 0.0 } - q.bytes as f64 / PAGE_BYTES as f64;
            if s < bs {
                (bs, best) = (s, p);
            }
        }
        if best == usize::MAX || (bs >= 1.0 && open.len() < OPEN) {
            best = pages.len();
            pages.push(Page { bytes: HEADER, ..Default::default() });
            open.push(best);
            if open.len() > OPEN {
                let (mut w, mut most) = (0, 0);
                for (i, &p) in open.iter().enumerate() {
                    if p != best && pages[p].bytes > most {
                        (most, w) = (pages[p].bytes, i);
                    }
                }
                pages[open.remove(w)].pool = Map::default();
            }
        }
        let q = &mut pages[best];
        q.put(d, u);
        q.units.push(ui);
        q.voxel |= u.members.iter().any(|&c| d.c[c as usize].vox.is_some());
        q.deps.extend(deps.iter().filter(|&&x| x as usize != best));
        page_of[ui as usize] = best as u32;
        if PAGE_BYTES - q.bytes < 600 {
            q.pool = Map::default();
            open.retain(|&p| p != best);
        }
    }
    let to = dir.join(id);
    if to.exists() {
        std::fs::remove_dir_all(&to)?;
    }
    std::fs::create_dir_all(&to)?;
    let page_of_cluster = |c: u32| page_of[unit_of[c as usize] as usize];
    let made: Vec<(Value, usize, usize)> = pages
        .par_iter()
        .enumerate()
        .map(|(k, p)| -> std::io::Result<(Value, usize, usize)> {
            let list: Vec<(u32, u32)> = p.units.iter().flat_map(|&u| units[u as usize].members.iter().map(move |&c| (c, u))).collect();
            let mut b: Vec<u8> = Vec::with_capacity(p.bytes);
            for w in [PAGE_MAGIC, list.len() as u32, p.voxel as u32, p.bytes as u32] {
                b.extend(w.to_le_bytes());
            }
            b.resize(HEADER + list.len() * RECORD, 0);
            let pool = b.len();
            for &(part, v) in &p.verts {
                let m = &meshes[part as usize];
                let (q, uv) = (m.q(m.pid(v)), m.uv(v));
                for x in [q[0], q[1], q[2], m.oct(v), uv[0], uv[1]] {
                    b.extend(x.to_le_bytes());
                }
            }
            let (mut low, mut high) = (i32::MAX, i32::MIN);
            for (i, (&(ci, ui), w)) in list.iter().zip(&p.win).enumerate() {
                let c = &d.c[ci as usize];
                (low, high) = (low.min(c.level), high.max(c.level));
                let par = d.par(c);
                let mut r = [0u32; 16];
                for j in 0..4 {
                    r[j] = (c.own[j] as f32).to_bits();
                    r[5 + j] = (par.map_or(c.own, |g| g.sphere)[j] as f32).to_bits();
                }
                r[4] = (c.own_err as f32).to_bits();
                r[9] = (d.par_err(c) as f32).to_bits();
                r[10] = if c.src >= 0 { page_of_cluster(d.g[c.src as usize].members[0]) } else { NONE };
                let (nv, nt, kind);
                if let Some(v) = &c.vox {
                    r[11] = b.len() as u32;
                    r[12] = (b.len() + v.brick_bytes()) as u32;
                    b.extend_from_slice(&v.bytes);
                    (nv, nt) = (v.bricks, v.s as usize);
                    kind = 1 | if c.src >= 0 && d.g[c.src as usize].members.iter().any(|&m| d.c[m as usize].vox.is_none()) { 4 } else { 0 };
                } else {
                    r[11] = (pool + w.off as usize * VERTEX) as u32;
                    r[12] = b.len() as u32;
                    b.extend_from_slice(&w.idx);
                    b.resize((b.len() + 3) & !3, 0);
                    (nv, nt) = (w.nv, c.tris.len() / 3);
                    kind = if par.is_some_and(|g| g.how == How::Voxel) { 2 } else { 0 };
                }
                assert!(nv <= 255 && nt <= 255 && c.part <= 255, "{id}: a cluster of {nv} vertices or bricks, {nt} triangles, part {}", c.part);
                r[13] = nv as u32 | ((nt as u32) << 8) | ((c.part as u32) << 16) | (((kind | c.flags) as u32) << 24);
                r[14] = c.level as u32 | c.gain.map_or(0, |g| ((g[0] as u32) << 8) | ((g[1] as u32) << 16) | ((g[2] as u32) << 24));
                r[15] = ui;
                for (j, x) in r.iter().enumerate() {
                    put32(&mut b, HEADER + i * RECORD + j * 4, *x);
                }
            }
            assert_eq!(b.len(), p.bytes, "{id} page {k}: wrote other bytes than planned");
            let f = filter_page(&b, false);
            assert!(unfilter(&f)? == b, "{id} page {k}: the stored order does not give the page back");
            let z = deflate(&f);
            std::fs::write(to.join(format!("p{k}.bin")), &z)?;
            let mut v = json!({ "p": format!("{id}/p{k}.bin"), "n": z.len(), "z": 1, "raw": b.len(), "clusters": list.len(), "levels": [low, high], "deps": p.deps.iter().collect::<Vec<_>>() });
            if p.voxel {
                v["voxel"] = json!(1);
            }
            Ok((v, b.len(), z.len()))
        })
        .collect::<std::io::Result<_>>()?;
    let mut deps = BTreeMap::new();
    pages.iter().for_each(|p| *deps.entry(p.deps.len()).or_insert(0) += 1);
    let roots: BTreeSet<u32> = (0..d.c.len() as u32).filter(|&c| d.c[c as usize].member_of < 0).map(page_of_cluster).collect();
    assert!(roots.contains(&0) && pages[0].deps.is_empty(), "{id}: page 0 is not a root page without dependencies");
    Ok(Packed { roots: roots.into_iter().collect(), raw: made.iter().map(|m| m.1).sum(), stored: made.iter().map(|m| m.2).sum(), deps, pages: made.into_iter().map(|m| m.0).collect() })
}

/// The text of an index with the checksum of each file that it names, and its own. `read`: a stored file by its path
pub fn index_text(mut assets: serde_json::Map<String, Value>, first: Option<Value>, read: &dyn Fn(&str) -> std::io::Result<Vec<u8>>) -> std::io::Result<String> {
    let mut last = (String::new(), vec![]);
    let mut sum = |r: &mut Value| -> std::io::Result<()> {
        let p = r["p"].as_str().unwrap_or_default().to_string();
        if last.0 != p {
            last = (p.clone(), read(&p)?);
        }
        let at = r.get("at").and_then(Value::as_u64).unwrap_or(0) as usize;
        let n = if r.get("at").is_some() { r["n"].as_u64().unwrap() as usize } else { last.1.len() };
        r["h"] = Value::String(sum_of(&last.1[at..at + n]));
        Ok(())
    };
    for (_, a) in assets.iter_mut() {
        for p in a["pages"].as_array_mut().unwrap() {
            sum(p)?;
        }
        if let Some(l) = a.get_mut("assembly").and_then(|a| a["models"].as_array_mut()) {
            for m in l {
                sum(&mut m["inst"])?;
            }
        }
    }
    let mut g = json!({ "format": "engine-geo/2", "sum": "00000000", "assets": assets });
    if let Some(mut f) = first {
        sum(&mut f)?;
        g["first"] = f;
    }
    let text = js_text(&g);
    let s = sum_of(text.as_bytes());
    Ok(text.replacen("\"sum\":\"00000000\"", &format!("\"sum\":\"{s}\""), 1))
}

/// JSON as JavaScript writes it: a whole number without a point, and its rule for the exponent
pub fn js_text(v: &Value) -> String {
    let mut o = String::new();
    write_js(v, &mut o);
    o
}
fn write_js(v: &Value, o: &mut String) {
    match v {
        Value::Number(n) if n.is_f64() => o.push_str(&js_number(n.as_f64().unwrap())),
        Value::Array(l) => {
            o.push('[');
            for (i, x) in l.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                write_js(x, o);
            }
            o.push(']');
        }
        Value::Object(m) => {
            o.push('{');
            for (i, (k, x)) in m.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                o.push_str(&serde_json::to_string(k).unwrap());
                o.push(':');
                write_js(x, o);
            }
            o.push('}');
        }
        x => o.push_str(&x.to_string()),
    }
}
/// a number as JavaScript writes it: the shortest digits that give it back
pub fn js_number(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    let s = format!("{:e}", x.abs());
    let (m, e) = s.split_once('e').unwrap();
    let (mut digits, e): (String, i32) = (m.chars().filter(|c| *c != '.').collect(), e.parse().unwrap());
    // exactly half way between two of the shortest: JavaScript takes the even one, Rust the upper one
    if digits.len() > 15 && digits.as_bytes()[digits.len() - 1] % 2 == 1 {
        let whole: String = format!("{:.800e}", x.abs()).split('e').next().unwrap().chars().filter(|c| *c != '.').collect();
        let (head, tail) = whole.split_at(digits.len());
        if head != digits && tail.trim_end_matches('0') == "5" {
            digits = head.into();
        }
    }
    let n = digits.len() as i32;
    let t = if (0..21).contains(&e) {
        if n <= e + 1 {
            format!("{digits}{}", "0".repeat((e + 1 - n) as usize))
        } else {
            format!("{}.{}", &digits[..e as usize + 1], &digits[e as usize + 1..])
        }
    } else if (-6..0).contains(&e) {
        format!("0.{}{digits}", "0".repeat((-e - 1) as usize))
    } else {
        let point = if n > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{point}e{}{}", &digits[..1], if e < 0 { '-' } else { '+' }, e.abs())
    };
    if x < 0.0 {
        format!("-{t}")
    } else {
        t
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::simplify::*;
    #[test]
    fn numbers_as_javascript() {
        let list = [
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (123456789012345680000.0, "123456789012345680000"),
            (1e-7, "1e-7"),
            (0.000001234, "0.000001234"),
            (0.00000123, "0.00000123"),
            (-2.5, "-2.5"),
            (3.0, "3"),
            (1.5e-9, "1.5e-9"),
            (0.00042725, "0.00042725"),
            (100.25, "100.25"),
            (0.0149860382080078125, "0.014986038208007812"),
            (-597.40216064453125, "-597.4021606445312"),
        ];
        for (x, s) in list {
            assert_eq!(js_number(x), s);
        }
    }
    #[test]
    fn pages_hold_the_asset_and_come_back() {
        let (mut m, t) = crate::mesh::tests::sheet(70, 3.0);
        let mut d = Dag::default();
        build_part(&mut m, &t, 0, &mut d, None, false, &PartOpts::default());
        let dir = std::env::temp_dir().join(format!("convert_pages_{}", std::process::id()));
        let (lo, step) = (m.lo, m.step);
        let p = pack_asset("x", &d, &[&m], lo, step, &dir, None).unwrap();
        let mut n = 0;
        for (k, r) in p.pages.iter().enumerate() {
            let z = std::fs::read(dir.join(r["p"].as_str().unwrap())).unwrap();
            let b = unfilter(&inflate(&z).unwrap()).unwrap();
            assert!(b.len() <= PAGE_BYTES && b.len() == r["raw"].as_u64().unwrap() as usize);
            assert!(r["deps"].as_array().unwrap().iter().all(|x| (x.as_u64().unwrap() as usize) < k));
            assert_eq!(unfilter(&filter_page(&b, true)).unwrap(), b);
            n += u32_at(&b, 4) as usize;
        }
        assert_eq!(n, d.c.len());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
