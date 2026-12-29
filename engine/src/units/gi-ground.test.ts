// The error of the indirect light on the ground of a made wood, by the shader's own code on the CPU (tools/gi/kernels.ts): with the 32 ways that a
// cell keeps, with the other ways that it looks along at rest, and against many more ways than those.
// Verifies: Design 0113.10
import { expect, test } from 'bun:test';
import { leaves, lightOf, MANY, plate, SIDE, wall, type Light } from '../../tools/gi/kernels.ts';
import { SETS } from '../../tools/gi/rules.ts';
import { random } from '../../tools/gi/world.ts';

const LEAF = [0.07, 0.12, 0.03] as const, SOIL = [0.16, 0.12, 0.08] as const, ROCK = [0.5, 0.5, 0.5] as const;
/** crowns: clumps of leaves from 5 to 15 m over the ground, with holes between them */
function crowns(seed: number): (x: number, y: number, z: number) => boolean {
  const R = random(seed), at = new Map<string, number[][]>(), key = (x: number, y: number, z: number): string => [x, y, z].map((v) => Math.floor(v / 2)).join();
  for (let x = -66; x < 66; x += 5) for (let z = -66; z < 66; z += 5) { if (R() < 0.1) continue; const a = x + R() * 5, b = z + R() * 5, h = 9 + R() * 4;
    for (let k = 0; k < 40; k++) { const r = Math.sqrt(R()) * 3.2, f = R() * 6.283, c = [a + r * Math.cos(f), h - 2 + (R() - 0.3) * 5 * (1 - r / 5), b + r * Math.sin(f), 0.45 + R() * 0.6];
      for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) for (const l of [-1, 0, 1]) { const q = key(c[0]! + i * c[3]!, c[1]! + j * c[3]!, c[2]! + l * c[3]!), list = at.get(q) ?? []; at.set(q, list); if (!list.includes(c)) list.push(c); } } }
  return (x, y, z) => (at.get(key(x, y, z)) ?? []).some((c) => (c[0]! - x) ** 2 + (c[1]! - y) ** 2 + (c[2]! - z) ** 2 < c[3]! ** 2);
}
/** the ground and the crowns as voxels of both volumes */
function wood(seed: number): (lv: number, x: number, y: number, z: number) => number {
  const full = crowns(seed), words = new Map<number, number>();
  const word = (lv: number, x: number, y: number, z: number): number => { if (y === -1) return wall([0, 1, 0], SOIL, 0.45); const v = SIDE[lv]!; if (y * v < 4 || y * v > 17) return 0; const n = 2; let k = 0;
    for (let i = 0; i < n ** 3; i++) if (full((x + (i % n + 0.5) / n) * v, (y + (Math.floor(i / n) % n + 0.5) / n) * v, (z + (Math.floor(i / n / n) + 0.5) / n) * v)) k++; return k ? leaves(k / n ** 3 * v * 1.6, LEAF) : 0; };
  return (lv, x, y, z) => { const i = (((x + 64) * 64 + y + 16) * 128 + z + 64) * 2 + lv; let w = words.get(i); if (w === undefined) words.set(i, w = word(lv, x, y, z)); return w; };
}
/** the four blocks of volume lv round (0, 0) on the ground */
const middle = (lv: number): number[] => [0, 7].flatMap((x) => [0, 7].map((z) => lv * 256 + z * 32 + x));
/** the light on the ground, at places that lie apart by half a cell */
const field = (l: Light, lv: number): number[] => { const c = SIDE[lv]! * 2, out: number[] = []; for (let x = -6; x < 6; x += 0.5) for (let z = -6; z < 6; z += 0.5) out.push(l.read(lv, [(x + 0.25) * c, 0.02, (z + 0.25) * c])); return out; };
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

/** all sets of other ways, and the light goes to what they say */
const finest = (l: Light): void => { while (l.other()); l.step(1); };

test('the light on the ground of a dense wood is within 6 % at rest in both volumes, and within 7 % under a low sun', () => {
  const l = lightOf(wood(3), [...middle(0), ...middle(1)]), fields = (): number[][] => { l.spread(); return [field(l, 0), field(l, 1)]; };
  l.trace(); l.lamps(); l.gather(); const before = fields(), rough = [bend(l, 0), bend(l, 1)]; finest(l); const after = fields(), smooth = [bend(l, 0), bend(l, 1)];
  // (the sets that a cell took under one sun hold under the next)
  const of = l.lamp.slice(); l.u.sun = [0.8, 0.35, 0.48, 0]; l.lamps(); l.gather(); const later = fields(), under = l.lamp.slice();
  l.truth(); const last = fields(); l.u.sun = [0.47, 0.83, 0.31, 0]; l.lamps(of); l.truth(); const truth = fields(); expect(under).not.toEqual(of);
  for (const lv of [0, 1]) {
    const was = error(before[lv]!, truth[lv]!), is = error(after[lv]!, truth[lv]!), next = error(later[lv]!, last[lv]!);
    if (process.env['SHOW']) console.log(`cells of ${SIDE[lv]! * 2} m: ${(was * 100).toFixed(1)} % with 32 ways, ${(is * 100).toFixed(1)} % with ${SETS[lv]} sets, ${(next * 100).toFixed(1)} % under another sun, against ${MANY * 32}. The bends at the cells ${rough[lv]!.toFixed(3)}, then ${smooth[lv]!.toFixed(3)}`);
    expect(was).toBeGreaterThan(0.08); expect(is).toBeLessThan(0.06); expect(next).toBeLessThan(0.07); expect(smooth[lv]!).toBeLessThan(rough[lv]! * 0.7);
  }
}, 120000);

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

