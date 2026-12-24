import { describe, expect, test } from 'bun:test';
import { BLOCK, BLOCK_MAX, countOf, pieceOf, pushBlocks, putBlocks, scanPages, type TablePage } from './blocks.ts';

const REC = 16, K = 935;
/** a page of clusters: own sphere and error, parent sphere and error, child page, part, flags, level */
type Rec = { own: number[]; oe: number; par: number[]; pe: number; child?: number; part?: number; flags?: number; level?: number };
function page(slot: number, recs: Rec[]): TablePage {
  const rec = new Uint32Array(recs.length * REC), F = new Float32Array(rec.buffer), box = new Float32Array(recs.length * 8);
  recs.forEach((r, i) => {
    F.set([...r.own, r.oe, ...r.par, r.pe], i * REC); rec[i * REC + 10] = r.child ?? 0xffffffff; rec[i * REC + 13] = ((r.part ?? 0) << 16) | ((r.flags ?? 0) << 24); rec[i * REC + 14] = r.level ?? 0;
    box.set([r.own[0]!, r.own[1]!, r.own[2]!, 0, r.own[3]! / 2, r.own[3]! / 2, r.own[3]! / 2, 0], i * 8);
  });
  return { slot, rec, box };
}
const F = new Float32Array(1), U = new Uint32Array(F.buffer), f = (w: number): number => { U[0] = w; return F[0]!; };
let seed = 5; const R = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;

describe('pushBlocks', () => {
  test('every cluster of the parts asked for is in one block, of its own part, level and kind', () => {
    const p = page(3, Array.from({ length: 90 }, (_, i) => ({ own: [R(), R(), R(), 0.1], oe: i % 3 ? 0.01 : 0, par: [0, 0, 0, 1], pe: 0.05, child: 0, part: i % 2, level: i % 3, flags: i % 5 ? 0 : 1 })));
    const out: number[] = [7], [at, n] = pushBlocks(out, [p], (k) => k === 1, (g) => ({ g, usable: true })), seen: number[] = [];
    expect(at).toBe(1); expect(out[0]).toBe(7);
    for (let b = 0; b < n; b++) {
      const o = at + b * BLOCK, list = out.slice(out[o]!, out[o]! + out[o + 1]!); expect(list.length).toBeLessThanOrEqual(BLOCK_MAX); seen.push(...list);
      const kinds = new Set(list.map((e) => { const c = e & 255; return `${p.rec[c * REC + 14]}|${(p.rec[c * REC + 13]! >>> 24) & 3}`; })); expect(kinds.size).toBe(1);
      expect(list.every((e) => e >> 8 === 3 && (p.rec[(e & 255) * REC + 13]! >>> 16) === 1 + ((p.rec[(e & 255) * REC + 13]! >>> 24) << 8))).toBe(true);
    }
    expect(seen.length).toBe(45); expect(new Set(seen).size).toBe(45);
  });

  test('a block left out holds no cluster that the cut draws (random eyes and errors)', () => {
    const recs: Rec[] = Array.from({ length: 128 }, (_, i) => { const l = i % 4, own = [R() * 4, R() * 9, R() * 4, 0.3 + R()], oe = l ? 0.004 * 4 ** l * (1 + R()) : 0; return { own, oe, par: [own[0]! + 0.1, own[1]!, own[2]!, own[3]! + 1], pe: i % 31 ? oe * (1.5 + 3 * R()) + 0.004 : 1e38, child: l ? i % 7 : undefined, level: l } as Rec; });
    const p = page(0, recs), usable = (g: number): boolean => g !== 3, out: number[] = [], [at, n] = pushBlocks(out, [p], () => true, (g) => ({ g, usable: usable(g) }));
    let left = 0;
    for (let t = 0; t < 400; t++) {
      const d = 0.2 * 1000 ** R(), a = R() * 6.28, eye = [2 + d * Math.cos(a), 4 + d * (R() - 0.5), 2 + d * Math.sin(a)], s = 0.7 + R(), dist = (c: number[]) => Math.hypot(eye[0]! - c[0]! * s, eye[1]! - c[1]! * s, eye[2]! - c[2]! * s);
      for (let b = 0; b < n; b++) {
        const o = at + b * BLOCK, D = dist([f(out[o + 10]!), f(out[o + 11]!), f(out[o + 12]!)]);
        const fine = f(out[o + 2]!) * s * K <= Math.max(D - f(out[o + 3]!) * s, 1e-4), coarse = f(out[o + 4]!) * s * K > D + f(out[o + 5]!) * s;
        if (!fine && !coarse) continue; left++;
        for (const e of out.slice(out[o]!, out[o]! + out[o + 1]!)) {
          const r = recs[e & 255]!, pp = r.pe * s * K / Math.max(dist(r.par) - r.par[3]! * s, 1e-4), po = r.oe * s * K / Math.max(dist(r.own) - r.own[3]! * s, 1e-4), kids = r.oe > 0 && usable(r.child ?? 3);
          expect(pp > 1 && !(kids && po > 1)).toBe(false);
        }
      }
    }
    expect(left).toBeGreaterThan(100);
  });

  test("a block names its children's pages once, and none while a cluster has no usable children", () => {
    const p = page(0, [1, 1, 2].map((child) => ({ own: [0, 0, 0, 1], oe: 0.1, par: [0, 0, 0, 2], pe: 0.4, child, level: 1 }))), out: number[] = [];
    const [at] = pushBlocks(out, [p], () => true, (k) => ({ g: 100 + k, usable: true })); expect(out.slice(out[at + 8]!, out[at + 8]! + out[at + 9]!)).toEqual([101, 102]); expect(f(out[at + 4]!)).toBeGreaterThan(0.09);
    const o2: number[] = [], [a2] = pushBlocks(o2, [p], () => true, (k) => ({ g: 100 + k, usable: k !== 2 })); expect(f(o2[a2 + 4]!)).toBe(0);
  });
});

describe('pieces', () => {
  test('a piece laid at a place of the table equals the blocks made there', () => {
    const recs: Rec[] = Array.from({ length: 200 }, (_, i) => ({ own: [R() * 4, R() * 9, R() * 4, 0.3], oe: i % 5 ? 0.02 : 0, par: [0, 0, 0, 1], pe: 0.2, child: i % 9, part: i % 3, level: i % 4, flags: i % 7 ? 0 : 1 }));
    const pages = [page(5, recs.slice(0, 100)), page(9, recs.slice(100))], of = (p: number): boolean => p !== 1, child = (g: number) => ({ g: 40 + g, usable: g !== 3 }), s = scanPages(pages), p = pieceOf(s, of, child);
    const out: number[] = [1, 2, 3], [at, n] = pushBlocks(out, pages, of, child), table = new Uint32Array(3 + p.words.length); table.set([1, 2, 3]); putBlocks(table, 3, p);
    expect([...table]).toEqual(out); expect(at).toBe(3); expect(p.blocks).toBe(n); expect(p.clusters).toBe(countOf(s, of)); expect(p.clusters).toBe(recs.filter((r) => r.part !== 1).length);
    expect(s.kinds.get(0)).toBe(3);
  });
});
