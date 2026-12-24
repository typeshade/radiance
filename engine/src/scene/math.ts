// Matrices, column-major like WGSL (port of out/lane_mob/src/app/util.js).
export type Vec3 = readonly [number, number, number];
export type Plane = [number, number, number, number];

export const mul = (a: ArrayLike<number>, b: ArrayLike<number>): Float32Array => {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!; o[c * 4 + r] = s; }
  return o;
};
export const perspective = (fovY: number, aspect: number, near: number, far: number): Float32Array => {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far / (near - far), -1, 0, 0, near * far / (near - far), 0]);
};
export const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
export const cross = (a: ArrayLike<number>, b: ArrayLike<number>): [number, number, number] => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
export const norm = (a: ArrayLike<number>): [number, number, number] => { const l = Math.hypot(a[0]!, a[1]!, a[2]!) || 1; return [a[0]! / l, a[1]! / l, a[2]! / l]; };

export interface Basis { readonly f: [number, number, number]; readonly r: [number, number, number]; readonly u: [number, number, number] }
/** yaw 0 looks toward -z and grows toward +x; pitch is up */
export const basis = (yaw: number, pitch: number): Basis => {
  const f: [number, number, number] = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)], r: [number, number, number] = [Math.cos(yaw), 0, Math.sin(yaw)];
  return { f, r, u: cross(r, f) };
};
export const viewMatrix = (eye: ArrayLike<number>, b: Basis): Float32Array =>
  new Float32Array([b.r[0], b.u[0], -b.f[0], 0, b.r[1], b.u[1], -b.f[1], 0, b.r[2], b.u[2], -b.f[2], 0, -dot(b.r, eye), -dot(b.u, eye), dot(b.f, eye), 1]);

/** the six planes of a clip volume with z in 0..1, pointing inward, each [nx, ny, nz, d] with a unit normal */
export const planesOf = (m: ArrayLike<number>): Plane[] => {
  const row = (i: number): Plane => [m[i]!, m[4 + i]!, m[8 + i]!, m[12 + i]!], r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const add = (a: Plane, b: Plane, s: number): Plane => [a[0] + s * b[0], a[1] + s * b[1], a[2] + s * b[2], a[3] + s * b[3]];
  return [add(r3, r0, 1), add(r3, r0, -1), add(r3, r1, 1), add(r3, r1, -1), r2, add(r3, r2, -1)].map((p) => { const l = Math.hypot(p[0], p[1], p[2]) || 1; return [p[0] / l, p[1] / l, p[2] / l, p[3] / l] as Plane; });
};

/** a box (lo, hi) is in a view of inward planes unless it is wholly behind one of them */
export const boxIn = (pl: readonly Plane[], lo: ArrayLike<number>, hi: ArrayLike<number>): boolean =>
  pl.every((p) => p[0] * (p[0] > 0 ? hi[0]! : lo[0]!) + p[1] * (p[1] > 0 ? hi[1]! : lo[1]!) + p[2] * (p[2] > 0 ? hi[2]! : lo[2]!) + p[3] >= 0);
