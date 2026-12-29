// Filters over time of the sun's share at one place, for the page of tools/sun. Each place here keeps its own history, with no camera and no error of
// a reprojection. So a filter on the screen is at best as calm as these.
export interface Way { readonly name: string; /** which input it takes: the soft filter of four maps, its first four reads, one map whose grid lies elsewhere each frame */ readonly of: 'soft' | 'one' | 'first'; make(n: number): (a: Float32Array, levels: number) => Float32Array }

const mean = (share: number) => (n: number) => { let y: Float32Array | null = null; return (a: Float32Array) => { y ??= a.slice(); for (let i = 0; i < n; i++) y[i]! += share * (a[i]! - y[i]!); return y; }; };
/** the mean of the last k pictures */
const box = (k: number) => (n: number) => { const last: Float32Array[] = []; return (a: Float32Array) => { last.push(a); if (last.length > k) last.shift(); const y = new Float32Array(n); for (const l of last) for (let i = 0; i < n; i++) y[i]! += l[i]! / last.length; return y; }; };
/** it goes to the new value by at most `most` levels a frame */
const slope = (most: number) => (n: number) => { let y: Float32Array | null = null; return (a: Float32Array, levels: number) => { y ??= a.slice(); const m = most / levels; for (let i = 0; i < n; i++) y[i]! += Math.min(Math.max(a[i]! - y[i]!, -m), m); return y; }; };
/** a mean over time whose history is held to the values round the place, as a temporal filter of a picture does: `sigmas` of 3 x 3 places */
const held = (share: number, sigmas: number) => (n: number) => {
  const w = Math.sqrt(n); let y: Float32Array | null = null;
  return (a: Float32Array) => {
    y ??= a.slice(); const o = new Float32Array(n);
    for (let r = 0; r < w; r++) for (let c = 0; c < w; c++) {
      let s = 0, q = 0; for (let v = -1; v < 2; v++) for (let u = -1; u < 2; u++) { const x = a[Math.min(Math.max(r + v, 0), w - 1) * w + Math.min(Math.max(c + u, 0), w - 1)]!; s += x; q += x * x; }
      s /= 9; const d = Math.sqrt(Math.max(q / 9 - s * s, 0)) * sigmas + 0.01, i = r * w + c, h = Math.min(Math.max(y[i]!, s - d), s + d); o[i] = h + share * (a[i]! - h);
    }
    return y = o;
  };
};
export const WAYS: readonly Way[] = [
  { name: 'none', of: 'soft', make: mean(1) },
  ...[0.6, 0.5, 0.4, 0.2, 0.07].map((s): Way => ({ name: `mean ${s}`, of: 'soft', make: mean(s) })),
  ...[0.5, 0.4].map((s): Way => ({ name: `four reads, mean ${s}`, of: 'first', make: mean(s) })),
  ...[0.32, 0.2].map((s): Way => ({ name: `one map, mean ${s}`, of: 'one', make: mean(s) })),
  ...[7, 10].map((k): Way => ({ name: `one map, ${k} frames`, of: 'one', make: box(k) })),
  { name: 'soft, 4 frames', of: 'soft', make: box(4) },
  { name: 'at most 15 a frame', of: 'soft', make: slope(15) },
  { name: 'mean 0.1, held 1', of: 'soft', make: held(0.1, 1) }, { name: 'mean 0.1, held 3', of: 'soft', make: held(0.1, 3) },
];
/** the frames until 90 % of a sudden change by `levels` is there. The soft filter itself takes four frames, a quarter in each */
export function frames90(way: Way, levels: number): number { if (way.name.includes('held')) return NaN; const f = way.make(1), four = way.of !== 'one'; for (let k = 0; k < 40; k++) f(new Float32Array(1), levels); for (let k = 1; k < 200; k++) if (f(Float32Array.of(four ? Math.min(k / 4, 1) : 1), levels)[0]! >= 0.9 - 1e-6) return k; return 200; }
