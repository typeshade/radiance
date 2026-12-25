import { describe, expect, test } from 'bun:test';
import { LookAhead, type Eye, type Stand } from '../resources/look-ahead.ts';
import { basis, mul, perspective, planesOf, viewMatrix } from './math.ts';

const REC = 16, K = 935;
/** a cluster record: the sphere and error of its group, its part and its children's page */
function record(l: readonly (readonly [x: number, y: number, z: number, r: number, e: number, child: number, part?: number, flags?: number])[]): Uint32Array {
  const w = new Uint32Array(l.length * REC), f = new Float32Array(w.buffer);
  l.forEach(([x, y, z, r, e, child, part = 0, flags = 0], i) => { f.set([x, y, z, r, e], i * REC); w[i * REC + 10] = child; w[i * REC + 13] = (flags << 24 | part << 16) >>> 0; });
  return w;
}
const planes = (e: Eye) => planesOf(mul(perspective(Math.PI / 3, 16 / 9, 0.15, 3000), viewMatrix(e.pos, basis(e.yaw, e.pitch))));
const at = (x: number, z: number, s = 1): Stand => ({ p: [x, 0, z], s, q: [0, 0, 0, 1] });
const eye = (x: number, z: number, yaw = 0): Eye => ({ pos: [x, 0, z], yaw, pitch: 0 });
/** a page with one group of 1 cm that page 1 makes finer: it asks within about 9.35 m */
function one(stands: readonly Stand[], pages = 4) {
  const L = new LookAhead(pages); L.shape({ parts: [0], ball: [0, 0, 0, 0.5] }); L.place('run', stands.map((s) => [0, s])); L.learn(0, 0, record([[0, 0, 0, 0.1, 0.01, 1]]), (k) => k); return L;
}

describe('the pages that a camera needs next', () => {
  test('at rest: what the cut asks for, the error over the distance to the sphere', () => {
    const L = one([at(0, -5)]); L.look(eye(0, 0), 0, K, planes); expect(L.want[1]).toBeCloseTo(0.01 * K / 4.9, 3); expect([...L.want].filter((x) => x > 0).length).toBe(1);
    L.look(eye(0, 20), 5000, K, planes); expect(L.want[1]).toBe(0);                 // too far to show it
    const back = one([at(0, 5)]); back.look(eye(0, 0), 0, K, planes); expect(back.want[1]).toBe(0);   // behind the eye
  });
  test('on the way: asked for before the picture shows the error, and by how long a file takes', () => {
    const far = (loadMs: number) => { const L = one([at(0, -30)]); let first = Infinity; for (let t = 0; t <= 3000; t += 50) { L.look(eye(0, -t / 1000 * 10), t, K, planes, loadMs); if (L.want[1]! > 0) { first = t; break; } } return first; };
    // the eye goes 10 m/s to a plant at 30 m, whose error shows from 9.45 m: after 2055 ms
    const quick = far(50), slow = far(1000); expect(quick).toBeGreaterThan(1200); expect(quick).toBeLessThan(1500); expect(slow).toBeLessThan(600);
  });
  test('a camera that turns: what comes into view', () => {
    const L = one([at(-5, 0)]); L.look(eye(0, 0, 0), 0, K, planes); expect(L.want[1]).toBe(0);
    const left = basis(0.5, 0).f[0] < 0 ? 1 : -1; for (let t = 50; t <= 200; t += 50) L.look(eye(0, 0, left * t / 250), t, K, planes); expect(L.want[1]).toBeGreaterThan(0);
  });
  test('a jump to another view is no way', () => {
    const L = one([at(0, -300)]); for (let t = 0; t < 500; t += 50) L.look(eye(0, 0), t, K, planes); L.look(eye(0, -200), 550, K, planes); expect(L.want[1]).toBe(0);
  });
  test('a page that is here is not asked for again; one that came for the way ahead keeps its want until the eye is there', () => {
    const L = one([at(0, -14)]); let t = 0; for (; !(L.want[1]! > 0); t += 50) L.look(eye(0, -t / 100), t, K, planes);
    const w = L.want[1]!; L.learn(1, 0, record([[0, 0, 0, 0.1, 0, 0]]), (k) => k); L.look(eye(0, -t / 100), t, K, planes); expect(L.want[1]).toBe(w);
    L.look(eye(0, -t / 100), t + 4000, K, planes); expect(L.want[1]).toBe(0);
    L.forget(1); L.look(eye(0, -8), t + 6000, K, planes); expect(L.want[1]).toBeGreaterThan(0);   // (gone: the plant is near now)
  });
  test('what a page named goes with it', () => { const L = one([at(0, -5)]); L.forget(0); L.look(eye(0, 0), 0, K, planes); expect(L.want[1]).toBe(0); });
  test('voxels have a bound of their own, and an aggregate over part instances asks for no page', () => {
    const L = new LookAhead(4); L.shape({ parts: [0], ball: [0, 0, 0, 0.5] }); L.place(1, [[0, at(0, -5)]]); L.learn(0, 0, record([[0, 0, 0, 0.1, 0.01, 1, 0, 1], [0, 0, 0, 0.1, 0.01, 2, 0, 17]]), (k) => k, 1.5);
    L.look(eye(0, 0), 0, K, planes); expect(L.want[1]).toBeCloseTo(0.01 * K / 4.9 / 1.5, 3); expect(L.want[2]).toBe(0);
  });
  test('part instances stand where the plant puts them', () => {
    // the plant is turned a quarter about the vertical and is twice the size; its branch lies 3 m along its x and is half the size
    const h = Math.SQRT1_2, L = new LookAhead(4); L.shape({ parts: [0], inst: { part: [7], at: [3, 0, 0, 0.5, 0, 0, 0, 1] }, ball: [0, 0, 0, 4] });
    L.place(1, [[0, { p: [0, 0, -20], s: 2, q: [0, h, 0, h] }]]); L.learn(0, 0, record([[0, 0, 0, 0.1, 0.05, 3, 7]]), (k) => k);
    L.look(eye(0, 0), 0, K, planes); expect(L.want[3]).toBeCloseTo(0.05 * K / (26 - 0.1), 2);   // (turned: 6 m farther along -z)
  });
  test('its work follows what stands near, not the size of the scene', () => {
    const near = Array.from({ length: 40 }, (_, i) => at((i % 8) - 4, -4 - Math.floor(i / 8))), rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const tested = (more: number) => { const L = one([...near, ...Array.from({ length: more }, () => at((rnd() - 0.5) * 20000, -200 - rnd() * 20000))]); const t = performance.now(); for (let k = 0; k < 50; k++) L.look(eye(0, -k * 0.01), k * 50, K, planes); return [L.tested, performance.now() - t] as const; };
    const [few, a] = tested(0), [many, b] = tested(200000); expect(many).toBe(few); expect(b).toBeLessThan(a * 5 + 20); console.log(`look ahead, 40 plants near: ${(a / 50).toFixed(2)} ms a look; with 200,000 more far off: ${(b / 50).toFixed(2)} ms`);
  });
});
