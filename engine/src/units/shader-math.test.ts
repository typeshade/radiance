// The arithmetic of the shaders (shaders/math/), run on the CPU: each function against what it has to give, found another way, and against
// the values that the shaders had before they shared it.
// Verifies: Design 0113.12
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { shaderFns } from '../../tools/shader_cpu.ts';

const [bit, disc, noise, oct, packed, quat, quarters, random, spline] = ['bits', 'disc', 'noise', 'octahedral', 'packed', 'quat', 'quarters', 'random', 'spline'].map((n) => shaderFns('math/' + n));
// (the compiler gives a generic function for the types it is called with, so this names them)
const ease = shaderFns('math/noise.trial', `"use typeshade";
import { eased, eased5 } from "./noise.shade.ts";
export function level(f: f32): f32 { return eased(f); }
export function smooth(f: f32): f32 { return eased5(f); }
export function level3(f: vec3): vec3 { return eased(f); }
export function smooth3(f: vec3): vec3 { return eased5(f); }
export function smooth2(f: vec2): vec2 { return eased5(f); }`);
type Lib = ReturnType<typeof shaderFns>;
const num = (l: Lib | undefined, f: string, ...a: unknown[]): number => l![f]!(...a) as number;
const vec = (l: Lib | undefined, f: string, ...a: unknown[]): number[] => Array.from(l![f]!(...a) as number[]);
type Q = { xyzw: number[] };
const turn = (f: string, ...a: unknown[]): Q => quat!['Quat_' + f]!(...a) as Q;

/** the same words in each run (the numbers of Lehmer's generator) */
let state = 1;
const next = (): number => (state = state * 48271 % 2147483647);
const word = (): number => ((next() & 0xffff) * 65536 + (next() & 0xffff)) >>> 0;
const part = (): number => next() / 2147483647;
const unit = (n: number): number[] => { const v = Array.from({ length: n }, () => part() * 2 - 1), l = Math.hypot(...v); return l < 0.1 ? unit(n) : v.map((x) => x / l); };
const near = (a: ArrayLike<number>, b: ArrayLike<number>, by = 1e-9): void => { expect(a.length).toBe(b.length); for (let i = 0; i < a.length; i++) expect(Math.abs(a[i]! - b[i]!)).toBeLessThanOrEqual(by); };
const dot = (a: number[], b: number[]): number => a.reduce((s, x, i) => s + x * b[i]!, 0);
const binary = (w: number): string => w.toString(2).padStart(32, '0');
/** the bytes of a word as a device has them in memory, the lowest first */
const bytes = (w: number): number[] => { const d = new DataView(new ArrayBuffer(4)); d.setUint32(0, w, true); return [0, 1, 2, 3].map((i) => d.getUint8(i)); };

test('bits: a field, a single bit and a byte are the digits of the word in base 2', () => {
  for (let i = 0; i < 2000; i++) {
    const w = word(), from = next() % 32, count = 1 + next() % Math.min(32 - from, 31), at = next() % 64;
    expect(num(bit, 'bits', w, from, count)).toBe(parseInt(binary(w).slice(32 - from - count, 32 - from), 2));
    expect(bit!['hasBit']!(w, from) as unknown as boolean).toBe(binary(w)[31 - from] === '1');
    expect(num(bit, 'byteOf', w, at)).toBe(bytes(w)[at % 4]!);
  }
});
test('bits: the bytes of a word come apart, come together and turn round', () => {
  for (let i = 0; i < 1000; i++) {
    const w = word(), b = bytes(w);
    expect(vec(bit, 'unpackBytes', w)).toEqual(b); expect(num(bit, 'packBytes', b)).toBe(w);
    expect(bytes(num(bit, 'swapBytes', w))).toEqual(b.reverse());
  }
});
test('bits: nthBit counts the set bits from the lowest', () => {
  for (const w of [1, 0x80000000, 0xffffffff, ...Array.from({ length: 300 }, word)]) {
    [...binary(w)].reverse().flatMap((c, i) => c === '1' ? [i] : []).forEach((at, n) => expect(num(bit, 'nthBit', w, n)).toBe(at));
  }
});
test('bits: putBits writes a number across the words of a block', () => {
  const asBig = (b: number[]): bigint => b.reduceRight((s, w) => (s << 32n) | BigInt(w), 0n);
  for (let from = 0; from < 128; from++) for (const count of [1, 3, 7, 12]) {
    if (from + count > 128) continue;
    const value = next() % 2 ** count, field = ((1n << BigInt(count)) - 1n) << BigInt(from), was = asBig([word(), word(), word(), word()]) & ~field;
    const block = [0, 1, 2, 3].map((i) => Number((was >> BigInt(32 * i)) & 0xffffffffn));
    expect(asBig(vec(bit, 'putBits', block, from, count, value))).toBe(was | (BigInt(value) << BigInt(from)));
  }
});
test('bits: widened takes 0 to 0, the largest to 255, and the rest to less than a step from their share', () => {
  for (let n = 4; n <= 8; n++) for (let v = 0, last = 2 ** n - 1; v <= last; v++) {
    const [a, b, c] = vec(bit, 'widened', [v, 0, last], [n, n, n]);
    expect(Math.abs(a! - v * 255 / last)).toBeLessThan(1); expect(b).toBe(0); expect(c).toBe(255);
  }
  expect(vec(bit, 'widened', [31, 63, 15], [5, 6, 4])).toEqual([255, 255, 255]);
});
test('bits: the places of a cube are counted along x, then y, then z', () => {
  for (const n of [1, 2, 3]) {
    let i = 0;
    for (let z = 0; z < 2 ** n; z++) for (let y = 0; y < 2 ** n; y++) for (let x = 0; x < 2 ** n; x++, i++) { expect(vec(bit, 'cubePlace', i, n)).toEqual([x, y, z]); expect(num(bit, 'cubeIndex', [x, y, z], n)).toBe(i); }
  }
});

test('packed: a fraction has 0 and 1 at its ends and even steps', () => {
  for (const n of [4, 5, 7, 8, 14]) for (let v = 0; v < 2 ** n; v += 1 + (n > 8 ? 37 : 0)) expect(num(packed, 'unorm', v * 2 ** 9, 9, n)).toBe(v / (2 ** n - 1));
  expect(num(packed, 'unorm', 0xf0000000, 28, 4)).toBe(1);
});
test('packed: the halves and the bytes of words', () => {
  for (let i = 0; i < 500; i++) {
    const a = word(), b = word(), h = new DataView(new ArrayBuffer(8)); h.setUint32(0, a, true); h.setUint32(4, b, true);
    expect(vec(packed, 'shorts2', a)).toEqual([h.getUint16(0, true), h.getUint16(2, true)]);
    expect(vec(packed, 'shorts3', a, b)).toEqual([0, 2, 4].map((o) => h.getUint16(o, true)));
    expect(vec(packed, 'bytes2', a, 0)).toEqual(bytes(a).slice(0, 2)); expect(vec(packed, 'bytes2', a, 16)).toEqual(bytes(a).slice(2));
  }
});
test('packed: Rgb565 has red above green above blue, and each of its words comes back', () => {
  expect(vec(packed, 'Rgb565_unpack', 0xf800)).toEqual([1, 0, 0]); expect(vec(packed, 'Rgb565_unpack', 0x07e0)).toEqual([0, 1, 0]); expect(vec(packed, 'Rgb565_unpack', 0x001f)).toEqual([0, 0, 1]);
  for (let w = 0; w < 65536; w++) if (num(packed, 'Rgb565_pack', packed!['Rgb565_unpack']!(w)) !== w) throw new Error(`word ${w}`);
  for (let g = 0; g < 64; g++) expect(vec(packed, 'Rgb565_unpack', ((g >> 1) << 11) + (g << 5) + (g & 31))).toEqual([(g >> 1) / 31, g / 63, (g & 31) / 31]);
  expect(vec(packed, 'Rgb565_unpack', 0xabcd07e0)).toEqual([0, 1, 0]);   // (what lies above the colour is not read)
});
test('packed: Rgb9e5 is the format of WebGPU, holds a light to a 512th of its strongest colour, and does not run over', () => {
  expect(num(packed, 'Rgb9e5_pack', [1, 1, 1])).toBe(0x84020100);   // 256 / 512 of 2^1 in each
  expect(num(packed, 'Rgb9e5_pack', [0, 0, 0])).toBe(0);
  for (let i = 0; i < 3000; i++) {
    const w = word(), scale = 2 ** ((w >>> 27) - 15 - 9);
    expect(vec(packed, 'Rgb9e5_unpack', w)).toEqual([w & 511, (w >>> 9) & 511, (w >>> 18) & 511].map((m) => m * scale));
    const c = [part(), part(), part()].map((x) => x * 2 ** (next() % 38 - 22)), top = Math.max(...c), back = vec(packed, 'Rgb9e5_unpack', packed!['Rgb9e5_pack']!(c));
    // (half a step of 1/512 of the strongest colour, or of the lowest exponent. gi keeps its weak lights in this format)
    if (top >= 1e-7) near(back, c, Math.max(top / 511, 2 ** -25)); else expect(back).toEqual([0, 0, 0]);
  }
  near(vec(packed, 'Rgb9e5_unpack', packed!['Rgb9e5_pack']!([1e9, -5, 511.9])), [59968, 0, 512], 64);
  expect(vec(packed, 'Rgb9e5_unpack', packed!['Rgb9e5_pack']!([511.9, 0, 3]))).toEqual([512, 0, 4]);   // (512 has no room in 9 bits: the exponent goes up by one)
});

test('octahedral: the axes, the folded corner, and each direction comes back', () => {
  for (const [n, e] of [[[0, 0, 1], [0, 0]], [[1, 0, 0], [1, 0]], [[0, -1, 0], [0, -1]]] as const) { near(vec(oct, 'Octahedral_encode', n), e); near(vec(oct, 'Octahedral_decode', e), n); }
  for (const e of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) near(vec(oct, 'Octahedral_decode', e), [0, 0, -1]);
  for (let i = 0; i < 2000; i++) { const n = unit(3), e = vec(oct, 'Octahedral_encode', n); expect(Math.max(...e.map(Math.abs))).toBeLessThanOrEqual(1 + 1e-12); near(vec(oct, 'Octahedral_decode', e), n, 1e-9); }
});
test('octahedral: two fields of a word hold a direction as well as their steps allow', () => {
  // half a step to both sides, in the middle of a face of the octahedron, where it lies nearest to the centre (1 / sqrt(3)): sqrt(18) / last
  const worst = (last: number): number => Math.sqrt(18) / last * 180 / Math.PI;
  for (const count of [5, 6, 8]) for (let i = 0; i < 1500; i++) {
    const n = unit(3), w = num(oct, 'Octahedral_pack', n, count) * 65536, back = vec(oct, 'Octahedral_unpack', w, 16, count);
    expect(Math.acos(Math.min(dot(n, back), 1)) * 180 / Math.PI).toBeLessThan(worst(2 ** count - 1));
  }
  // (bytes: 128 is 0, so the straight direction is exact, and the two places of the pair say the same)
  expect(vec(oct, 'Octahedral_fromBytes', 0x8080, 0)).toEqual([0, 0, 1]); near(vec(oct, 'Octahedral_fromBytes', 0x80ff0000, 16), [1, 0, 0]);
  for (let i = 0; i < 1500; i++) {
    const n = unit(3), [x, y] = vec(oct, 'Octahedral_encode', n).map((v) => Math.round(v * 127) + 128), w = x! + y! * 256;
    for (const back of [vec(oct, 'Octahedral_fromBytes', w, 0), vec(oct, 'Octahedral_fromBytes', w * 65536, 16)]) expect(Math.acos(Math.min(dot(n, back), 1)) * 180 / Math.PI).toBeLessThan(worst(254));
  }
});

test('disc: the places are a golden angle apart and even over the disc: their middle is its middle, and their mean square is half', () => {
  for (const n of [16, 24]) {
    let d = disc!['Disc_begin']!() as unknown, sum = [0, 0], square = 0, last = 0;
    for (let k = 0; k < n; k++) {
      const p = vec(disc, 'Disc_at', d, k, n), r = Math.hypot(...p), turn = Math.atan2(p[1]!, p[0]!);
      expect(r).toBeCloseTo(Math.sqrt((k + 0.5) / n), 6); if (k) expect(((turn - last) / (2 * Math.PI) + 2) % 1).toBeCloseTo((3 - Math.sqrt(5)) / 2, 6);
      sum = [sum[0]! + p[0]! / n, sum[1]! + p[1]! / n]; square += r * r / n; last = turn; d = disc!['Disc_next']!(d);
    }
    expect(square).toBeCloseTo(0.5, 6); expect(Math.hypot(...sum)).toBeLessThan(0.05);
  }
});

test('quat: known turns, and the turn of a matrix about any axis', () => {
  const quarter = turn('aboutY', Math.PI / 2);
  near(vec(quat, 'Quat_rotate', quarter, [0, 0, 1]), [1, 0, 0]); near(vec(quat, 'Quat_rotate', quarter, [1, 0, 0]), [0, 0, -1]); near(vec(quat, 'Quat_rotate', quarter, [0, 7, 0]), [0, 7, 0]);
  for (let i = 0; i < 1000; i++) {
    const [x, y, z] = unit(3) as [number, number, number], a = part() * 6.28, c = Math.cos(a), s = Math.sin(a), v = [part() * 9, part() * 9 - 4, part()];
    const rows = [[c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s], [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s], [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)]];
    near(vec(quat, 'Quat_rotate', turn('of', [x, y, z].map((k) => k * Math.sin(a / 2)).concat(Math.cos(a / 2))), v), rows.map((r) => dot(r, v)));
  }
});
test('quat: times is one turn after the other, inverse undoes it, fromUp stands +y up', () => {
  for (let i = 0; i < 1000; i++) {
    const a = turn('of', unit(4)), b = turn('of', unit(4)), v = [part() * 9, part() * 9 - 4, part()], up = unit(3);
    near(vec(quat, 'Quat_rotate', turn('times', a, b), v), vec(quat, 'Quat_rotate', a, vec(quat, 'Quat_rotate', b, v)));
    near(vec(quat, 'Quat_rotate', turn('inverse', a), vec(quat, 'Quat_rotate', a, v)), v);
    if (up[1]! < -0.99) continue;
    const lean = turn('fromUp', up);
    near(vec(quat, 'Quat_rotate', lean, [0, 1, 0]), up); near([Math.hypot(...lean.xyzw), lean.xyzw[1]!], [1, 0]);   // (the shortest: no turn about y)
  }
});
test('quat: a rotation in one word comes back, whichever of its numbers is the largest', () => {
  const seen = new Set<number>();
  for (let i = 0; i < 2000; i++) {
    let q = unit(4); const at = q.reduce((m, x, k) => Math.abs(x) > Math.abs(q[m]!) ? k : m, 0);
    if (q[at]! < 0) q = q.map((x) => -x);   // (the same turn)
    const [x, y, z] = q.filter((_, k) => k !== at).map((c) => Math.round((c / Math.SQRT2 + 0.5) * 1023)), w = (at * 2 ** 30 + z! * 2 ** 20 + y! * 2 ** 10 + x!) >>> 0;
    seen.add(at); near(turn('unpack', w).xyzw, q, 0.0025);
  }
  expect(seen.size).toBe(4);
});

test('random: murmur32 gives the published values of MurmurHash3, pcg32 those of PCG', () => {
  // (the hash of an empty text is the last step alone, of the seed)
  for (const [seed, hash] of [[0, 0], [1, 0x514e28b7], [0xffffffff, 0x81f16f39]] as const) expect(num(random, 'murmur32', seed)).toBe(hash);
  const M = 0xffffffffn;
  for (let i = 0; i < 1000; i++) {
    const x = word(), s = (BigInt(x) * 747796405n + 2891336453n) & M, o = (((s >> ((s >> 28n) + 4n)) ^ s) * 277803737n) & M;
    expect(num(random, 'pcg32', x)).toBe(Number((o >> 22n) ^ o));
  }
});
test('random: no two words share a hash, and one bit of a word moves half of the bits', () => {
  for (const f of ['pcg32', 'murmur32']) {
    const seen = new Set<number>(); for (let x = 0; x < 50000; x++) seen.add(num(random, f, x)); expect(seen.size).toBe(50000);
    let moved = 0; for (let i = 0; i < 4000; i++) { const x = word(); moved += [...binary((num(random, f, x) ^ num(random, f, (x ^ (1 << (i % 32))) >>> 0)) >>> 0)].filter((c) => c === '1').length; }
    expect(Math.abs(moved / 4000 - 16)).toBeLessThan(0.3);
  }
});
test('random: each number is in its range and lies in all parts of it alike', () => {
  const even = (xs: number[], lo: number, hi: number): void => {
    const share = new Array<number>(10).fill(0);
    for (const x of xs) { expect(x).toBeGreaterThanOrEqual(lo); expect(x).toBeLessThanOrEqual(hi); share[Math.min(Math.floor((x - lo) / (hi - lo) * 10), 9)]! += 10 / xs.length; }
    for (const s of share) expect(Math.abs(s - 1)).toBeLessThan(0.12);
  };
  const N = 20000, k = Array.from({ length: N }, (_, i) => i), cell = (i: number): number[] => [i % 150, Math.floor(i / 150)], room = (i: number): number[] => [i % 27, Math.floor(i / 27) % 27, Math.floor(i / 729)];
  even(k.map((i) => num(random, 'randomOf', i)), 0, 1); expect(Math.max(...k.map((i) => num(random, 'randomOf', i)))).toBeLessThan(1);
  even(k.map((i) => num(random, 'randomAt', cell(i))), 0, 1); even(k.map((i) => num(random, 'randomAt3', room(i))), 0, 1);
  const c = k.map((i) => vec(random, 'randomVec3', room(i))); for (const a of [0, 1, 2]) even(c.map((v) => v[a]!), -1, 1);
  const p = k.map((i) => vec(random, 'murmurPair', i, 3)); for (const a of [0, 1]) even(p.map((v) => v[a]! / 2 ** 32), 0, 1);
  expect(vec(random, 'murmurPair', 77, 4)).not.toEqual(vec(random, 'murmurPair', 77, 3));
});

test('noise: eased and eased5 go from 0 to 1, level at the ends, and take a vector part by part', () => {
  const h = 1e-4;
  for (const f of ['level', 'smooth']) {
    near([num(ease, f, 0), num(ease, f, 0.5), num(ease, f, 1)], [0, 0.5, 1]);
    for (const x of [0, 1]) expect(Math.abs(num(ease, f, x + h) - num(ease, f, x - h)) / (2 * h)).toBeLessThan(1e-6);
    for (let x = 0; x < 1; x += 0.05) expect(num(ease, f, x + 0.05)).toBeGreaterThan(num(ease, f, x));
  }
  const bend = (f: string): number => Math.abs(num(ease, f, h) - 2 * num(ease, f, 0) + num(ease, f, -h)) / (h * h);
  expect(bend('smooth')).toBeLessThan(0.02); expect(bend('level')).toBeGreaterThan(5);
  expect(vec(ease, 'level3', [0.1, 0.4, 0.8])).toEqual([0.1, 0.4, 0.8].map((x) => num(ease, 'level', x))); expect(vec(ease, 'smooth2', [0.1, 0.8])).toEqual([0.1, 0.8].map((x) => num(ease, 'smooth', x)));
});
test('noise: a value noise has the random numbers at the whole places, their mean in the middle, and no step', () => {
  const mean = (f: string, at: number[][]): number => at.reduce((s, p) => s + num(random, f, p), 0) / at.length, two = [0, 1];
  for (let i = 0; i < 200; i++) {
    const x = next() % 300, y = next() % 300, z = next() % 300, square = two.flatMap((a) => two.map((b) => [x + a, y + b])), cube = square.flatMap(([a, b]) => two.map((c) => [a!, b!, z + c]));
    near([num(noise, 'valueNoise', [x, y]), num(noise, 'valueNoise', [x + 0.5, y + 0.5])], [num(random, 'randomAt', [x, y]), mean('randomAt', square)]);
    near([num(noise, 'valueNoise3', [x, y, z]), num(noise, 'valueNoise3', [x + 0.5, y + 0.5, z + 0.5])], [num(random, 'randomAt3', [x, y, z]), mean('randomAt3', cube)]);
    const t = part(); near([num(noise, 'valueNoise', [x + 1 - 1e-7, y + t]), num(noise, 'valueNoise3', [x + t, y + 1 - 1e-7, z + t])], [num(noise, 'valueNoise', [x + 1, y + t]), num(noise, 'valueNoise3', [x + t, y + 1, z + t])], 1e-6);
  }
});
test('noise: each 3 x 3 pixels of the interleaved noise hold low and high numbers, another set with each turn', () => {
  for (let i = 0; i < 300; i++) {
    const x = next() % 1900 + 0.5, y = next() % 1000 + 0.5, turned = part(), nine = [0, 1, 2].flatMap((a) => [0, 1, 2].map((b) => num(noise, 'interleaved', [x + a, y + b], turned)));
    expect(Math.abs(nine.reduce((s, n) => s + n, 0) / 9 - 0.5)).toBeLessThan(0.12); expect(Math.min(...nine)).toBeGreaterThanOrEqual(0); expect(Math.max(...nine)).toBeLessThan(1);
    expect(Math.max(...nine) - Math.min(...nine)).toBeGreaterThan(0.6);
    near(vec(noise, 'interleaved3', [x, y], turned), [0, 0.35, 0.7].map((o) => (nine[0]! + o) % 1), 1e-9);
  }
});

test('quarters: four places a quarter turn apart, and spread over a parallelogram none lies before another along a side', () => {
  type Four = { x: number[]; y: number[] };
  const of = (p: number[]): Four => quarters!['Quarters_of']!(p) as Four, over = (q: Four, a: number[], b: number[], mirrored: boolean): Four => quarters!['Quarters_over']!(q, a, b, mirrored) as Four;
  for (let k = 0; k < 50; k++) {
    const p = [part() * 4 - 2, part() * 4 - 2] as [number, number], q = of(p), has = (x: number, y: number): boolean => [0, 1, 2, 3].some((i) => q.x[i] === x && q.y[i] === y);
    expect(has(p[0], p[1]) && has(-p[1], p[0]) && has(-p[0], -p[1]) && has(p[1], -p[0])).toBe(true);
    // places 0 and 1 lie across from each other, and 2 and 3 do
    expect([q.x[0]! + q.x[1]!, q.y[0]! + q.y[1]!, q.x[2]! + q.x[3]!, q.y[2]! + q.y[3]!]).toEqual([0, 0, 0, 0]);
  }
  const eighths = (v: number[]): number[] => [...v].sort((a, b) => a - b), all = [-0.375, -0.125, 0.125, 0.375], none = of([0, 0]), sets = [false, true].map((t) => over(none, [1, 0], [0, 1], t));
  for (const q of sets) { expect(eighths(q.x)).toEqual(all); expect(eighths(q.y)).toEqual(all); }
  expect(new Set(sets.flatMap((q) => q.x.map((x, i) => `${x} ${q.y[i]}`))).size).toBe(8);
  const at = of([1, 0.5]), moved = over(at, [2, 1], [-1, 3], true), flat = sets[1]!;
  near(moved.x, at.x.map((x, i) => x + 2 * flat.x[i]! - flat.y[i]!)); near(moved.y, at.y.map((y, i) => y + flat.x[i]! + 3 * flat.y[i]!));
});

test('spline: Catmull-Rom passes through the samples and is exact for a parabola, its slope too', () => {
  expect(vec(spline, 'catmullRom', 0)).toEqual([0, 1, 0, 0]); expect(vec(spline, 'catmullRom', 1)).toEqual([0, 0, 1, 0]);
  for (let t = 0; t <= 1; t += 0.05) {
    const w = vec(spline, 'catmullRom', t), s = vec(spline, 'catmullRomSlope', t), y = [-1, 0, 1, 2].map((x) => 3 * x * x - 5 * x + 2);
    near([dot(w, [1, 1, 1, 1]), dot(s, [1, 1, 1, 1]), dot(w, y), dot(s, y)], [1, 0, 3 * t * t - 5 * t + 2, 6 * t - 5]);
  }
});
test('spline: four filtered reads at the taps are the cubic B-spline over sixteen texels', () => {
  const S = 16, map = Array.from({ length: S * S }, part), texel = (x: number, y: number): number => map[y * S + x]!;
  const linear = (x: number, y: number): number => { const i = Math.floor(x - 0.5), j = Math.floor(y - 0.5), f = x - 0.5 - i, g = y - 0.5 - j; return (texel(i, j) * (1 - f) + texel(i + 1, j) * f) * (1 - g) + (texel(i, j + 1) * (1 - f) + texel(i + 1, j + 1) * f) * g; };
  const b = (d: number): number => { const a = Math.abs(d); return a < 1 ? 2 / 3 - a * a + a * a * a / 2 : a < 2 ? (2 - a) ** 3 / 6 : 0; };
  for (let i = 0; i < 500; i++) {
    const x = 3 + part() * 10, y = 3 + part() * 10, t = spline!['Taps_bSpline']!([x / S, y / S], S) as { p: number[]; w: number[] };
    let sum = 0; for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) sum += texel(u, v) * b(u + 0.5 - x) * b(v + 0.5 - y);
    const [x0, y0, x1, y1] = t.p.map((k) => k * S) as [number, number, number, number], read = [linear(x0, y0), linear(x1, y0), linear(x0, y1), linear(x1, y1)];
    near([dot(t.w, read), dot(t.w, [1, 1, 1, 1])], [sum, 1]);
    const [p0, p1, share] = vec(spline, 'Taps_bSplineAxis', x) as [number, number, number]; near([p0, p1, share], [x0, x1, t.w[0]! + t.w[2]!]);
  }
});

test('each function gives what the shaders had at commit 738348b, before they shared it', () => {
  const was = JSON.parse(readFileSync('src/units/shader-math.values.json', 'utf8')) as Record<string, [unknown[], unknown][]>;
  const { level3, smooth3 } = ease, all = Object.assign({ level3, smooth3 }, bit, disc, noise, oct, packed, quat, quarters, random, spline) as Lib;
  const flat = (x: unknown): number[] => typeof x === 'number' ? [x] : Object.values(x as object).flatMap(flat);
  for (const [f, rows] of Object.entries(was)) for (const [args, out] of rows) {
    const now = flat(all[f]!(...args)), then = flat(out);
    // To the last bit: another order of the float operations is another number for some of the rows. (+ 0: a zero has no sign in the
    // table.) sin and cos may differ in the last bit from one machine to the next, and only aboutY has them.
    if (f === 'Quat_aboutY') near(now, then, 1e-15); else expect([f, args, now.map((x) => x + 0)]).toEqual([f, args, then]);
  }
  // each function of the folder is in the table, but the ones that a test above holds alone
  const own = Object.keys(all).filter((f) => !(f in was)).sort();
  expect(own).toEqual(['Disc_at', 'Disc_begin', 'Disc_eighth', 'Disc_next', 'Disc_quarter', 'Disc_turned', 'Disc_within', 'Quarters_of', 'Quarters_over', 'Quat_of', 'bits', 'eased_vec2', 'eased_vec3', 'hasBit', 'interleaved', 'uniform', 'wound']);
});
