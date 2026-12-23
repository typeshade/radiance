//! Meshes of a glTF file (.gltf with its .bin, or .glb): the triangles of each primitive with the matrix of its node. Only what
//! a scan has: plain float positions, normals and uv, whole indices. Anything else is refused with one line.
use crate::cache::Pod;
use crate::num::*;
use crate::tree::Res;
use rayon::prelude::*;
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

/// the columns of a matrix: three axes and a place
type M34 = [V3; 4];
fn mul(a: &M34, b: &M34) -> M34 {
    let turn = |v: V3| [0, 1, 2].map(|k| a[0][k] * v[0] + a[1][k] * v[1] + a[2][k] * v[2]);
    let p = turn(b[3]);
    [turn(b[0]), turn(b[1]), turn(b[2]), [0, 1, 2].map(|k| p[k] + a[3][k])]
}
const ONE: M34 = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, 0.0]];

/// a primitive of the file: its place in the file's lists, its node's matrix and its material's number and name
pub struct Prim {
    at: Value,
    pub m: M34,
    pub mat: usize,
    pub mat_name: String,
    /// `mesh name, primitive n`, for a message
    pub name: String,
}
/// the arrays of a primitive, in the file's own units
pub struct Arrays {
    pub pos: Vec<[f32; 3]>,
    pub nrm: Option<Vec<[f32; 3]>>,
    pub uv: Vec<[f32; 2]>,
    pub idx: Vec<u32>,
}
impl Prim {
    /// a point of the primitive in metres
    #[inline]
    pub fn place(&self, p: [f32; 3]) -> V3 {
        let [x, y, z] = p.map(|x| x as f64);
        [0, 1, 2].map(|k| self.m[0][k] * x + self.m[1][k] * y + self.m[2][k] * z + self.m[3][k])
    }
    fn det(&self) -> f64 {
        dot(self.m[0], cross(self.m[1], self.m[2]))
    }
    /// a normal of the primitive, turned: the matrix of the cofactors, so that a scale does not tilt it
    #[inline]
    pub fn turn(&self, n: [f32; 3]) -> V3 {
        let [x, y, z] = n.map(|x| x as f64);
        let c = [cross(self.m[1], self.m[2]), cross(self.m[2], self.m[0]), cross(self.m[0], self.m[1])];
        let s = self.det().signum();
        unit([0, 1, 2].map(|k| (c[0][k] * x + c[1][k] * y + c[2][k] * z) * s))
    }
}
pub struct Gltf {
    file: PathBuf,
    j: Value,
    /// each buffer: its file, where it begins there, its length
    bufs: Vec<(PathBuf, u64, u64)>,
    pub prims: Vec<Prim>,
}
fn whole(v: &Value) -> Option<usize> {
    v.as_u64().map(|x| x as usize)
}
fn floats<const N: usize>(v: &Value) -> Option<[f64; N]> {
    let l: Vec<f64> = v.as_array()?.iter().filter_map(Value::as_f64).collect();
    l.try_into().ok()
}

impl Gltf {
    pub fn open(p: &Path) -> Res<Gltf> {
        let bad = |s: String| -> Box<dyn std::error::Error + Send + Sync> { format!("{}: {s}", p.display()).into() };
        let mut f = std::fs::File::open(p).map_err(|e| bad(e.to_string()))?;
        let size = f.metadata()?.len();
        let mut head = [0u8; 20];
        let n = f.read(&mut head)?;
        let word = |i: usize| u32::get(&head[i..i + 4]) as u64;
        let (j, bin): (Value, Option<(u64, u64)>) = if n == 20 && &head[..4] == b"glTF" {
            let len = word(12);
            if word(4) != 2 || &head[16..] != b"JSON" || word(8) != size || 20 + len > size {
                return Err(bad(format!("not a whole .glb of version 2: it names {} B and has {size}", word(8))));
            }
            let mut b = vec![0; len as usize];
            f.read_exact(&mut b)?;
            let mut h = [0u8; 8];
            let bin = if 28 + len <= size {
                f.read_exact(&mut h)?;
                let k = u32::get(&h[..4]) as u64;
                if &h[4..] != b"BIN\0" || 28 + len + k > size {
                    return Err(bad(format!("its binary part of {k} B passes the end of the file")));
                }
                Some((28 + len, k))
            } else {
                None
            };
            (serde_json::from_slice(&b).map_err(|e| bad(e.to_string()))?, bin)
        } else {
            (serde_json::from_slice(&std::fs::read(p)?).map_err(|e| bad(e.to_string()))?, None)
        };
        if let Some(x) = j["extensionsRequired"].as_array().and_then(|l| l.first()) {
            return Err(bad(format!("needs the extension {x}, which is not read")));
        }
        let mut bufs = vec![];
        for (i, b) in j["buffers"].as_array().into_iter().flatten().enumerate() {
            let need = b["byteLength"].as_u64().unwrap_or(0);
            let (file, at, have) = match b["uri"].as_str() {
                None => {
                    let (at, k) = bin.ok_or_else(|| bad(format!("buffer {i} has no data")))?;
                    (p.to_path_buf(), at, k)
                }
                Some(u) if !u.starts_with("data:") => {
                    let q = p.with_file_name(u.replace("%20", " "));
                    let k = std::fs::metadata(&q).map_err(|e| bad(format!("{}: {e}", q.display())))?.len();
                    (q, 0, k)
                }
                Some(_) => return Err(bad(format!("buffer {i} lies in the text, which is not read"))),
            };
            if have < need {
                return Err(bad(format!("buffer {i} has {have} B, {need} are named")));
            }
            bufs.push((file, at, need));
        }
        let mut g = Gltf { file: p.to_path_buf(), j, bufs, prims: vec![] };
        g.prims = g.walk()?;
        if g.prims.is_empty() {
            return Err(bad("no triangles".into()));
        }
        Ok(g)
    }
    fn bad<T>(&self, s: String) -> Res<T> {
        Err(format!("{}: {s}", self.file.display()).into())
    }
    fn walk(&self) -> Res<Vec<Prim>> {
        let j = &self.j;
        let nodes = j["nodes"].as_array().cloned().unwrap_or_default();
        let mut todo: Vec<(usize, M34, usize)> = vec![];
        let scene = &j["scenes"][whole(&j["scene"]).unwrap_or(0)]["nodes"];
        todo.extend(scene.as_array().into_iter().flatten().filter_map(whole).map(|n| (n, ONE, 0)));
        if todo.is_empty() && !nodes.is_empty() {
            todo.push((0, ONE, 0));
        }
        let mut out = vec![];
        while let Some((i, up, deep)) = todo.pop() {
            let Some(n) = nodes.get(i).filter(|_| deep < 64) else { return self.bad(format!("node {i} is not there, or stands in itself")) };
            let own: M34 = if let Some(m) = n.get("matrix") {
                let Some(m) = floats::<16>(m) else { return self.bad(format!("node {i}: its matrix is not 16 numbers")) };
                [0, 1, 2, 3].map(|c| [0, 1, 2].map(|r| m[c * 4 + r]))
            } else {
                let read = |k: &str, d: Vec<f64>| n.get(k).map_or(Some(d), |v| v.as_array().map(|l| l.iter().filter_map(Value::as_f64).collect()));
                let (t, q, s) = (read("translation", vec![0.0; 3]), read("rotation", vec![0.0, 0.0, 0.0, 1.0]), read("scale", vec![1.0; 3]));
                match (t.as_deref(), q.as_deref(), s.as_deref()) {
                    (Some(&[a, b, c]), Some(&[x, y, z, w]), Some(&[u, v, h])) => {
                        let l = (x * x + y * y + z * z + w * w).sqrt();
                        let q = [x / l, y / l, z / l, w / l];
                        [qrot(q, [u, 0.0, 0.0]), qrot(q, [0.0, v, 0.0]), qrot(q, [0.0, 0.0, h]), [a, b, c]]
                    }
                    _ => return self.bad(format!("node {i}: its place, turn or size has another count of numbers")),
                }
            };
            let m = mul(&up, &own);
            let d = dot(m[0], cross(m[1], m[2]));
            if !d.is_finite() || d == 0.0 || m[3].iter().any(|x| !x.is_finite()) {
                return self.bad(format!("node {i}: its matrix cannot be inverted"));
            }
            todo.extend(n["children"].as_array().into_iter().flatten().filter_map(whole).map(|c| (c, m, deep + 1)));
            let Some(mesh) = whole(&n["mesh"]) else { continue };
            for (k, p) in j["meshes"][mesh]["primitives"].as_array().into_iter().flatten().enumerate() {
                let name = format!("{}, primitive {k}", j["meshes"][mesh]["name"].as_str().unwrap_or("mesh"));
                if p["mode"].as_u64().unwrap_or(4) != 4 {
                    return self.bad(format!("{name}: not a list of triangles"));
                }
                let mat = whole(&p["material"]).unwrap_or(0);
                out.push(Prim { at: p.clone(), m, mat, mat_name: j["materials"][mat]["name"].as_str().unwrap_or("").into(), name });
            }
        }
        Ok(out)
    }
    /// an accessor's elements of `N` components
    fn list<T: Pod + Default + Send + Sync, const N: usize>(&self, prim: &Prim, at: usize, kind: u64, shape: &str) -> Res<Vec<[T; N]>> {
        let a = &self.j["accessors"][at];
        let v = &self.j["bufferViews"][whole(&a["bufferView"]).unwrap_or(usize::MAX)];
        let (n, one) = (whole(&a["count"]).unwrap_or(0), T::SIZE * N);
        let named = |s: &str| format!("{}: accessor {at}: {s}", prim.name);
        if a["componentType"].as_u64() != Some(kind) || a["type"].as_str() != Some(shape) || a.get("sparse").is_some() {
            return self.bad(named(&format!("{} of the kind {}, a plain {shape} of {kind} is needed", a["type"], a["componentType"])));
        }
        let step = whole(&v["byteStride"]).unwrap_or(one);
        let (o, len) = (whole(&a["byteOffset"]).unwrap_or(0), whole(&v["byteLength"]).unwrap_or(0));
        let Some(&(ref file, base, size)) = whole(&v["buffer"]).and_then(|b| self.bufs.get(b)) else { return self.bad(named("its buffer is not there")) };
        let from = whole(&v["byteOffset"]).unwrap_or(0);
        let need = if n == 0 { 0 } else { (n - 1) * step + one };
        if step < one || o + need > len || (from + len) as u64 > size {
            return self.bad(named(&format!("{n} elements pass the end of their buffer")));
        }
        let mut b = vec![0u8; need];
        let mut f = std::fs::File::open(file)?;
        f.seek(SeekFrom::Start(base + (from + o) as u64))?;
        f.read_exact(&mut b)?;
        Ok(b.par_chunks(step).with_min_len(1 << 14).map(|c| <[T; N]>::get(&c[..one])).collect())
    }
    fn finite<const N: usize>(&self, prim: &Prim, what: &str, v: &[[f32; N]]) -> Res<()> {
        match v.par_iter().with_min_len(1 << 14).position_first(|x| x.iter().any(|x| !x.is_finite())) {
            Some(i) => self.bad(format!("{}: {what} {i} is {:?}, not finite", prim.name, v[i])),
            None => Ok(()),
        }
    }
    pub fn positions(&self, p: &Prim) -> Res<Vec<[f32; 3]>> {
        let Some(at) = whole(&p.at["attributes"]["POSITION"]) else { return self.bad(format!("{}: no positions", p.name)) };
        let v = self.list(p, at, 5126, "VEC3")?;
        self.finite(p, "position", &v)?;
        Ok(v)
    }
    /// the arrays of a primitive, checked. A mirrored one has its triangles turned round
    pub fn arrays(&self, p: &Prim) -> Res<Arrays> {
        let pos = self.positions(p)?;
        let at = &p.at["attributes"];
        let n = pos.len();
        let Some(u) = whole(&at["TEXCOORD_0"]) else { return self.bad(format!("{}: no uv", p.name)) };
        let uv: Vec<[f32; 2]> = self.list(p, u, 5126, "VEC2")?;
        self.finite(p, "uv", &uv)?;
        let nrm: Option<Vec<[f32; 3]>> = match whole(&at["NORMAL"]) {
            Some(k) => {
                let v = self.list(p, k, 5126, "VEC3")?;
                self.finite(p, "normal", &v)?;
                Some(v)
            }
            None => None,
        };
        if uv.len() != n || nrm.as_ref().is_some_and(|v| v.len() != n) {
            return self.bad(format!("{}: {n} positions, {} uv, {} normals", p.name, uv.len(), nrm.map_or(n, |v| v.len())));
        }
        let mut idx: Vec<u32> = match whole(&p.at["indices"]) {
            None => (0..n as u32).collect(),
            Some(k) => match self.j["accessors"][k]["componentType"].as_u64() {
                Some(5121) => self.list::<u8, 1>(p, k, 5121, "SCALAR")?.iter().map(|x| x[0] as u32).collect(),
                Some(5123) => self.list::<u16, 1>(p, k, 5123, "SCALAR")?.iter().map(|x| x[0] as u32).collect(),
                _ => self.list::<u32, 1>(p, k, 5125, "SCALAR")?.as_flattened().to_vec(),
            },
        };
        if idx.is_empty() || idx.len() % 3 != 0 {
            return self.bad(format!("{}: {} corners are not a whole number of triangles", p.name, idx.len()));
        }
        crate::input::in_range(&idx, n).map_err(|e| format!("{}: {}: {e}", self.file.display(), p.name))?;
        if p.det() < 0.0 {
            idx.chunks_exact_mut(3).for_each(|t| t.swap(1, 2));
        }
        Ok(Arrays { pos, nrm, uv, idx })
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    /// a .glb of one primitive: positions, normals or none, uv, indices, and what stands in its node
    pub fn glb(pos: &[[f32; 3]], nrm: Option<&[[f32; 3]]>, uv: &[[f32; 2]], idx: &[u32], node: &str) -> Vec<u8> {
        let mut bin: Vec<u8> = vec![];
        let (mut views, mut acc) = (vec![], vec![]);
        let mut add = |b: Vec<u8>, n: usize, kind: u32, shape: &str| {
            views.push(format!("{{\"buffer\":0,\"byteOffset\":{},\"byteLength\":{}}}", bin.len(), b.len()));
            acc.push(format!("{{\"bufferView\":{},\"componentType\":{kind},\"count\":{n},\"type\":\"{shape}\"}}", views.len() - 1));
            bin.extend(b);
            acc.len() - 1
        };
        let f = |v: &[f32]| v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>();
        let mut at = format!("\"POSITION\":{}", add(f(pos.as_flattened()), pos.len(), 5126, "VEC3"));
        if let Some(n) = nrm {
            at += &format!(",\"NORMAL\":{}", add(f(n.as_flattened()), n.len(), 5126, "VEC3"));
        }
        at += &format!(",\"TEXCOORD_0\":{}", add(f(uv.as_flattened()), uv.len(), 5126, "VEC2"));
        let i = add(idx.iter().flat_map(|x| x.to_le_bytes()).collect(), idx.len(), 5125, "SCALAR");
        let mut j = format!(
            "{{\"asset\":{{\"version\":\"2.0\"}},\"scenes\":[{{\"nodes\":[0]}}],\"nodes\":[{{\"mesh\":0{node}}}],\"meshes\":[{{\"name\":\"m\",\"primitives\":[{{\"attributes\":{{{at}}},\"indices\":{i}}}]}}],\"accessors\":[{}],\"bufferViews\":[{}],\"buffers\":[{{\"byteLength\":{}}}]}}",
            acc.join(","),
            views.join(","),
            bin.len()
        );
        while j.len() % 4 != 0 {
            j.push(' ');
        }
        let mut o = b"glTF".to_vec();
        for x in [2, 28 + j.len() + bin.len(), j.len()] {
            o.extend((x as u32).to_le_bytes());
        }
        o.extend(b"JSON");
        o.extend(j.as_bytes());
        o.extend((bin.len() as u32).to_le_bytes());
        o.extend(b"BIN\0");
        o.extend(bin);
        o
    }
    fn read(name: &str, b: &[u8]) -> Res<(V3, V3, Vec<u32>)> {
        let p = std::env::temp_dir().join(format!("convert_gltf_{name}_{}.glb", std::process::id()));
        std::fs::write(&p, b).unwrap();
        let r = Gltf::open(&p).and_then(|g| {
            let a = g.arrays(&g.prims[0])?;
            Ok((g.prims[0].place(a.pos[2]), g.prims[0].turn([0.0, 0.0, 1.0]), a.idx))
        });
        std::fs::remove_file(p).unwrap();
        r
    }
    const POS: [[f32; 3]; 3] = [[0.0, 0.0, 0.0], [100.0, 0.0, 0.0], [0.0, 0.0, 100.0]];
    const UV: [[f32; 2]; 3] = [[0.0, 0.0], [1.0, 0.0], [0.0, 1.0]];
    #[test]
    fn a_node_places_turns_and_mirrors() {
        // z up in centimetres, to y up in metres
        let (p, n, i) = read("node", &glb(&POS, None, &UV, &[0, 1, 2], ",\"rotation\":[-0.70710678,0,0,0.70710678],\"scale\":[0.01,0.01,0.01],\"translation\":[5,0,0]")).unwrap();
        assert!(len(sub(p, [5.0, 1.0, 0.0])) < 1e-6 && len(sub(n, [0.0, 1.0, 0.0])) < 1e-6, "{p:?} {n:?}");
        assert_eq!(i, [0, 1, 2]);
        assert_eq!(read("mirror", &glb(&POS, None, &UV, &[0, 1, 2], ",\"scale\":[-1,1,1]")).unwrap().2, [0, 2, 1]);
    }
    #[test]
    fn a_damaged_file_is_refused() {
        let says = |name: &str, b: &[u8]| read(name, b).err().unwrap().to_string();
        let good = glb(&POS, None, &UV, &[0, 1, 2], "");
        assert!(says("cut", &good[..good.len() - 5]).contains("not a whole .glb"));
        assert!(says("index", &glb(&POS, None, &UV, &[0, 1, 9], "")).contains("m, primitive 0: triangle 0, corner 2: names vertex 9 of 3"));
        let mut p = POS;
        p[1][2] = f32::NAN;
        assert!(says("nan", &glb(&p, None, &UV, &[0, 1, 2], "")).contains("position 1 is [100.0, 0.0, NaN], not finite"));
        assert!(says("uv", &glb(&POS, None, &UV[..2], &[0, 1, 2], "")).contains("3 positions, 2 uv"));
        assert!(says("flat", &glb(&POS, None, &UV, &[0, 1, 2], ",\"scale\":[0,1,1]")).contains("cannot be inverted"));
    }
}
