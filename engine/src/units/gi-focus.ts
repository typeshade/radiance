// What the two volumes of the indirect light lie round (docs/gi.md, Where the volumes lie). The plan takes this place for the eye.

/** The coarse volume reaches 31 m below its place at the most and 7.2 m at the least, for it moves in blocks of 16 m. So an eye up to LOW over the
 *  ground has the ground in it, and the volumes go round the eye. FAR: how far ahead they may lie, so that what is right under the eye stays in the
 *  coarse one (64 m to a side, less 12 m by which it lags and 10 m of its rim) */
export const LOW = 7, FAR = 40;

/** The place for an eye at `pos`, `up` metres over the ground, that looks the way (yaw, pitch): the eye itself up to LOW. Above that it is where
 *  the middle of the view comes down to LOW over the ground, FAR ahead at the most (and at a flat view under 7 m for each metre over LOW), so an eye that comes down toward a point leaves the volumes
 *  where they are. It goes from the one to the other without a step. */
export function lookedAt(out: Float64Array, pos: readonly number[], up: number, yaw: number, pitch: number, ground: (x: number, z: number) => number): void {
  const x = pos[0]!, y = pos[1]!, z = pos[2]!, over = up - LOW; out[0] = x; out[1] = y; out[2] = z; if (!(over > 0)) return;
  const ahead = Math.min(over / Math.max(Math.tan(-pitch), 0.15), FAR), down = pitch <= -Math.PI / 2 ? 0 : ahead;
  out[0] = x + Math.sin(yaw) * down; out[2] = z - Math.cos(yaw) * down; out[1] = y - over + ground(out[0], out[2]) - (y - up);
}

/** the lowest block of a volume whose middle follows the eye e (in blocks): it moves when the eye is `slack` off the middle */
export function follow(was: number | null, e: number, n: number, slack = 0.75): number {
  return was !== null && Math.abs(e - (was + n / 2)) <= slack ? was : Math.round(e - n / 2);
}
