// The error of the indirect light on the ground of a made wood, by the shader's own code on the CPU (tools/gi/kernels.ts): with the 32 ways that a
// cell keeps, with the other ways that it looks along at rest, and against many more ways than those.
// Verifies: Design 0113.10
import { expect, test } from 'bun:test';
import { leaves, lightOf, MANY, pictureOf, plate, SIDE, SIZE, wall, type Light, type V3 } from '../../tools/gi/kernels.ts';
import { FEW, LOOKS, SETS, SPELL } from '../../tools/gi/rules.ts';
import { random } from '../../tools/gi/world.ts';

const LEAF = [0.07, 0.12, 0.03] as const, SOIL = [0.16, 0.12, 0.08] as const, ROCK = [0.5, 0.5, 0.5] as const;
/** crowns: clumps of leaves from 5 to 15 m over the ground, with holes between them */
function crowns(seed: number): (x: number, y: number, z: number) => boolean {
  const R = random(seed), at = new Map<number, number[][]>(), key = (x: number, y: number, z: number): number => ((Math.floor(x / 2) + 99) * 256 + Math.floor(y / 2) + 99) * 256 + Math.floor(z / 2) + 99;
  for (let x = -66; x < 66; x += 5) for (let z = -66; z < 66; z += 5) { if (R() < 0.1) continue; const a = x + R() * 5, b = z + R() * 5, h = 9 + R() * 4;
    for (let k = 0; k < 40; k++) { const r = Math.sqrt(R()) * 3.2, f = R() * 6.283, c = [a + r * Math.cos(f), h - 2 + (R() - 0.3) * 5 * (1 - r / 5), b + r * Math.sin(f), 0.45 + R() * 0.6];
      for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) for (const l of [-1, 0, 1]) { const q = key(c[0]! + i * c[3]!, c[1]! + j * c[3]!, c[2]! + l * c[3]!), list = at.get(q) ?? []; at.set(q, list); if (!list.includes(c)) list.push(c); } } }
  return (x, y, z) => (at.get(key(x, y, z)) ?? []).some((c) => (c[0]! - x) ** 2 + (c[1]! - y) ** 2 + (c[2]! - z) ** 2 < c[3]! ** 2);
}
/** the ground and the crowns as voxels of both volumes */
function wood(seed: number): (lv: number, x: number, y: number, z: number) => number {
  const full = crowns(seed);
  return (lv, x, y, z) => { if (y === -1) return wall([0, 1, 0], SOIL, 0.45); const v = SIDE[lv]!; if (y * v < 4 || y * v > 17) return 0; const n = 2; let k = 0;
    for (let i = 0; i < n ** 3; i++) if (full((x + (i % n + 0.5) / n) * v, (y + (Math.floor(i / n) % n + 0.5) / n) * v, (z + (Math.floor(i / n / n) + 0.5) / n) * v)) k++; return k ? leaves(k / n ** 3 * v * 1.6, LEAF) : 0; };
}
/** the four blocks of volume lv round (0, 0) on the ground */
const middle = (lv: number): number[] => [0, 7].flatMap((x) => [0, 7].map((z) => lv * 256 + z * 32 + x));
/** the standard deviation of a / b, over its mean */
const error = (a: readonly number[], b: readonly number[]): number => { const r = a.map((x, i) => x / b[i]!), m = r.reduce((s, x) => s + x, 0) / r.length; return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / r.length) / m; };

/** how much the slope of the light bends within an eighth of a cell, along lines over the ground, over the mean light: this is what shows the cells */
function bend(l: Light, lv: number): number {
  const c = SIDE[lv]! * 2, h = 1 / 8; let s = 0, m = 0, n = 0;
  for (let x = -5; x < 5; x++) for (let z = -5.5; z < 6; z++) {
    const v = Array.from({ length: 11 }, (_, i) => l.read(lv, [(x + (i - 1) * h) * c, 0.02, z * c])); let top = 0;
    for (let i = 1; i < 10; i++) top = Math.max(top, Math.abs(v[i - 1]! - 2 * v[i]! + v[i + 1]!) / h); s += top * top; m += v[5]!; n++;
  }
  return Math.sqrt(s / n) / (m / n);
}

/** all sets of other ways for every cell, and the light goes to what they say */
const finest = (l: Light): void => { for (let k = 0; k < SETS[1]; k++) { const its = l.own.filter((i) => l.cells[i]! >>> 31 && k < SETS[i >> 17]!); l.list.set(its); l.finer(its.length); } l.step(1); };
/** The ground in a picture: where, and in which volume the draws read its light. Then the cells that such a read takes from, with those round them */
function groundOf(p: ReturnType<typeof pictureOf>, l: Light): { at: V3[]; lv: number[]; cells: number[] } {
  const at: V3[] = [], lv: number[] = [], cells = new Set<number>(), its = new Set(l.own);
  for (let y = 1; y < SIZE[1]; y += 5) for (let x = 1; x < SIZE[0]; x += 5) {
    const z = p.away(x, y), d = p.way(x, y), q = [0, 1, 2].map((k) => p.at[k]! + d[k]! * z) as unknown as V3, far = Math.max(Math.abs(q[0]), Math.abs(q[2])); if (z > 100 || Math.abs(q[1]) > 0.01 || (far > 2.4 && far < 4.6) || far > 6.5) continue; at.push(q); lv.push(+(far > 4));
    const c = far > 4 ? 2 : 0.5, g = q.map((v, k) => Math.floor((v + (k === 1 ? 0.6 * c : 0)) / c - 0.5)); for (let k = 0; k < 64; k++) { const i = l.fns['cellAt']!(+(far > 4), [g[0]! - 1 + (k & 3), g[1]! - 1 + (k >> 2 & 3), g[2]! - 1 + (k >> 4)]) as number; if (its.has(i)) cells.add(i); }
  }
  return { at, lv, cells: [...cells] };
}

test('the light on the ground that a picture shows is within 7 % at rest in both volumes, also under a low sun, and the work follows the picture', () => {
  const l = lightOf(wood(3), [...middle(0), ...middle(1)]); l.trace(); l.lamps(); const sun = l.lamp.slice(); l.gather(); l.spread(); const rough = [bend(l, 0), bend(l, 1)];
  const p = pictureOf([0.3, 3.6, -10], [0.3, 0, 2], (e, d) => (d[1] < 0 ? -e[1] / d[1] : 1e9), 1.1), G = groundOf(p, l), light = (): number[] => { l.gather(G.cells); l.spread(0.8, G.cells); return G.at.map((q, k) => l.read(G.lv[k]!, q)); }, before = light();
  // looks of 6 frames, as the plan has them (giplan.shade.ts), at 350 cells a frame: so many a dense wood takes from an RTX 2080
  let sets = 0, looks = 0; for (let n = FEW; n >= FEW && looks < LOOKS; looks++) { n = Math.min(l.look(p, 350 * SPELL, [(0.5 + looks * 0.755) % 1, (0.5 + looks * 0.57) % 1]), 350 * SPELL); if (n >= FEW) { l.finer(n); sets += n; } } l.step(1); const after = light();
  // (the sets that a cell took under one sun hold under the next)
  l.u.sun = [0.8, 0.35, 0.48, 0]; l.lamps(); const low = l.lamp.slice(), later = light(); expect(low).not.toEqual(sun);
  // every cell of the blocks gets all its sets
  l.lamp.set(sun); l.done.fill(0); for (const i of l.own) l.more[i] = [0, 0]; finest(l); const every = light(); l.gather(); l.spread(); const smooth = [bend(l, 0), bend(l, 1)], open = l.own.filter((i) => l.cells[i]! >>> 31).reduce((n, i) => n + SETS[i >> 17]!, 0);
  const [here, there] = l.truth([sun, low], G.cells).map((w) => { l.set(w, G.cells); l.spread(0.8, G.cells); return G.at.map((q, k) => l.read(G.lv[k]!, q)); });
  for (const lv of [0, 1]) {
    const of = (a: readonly number[], b: readonly number[]): number => error(a.filter((_, k) => G.lv[k] === lv), b.filter((_, k) => G.lv[k] === lv)), was = of(before, here!), is = of(after, here!), next = of(later, there!), all = of(every, here!);
    if (process.env['SHOW']) console.log(`cells of ${SIDE[lv]! * 2} m, ${G.lv.filter((x) => x === lv).length} places: ${(was * 100).toFixed(1)} % with 32 ways, ${(is * 100).toFixed(1)} % after ${looks} looks and ${sets} sets, ${(all * 100).toFixed(1)} % with the ${open} sets of all, ${(next * 100).toFixed(1)} % under another sun, against ${MANY * 32}. The bends at the cells ${rough[lv]!.toFixed(3)}, then ${smooth[lv]!.toFixed(3)}`);
    expect(was).toBeGreaterThan(0.08); expect(is).toBeLessThan(0.07); expect(next).toBeLessThan(0.07); expect(is).toBeLessThan(all + 0.01); expect(smooth[lv]!).toBeLessThan(rough[lv]! * 0.7);
  }
  expect(looks).toBeLessThan(LOOKS);
}, 60000);

test('a look finds the cells that the draws read in the picture, the most read first, and no others', () => {
  // the ground, and a wall of the plane x = 3 that stands on it. The rest of the volumes is as open, and out of the picture
  const l = lightOf((lv, x, y) => (y === -1 ? wall([0, 1, 0], ROCK, 0.45) : y >= 0 && (x + 0.5) * SIDE[lv]! > 3 ? wall([-1, 0, 0], ROCK) : 0), [...middle(0), ...middle(1)]); l.trace();
  const p = pictureOf([-2, 1.7, 0.5], [2.6, 0.4, 0.5], (e, d) => Math.min(d[1] < 0 ? -e[1] / d[1] : 1e9, d[0] > 0 ? (3 - e[0]) / d[0] : 1e9)), its = new Set(l.own);
  // the reads of the draws, reckoned here from the surfaces: the 8 cells round a place 0.6 of a cell off the surface
  const reads = new Map<number, number>(), next = new Set<number>(), D = [-1, 0, 1]; for (let y = 1; y < SIZE[1]; y += 2) for (let x = 1; x < SIZE[0]; x += 2) {
    const z = p.away(x, y), d = p.way(x, y), q = p.at.map((v, k) => v + d[k]! * z), up = q[1]! < 0.001, far = Math.max(Math.abs(q[0]!), Math.abs(q[2]!)), lv = far < 15 ? 0 : 1; if (lv) continue;
    const g = q.map((v, k) => (v + (k === (up ? 1 : 0) ? (up ? 0.3 : -0.3) : 0)) / 0.5 - 0.5), i = g.map(Math.floor); for (let k = 0; k < 8; k++) { const o = [k & 1, k >> 1 & 1, k >> 2], w = o.reduce((s, b, n) => s * (b ? g[n]! - i[n]! : 1 - g[n]! + i[n]!), 1), c = o.map((b, n) => i[n]! + b), at = (e: number[]): number => l.fns['cellAt']!(0, e) as number; reads.set(at(c), (reads.get(at(c)) ?? 0) + w); for (const a of D) for (const b of D) for (const e of D) next.add(at([c[0]! + a, c[1]! + b, c[2]! + e])); }
  }
  const n = l.look(p, 20000), found = [...l.list.subarray(0, n)], fine = found.filter((i) => i < 1 << 17); expect(n).toBeGreaterThan(200); expect(new Set(found).size).toBe(n); expect(fine.filter((i) => !next.has(i))).toEqual([]); expect(l.own.some((i) => l.reads[i]! > 0)).toBe(false);
  const much = [...reads].filter(([i, w]) => w > 2 && its.has(i) && l.cells[i]! >>> 31).map(([i]) => i), on = new Set(found); expect(much.length).toBeGreaterThan(100); expect(much.filter((i) => !on.has(i))).toEqual([]);
  // with little room only the most read ones, and never many more than fit
  const few = l.look(p, 60), mean = (a: readonly number[]): number => a.reduce((s, i) => s + (reads.get(i) ?? 0), 0) / a.length; expect(few).toBeGreaterThan(20); expect(few).toBeLessThan(100); expect(mean([...l.list.subarray(0, few)])).toBeGreaterThan(1.4 * mean(found));
  // a cell with all its sets is on no list, and a cell with some waits behind one that has none
  for (const i of found) l.done[i] = SETS[i >> 17]!; expect(l.look(p, 20000)).toBe(0); const rank = l.see['rankOf'] as (r: number, s: number, lv: number) => number; for (const lv of [0, 1]) for (let s = 1; s < SETS[lv]!; s++) expect(rank(3, s, lv)).toBeLessThan(rank(3, s - 1, lv)); expect(rank(6, 0, 0)).toBe(rank(3, 0, 0) + 2); expect(rank(3, SETS[1], 1)).toBe(0);
}, 30000);

test('a wall lets as little light through as the guide says', () => {
  // a closed room of 4 m under the open sky, of walls that are so many voxels thick
  for (const [thick, most] of [[1, 0.4], [2, 0.03], [4, 0.002]] as const) {
    const l = lightOf((lv, x, y, z) => { const v = SIDE[lv]!, a = (x + 0.5) * v, b = (y + 0.5) * v, c = (z + 0.5) * v, far = Math.max(Math.abs(a), Math.abs(c), b), deep = lv ? 1 : thick * 0.25; if (y === -1) return wall([0, 1, 0], ROCK, 0.45); if (y < 0 || far < 2 || far > 2 + deep) return 0;
      // (the inner half of the wall looks in and the outer half out. A wall of one voxel looks both ways)
      if (lv || thick === 1) return plate(ROCK); const k = far < 2 + deep / 2 ? -1 : 1; return wall(b === far ? [0, k, 0] : Math.abs(a) === far ? [k * Math.sign(a), 0, 0] : [0, 0, k * Math.sign(c)], ROCK); }, middle(0), 6);
    l.trace(); l.lamps(); l.gather(); finest(l); l.spread(); const open = l.read(0, [3.6, 0.02, 0.1]);
    let through = 0; for (let i = 0; i < 16; i++) through = Math.max(through, l.read(0, [1.98, 0.3 + i * 0.1, 0.13 * i - 1], [-1, 0, 0]) / open, l.read(0, [1.9 - i * 0.05, 0.02, 0.1 * i]) / open);
    if (process.env['SHOW']) console.log(`a wall of ${thick * 0.25} m: ${(through * 100).toFixed(2)} % of the light outside`); expect(through).toBeLessThan(most);
  }
}, 60000);

