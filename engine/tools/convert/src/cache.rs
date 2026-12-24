//! The folder that keeps finished parts, tubes and levels, so that a stopped conversion goes on where it was.
//! A file's name holds the checksum of everything that decides its content. A file is written beside its place and then moved
//! there, so a stop never leaves half a file under a good name.
use crate::mesh::*;
use crate::num::*;
use crate::voxel::Vox;
use std::path::PathBuf;

/// change this when a change of the code changes what a cached step makes
pub const VERSION: u64 = 1;

/// a number, or an array of numbers, as little-endian bytes
pub trait Pod: Copy {
    const SIZE: usize;
    fn put(self, o: &mut Vec<u8>);
    fn get(b: &[u8]) -> Self;
}
macro_rules! pod {
    ($($t:ty)*) => {$(impl Pod for $t {
        const SIZE: usize = std::mem::size_of::<$t>();
        fn put(self, o: &mut Vec<u8>) { o.extend_from_slice(&self.to_le_bytes()); }
        fn get(b: &[u8]) -> Self { <$t>::from_le_bytes(b.try_into().unwrap()) }
    })*};
}
pod!(u8 u16 u32 i32 u64 f32 f64);
impl<T: Pod + Default, const N: usize> Pod for [T; N] {
    const SIZE: usize = T::SIZE * N;
    fn put(self, o: &mut Vec<u8>) {
        for x in self {
            x.put(o);
        }
    }
    fn get(b: &[u8]) -> Self {
        let mut r = [T::default(); N];
        for (x, c) in r.iter_mut().zip(b.chunks_exact(T::SIZE)) {
            *x = T::get(c);
        }
        r
    }
}
#[derive(Default)]
pub struct Enc(pub Vec<u8>);
impl Enc {
    pub fn one<T: Pod>(&mut self, x: T) -> &mut Self {
        x.put(&mut self.0);
        self
    }
    pub fn list<T: Pod>(&mut self, l: &[T]) -> &mut Self {
        self.one(l.len() as u64);
        self.0.reserve(l.len() * T::SIZE);
        for &x in l {
            x.put(&mut self.0);
        }
        self
    }
}
pub struct Dec<'a>(pub &'a [u8]);
impl<'a> Dec<'a> {
    fn take(&mut self, n: usize) -> &'a [u8] {
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        a
    }
    pub fn one<T: Pod>(&mut self) -> T {
        T::get(self.take(T::SIZE))
    }
    pub fn list<T: Pod>(&mut self) -> Vec<T> {
        let n = self.one::<u64>() as usize;
        self.take(n * T::SIZE).chunks_exact(T::SIZE).map(T::get).collect()
    }
}

/// a checksum of 128 bits: two runs of multiply and fold over the words
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Sum(u64, u64);
impl Default for Sum {
    fn default() -> Sum {
        Sum(0x243f_6a88_85a3_08d3, 0x1319_8a2e_0370_7344 ^ VERSION)
    }
}
impl Sum {
    pub fn word(&mut self, x: u64) -> &mut Self {
        let mix = |h: u64, k: u64| {
            let m = ((h ^ x) as u128) * (k as u128);
            (m as u64) ^ ((m >> 64) as u64) ^ h.rotate_left(23)
        };
        *self = Sum(mix(self.0, 0x9e37_79b9_7f4a_7c15), mix(self.1.wrapping_add(x), 0xd6e8_feb8_6659_fd93));
        self
    }
    pub fn bytes(&mut self, b: &[u8]) -> &mut Self {
        self.word(b.len() as u64);
        for c in b.chunks(8) {
            let mut w = [0; 8];
            w[..c.len()].copy_from_slice(c);
            self.word(u64::from_le_bytes(w));
        }
        self
    }
    pub fn num(&mut self, l: &[f64]) -> &mut Self {
        self.word(l.len() as u64);
        for x in l {
            self.word(x.to_bits());
        }
        self
    }
    pub fn of<T: Pod>(l: &[T]) -> Sum {
        let mut e = Enc::default();
        e.list(l);
        *Sum::default().bytes(&e.0)
    }
    pub fn add(&mut self, o: Sum) -> &mut Self {
        self.word(o.0).word(o.1)
    }
}

/// the folder, or none: then nothing is kept
#[derive(Clone, Default)]
pub struct Cache(pub Option<PathBuf>);
impl Cache {
    pub fn on(&self) -> bool {
        self.0.is_some()
    }
    fn path(&self, name: &str, key: Sum) -> Option<PathBuf> {
        self.0.as_ref().map(|d| d.join(format!("{name}_{:016x}{:016x}.bin", key.0, key.1)))
    }
    pub fn get(&self, name: &str, key: Sum) -> Option<Vec<u8>> {
        let mut b = std::fs::read(self.path(name, key)?).ok()?;
        let n = b.len().checked_sub(16)?;
        let s = *Sum::default().bytes(&b[..n]);
        if b[n..n + 8] != s.0.to_le_bytes() || b[n + 8..] != s.1.to_le_bytes() {
            return None;
        }
        b.truncate(n);
        Some(b)
    }
    pub fn put(&self, name: &str, key: Sum, mut b: Vec<u8>) {
        let Some(p) = self.path(name, key) else { return };
        let s = *Sum::default().bytes(&b);
        b.extend(s.0.to_le_bytes());
        b.extend(s.1.to_le_bytes());
        let t = p.with_extension("tmp");
        // a cache that cannot be written is only slower
        if std::fs::create_dir_all(p.parent().unwrap()).is_err() || std::fs::write(&t, b).and_then(|_| std::fs::rename(&t, &p)).is_err() {
            eprintln!("the cache cannot hold {}", p.display());
        }
    }
    pub fn drop(&self, name: &str, key: Sum) {
        if let Some(p) = self.path(name, key) {
            let _ = std::fs::remove_file(p);
        }
    }
}

pub fn put_mesh(e: &mut Enc, m: &Mesh) {
    e.one(m.lo).one(m.step).list(&m.vpid).list(&m.voct).list(&m.vuv).list(&m.pidq);
}
pub fn get_mesh(d: &mut Dec) -> Mesh {
    let (lo, step) = (d.one(), d.one());
    Mesh::from_parts(lo, step, d.list(), d.list(), d.list(), d.list())
}
/// a Dag without the samples of its clusters
pub fn put_dag(e: &mut Enc, d: &Dag) {
    e.one(d.c.len() as u64);
    for c in &d.c {
        e.list(&c.tris).one(c.level).one(c.own).one(c.own_err).one(c.member_of).one(c.src).one(c.part).one(c.flags);
        let g = c.gain.map_or([0; 4], |g| [1, g[0], g[1], g[2]]);
        e.one(g);
        match &c.vox {
            Some(v) => e.one(v.bricks as u32 + 1).one(v.s).list(&v.bytes),
            None => e.one(0u32),
        };
    }
    e.one(d.g.len() as u64);
    for g in &d.g {
        e.list(&g.members).list(&g.products).one(g.sphere).one(g.err).one(g.level).one(g.how as u8).one(g.part);
    }
    let mut k: Vec<[u32; 5]> = d.all_names().iter().copied().collect();
    k.sort_unstable();
    e.list(&k);
}
pub fn get_dag(d: &mut Dec) -> Dag {
    let mut o = Dag::default();
    for _ in 0..d.one::<u64>() {
        let mut c = Cluster::tri(d.list(), d.one(), d.one(), d.one(), 0, 0);
        c.member_of = d.one();
        c.src = d.one();
        c.part = d.one();
        c.flags = d.one();
        let g: [u8; 4] = d.one();
        c.gain = (g[0] == 1).then_some([g[1], g[2], g[3]]);
        let n: u32 = d.one();
        if n > 0 {
            let s = d.one();
            c.vox = Some(Vox { bricks: n as usize - 1, s, bytes: d.list() });
        }
        o.push(c);
    }
    for _ in 0..d.one::<u64>() {
        let (members, products, sphere, err, level) = (d.list(), d.list(), d.one(), d.one(), d.one());
        let how = match d.one::<u8>() {
            0 => How::Collapse,
            1 => How::Cluster,
            _ => How::Voxel,
        };
        o.g.push(Group { members, products, sphere, err, level, how, part: d.one() });
    }
    o.set_names(d.list::<[u32; 5]>().into_iter().collect::<Set<_>>());
    o
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_file_comes_back_whole_or_not_at_all() {
        let dir = std::env::temp_dir().join(format!("convert_cache_{}", std::process::id()));
        let c = Cache(Some(dir.clone()));
        let (m, t) = crate::mesh::tests::sheet(5, 2.0);
        let mut d = Dag::default();
        let mut x = Cluster::tri(t, 0, [1.0, 2.0, 3.0, 4.0], 0.5, -1, 3);
        x.gain = Some([1, 2, 3]);
        d.push(x);
        d.push(Cluster { vox: Some(Vox { bytes: vec![7; 20], bricks: 1, s: 4 }), ..Cluster::tri(vec![], 1, [0.0; 4], 1.0, 0, 3) });
        d.group(Group { members: vec![0], products: vec![1], sphere: [0.0; 4], err: 1.0, level: 0, how: How::Voxel, part: 3 });
        d.unique_key([0.0; 4], 1.0);
        let mut e = Enc::default();
        put_mesh(&mut e, &m);
        put_dag(&mut e, &d);
        let key = *Sum::default().num(&[1.0]);
        c.put("x", key, e.0.clone());
        let b = c.get("x", key).unwrap();
        assert_eq!(b, e.0);
        let mut r = Dec(&b);
        let m2 = get_mesh(&mut r);
        let d2 = get_dag(&mut r);
        assert!(r.0.is_empty() && m2.pidq == m.pidq && m2.vuv == m.vuv);
        let mut e2 = Enc::default();
        put_mesh(&mut e2, &m2);
        put_dag(&mut e2, &d2);
        assert_eq!(e2.0, e.0);
        assert!(c.get("x", *Sum::default().num(&[2.0])).is_none());
        // a file that was changed is not used
        let p = c.path("x", key).unwrap();
        let mut f = std::fs::read(&p).unwrap();
        f[100] ^= 1;
        std::fs::write(&p, f).unwrap();
        assert!(c.get("x", key).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
