import { describe, expect, test } from 'bun:test';
import { aloft, between, landed, MapMove, ray, STAND, Walk, type Ground, type Pose, type Vec3 } from './controls.ts';

const hills: Ground = { size: 400, groundAt: (x, z) => 3 * Math.sin(x / 30) + 2 * Math.cos(z / 25) };
const pose = (over: Partial<Pose> = {}): Pose => ({ pos: [0, 60, 40], yaw: 0.4, pitch: -0.8, eye: 58, fov: 1, ...over });
const none = { ahead: 0, side: 0, run: false, jump: false };
const at = (g: Ground, x: number, z: number, eye: number): Pose => ({ pos: [x, g.groundAt(x, z) + eye, z], yaw: 0, pitch: 0, eye, fov: 1 });
/** where a point of the ground is in the picture */
const seen = (p: Pose, w: Vec3, aspect: number): [number, number] => {
  const s = Math.sin(p.yaw), c = Math.cos(p.yaw), sp = Math.sin(p.pitch), cp = Math.cos(p.pitch), d = [w[0] - p.pos[0], w[1] - p.pos[1], w[2] - p.pos[2]] as const, t = Math.tan(p.fov / 2);
  const f = d[0] * s * cp + d[1] * sp - d[2] * c * cp; return [(d[0] * c + d[2] * s) / f / t / aspect, (-d[0] * s * sp + d[1] * cp + d[2] * c * sp) / f / t];
};

describe('walking', () => {
  test('a camera that nobody moves stays where it was put', () => {
    const p = at(hills, 5, 5, 20), was = structuredClone(p), w = new Walk(p, hills); for (let i = 0; i < 100; i++) w.tick(0.016, none); expect(p).toEqual(was);
  });
  test('a step goes the way one looks, at the height of a person', () => {
    const p = at(hills, 0, 0, 1.2), w = new Walk(p, hills); for (let i = 0; i < 125; i++) w.tick(0.016, { ...none, ahead: 1 });
    expect(p.pos[0]).toBeCloseTo(0, 5); expect(-p.pos[2]).toBeGreaterThan(6.5); expect(-p.pos[2]).toBeLessThan(7.3); expect(p.eye).toBeCloseTo(STAND, 2); expect(p.pos[1] - hills.groundAt(p.pos[0], p.pos[2])).toBeCloseTo(p.eye, 9);
  });
  test('slanting is no faster, and it stops soon after the key is let go', () => {
    const p = at(hills, 0, 0, STAND), w = new Walk(p, hills); for (let i = 0; i < 125; i++) w.tick(0.016, { ...none, ahead: 1, side: 1 });
    expect(Math.hypot(p.pos[0], p.pos[2])).toBeLessThan(7.3); const x = p.pos[0]; for (let i = 0; i < 100; i++) w.tick(0.016, none); expect(p.pos[0] - x).toBeLessThan(0.35); const held = structuredClone(p); w.tick(0.016, none); expect(p).toEqual(held);
  });
  test('a jump leaves the ground once and lands', () => {
    const p = at(hills, 0, 0, STAND), w = new Walk(p, hills); let top = 0; w.tick(0.016, { ...none, jump: true }); for (let i = 0; i < 100; i++) { w.tick(0.016, { ...none, jump: i === 5 }); top = Math.max(top, p.eye); }
    expect(top).toBeGreaterThan(STAND + 0.6); expect(top).toBeLessThan(STAND + 0.9); expect(p.eye).toBeCloseTo(STAND, 6);
  });
  test('a wall of ground stops it, along the wall it goes on, and the edge holds', () => {
    const wall: Ground = { size: 40, groundAt: (x) => Math.max(0, (x - 2) * 5) }, p = { ...at(wall, 0, 0, STAND), yaw: Math.PI / 4 }, w = new Walk(p, wall); for (let i = 0; i < 1500; i++) w.tick(0.016, { ...none, ahead: 1 });
    expect(p.pos[0]).toBeLessThan(2.2); expect(p.pos[2]).toBeCloseTo(-19, 5);
  });
});

describe('the map', () => {
  test('a ray meets the ground where the picture shows it', () => {
    const m = new MapMove(pose(), hills); m.aspect = 1.6;
    for (const [x, y] of [[0, 0], [0.7, -0.5], [-0.9, 0.3]] as const) { const g = m.under(x, y), n = seen(m.pose, g, 1.6); expect(g[1]).toBeCloseTo(hills.groundAt(g[0], g[2]), 6); expect(n[0]).toBeCloseTo(x, 4); expect(n[1]).toBeCloseTo(y, 4); }
    const d = ray(m.pose, 0, 0, 1.6); expect(Math.hypot(...d)).toBeCloseTo(1, 9);
  });
  test('the ground that a drag holds stays under the pointer, at the same height', () => {
    const p = pose(), m = new MapMove(p, hills); m.aspect = 1.6; const y = p.pos[1], g = m.grab(-0.3, -0.4); m.drag(g, 0.2, 0.1);
    const n = seen(p, g, 1.6); expect(n[0]).toBeCloseTo(0.2, 6); expect(n[1]).toBeCloseTo(0.1, 6); expect(p.pos[1]).toBe(y);
  });
  test('a zoom keeps the pointer\'s ground, comes near and never under it, and goes no higher than the scene is wide', () => {
    const p = pose(), m = new MapMove(p, hills); m.aspect = 1.6; const g = m.under(0.5, -0.2); m.zoomBy(-0.7, 0.5, -0.2); for (let i = 0; i < 100; i++) m.tick(0.016);
    const n = seen(p, g, 1.6); expect(n[0]).toBeCloseTo(0.5, 3); expect(n[1]).toBeCloseTo(-0.2, 3); expect(p.eye).toBeLessThan(35);
    for (let i = 0; i < 60; i++) m.zoom(0.7, m.under(0, 0)); expect(p.eye).toBeGreaterThanOrEqual(3 - 1e-9); expect(p.eye).toBeLessThan(6);
    for (let i = 0; i < 60; i++) m.zoom(1.5, m.under(0, 0)); expect(p.eye).toBeLessThan(440); expect(p.eye).toBeGreaterThan(300);
  });
  test('a turn keeps its middle in place and its distance, and the tilt has two ends', () => {
    const p = pose(), m = new MapMove(p, hills); m.aspect = 1.6; const g = m.under(0, 0), d = Math.hypot(p.pos[0] - g[0], p.pos[1] - g[1], p.pos[2] - g[2]); m.turn(0.9, 0.2, g);
    const n = seen(p, g, 1.6); expect(n[0]).toBeCloseTo(0, 6); expect(n[1]).toBeCloseTo(0, 6); expect(Math.hypot(p.pos[0] - g[0], p.pos[1] - g[1], p.pos[2] - g[2])).toBeCloseTo(d, 6); expect(p.yaw).toBeCloseTo(1.3, 9);
    m.turn(0, 5, g); expect(p.pitch).toBeCloseTo(-0.2, 9); m.turn(0, -5, g); expect(p.pitch).toBeCloseTo(-1.55, 9);
  });
  test('up to the map and down again: the same way, near the place left', () => {
    const p = at(hills, 20, -30, STAND), a = aloft(p, hills), m = new MapMove(a, hills); expect(a.eye).toBeGreaterThan(40); const b = landed(m);
    expect(Math.hypot(b.pos[0] - 20, b.pos[2] + 30)).toBeLessThan(8); expect(b.yaw).toBe(p.yaw); expect(b.eye).toBe(STAND);
    expect(between(p, a, 0).pos).toEqual(p.pos); expect(between(p, a, 1).pos).toEqual(a.pos);
  });
});
