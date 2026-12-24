//! The stored form of pages and part-instance tables (src/store/page-codec.ts), their checksum (src/store/checksum.ts) and
//! the deflate.
use std::io::{Error, ErrorKind};

pub const PAGE_MAGIC: u32 = 0x3150_3342;
pub const VOXEL_ORDER: u32 = 0x3156_3342;
pub const INST_MAGIC: u32 = 0x314e_4948;
pub const INST_ORDER: u32 = 0x324e_4948;
const HEAD: usize = 16;
const REC: usize = 64;
const VB: usize = 12;

#[inline]
pub fn u32_at(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}
#[inline]
fn u16_at(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes(b[o..o + 2].try_into().unwrap())
}
pub fn f32_at(b: &[u8], o: usize) -> f32 {
    f32::from_le_bytes(b[o..o + 4].try_into().unwrap())
}
pub fn put32(b: &mut [u8], o: usize, x: u32) {
    b[o..o + 4].copy_from_slice(&x.to_le_bytes());
}
fn zig(d: u16) -> u16 {
    let x = d as i16;
    ((x << 1) ^ (x >> 15)) as u16
}
fn zag(z: u16) -> u16 {
    (z >> 1) ^ (z & 1).wrapping_neg()
}

pub fn xxh32(b: &[u8]) -> u32 {
    const P: [u32; 5] = [0x9e37_79b1, 0x85eb_ca77, 0xc2b2_ae3d, 0x27d4_eb2f, 0x1656_67b1];
    let round = |a: u32, w: u32| a.wrapping_add(w.wrapping_mul(P[1])).rotate_left(13).wrapping_mul(P[0]);
    let mut c = b.chunks_exact(16);
    let mut h = if b.len() >= 16 {
        let mut v = [P[0].wrapping_add(P[1]), P[1], 0, 0u32.wrapping_sub(P[0])];
        for x in &mut c {
            for k in 0..4 {
                v[k] = round(v[k], u32_at(x, k * 4));
            }
        }
        v[0].rotate_left(1).wrapping_add(v[1].rotate_left(7)).wrapping_add(v[2].rotate_left(12)).wrapping_add(v[3].rotate_left(18))
    } else {
        P[4]
    };
    h = h.wrapping_add(b.len() as u32);
    let mut w = c.remainder().chunks_exact(4);
    for x in &mut w {
        h = h.wrapping_add(u32_at(x, 0).wrapping_mul(P[2])).rotate_left(17).wrapping_mul(P[3]);
    }
    for &x in w.remainder() {
        h = h.wrapping_add((x as u32).wrapping_mul(P[4])).rotate_left(11).wrapping_mul(P[0]);
    }
    h = (h ^ (h >> 15)).wrapping_mul(P[1]);
    h = (h ^ (h >> 13)).wrapping_mul(P[2]);
    h ^ (h >> 16)
}
/// the checksum as the index writes it
pub fn sum_of(b: &[u8]) -> String {
    format!("{:08x}", xxh32(b))
}

pub fn deflate(b: &[u8]) -> Vec<u8> {
    let mut c = libdeflater::Compressor::new(libdeflater::CompressionLvl::best());
    let mut o = vec![0; c.deflate_compress_bound(b.len())];
    let n = c.deflate_compress(b, &mut o).expect("room for the deflate");
    o.truncate(n);
    o
}
/// the bytes of a raw deflate whose length is not known
pub fn inflate(b: &[u8]) -> Result<Vec<u8>, Error> {
    let mut d = libdeflater::Decompressor::new();
    let mut n = (b.len() * 8).max(1 << 17);
    loop {
        let mut o = vec![0; n];
        match d.deflate_decompress(b, &mut o) {
            Ok(k) => {
                o.truncate(k);
                return Ok(o);
            }
            Err(libdeflater::DecompressionError::InsufficientSpace) if n < 1 << 31 => n *= 4,
            Err(e) => return Err(Error::new(ErrorKind::InvalidData, e)),
        }
    }
}

/// a record's words that the order needs: flags, the count in the low byte, the second count, and the two block offsets
struct Rec {
    flags: u32,
    nv: usize,
    nt: usize,
    v: usize,
    t: usize,
}
fn records(b: &[u8], n: usize) -> Vec<Rec> {
    (0..n)
        .map(|c| {
            let r = HEAD + c * REC;
            let w = u32_at(b, r + 52);
            Rec { flags: w >> 24, nv: (w & 255) as usize, nt: (w >> 8 & 255) as usize, v: u32_at(b, r + 44) as usize, t: u32_at(b, r + 48) as usize }
        })
        .collect()
}
/// the vertex runs (start, vertices) of a page
fn vertex_runs(b: &[u8], n: usize) -> Vec<(usize, usize)> {
    let body = HEAD + n * REC;
    let mut at: Vec<(usize, usize)> = records(b, n).iter().filter(|r| r.flags & 9 == 0 && r.nv > 0 && r.v >= body && r.v + r.nv * VB <= b.len()).map(|r| (r.v, r.v + r.nv * VB)).collect();
    at.sort_unstable();
    let mut out = vec![];
    let mut run: Option<(usize, usize)> = None;
    for (a, z) in at {
        let mut from = a;
        if let Some((s, e)) = &mut run {
            if a <= *e && (a - *s) % VB == 0 {
                *e = (*e).max(z);
                continue;
            }
            while from < *e {
                from += VB;
            }
            if *e > *s {
                out.push((*s, (*e - *s) / VB));
            }
            if from >= z {
                *s = *e;
                continue;
            }
        }
        if from < z {
            run = Some((from, z));
        }
    }
    if let Some((s, e)) = run {
        if e > s {
            out.push((s, (e - s) / VB));
        }
    }
    out
}
fn triangle_blocks(b: &[u8], n: usize) -> Vec<(usize, usize)> {
    let body = HEAD + n * REC;
    records(b, n).iter().filter(|r| r.flags & 9 == 0 && r.nt > 0 && r.t >= body && r.t + r.nt * 3 <= b.len()).map(|r| (r.t, r.nt * 3)).collect()
}

/// the voxels of a page's voxel clusters into their stored order, or out of it (`back`: then `out` holds the plain records)
fn voxel_order(b: &[u8], out: &mut [u8], clusters: usize, back: bool) {
    let body = HEAD + clusters * REC;
    let blocks: Vec<(usize, usize, usize)> = {
        let plain = if back { &*out } else { b };
        records(plain, clusters).iter().filter(|r| r.flags & 1 == 1 && r.nv > 0 && r.v >= body && r.v + r.nv * 16 <= b.len() && r.t >= body && r.t <= b.len()).map(|r| (r.v, r.nv, r.t)).collect()
    };
    // the place of byte i of brick k is at[k] + i
    let at: Vec<usize> = blocks.iter().flat_map(|&(o, n, _)| (0..n).map(move |i| o + i * 16)).collect();
    let n = at.len();
    let place = |i: usize| at[i >> 4] + (i & 15);
    // the masks first: they tell the first voxels
    for p in 0..8 {
        for k in 0..n {
            let (s, t) = (place((8 + p) * n + k), at[k] + 8 + p);
            if back {
                out[t] = b[s];
            } else {
                out[s] = b[t];
            }
        }
    }
    let mut before = vec![0u16; n];
    let mut words = vec![0usize; blocks.len()];
    let mut k = 0;
    for (c, &(_, nb, _)) in blocks.iter().enumerate() {
        for _ in 0..nb {
            before[k] = words[c] as u16;
            let plain = if back { &*out } else { b };
            words[c] += (u32_at(plain, at[k] + 8).count_ones() + u32_at(plain, at[k] + 12).count_ones()) as usize;
            k += 1;
        }
    }
    for f in 0..4 {
        let mut prev = 0u16;
        for k in 0..n {
            let (lo, hi, t) = (place(2 * f * n + k), place((2 * f + 1) * n + k), at[k] + 2 * f);
            let base = if f < 3 { prev } else { before[k] };
            if back {
                let x = zag(b[lo] as u16 | (b[hi] as u16) << 8).wrapping_add(base);
                out[t..t + 2].copy_from_slice(&x.to_le_bytes());
                prev = x;
            } else {
                let x = u16_at(b, t);
                let z = zig(x.wrapping_sub(base));
                out[lo] = z as u8;
                out[hi] = (z >> 8) as u8;
                prev = x;
            }
        }
    }
    let spot: Vec<usize> = blocks.iter().zip(&words).filter(|((_, _, v), w)| v + *w * 4 <= b.len()).flat_map(|(&(_, _, v), &w)| (0..w).map(move |i| v + i * 4)).collect();
    let m = spot.len();
    for p in 0..4 {
        for k in 0..m {
            let i = p * m + k;
            let (s, t) = (spot[i >> 2] + (i & 3), spot[k] + p);
            if back {
                out[t] = b[s];
            } else {
                out[s] = b[t];
            }
        }
    }
}

/// a page's bytes in the stored order (before the deflate). voxels: its voxel clusters in their order too
pub fn filter_page(b: &[u8], voxels: bool) -> Vec<u8> {
    let n = u32_at(b, 4) as usize;
    assert!(b.len() <= 65536 && HEAD + n * REC <= b.len(), "a page of {} B with {n} clusters", b.len());
    let mut out = b.to_vec();
    for k in 0..REC {
        for c in 0..n {
            out[HEAD + k * n + c] = b[HEAD + c * REC + k];
        }
    }
    for (s, nv) in vertex_runs(b, n) {
        for f in 0..VB / 2 {
            let (lo, mut p) = (s + f * 2 * nv, 0u16);
            for v in 0..nv {
                let x = u16_at(b, s + v * VB + f * 2);
                let z = zig(x.wrapping_sub(p));
                p = x;
                out[lo + v] = z as u8;
                out[lo + nv + v] = (z >> 8) as u8;
            }
        }
    }
    for (s, ni) in triangle_blocks(b, n) {
        let mut next = 0u32;
        for i in s..s + ni {
            let t = b[i] as u32;
            out[i] = next.wrapping_sub(t) as u8;
            next = next.max(t + 1);
        }
    }
    if voxels {
        voxel_order(b, &mut out, n, false);
        put32(&mut out, 0, VOXEL_ORDER);
    }
    out
}
/// a part-instance table between its own order and the stored one
fn instance_order(b: &[u8], back: bool) -> Result<Vec<u8>, Error> {
    let (n, m) = (u32_at(b, 4) as usize, u32_at(b, 8) as usize);
    if HEAD + n * 16 + m * 32 != b.len() {
        return Err(Error::new(ErrorKind::InvalidData, format!("a table of {} B with {n} instances and {m} cells", b.len())));
    }
    let mut out = b.to_vec();
    for (s, k, w) in [(HEAD, n, 16), (HEAD + n * 16, m, 32)] {
        for p in 0..w {
            for i in 0..k {
                let (t, z) = (s + i * w + p, s + p * k + i);
                if back {
                    out[t] = b[z];
                } else {
                    out[z] = b[t];
                }
            }
        }
    }
    put32(&mut out, 0, if back { INST_MAGIC } else { INST_ORDER });
    Ok(out)
}
pub fn filter_instances(b: &[u8]) -> Vec<u8> {
    instance_order(b, false).expect("a sound table")
}
/// the own bytes of a page or a part-instance table from the stored order
pub fn unfilter(b: &[u8]) -> Result<Vec<u8>, Error> {
    let bad = |s: String| Error::new(ErrorKind::InvalidData, s);
    if b.len() < HEAD {
        return Err(bad(format!("a stored page of {} B", b.len())));
    }
    if u32_at(b, 0) == INST_ORDER {
        return instance_order(b, true);
    }
    let n = u32_at(b, 4) as usize;
    if b.len() > 65536 || HEAD + n * REC > b.len() {
        return Err(bad(format!("a stored page of {} B with {n} clusters", b.len())));
    }
    let mut out = b.to_vec();
    for k in 0..REC {
        for c in 0..n {
            out[HEAD + c * REC + k] = b[HEAD + k * n + c];
        }
    }
    for (s, nv) in vertex_runs(&out, n) {
        for f in 0..VB / 2 {
            let (lo, mut p) = (s + f * 2 * nv, 0u16);
            for v in 0..nv {
                p = p.wrapping_add(zag(b[lo + v] as u16 | (b[lo + nv + v] as u16) << 8));
                out[s + v * VB + f * 2..s + v * VB + f * 2 + 2].copy_from_slice(&p.to_le_bytes());
            }
        }
    }
    for (s, ni) in triangle_blocks(&out, n) {
        let mut next = 0u32;
        for i in s..s + ni {
            let t = next.wrapping_sub(b[i] as u32) & 255;
            out[i] = t as u8;
            next = next.max(t + 1);
        }
    }
    if u32_at(b, 0) == VOXEL_ORDER {
        voxel_order(b, &mut out, n, true);
        put32(&mut out, 0, PAGE_MAGIC);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checksum_is_xxh32() {
        // the reference sums of xxHash, seed 0
        assert_eq!(xxh32(b""), 0x02cc_5d05);
        assert_eq!(xxh32(b"a"), 0x550d_7456);
        assert_eq!(xxh32(b"abc"), 0x32d1_53ff);
        assert_eq!(xxh32(b"Nobody inspects the spammish repetition"), 0xe229_3b2f);
    }
    #[test]
    fn deflate_comes_back() {
        let b: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        assert_eq!(inflate(&deflate(&b)).unwrap(), b);
        assert!(inflate(&[7, 7, 7]).is_err());
    }
    #[test]
    fn instances_come_back() {
        let mut b: Vec<u8> = (0..16 + 3 * 16 + 2 * 32).map(|i| (i * 7) as u8).collect();
        put32(&mut b, 0, INST_MAGIC);
        put32(&mut b, 4, 3);
        put32(&mut b, 8, 2);
        assert_eq!(unfilter(&filter_instances(&b)).unwrap(), b);
    }
}
