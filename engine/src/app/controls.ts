// The page's two ways to move, as people know them from elsewhere: Walk (a first-person game) and MapMove (a web map:
// the ground under the pointer stays under it). Both change one Pose and know nothing of the page's events
// (src/app/input.ts feeds them), so a test can drive them (controls.test.ts). Yaw 0 looks along -z and grows
// clockwise seen from above; pitch grows upwards.
export type Vec3 = [number, number, number];
export interface Pose { pos: Vec3; yaw: number; pitch: number; /** metres over the ground */ eye: number; /** the field of view from bottom to top, radians */ fov: number }
/** what a way to move asks of the scene: its ground, and its side in metres (centred on the origin) */
export interface Ground { groundAt(x: number, z: number): number; readonly size: number }

export const STAND = 1.7;
const WALK = 3.6, RUN = 8, JUMP = 4.4, FALL = 12, STEEP = 1.3;
const LOW = 3, LEVEL = -0.2, DOWN = -1.55;
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
const ease = (dt: number, rate: number) => 1 - Math.exp(-dt * rate);
/** the direction of the picture's point (nx right, ny up, each -1 to 1) */
export function ray(p: Pose, nx: number, ny: number, aspect: number): Vec3 {
  const s = Math.sin(p.yaw), c = Math.cos(p.yaw), sp = Math.sin(p.pitch), cp = Math.cos(p.pitch), t = Math.tan(p.fov / 2), a = nx * t * aspect, b = ny * t;
  const d: Vec3 = [s * cp + c * a - s * sp * b, sp + cp * b, -c * cp + s * a + c * sp * b], l = Math.hypot(...d);
  return [d[0] / l, d[1] / l, d[2] / l];
}

/** ahead and side: -1 to 1 each; together never faster than one of them alone */
export interface Steps { readonly ahead: number; readonly side: number; readonly run: boolean; readonly jump: boolean }

export class Walk {
  #v: [number, number] = [0, 0]; #up = 0; #air = false; #stand = STAND; #still = true;
  constructor(readonly pose: Pose, readonly ground: Ground) {}
  look(dx: number, dy: number): void { this.pose.yaw += dx; this.pose.pitch = clamp(this.pose.pitch + dy, -1.5, 1.5); }
  stop(): void { this.#v = [0, 0]; this.#up = 0; this.#air = false; this.#still = true; }
  /** A camera that nobody moves stays where it was put, at any height; the first step starts from there. */
  tick(dt: number, w: Steps): void {
    const { pose, ground } = this, v = this.#v, asked = Math.hypot(w.ahead, w.side);
    if (this.#still) { if (!asked && !w.jump) return; this.#still = false; this.#stand = pose.pos[1] - ground.groundAt(pose.pos[0], pose.pos[2]); }
    const s = Math.sin(pose.yaw), c = Math.cos(pose.yaw), sp = (w.run ? RUN : WALK) / Math.max(1, asked), k = ease(dt, this.#air ? 2 : 12);
    v[0] += ((s * w.ahead + c * w.side) * sp - v[0]) * k; v[1] += ((s * w.side - c * w.ahead) * sp - v[1]) * k;
    const [x, , z] = pose.pos, here = ground.groundAt(x, z), edge = ground.size / 2 - 1, dx = v[0] * dt, dz = v[1] * dt;
    const free = (a: number, b: number) => ground.groundAt(x + a, z + b) - here <= STEEP * Math.hypot(a, b) + 1e-6;
    // (too steep ahead: along it, by the axis that is free)
    const go = this.#air || free(dx, dz) ? [dx, dz] as const : free(dx, 0) ? [dx, 0] as const : free(0, dz) ? [0, dz] as const : [0, 0] as const;
    pose.pos[0] = clamp(x + go[0], -edge, edge); pose.pos[2] = clamp(z + go[1], -edge, edge);
    this.#stand += (STAND - this.#stand) * ease(dt, 6);
    const under = ground.groundAt(pose.pos[0], pose.pos[2]), floor = under + this.#stand;
    if (w.jump && !this.#air) { this.#air = true; this.#up = JUMP; }
    if (this.#air) { this.#up -= FALL * dt; pose.pos[1] += this.#up * dt; if (pose.pos[1] <= floor) { this.#air = false; this.#up = 0; } }
    if (!this.#air) pose.pos[1] = floor;
    pose.eye = pose.pos[1] - under;
    if (!asked && !this.#air && Math.hypot(v[0], v[1]) < 0.01 && Math.abs(this.#stand - STAND) < 0.002) this.stop();
  }
}

export class MapMove {
  /** the picture's width over its height */
  aspect = 1;
  #zoom = 0; #at: [number, number] = [0, 0]; #slide: [number, number] = [0, 0];
  constructor(readonly pose: Pose, readonly ground: Ground) {}
  stop(): void { this.#zoom = 0; this.#slide = [0, 0]; }
  get #far(): number { return Math.max(40, 12 * this.pose.eye); }
  /** the ground at a point of the picture; a ray that meets none ends at the ground below its farthest point */
  under(nx: number, ny: number): Vec3 {
    const { pos } = this.pose, d = ray(this.pose, nx, ny, this.aspect), far = this.#far, over = (t: number) => pos[1] + d[1] * t - this.ground.groundAt(pos[0] + d[0] * t, pos[2] + d[2] * t);
    let a = 0, b = 0;
    while (b < far) { b = Math.min(far, b + clamp(over(b) * 0.4, 0.5, far / 24)); if (over(b) <= 0) { for (let i = 0; i < 24; i++) { const m = (a + b) / 2; if (over(m) > 0) a = m; else b = m; } break; } a = b; }
    const x = pos[0] + d[0] * b, z = pos[2] + d[2] * b; return [x, this.ground.groundAt(x, z), z];
  }
  /** where the ray of a point of the picture meets the level y, from the eye */
  #level(nx: number, ny: number, y: number): [number, number] {
    const d = ray(this.pose, nx, ny, this.aspect), h = Math.hypot(d[0], d[2]) || 1e-9, far = this.#far, t = d[1] < 0 ? Math.min((y - this.pose.pos[1]) / d[1], far / h) : far / h;
    return [d[0] * t, d[2] * t];
  }
  /** takes hold of the ground at a point of the picture: what drag() and pinch() keep under the pointer */
  grab(nx: number, ny: number): Vec3 { this.stop(); const g = this.under(nx, ny), y = Math.min(g[1], this.pose.pos[1] - 1), o = this.#level(nx, ny, y); return [this.pose.pos[0] + o[0], y, this.pose.pos[2] + o[1]]; }
  drag(hold: Vec3, nx: number, ny: number): void { const o = this.#level(nx, ny, hold[1]); this.pose.pos[0] = hold[0] - o[0]; this.pose.pos[2] = hold[2] - o[1]; this.#keep(); }
  /** the map goes on for a moment after a drag: metres a second */
  slide(vx: number, vz: number): void { this.#slide = [vx, vz]; }
  /** a wheel's step, spread over the next frames: exp(by) times as far from the ground at the point */
  zoomBy(by: number, nx: number, ny: number): void { this.#zoom = clamp(this.#zoom + by, -3, 3); this.#at = [nx, ny]; this.#slide = [0, 0]; }
  /** k times as far from a point of the ground */
  zoom(k: number, to: Vec3): void {
    const { pos, eye } = this.pose, top = Math.max(60, this.ground.size), d = Math.hypot(pos[0] - to[0], pos[1] - to[1], pos[2] - to[2]);
    const by = k < 1 ? Math.max(k, Math.min(1, LOW * 1.5 / d)) : Math.min(k, Math.max(1, top / Math.max(eye, 1)));
    for (const i of [0, 1, 2] as const) pos[i] = to[i] + (pos[i] - to[i]) * by;
    this.#keep();
  }
  /** round a point of the ground */
  turn(yaw: number, pitch: number, about: Vec3): void {
    const p = this.pose, up = clamp(p.pitch + pitch, DOWN, Math.max(LEVEL, p.pitch)) - p.pitch, s = Math.sin(p.yaw), c = Math.cos(p.yaw);
    const x = p.pos[0] - about[0], y = p.pos[1] - about[1], z = p.pos[2] - about[2], ahead = s * x - c * z, side = c * x + s * z, cu = Math.cos(up), su = Math.sin(up);
    const a = ahead * cu - y * su, s2 = Math.sin(p.yaw + yaw), c2 = Math.cos(p.yaw + yaw);
    p.pos = [about[0] + s2 * a + c2 * side, about[1] + ahead * su + y * cu, about[2] - c2 * a + s2 * side]; p.yaw += yaw; p.pitch += up; this.#keep();
  }
  /** by the keys: ahead and side in shares of the height a second */
  push(dt: number, ahead: number, side: number): void { const p = this.pose, s = Math.sin(p.yaw), c = Math.cos(p.yaw), sp = Math.max(8, p.eye * 1.2) * dt; p.pos[0] += (s * ahead + c * side) * sp; p.pos[2] += (s * side - c * ahead) * sp; this.#keep(); }
  tick(dt: number): void {
    if (Math.abs(this.#zoom) > 1e-3) { const step = this.#zoom * ease(dt, 14); this.#zoom -= step; this.zoom(Math.exp(step), this.under(...this.#at)); } else this.#zoom = 0;
    const g = this.#slide; if (Math.hypot(...g) > 0.05) { this.pose.pos[0] += g[0] * dt; this.pose.pos[2] += g[1] * dt; const k = Math.exp(-dt * 6); g[0] *= k; g[1] *= k; this.#keep(); } else this.#slide = [0, 0];
  }
  /** over the ground, and over the scene: past its edge by the height at most, so that a camera that looks back at it still fits */
  #keep(): void {
    const { pos, eye } = this.pose, edge = this.ground.size / 2 + eye;
    pos[0] = clamp(pos[0], -edge, edge); pos[2] = clamp(pos[2], -edge, edge);
    const g = this.ground.groundAt(pos[0], pos[2]); pos[1] = Math.max(pos[1], g + LOW); this.pose.eye = pos[1] - g;
  }
}

/** from walking to the map: back and up from the place a few steps ahead, the way one looks */
export function aloft(p: Pose, g: Ground): Pose {
  const s = Math.sin(p.yaw), c = Math.cos(p.yaw), half = g.size / 2, x = clamp(p.pos[0] + s * 6, -half, half), z = clamp(p.pos[2] - c * 6, -half, half), far = clamp(g.size * 0.35, 25, 110), pitch = -0.85;
  const pos: Vec3 = [x - s * Math.cos(pitch) * far, g.groundAt(x, z) - Math.sin(pitch) * far, z + c * Math.cos(pitch) * far];
  return { pos, yaw: p.yaw, pitch, eye: pos[1] - g.groundAt(pos[0], pos[2]), fov: p.fov };
}
/** from the map to walking: down to the place in the picture's middle, the same way */
export function landed(m: MapMove): Pose {
  const t = m.under(0, 0), edge = m.ground.size / 2 - 1, x = clamp(t[0], -edge, edge), z = clamp(t[2], -edge, edge);
  return { pos: [x, m.ground.groundAt(x, z) + STAND, z], yaw: m.pose.yaw, pitch: 0, eye: STAND, fov: m.pose.fov };
}
/** the pose at the share t (0 to 1) of the way, soft at both ends */
export function between(a: Pose, b: Pose, t: number): Omit<Pose, 'fov'> {
  const k = t * t * (3 - 2 * t), l = (x: number, y: number) => x + (y - x) * k;
  return { pos: [l(a.pos[0], b.pos[0]), l(a.pos[1], b.pos[1]), l(a.pos[2], b.pos[2])], yaw: l(a.yaw, b.yaw), pitch: l(a.pitch, b.pitch), eye: l(a.eye, b.eye) };
}
