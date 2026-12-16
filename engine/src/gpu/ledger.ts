// The GPU memory ledger: the ONE account of GPU bytes. Every buffer and texture the engine makes is
// made through the allocator (gpu/device.ts), which enters it here with a category and an owner (a
// unit id or a pass); memory the engine does not allocate itself (the Device's pools, the canvas) is
// entered as an external amount that is set again each frame. The resource manager's budget and the
// metrics read this account. Pure.
// Categories follow the memory lane's account (out/lane_mem RECORD.md).

export const CATEGORIES = ['images', 'targets', 'far', 'geometry', 'instances', 'shadow', 'culling', 'terrain', 'work', 'canvas', 'pools', 'readback', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface Allocation { readonly id: number; readonly category: Category; readonly owner: string; readonly bytes: number; readonly label: string }

// ---- the one texel/block table: block width and height in texels, bytes a block, whether a pass can draw into it
export interface FormatInfo { readonly bw: number; readonly bh: number; readonly bytes: number; readonly renderable: boolean; readonly feature?: string }
const F = (bytes: number, renderable = true): FormatInfo => ({ bw: 1, bh: 1, bytes, renderable });
const B = (w: number, h: number, bytes: number, feature: string): FormatInfo => ({ bw: w, bh: h, bytes, renderable: false, feature });
const FORMATS: Readonly<Record<string, FormatInfo>> = {
  r8unorm: F(1), rg8unorm: F(2), rgba8unorm: F(4), 'rgba8unorm-srgb': F(4), bgra8unorm: F(4), 'bgra8unorm-srgb': F(4),
  r16float: F(2), rg16float: F(4), rgba16float: F(8), r32float: F(4), rg32float: F(8), rgba32float: F(16), r32uint: F(4), rg32uint: F(8), rgba32uint: F(16),
  rgb10a2unorm: F(4), rg11b10ufloat: F(4), depth16unorm: F(2), depth24plus: F(4), 'depth24plus-stencil8': F(4), depth32float: F(4),
  'bc1-rgba-unorm': B(4, 4, 8, 'texture-compression-bc'), 'bc1-rgba-unorm-srgb': B(4, 4, 8, 'texture-compression-bc'),
  'bc3-rgba-unorm': B(4, 4, 16, 'texture-compression-bc'), 'bc4-r-unorm': B(4, 4, 8, 'texture-compression-bc'), 'bc5-rg-unorm': B(4, 4, 16, 'texture-compression-bc'),
  'bc7-rgba-unorm': B(4, 4, 16, 'texture-compression-bc'), 'bc7-rgba-unorm-srgb': B(4, 4, 16, 'texture-compression-bc'),
  'etc2-rgb8unorm': B(4, 4, 8, 'texture-compression-etc2'), 'etc2-rgba8unorm': B(4, 4, 16, 'texture-compression-etc2'), 'eac-rg11unorm': B(4, 4, 16, 'texture-compression-etc2'),
  'astc-4x4-unorm': B(4, 4, 16, 'texture-compression-astc'), 'astc-4x4-unorm-srgb': B(4, 4, 16, 'texture-compression-astc'),
  'astc-6x6-unorm': B(6, 6, 16, 'texture-compression-astc'), 'astc-8x8-unorm': B(8, 8, 16, 'texture-compression-astc'),
};
export function formatInfo(format: string): FormatInfo { const f = FORMATS[format]; if (!f) throw new Error(`no texel size for ${format}`); return f; }
/** bytes a texel takes on average (a block's bytes over its texels) */
export const bytesPerTexel = (format: string): number => { const f = formatInfo(format); return f.bytes / (f.bw * f.bh); };

/** The copy layout of one level of a texture: rows of blocks, the bytes of a row, and the copy size
 *  (a block-compressed level is copied in whole blocks, so its copy size is rounded up to them). */
export function levelLayout(format: string, width: number, height: number, level: number): { readonly bytesPerRow: number; readonly rows: number; readonly copy: readonly [number, number]; readonly bytes: number } {
  const f = formatInfo(format), w = Math.max(1, width >> level), h = Math.max(1, height >> level);
  const bx = Math.ceil(w / f.bw), by = Math.ceil(h / f.bh);
  return { bytesPerRow: bx * f.bytes, rows: by, copy: [bx * f.bw, by * f.bh], bytes: bx * by * f.bytes };
}

/** bytes of a texture: every level of every layer (whole blocks), times the samples */
export function textureBytes(width: number, height: number, layers: number, format: string, mipLevels = 1, samples = 1): number {
  let s = 0;
  for (let l = 0; l < mipLevels; l++) s += levelLayout(format, width, height, l).bytes;
  return s * layers * samples;
}

export class Ledger {
  readonly #live = new Map<number, Allocation>();
  readonly #by = new Map<Category, number>();
  readonly #owner = new Map<string, number>();
  readonly #external = new Map<string, Allocation>();
  #next = 1;
  #total = 0;
  #peak = 0;
  #limit: number;
  #refusals = 0;

  /** limit: the bytes the device may hold (a refusal lowers it; `raise` lifts it again) */
  constructor(limit = Infinity) { this.#limit = limit; }

  get total(): number { return this.#total; }
  get peak(): number { return this.#peak; }
  get limit(): number { return this.#limit; }
  get refusals(): number { return this.#refusals; }
  get count(): number { return this.#live.size; }
  byCategory(): Record<Category, number> { const o = {} as Record<Category, number>; for (const c of CATEGORIES) o[c] = this.#by.get(c) ?? 0; return o; }
  /** the bytes an owner holds now (indexed: O(1)) */
  byOwner(owner: string): number { return this.#owner.get(owner) ?? 0; }
  /** whether `bytes` more fit under the limit now */
  fits(bytes: number): boolean { return this.#total + bytes <= this.#limit; }

  add(category: Category, owner: string, bytes: number, label = ''): Allocation {
    const a: Allocation = { id: this.#next++, category, owner, bytes, label };
    this.#live.set(a.id, a); this.#by.set(category, (this.#by.get(category) ?? 0) + bytes);
    this.#owner.set(owner, (this.#owner.get(owner) ?? 0) + bytes);
    this.#total += bytes; this.#peak = Math.max(this.#peak, this.#total);
    return a;
  }
  remove(a: Allocation): void {
    if (!this.#live.delete(a.id)) return;
    this.#by.set(a.category, (this.#by.get(a.category) ?? 0) - a.bytes); this.#total -= a.bytes;
    const o = (this.#owner.get(a.owner) ?? 0) - a.bytes; if (o <= 0) this.#owner.delete(a.owner); else this.#owner.set(a.owner, o);
  }
  /** memory the engine does not allocate itself (the Device's pools, the canvas): the amount of `key` is set, not added */
  setExternal(key: string, category: Category, bytes: number): void {
    const was = this.#external.get(key);
    if (was && was.bytes === bytes) return;
    if (was) this.remove(was);
    this.#external.set(key, this.add(category, key, bytes, 'external'));
  }
  /** every external amount to 0 (the engine's close: the Device and the canvas are gone) */
  clearExternal(): void { for (const [key, a] of [...this.#external]) { this.remove(a); this.#external.delete(key); } }
  /** the device refused an allocation (out of memory): the limit falls to what is held now */
  refused(): void { this.#refusals++; this.#limit = Math.min(this.#limit, this.#total); }
  /** let the limit rise again (after memory was freed and an allocation went through) */
  raise(limit: number): void { this.#limit = Math.max(this.#limit, limit); }
}
