//! The arrays of an export, checked as they are read. A fault is refused with one line: the file, the element, the reason.
use crate::cache::{Pod, Sum};
use crate::num::V3;
use crate::sample::Tex;
use crate::tree::Res;
use rayon::prelude::*;
use std::path::{Path, PathBuf};

/// a file of numbers, `width` of them to an element. `count`: the elements that the export's record names
pub fn list<T: Pod + Send>(p: &Path, width: usize, what: &str, count: Option<usize>) -> Res<Vec<T>>
where
    T: Send,
{
    let b = std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
    let one = width * T::SIZE;
    if b.len() % one != 0 {
        return Err(format!("{}: {} B is not a whole number of {what}s of {one} B", p.display(), b.len()).into());
    }
    if let Some(n) = count.filter(|n| n * one != b.len()) {
        return Err(format!("{}: holds {} {what}s, the export names {n}", p.display(), b.len() / one).into());
    }
    Ok(b.par_chunks_exact(T::SIZE).with_min_len(1 << 16).map(T::get).collect())
}
/// numbers that are all finite
pub fn floats(p: &Path, width: usize, what: &str, count: Option<usize>) -> Res<Vec<f32>> {
    let v: Vec<f32> = list(p, width, what, count)?;
    match v.par_iter().with_min_len(1 << 16).position_first(|x| !x.is_finite()) {
        Some(i) => Err(format!("{}: {what} {}, number {}: {} is not finite", p.display(), i / width, i % width, v[i]).into()),
        None => Ok(v),
    }
}
/// the arrays of a mesh of the export
pub struct Raw {
    pub pos: Vec<f32>,
    pub nrm: Vec<f32>,
    pub uv: Vec<f32>,
    pub idx: Vec<u32>,
}
impl Raw {
    /// the files <at>.pos, .nrm, .uv and .idx. `nv`, `nt`: the vertices and triangles that the export's record names
    pub fn read(at: &Path, nv: Option<usize>, nt: Option<usize>) -> Res<Raw> {
        let f = |e: &str| PathBuf::from(format!("{}.{e}", at.display()));
        let pos = floats(&f("pos"), 3, "position", nv)?;
        let n = pos.len() / 3;
        let r = Raw { nrm: floats(&f("nrm"), 3, "normal", Some(n))?, uv: floats(&f("uv"), 2, "uv", Some(n))?, idx: list(&f("idx"), 3, "triangle", nt)?, pos };
        if r.idx.is_empty() {
            return Err(format!("{}: no triangles", f("idx").display()).into());
        }
        in_range(&r.idx, n).map_err(|e| format!("{}: {e}", f("idx").display()))?;
        Ok(r)
    }
    pub fn sum(&self) -> Sum {
        let mut s = Sum::of(&self.pos);
        s.add(Sum::of(&self.nrm)).add(Sum::of(&self.uv)).add(Sum::of(&self.idx));
        s
    }
}
/// whether each corner names one of `n` vertices
pub fn in_range(idx: &[u32], n: usize) -> Result<(), String> {
    match idx.par_iter().with_min_len(1 << 16).position_first(|&i| i as usize >= n) {
        Some(i) => Err(format!("triangle {}, corner {}: names vertex {} of {n}", i / 3, i % 3, idx[i])),
        None => Ok(()),
    }
}
/// the instances of a tree's parts: part, size, a turn (x, y, z, w), a place. The matrix of each one can be inverted: its size
/// is over zero and its turn is a unit quaternion
pub fn instances(p: &Path, parts: usize, count: Option<usize>) -> Res<Vec<f32>> {
    let rows = floats(p, 9, "instance", count)?;
    for (i, r) in rows.chunks_exact(9).enumerate() {
        let bad = |why: String| Err(format!("{}: instance {i}: {why}", p.display()).into());
        if r[0] < 0.0 || r[0].fract() != 0.0 || r[0] as usize >= parts {
            return bad(format!("names part {}, the library has {parts}", r[0]));
        }
        if r[1] <= 0.0 {
            return bad(format!("its size is {}", r[1]));
        }
        let l = r[2..6].iter().map(|&x| x as f64 * x as f64).sum::<f64>().sqrt();
        if (l - 1.0).abs() > 0.001 {
            return bad(format!("its turn has the length {l}, not 1"));
        }
    }
    Ok(rows)
}
/// a corner of a box of the export's record: three numbers
pub fn corner(v: &serde_json::Value, name: &str) -> Res<V3> {
    let l: Vec<f64> = v.as_array().map_or(vec![], |l| l.iter().filter_map(serde_json::Value::as_f64).collect());
    <V3>::try_from(l).map_err(|_| format!("meta.json: {name} is not three numbers").into())
}
/// width, height, then the texels
pub fn image(p: &Path) -> Res<Tex> {
    let b = std::fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
    texels(&b).map_err(|e| format!("{}: {e}", p.display()).into())
}
pub fn texels(b: &[u8]) -> Result<Tex, String> {
    if b.len() < 8 {
        return Err(format!("{} B hold no image", b.len()));
    }
    let [w, h] = [0, 4].map(|i| u32::get(&b[i..i + 4]) as usize);
    if w == 0 || h == 0 || w.saturating_mul(h).saturating_mul(4) != b.len() - 8 {
        return Err(format!("an image of {w} x {h} texels does not have {} B", b.len() - 8));
    }
    Ok(Tex::read(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    /// a sound export of one triangle, and what the reader says when `f` damages a file of it
    struct Folder(PathBuf);
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn folder(name: &str) -> Folder {
        let d = std::env::temp_dir().join(format!("convert_input_{name}_{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = |n: &str, v: &[f32]| std::fs::write(d.join(n), v.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>()).unwrap();
        f("a.pos", &[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]);
        f("a.nrm", &[0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
        f("a.uv", &[0.0, 0.0, 1.0, 0.0, 0.0, 1.0]);
        f("inst", &[1.0, 1.0, 0.0, 0.0, 0.0, 1.0, 5.0, 6.0, 7.0]);
        std::fs::write(d.join("a.idx"), [0u32, 1, 2].iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<u8>>()).unwrap();
        Folder(d)
    }
    fn put(d: &Folder, file: &str, at: usize, b: [u8; 4]) {
        let mut x = std::fs::read(d.0.join(file)).unwrap();
        x[at * 4..at * 4 + 4].copy_from_slice(&b);
        std::fs::write(d.0.join(file), x).unwrap();
    }
    fn cut(d: &Folder, file: &str, n: usize) {
        let x = std::fs::read(d.0.join(file)).unwrap();
        std::fs::write(d.0.join(file), &x[..x.len() - n]).unwrap();
    }
    fn mesh(d: &Folder) -> String {
        Raw::read(&d.0.join("a"), Some(3), Some(1)).err().map(|e| e.to_string()).unwrap_or_default()
    }
    fn inst(d: &Folder) -> String {
        instances(&d.0.join("inst"), 2, None).err().map(|e| e.to_string()).unwrap_or_default()
    }
    #[test]
    fn a_sound_export_is_read() {
        let d = folder("sound");
        assert_eq!((mesh(&d), inst(&d)), (String::new(), String::new()));
    }
    #[test]
    fn a_position_that_is_no_number_is_refused() {
        let d = folder("nan");
        put(&d, "a.pos", 4, f32::NAN.to_le_bytes());
        assert!(mesh(&d).ends_with("a.pos: position 1, number 1: NaN is not finite"), "{}", mesh(&d));
    }
    #[test]
    fn an_infinite_uv_is_refused() {
        let d = folder("inf");
        put(&d, "a.uv", 5, f32::INFINITY.to_le_bytes());
        assert!(mesh(&d).ends_with("a.uv: uv 2, number 1: inf is not finite"), "{}", mesh(&d));
    }
    #[test]
    fn an_index_file_cut_inside_a_triangle_is_refused() {
        let d = folder("cut");
        cut(&d, "a.idx", 7);
        assert!(mesh(&d).ends_with("a.idx: 5 B is not a whole number of triangles of 12 B"), "{}", mesh(&d));
    }
    #[test]
    fn an_index_past_the_vertices_is_refused() {
        let d = folder("index");
        put(&d, "a.idx", 2, 3u32.to_le_bytes());
        assert!(mesh(&d).ends_with("a.idx: triangle 0, corner 2: names vertex 3 of 3"), "{}", mesh(&d));
    }
    #[test]
    fn positions_cut_between_two_are_refused() {
        let d = folder("short");
        cut(&d, "a.pos", 12);
        assert!(mesh(&d).ends_with("a.pos: holds 2 positions, the export names 3"), "{}", mesh(&d));
    }
    #[test]
    fn an_empty_file_is_refused() {
        let d = folder("empty");
        cut(&d, "a.pos", 36);
        assert!(mesh(&d).ends_with("a.pos: holds 0 positions, the export names 3"), "{}", mesh(&d));
    }
    #[test]
    fn an_instance_that_is_no_number_is_refused() {
        let d = folder("inst_nan");
        put(&d, "inst", 3, f32::NAN.to_le_bytes());
        assert!(inst(&d).ends_with("inst: instance 0, number 3: NaN is not finite"), "{}", inst(&d));
    }
    #[test]
    fn an_instance_of_no_part_is_refused() {
        let d = folder("inst_part");
        put(&d, "inst", 0, 100f32.to_le_bytes());
        assert!(inst(&d).ends_with("inst: instance 0: names part 100, the library has 2"), "{}", inst(&d));
    }
    #[test]
    fn an_instance_that_cannot_be_inverted_is_refused() {
        let d = folder("inst_flat");
        put(&d, "inst", 5, 0f32.to_le_bytes());
        assert!(inst(&d).ends_with("inst: instance 0: its turn has the length 0, not 1"), "{}", inst(&d));
        put(&d, "inst", 1, 0f32.to_le_bytes());
        assert!(inst(&d).ends_with("inst: instance 0: its size is 0"), "{}", inst(&d));
    }
    #[test]
    fn an_image_with_other_bytes_than_its_size_is_refused() {
        let mut b = vec![2, 0, 0, 0, 1, 0, 0, 0];
        assert!(texels(&b[..4]).is_err() && texels(&b).is_err());
        b.extend([9; 8]);
        assert_eq!(texels(&b).ok().unwrap().w, 2);
    }
}
