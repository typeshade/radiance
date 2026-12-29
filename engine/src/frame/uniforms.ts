// The values of the Frame uniform (lib-common.shade.ts) for the camera's picture and the two shadow
// cascades (port of main.js, renderFrame and the eye's adaptation). Pure: field name -> numbers, which
// the Device packs by the manifest's layout.
import { basis, cross, dot, mul, norm, perspective, viewMatrix } from '../scene/math.ts';
import type { Camera } from '../scene/camera.ts';

/** the live page's sun (main.js SUN): the default when a scene gives none */
export const SUN = norm([0.46, 0.66, 0.36]);
export const SUN_COLOR: readonly number[] = [2.75, 2.5, 2.05, 0.8];
export const ZD = 260;

export interface FrameOpts { readonly shadows: number; readonly detail: number; readonly debug: number; readonly wind: number; readonly lodBias: number; readonly fog: number; readonly expo: number; readonly toe: number; readonly adapt: number; readonly bounce: number; readonly split: number; readonly shadowFar: number; readonly shadowMap: number; /** 1: the near shadow is as soft as the sun makes it (shaders/lib-sun.shade.ts) */ readonly soft: number; /** the layer of the near map, and where its texels begin (parts of a texel): frame/near-maps.ts */ readonly near: number; readonly step: readonly [number, number]; readonly slod: readonly number[] }
export const FRAME_DEFAULTS: FrameOpts = { shadows: 1, detail: 1, debug: 0, wind: 1, lodBias: 1, fog: 0.0045, expo: 2.6, toe: 0.09, adapt: 1, bounce: 1, split: 30, shadowFar: 190, shadowMap: 2048, soft: 0, near: 0, step: [0, 0], slod: [1, 2] };

/** what the draws need of the temporal filter: units/post.ts Shift */
export interface Shift { readonly ndc: readonly [number, number]; readonly turn: number; readonly texture: number; readonly motion: boolean; readonly time: number; readonly prev: readonly number[] }

/** Half the side (m) of the far shadow map. It goes shadowFar round the eye; over a scene that is smaller than that it stands still on the scene
 *  (half its diagonal and a margin for what stands at the edge), so its texels are as fine as the scene allows: 5.6 cm on 72 m, not 18.6. */
export function farHalf(o: Pick<FrameOpts, 'shadowFar'>, size: number): { readonly half: number; readonly still: boolean } { const half = 0.8 * size; return half < o.shadowFar ? { half, still: true } : { half: o.shadowFar, still: false }; }

/** The far shadow map for a camera `up` metres over the ground. Near the ground it goes round the eye. An eye that rises has the middle of its map stay
 *  near the ground, for that is where the shadows are, and the map grows with the height, in steps of a quarter of a doubling: its texels change
 *  a few times on the way up, not in every frame. Over a scene that MOST holds the grown map stands still and has all of it (as farHalf).
 *  At every size it holds what lies within shadowFar of the eye. off: how far its middle is from the eye (m). */
export function farMap(o: Pick<FrameOpts, 'shadowFar'>, scene: { readonly size: number; readonly heightMin: number }, pos: readonly number[], up: number): { readonly half: number; readonly mid: readonly [number, number, number]; readonly off: number } {
  const F = farHalf(o, scene.size), most = Math.max(Math.min(0.8 * scene.size, MOST), o.shadowFar), y = pos[1]! - Math.max(up - LOW, 0);
  const want = o.shadowFar + 1.5 * Math.max(up - HIGH, 0), half = F.still ? F.half : Math.min(o.shadowFar * 2 ** (Math.ceil(4 * Math.log2(want / o.shadowFar) - 1e-6) / 4), most);
  const k = F.still ? 1 : 0.8 * scene.size <= MOST ? (half - o.shadowFar) / Math.max(most - o.shadowFar, 1e-6) : 0, mid: [number, number, number] = [pos[0]! * (1 - k), y * (1 - k) + scene.heightMin * k, pos[2]! * (1 - k)];
  return { half, mid, off: Math.hypot(...mid.map((v, i) => v - pos[i]!)) };
}
/** the largest half of a map that ZD of depth is enough for (m), and the heights where its middle stops to follow the eye and where it begins to grow */
const MOST = 340, LOW = 10, HIGH = 30;

export type FrameValues = Record<string, number[] | Float32Array>;

/** The eye's adaptation to the shade (0 the open, 1 under closed crowns): follows the cover over about half a second, at once after a jump or with the time held. */
export class Adapt {
  #a: number | null = null;
  #at = 0;
  #pos: [number, number] | null = null;
  step(goalCover: number, cam: Camera, nowMs: number, held: boolean): number {
    const h = Math.min(Math.max((cam.eye - 3) / 11, 0), 1), goal = goalCover * (1 - h * h * (3 - 2 * h));
    const far = !this.#pos || Math.hypot(cam.pos[0] - this.#pos[0], cam.pos[2] - this.#pos[1]) > 2;
    this.#a = this.#a === null || far || held ? goal : this.#a + (goal - this.#a) * (1 - Math.exp(-(nowMs - this.#at) / 500));
    this.#at = nowMs; this.#pos = [cam.pos[0], cam.pos[2]];
    return this.#a;
  }
}

/** The Frame values of set s (0 the camera, 1 and 2 the shadow cascades), and the camera's viewProj. */
export function frameValues(cam: Camera, width: number, height: number, time: number, adapt: number, o: FrameOpts, scene: { size: number; heightMin: number; grid: number; groundDetail: number; sun?: readonly number[]; sunColor?: readonly number[] }, /** the temporal filter's part (units/post.ts begin); absent: none */ shift?: Shift): { sets: FrameValues[]; vp: Float32Array; /** vp without the filter's shift */ still: Float32Array; /** the far shadow map: half its side, its middle's way from the eye (m) */ far: { readonly half: number; readonly off: number }; cascades: number[][][]; texel: number[]; floor: number[]; lodScale: number } {
  const SUNd = norm([...(scene.sun ?? SUN)] as [number, number, number]), SX = norm(cross([0, 1, 0], SUNd)), SY = cross(SUNd, SX);
  const b = basis(cam.yaw, cam.pitch), th = Math.tan(cam.fov / 2), VP = mul(perspective(cam.fov, width / height, 0.15, 3000), viewMatrix(cam.pos, b));
  // the picture moved by a part of a pixel; what is culled is culled for the picture that stands still (`planes`)
  const still = Float32Array.from(VP); if (shift) for (let c = 0; c < 4; c++) { VP[c * 4]! += shift.ndc[0] * VP[c * 4 + 3]!; VP[c * 4 + 1]! += shift.ndc[1] * VP[c * 4 + 3]!; }
  const SHN = o.shadowMap, far = farMap(o, scene, cam.pos, cam.eye), CR = [o.split * 1.06, far.half], LM: Float32Array[] = [], LP: number[][][] = [];
  for (let c = 0; c < 2; c++) {
    const R = CR[c]!, mid = c ? far.mid : cam.pos, tx = 2 * R / SHN, gx = c ? 0 : o.step[0], gy = c ? 0 : o.step[1], cx = (Math.round(dot(SX, mid) / tx - gx) + gx) * tx, cy = (Math.round(dot(SY, mid) / tx - gy) + gy) * tx, zn = dot(SUNd, mid) + ZD, rg = 2 * ZD;
    LM.push(new Float32Array([SX[0] / R, SY[0] / R, -SUNd[0] / rg, 0, SX[1] / R, SY[1] / R, -SUNd[1] / rg, 0, SX[2] / R, SY[2] / R, -SUNd[2] / rg, 0, -cx / R, -cy / R, zn / rg, 1]));
    LP.push([[...SX, -cx + R], [-SX[0], -SX[1], -SX[2], cx + R], [...SY, -cy + R], [-SY[0], -SY[1], -SY[2], cy + R], [...SUNd, -(zn - rg)], [-SUNd[0], -SUNd[1], -SUNd[2], zn]]);
  }
  const lodScale = o.lodBias * (th / Math.tan(Math.PI / 6)) * (1080 / height), A = adapt * o.adapt, exposure = 1 + (o.expo - 1) * A;
  const texelOf = [0, 2 * CR[0]! / SHN, 2 * CR[1]! / SHN], floorOf = texelOf.map((t, s) => (s ? o.slod[s - 1]! * t / (2 * Math.tan(Math.PI / 6) / 1080) : 0));
  const base: FrameValues = {
    shadow0: LM[0]!, shadow1: LM[1]!, eye: [...cam.pos, time], sun: [...SUNd, o.shadows ? 1 : 0], sunCol: [...(scene.sunColor ?? SUN_COLOR)],
    fog: [o.fog, 0.035, scene.heightMin, 0.06 / (2 * ZD)], opts: [o.detail, o.debug, o.wind, lodScale], shadowInfo: [o.split, 2 * CR[0]! / SHN, 2 * CR[1]! / SHN, SHN],
    ground: [scene.size, scene.grid, scene.groundDetail, 0], expo: [exposure, o.bounce, A, 0.03 + (o.toe - 0.03) * A], shade: [...norm([-SUNd[0], -0.35, -SUNd[2]]), o.bounce * SUNd[1]],
    jit: [0, 0, 0, 1], was: [time, 0, o.soft, o.near], prevProj: still,
  };
  const sets = [VP, LM[0]!, LM[1]!].map((m, s): FrameValues => ({
    ...base, viewProj: m,
    camRight: [b.r[0] * th * width / height, b.r[1] * th * width / height, b.r[2] * th * width / height, s ? 1 / (2 * ZD) : 0],
    camUp: [b.u[0] * th, b.u[1] * th, b.u[2] * th, s ? texelOf[s]! : -2 * th / height], camFwd: [...b.f, floorOf[s]!],
    ...(!s && shift ? { jit: [shift.ndc[0], shift.ndc[1], shift.turn, shift.texture], was: [shift.time, shift.motion ? 1 : 0, o.soft, o.near], prevProj: Float32Array.from(shift.prev) } : {}),
  }));
  return { sets, vp: VP, still, far, cascades: LP, texel: texelOf, floor: floorOf, lodScale };
}
