// The textures of the cells of the indirect light, and what the draws bind to read them (docs/gi.md, The textures of the cells).
import type { EngineGpu } from '../gpu/device.ts';
import { BUF, TEX, type Buf, type Smp, type Tex, type View } from '../gpu/handles.ts';
import { viewOf } from '../gpu/work.ts';
import { NEAR } from './contact.ts';
import { SIZE } from './gi-work.ts';

/** the cells of a volume a side */
export const CELLS = [64, 32, 64] as const;

/** what the draws bind for it (mesh.shade.ts, terrain.shade.ts): where the volumes lie (lib-gi.shade.ts GiPlace), the cells' light and the ways of its three colours, and what stands close by (units/contact.ts) */
export interface GiViews { readonly giAt: { readonly buffer: Buf }; readonly giA: View; readonly giR: View; readonly giG: View; readonly giB: View; readonly giSmp: Smp; readonly nearTex: View }
export interface GiTextures { readonly near: Tex; readonly at: Buf; readonly views: GiViews }
/** along z a volume is its cells between a copy of the last and one of the first (lib-gi.shade.ts placeIn) */
export const LAYERS = CELLS[2] + 2;
/** the four textures of the cells: the light, and the ways of its red, green and blue. The format and the bytes of a texel */
export const CELL_FORMATS = [['rgba16float', 8], ['rgba8snorm', 4], ['rgba8snorm', 4], ['rgba8snorm', 4]] as const;
/** the textures of both volumes' cells (off: a texel) */
export function giTextures(eg: EngineGpu<'texprep'>, on: boolean): GiTextures {
  const size: [number, number, number] = on ? [CELLS[0], CELLS[1], 2 * LAYERS] : [1, 1, 1], n = size[0] * size[1] * size[2], wide = on ? NEAR : [1, 1];
  // (the kernel `spread` writes them: they start at zero, as each texture does)
  const tex = CELL_FORMATS.map(([format, bytes], i) => eg.rawTexture({ size, format, dimension: '3d', usage: TEX.READ | TEX.STORAGE, label: 'gi cells ' + i }, n * bytes, 'images', 'gi'));
  const near = eg.rawTexture({ size: [...wide], format: on ? 'rg32float' : 'r32float', usage: TEX.READ | TEX.STORAGE, label: 'contact' }, wide[0]! * wide[1]! * (on ? 8 : 4), 'images', 'gi'), v = tex.map((t) => viewOf(t));
  const at = eg.buffer(SIZE.place, BUF.UNIFORM | BUF.STORAGE | BUF.COPY_DST, 'images', 'gi', 'gi place');
  return { near, at, views: { giAt: { buffer: at }, giA: v[0]!, giR: v[1]!, giG: v[2]!, giB: v[3]!, giSmp: eg.nativeSampler('volume'), nearTex: viewOf(near) } };
}
