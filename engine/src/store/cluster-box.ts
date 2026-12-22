// The box of what each cluster of a cluster page holds, from the page's own bytes (docs/scene.md "Cluster geometry"). The
// page's spheres are those of the errors of the simplification: a cluster can reach past its own (a finest cluster by more
// than its size), so the frustum and the occlusion tests ask this box. Pure.

const HEAD = 4, REC = 16;
/** per cluster 8 numbers: the box's centre (xyz, 0) and half sides (xyz, 0), in metres of the asset's frame; `lo` and
 *  `step`: the asset's grid */
export function clusterBoxes(w: Uint32Array, lo: ArrayLike<number>, step: number): Float32Array {
  const n = w[1]!, out = new Float32Array(n * 8), f = new Float32Array(w.buffer, w.byteOffset, w.length);
  for (let c = 0; c < n; c++) {
    const r = HEAD + c * REC, w13 = w[r + 13]!, flags = w13 >>> 24, k = w13 & 255, at = w[r + 11]! >> 2;
    let ax = Infinity, ay = Infinity, az = Infinity, bx = -Infinity, by = -Infinity, bz = -Infinity;
    // a voxel brick is four voxels a side from its corner; a card reaches its half diagonal from its centre
    const vox = (flags & 1) !== 0, card = (flags & 8) !== 0, words = vox ? 4 : card ? 6 : 3, up = vox ? 4 << ((w13 >> 8) & 255) : 0;
    for (let i = 0; i < k; i++) {
      const a = at + i * words, x = w[a]! & 65535, y = w[a]! >>> 16, z = w[a + 1]! & 65535;
      let m = 0;
      if (card) { const hx = ((w[a + 1]! >>> 16) & 255) / 255, hy = (w[a + 1]! >>> 24) / 255; m = Math.hypot(hx * hx, hy * hy) * f[r + 12]! / step; }
      ax = Math.min(ax, x - m); ay = Math.min(ay, y - m); az = Math.min(az, z - m);
      bx = Math.max(bx, x + up + m); by = Math.max(by, y + up + m); bz = Math.max(bz, z + up + m);
    }
    if (k > 0) out.set([lo[0]! + (ax + bx) / 2 * step, lo[1]! + (ay + by) / 2 * step, lo[2]! + (az + bz) / 2 * step, 0, (bx - ax) / 2 * step, (by - ay) / 2 * step, (bz - az) / 2 * step, 0], c * 8);
  }
  return out;
}
