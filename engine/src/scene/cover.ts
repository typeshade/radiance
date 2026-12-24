// Shade cover: how much of the sky the crowns above a place hide, from the plants seen from afar
// (port of main.js, makeCover and coverNear). It costs no bytes on the wire.
import type { Tables } from '../store/catalog.ts';
import type { Scene } from '../store/types.ts';

export const CN = 256;

export interface Cover { readonly texels: Uint8Array; near(x: number, z: number): number }

export function makeCover(man: Tables, scene: Scene, words: Uint32Array, n: number): Cover {
  const sum = new Float32Array(CN * CN);
  for (let i = 0; i < n; i++) {
    const a = words[2 * i]!, b = words[2 * i + 1]!, mi = b & 1023, P = scene.modelParams[mi]!, k = P.cover ?? 0; if (!(k > 0)) continue;
    const x = (a & 16383) / 16383 * CN, z = ((a >>> 14) & 16383) / 16383 * CN, sc = P.smin + (P.smax - P.smin) * ((b >>> 18) & 127) / 127;
    const R = Math.max(man.models[mi]!.radius * sc * 0.9, 1.5) / scene.size * CN;
    for (let j = Math.max(0, Math.floor(z - R)); j <= Math.min(CN - 1, Math.ceil(z + R)); j++) for (let c = Math.max(0, Math.floor(x - R)); c <= Math.min(CN - 1, Math.ceil(x + R)); c++) {
      const d2 = ((c + 0.5 - x) ** 2 + (j + 0.5 - z) ** 2) / (R * R); if (d2 < 1) sum[c + CN * j]! += k * (1 - d2);
    }
  }
  const px = new Uint8Array(CN * CN), cl = (v: number) => Math.min(CN - 1, Math.max(0, v));
  const at = (c: number, j: number) => sum[cl(c) + CN * cl(j)]!, at2 = (c: number, j: number) => px[cl(c) + CN * cl(j)]!;
  for (let j = 0; j < CN; j++) for (let c = 0; c < CN; c++) { let s = 0; for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) s += at(c + u, j + v); px[c + CN * j] = Math.round(255 * (1 - Math.exp(-s / 9))); }
  const disc = (c: number, j: number) => { const R = 4; let t = 0, w = 0; for (let v = -R; v <= R; v++) for (let u = -R; u <= R; u++) if (u * u + v * v <= R * R) { t += at2(c + u, j + v); w++; } return t / w / 255; };
  return {
    texels: px,
    near(x, z) {
      const u = (x / scene.size + 0.5) * CN - 0.5, v = (z / scene.size + 0.5) * CN - 0.5, c = Math.floor(u), j = Math.floor(v), fx = u - c, fz = v - j;
      return (disc(c, j) * (1 - fx) + disc(c + 1, j) * fx) * (1 - fz) + (disc(c, j + 1) * (1 - fx) + disc(c + 1, j + 1) * fx) * fz;
    },
  };
}
