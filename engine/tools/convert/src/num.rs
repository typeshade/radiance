//! Numbers as the TypeScript tools compute them. The conversion must give the same bytes, so each function here
//! rounds as JavaScript does (bun 1.4.2, checked over 200,000 random arguments).
use std::hash::{BuildHasherDefault, Hasher};

pub type V3 = [f64; 3];

/// Math.hypot of three numbers: the largest one goes first
#[inline]
pub fn hyp3(x: f64, y: f64, z: f64) -> f64 {
    let (mut x, mut y, mut z) = (x.abs(), y.abs(), z.abs());
    if x < y {
        (x, y) = (y, x);
    }
    if x < z {
        (x, z) = (z, x);
    }
    if x == 0.0 {
        return 0.0;
    }
    let (y, z) = (y / x, z / x);
    x * (1.0 + y * y + z * z).sqrt()
}
#[inline]
pub fn len(v: V3) -> f64 {
    hyp3(v[0], v[1], v[2])
}
/// Math.hypot of two numbers
#[inline]
pub fn hyp2(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}
/// Math.round: a half goes up
#[inline]
pub fn round(x: f64) -> f64 {
    let c = x.ceil();
    if c - 0.5 > x {
        c - 1.0
    } else {
        c
    }
}
/// 2 ** x. The compiler would put exp2 in its place, which rounds differently from pow
#[inline]
pub fn pow2(x: f64) -> f64 {
    std::hint::black_box(2f64).powf(x)
}
/// 2 ** n for a whole n
#[inline]
pub fn exp2i(n: i32) -> f64 {
    f64::from_bits(((1023 + n) as u64) << 52)
}
#[inline]
pub fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline]
pub fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
#[inline]
pub fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
#[inline]
pub fn along(p: V3, d: V3, s: f64) -> V3 {
    [p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s]
}
#[inline]
pub fn unit(a: V3) -> V3 {
    let l = len(a);
    let l = if l == 0.0 { 1.0 } else { l };
    [a[0] / l, a[1] / l, a[2] / l]
}

/// the interleaved bits of three numbers of 0 to 1023
#[inline]
pub fn morton3(x: i32, y: i32, z: i32) -> u32 {
    let sp = |v: i32| {
        let mut v = (v & 1023) as u32;
        v = (v | (v << 16)) & 0x0300_00ff;
        v = (v | (v << 8)) & 0x0300_f00f;
        v = (v | (v << 4)) & 0x030c_30c3;
        (v | (v << 2)) & 0x0924_9249
    };
    sp(x) | (sp(y) << 1) | (sp(z) << 2)
}

/// a deterministic random generator (mulberry32)
pub struct Rng(u32);
impl Rng {
    pub fn new(seed: u32) -> Rng {
        Rng(seed)
    }
    #[inline]
    pub fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b_79f5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        (t ^ (t >> 14)) as f64 / 4294967296.0
    }
}

/// a unit vector in the two bytes of a vertex
pub fn oct_of(n: V3) -> u16 {
    let l = n[0].abs() + n[1].abs() + n[2].abs();
    let l = if l == 0.0 || l.is_nan() { 1.0 } else { l };
    let (mut x, mut y) = (n[0] / l, n[1] / l);
    if n[2] < 0.0 {
        let ox = x;
        x = (1.0 - y.abs()) * if ox >= 0.0 { 1.0 } else { -1.0 };
        y = (1.0 - ox.abs()) * if y >= 0.0 { 1.0 } else { -1.0 };
    }
    ((round(128.0 + 127.0 * x) as i64) | ((round(128.0 + 127.0 * y) as i64) << 8)) as u16
}
/// a vertex's two bytes as a unit vector (tools/hero: octUnit)
pub fn oct_unit(o: u16) -> V3 {
    let (mut x, mut y) = (((o & 255) as f64 - 128.0) / 127.0, ((o >> 8) as f64 - 128.0) / 127.0);
    let z = 1.0 - x.abs() - y.abs();
    if z < 0.0 {
        let ox = x;
        x = (1.0 - y.abs()) * if ox >= 0.0 { 1.0 } else { -1.0 };
        y = (1.0 - ox.abs()) * if y >= 0.0 { 1.0 } else { -1.0 };
    }
    unit([x, y, z])
}
/// the same as the shaders decode it (tools/b3/voxel.ts octDec)
pub fn oct_dec(ex: f64, ey: f64) -> V3 {
    let (mut x, mut y) = (ex, ey);
    let z = 1.0 - x.abs() - y.abs();
    let t = (-z).max(0.0);
    x += if x >= 0.0 { -t } else { t };
    y += if y >= 0.0 { -t } else { t };
    unit([x, y, z])
}
pub fn oct_vert(o: u16) -> V3 {
    oct_dec(((o & 255) as f64 - 128.0) / 127.0, ((o >> 8) as f64 - 128.0) / 127.0)
}
/// a normal in `bits` bits a component (voxels)
pub fn oct_enc(n: V3, bits: u32) -> [u32; 2] {
    let l = n[0].abs() + n[1].abs() + n[2].abs();
    let l = if l == 0.0 { 1.0 } else { l };
    let (mut x, mut y) = (n[0] / l, n[1] / l);
    if n[2] < 0.0 {
        let ox = x;
        x = (1.0 - y.abs()) * if ox >= 0.0 { 1.0 } else { -1.0 };
        y = (1.0 - ox.abs()) * if y >= 0.0 { 1.0 } else { -1.0 };
    }
    let m = ((1u32 << bits) - 1) as f64;
    [round((x * 0.5 + 0.5) * m) as u32, round((y * 0.5 + 0.5) * m) as u32]
}

/// v turned by the quaternion q (x, y, z, w)
pub fn qrot(q: [f64; 4], v: V3) -> V3 {
    let t = [2.0 * (q[1] * v[2] - q[2] * v[1]), 2.0 * (q[2] * v[0] - q[0] * v[2]), 2.0 * (q[0] * v[1] - q[1] * v[0])];
    [v[0] + q[3] * t[0] + (q[1] * t[2] - q[2] * t[1]), v[1] + q[3] * t[1] + (q[2] * t[0] - q[0] * t[2]), v[2] + q[3] * t[2] + (q[0] * t[1] - q[1] * t[0])]
}
/// smallest-three quaternion, 32 bits (src/store/contract.ts quatEncode)
pub fn quat_encode(q: [f64; 4]) -> u32 {
    let mut i = 0;
    for k in 1..4 {
        if q[k].abs() > q[i].abs() {
            i = k;
        }
    }
    let sg = if q[i] < 0.0 { -1.0 } else { 1.0 };
    let (mut w, mut at) = ((i as u32) << 30, 0);
    for k in 0..4 {
        if k != i {
            let c = round((sg * q[k] / std::f64::consts::SQRT_2 + 0.5) * 1023.0).clamp(0.0, 1023.0) as u32;
            w |= c << at;
            at += 10;
        }
    }
    w
}
pub fn quat_decode(w: u32) -> [f64; 4] {
    quat_of(w, std::f64::consts::SQRT_2)
}
/// `r2`: the square root of two that the reader uses
pub fn quat_of(w: u32, r2: f64) -> [f64; 4] {
    let v = [w & 1023, (w >> 10) & 1023, (w >> 20) & 1023].map(|x| (x as f64 / 1023.0 - 0.5) * r2);
    let big = (1.0 - v[0] * v[0] - v[1] * v[1] - v[2] * v[2]).max(0.0).sqrt();
    match w >> 30 {
        0 => [big, v[0], v[1], v[2]],
        1 => [v[0], big, v[1], v[2]],
        2 => [v[0], v[1], big, v[2]],
        _ => [v[0], v[1], v[2], big],
    }
}
/// scale code: 16 bits over log2 scale in (-4, 4)
pub fn scale_encode(s: f64) -> Result<u32, String> {
    let c = round((s.log2() + 4.0) / 8.0 * 65535.0);
    if !(c > 0.0 && c < 65535.0) {
        return Err(format!("instance scale {s}: over 1/16 and under 16"));
    }
    Ok(c as u32)
}
pub fn scale_decode(c: u32) -> f64 {
    pow2((c as f64 / 65535.0) * 8.0 - 4.0)
}

/// a hasher for whole numbers: a multiply and a fold a word
#[derive(Default, Clone, Copy)]
pub struct Fx(u64);
impl Hasher for Fx {
    #[inline]
    fn finish(&self) -> u64 {
        self.0 ^ (self.0 >> 29)
    }
    #[inline]
    fn write(&mut self, b: &[u8]) {
        for c in b {
            self.write_u64(*c as u64);
        }
    }
    #[inline]
    fn write_u64(&mut self, x: u64) {
        self.0 = (self.0.rotate_left(26) ^ x).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
    #[inline]
    fn write_u32(&mut self, x: u32) {
        self.write_u64(x as u64);
    }
    #[inline]
    fn write_i32(&mut self, x: i32) {
        self.write_u64(x as u32 as u64);
    }
    #[inline]
    fn write_u16(&mut self, x: u16) {
        self.write_u64(x as u64);
    }
    #[inline]
    fn write_usize(&mut self, x: usize) {
        self.write_u64(x as u64);
    }
}
pub type Map<K, V> = std::collections::HashMap<K, V, BuildHasherDefault<Fx>>;
pub type Set<K> = std::collections::HashSet<K, BuildHasherDefault<Fx>>;

/// the key of the edge between two numbers
#[inline]
pub fn ek(a: u32, b: u32) -> u64 {
    if a < b {
        ((a as u64) << 32) | b as u64
    } else {
        ((b as u64) << 32) | a as u64
    }
}

/// a map whose items keep the order in which they came (as a JavaScript Map). Nothing is taken out
pub struct Ordered<K, V> {
    at: Map<K, u32>,
    pub items: Vec<(K, V)>,
}
impl<K: std::hash::Hash + Eq + Copy, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Ordered { at: Map::default(), items: vec![] }
    }
}
impl<K: std::hash::Hash + Eq + Copy, V> Ordered<K, V> {
    pub fn get(&self, k: K) -> Option<&V> {
        self.at.get(&k).map(|&i| &self.items[i as usize].1)
    }
    pub fn entry(&mut self, k: K, new: impl FnOnce() -> V) -> &mut V {
        let n = self.items.len() as u32;
        let i = *self.at.entry(k).or_insert(n);
        if i == n {
            self.items.push((k, new()));
        }
        &mut self.items[i as usize].1
    }
}

/// a list without its repeats, in the order of the first ones
pub fn unique<T: std::hash::Hash + Eq + Copy>(l: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut seen: Set<T> = Set::default();
    l.into_iter().filter(|x| seen.insert(*x)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    /// the values of bun 1.4.2 for the same arguments, as one sum
    #[test]
    fn hypot_is_that_of_javascript() {
        let mut r = Rng::new(99);
        let (mut a, mut b) = (14695981039346656037u64, 14695981039346656037u64);
        for i in 0..100_000 {
            let s = [1.0, 1e-3, 1e-7, 30.0][i % 4];
            let v = [0; 3].map(|_| (r.next() - 0.5) * s);
            a = (a ^ hyp3(v[0], v[1], v[2]).to_bits()).wrapping_mul(1099511628211);
            b = (b ^ hyp2(v[0], v[1]).to_bits()).wrapping_mul(1099511628211);
        }
        assert_eq!((a, b), (14186066557842256715, 11920832843440399737));
    }
    #[test]
    fn rounds_as_javascript() {
        for (x, y) in [(0.5, 1.0), (-0.5, 0.0), (2.5, 3.0), (-2.5, -2.0), (0.49999999999999994, 0.0), (7.0, 7.0), (-1.2, -1.0)] {
            assert_eq!(round(x), y, "{x}");
        }
    }
    #[test]
    fn quaternion_and_scale_codes() {
        let mut r = Rng::new(3);
        for _ in 0..2000 {
            let q = [r.next() - 0.5, r.next() - 0.5, r.next() - 0.5, r.next() - 0.5];
            let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
            let q = q.map(|x| x / l);
            let d = quat_decode(quat_encode(q));
            let c: f64 = (0..4).map(|k| q[k] * d[k]).sum::<f64>().abs();
            assert!(c > 1.0 - 4e-6, "a turn off by {}", 2.0 * c.min(1.0).acos());
            let s = 0.07 + r.next() * 15.0;
            assert!((scale_decode(scale_encode(s).unwrap()) / s - 1.0).abs() < 5e-5);
        }
        assert!(scale_encode(16.5).is_err() && scale_encode(0.05).is_err() && scale_encode(f64::NAN).is_err());
    }
    #[test]
    fn octahedral_codes() {
        let mut r = Rng::new(4);
        for _ in 0..2000 {
            let n = unit([r.next() - 0.5, r.next() - 0.5, r.next() - 0.5]);
            assert!(dot(n, oct_unit(oct_of(n))) > 0.9995 && dot(n, oct_vert(oct_of(n))) > 0.9995);
        }
    }
    #[test]
    fn generator_is_mulberry32() {
        // the first three numbers of tools/b3/lib.ts rng(1234)
        let mut r = Rng::new(1234);
        let a = [r.next(), r.next(), r.next()];
        assert_eq!(a.map(|x| (x * 4294967296.0) as u32), RNG1234);
    }
    const RNG1234: [u32; 3] = [314799534, 3021131492, 3877737075];
    #[test]
    fn powers_of_two() {
        for n in -30..31 {
            assert_eq!(exp2i(n), 2f64.powi(n));
            assert_eq!(pow2(n as f64), 2f64.powi(n));
        }
    }
}
