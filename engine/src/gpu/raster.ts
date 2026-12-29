// The plant raster's helpers over the native interface of ext.ts (gap G12): struct values packed by the
// manifest's own layouts (the pack's `bindings[].layout`, as the Device packs them), pipelines made from the
// pack's WGSL, and bind groups by binding name. Each pipeline uses the layout WebGPU derives from its entries
// ('auto'), so a bind group names only what that pipeline's entries reach (the pack's `entries[].bindings`).
import type { RasterOps } from './ext.ts';
import type { Resource } from './handles.ts';

interface FieldLayout { readonly kind: string; readonly type?: string; readonly size?: number; readonly length?: number; readonly stride?: number; readonly element?: FieldLayout; readonly columns?: number; readonly rows?: number; readonly columnStride?: number }
export interface StructLayout { readonly kind: 'struct'; readonly size: number; readonly fields: readonly { readonly name: string; readonly offset: number; readonly layout: FieldLayout }[] }
export interface RasterPack {
  readonly wgsl: string;
  readonly bindings: readonly { readonly name: string; readonly group: number; readonly binding: number; readonly layout?: StructLayout | FieldLayout }[];
  readonly entries: readonly { readonly name: string; readonly stage: string; readonly bindings: readonly { readonly name: string }[] }[];
}

/** a struct's bytes, written field by field by name (the manifest's offsets) */
export class StructData {
  readonly bytes: ArrayBuffer;
  readonly #f: Float32Array;
  readonly #u: Uint32Array;
  readonly #at = new Map<string, { offset: number; type: string; stride: number }>();
  constructor(readonly layout: StructLayout, count = 1, readonly stride = layout.size) {
    this.bytes = new ArrayBuffer(stride * count); this.#f = new Float32Array(this.bytes); this.#u = new Uint32Array(this.bytes);
    for (const f of layout.fields) {
      const L = f.layout, el = L.kind === 'array' ? L.element! : L;
      this.#at.set(f.name, { offset: f.offset, type: el.type ?? 'f32', stride: L.kind === 'array' ? L.stride! : 0 });
    }
  }
  /** write `v` into field `name` of record `rec` (element `index` of an array field) */
  put(name: string, v: ArrayLike<number>, rec = 0, index = 0): void {
    const a = this.#at.get(name); if (!a) throw new Error(`no field ${name} in the struct`);
    const o = (rec * this.stride + a.offset + index * a.stride) >> 2, arr = a.type === 'u32' || a.type === 'i32' ? this.#u : this.#f;
    for (let i = 0; i < v.length; i++) arr[o + i] = v[i]!;
  }
  /** each field that `values` has by its name */
  fill(values: Readonly<Record<string, unknown>>): void {
    for (const f of this.layout.fields) { const v = values[f.name] as ArrayLike<number> | undefined; if (v) this.put(f.name, v); }
  }
}
export const structOf = (pack: RasterPack, binding: string): StructLayout => {
  const b = pack.bindings.find((x) => x.name === binding);
  if (!b?.layout || b.layout.kind !== 'struct') throw new Error(`no struct binding ${binding}`);
  return b.layout as StructLayout;
};

export class RasterProgram {
  readonly module: GPUShaderModule;
  constructor(readonly ops: RasterOps, readonly pack: RasterPack, label: string, code = pack.wgsl) { this.module = ops.module(code, label); }
  /** the binding names the entries reach */
  namesOf(...entries: string[]): string[] {
    const s = new Set<string>(); for (const e of entries) { const x = this.pack.entries.find((y) => y.name === e); if (!x) throw new Error(`no entry ${e}`); for (const b of x.bindings) s.add(b.name); }
    return [...s];
  }
  /** a bind group of a pipeline (auto layout, group 0) from resources by name: only the names `entries` reach */
  group(pipe: GPURenderPipeline | GPUComputePipeline, entries: readonly string[], res: Readonly<Record<string, Resource | GPUBindingResource>>, label = ''): GPUBindGroup {
    // (hundreds of groups are made at a time: what the entries reach and the pipeline's layout are looked up once)
    const key = entries.join(); let want = this.#reach.get(key); if (!want) this.#reach.set(key, want = this.namesOf(...entries).map((n) => [n, this.pack.bindings.find((x) => x.name === n)!.binding]));
    let layout = this.#layouts.get(pipe); if (!layout) this.#layouts.set(pipe, layout = pipe.getBindGroupLayout(0));
    return this.ops.group({ label, layout, entries: want.map(([n, binding]) => {
      const r = res[n]; if (r === undefined) throw new Error(`bind group ${label}: no resource for ${n}`);
      return { binding, resource: r as GPUBindingResource };
    }) });
  }
  readonly #reach = new Map<string, (readonly [name: string, binding: number])[]>();
  readonly #layouts = new WeakMap<object, GPUBindGroupLayout>();
  compute(entry: string): GPUComputePipeline { return this.ops.compute({ layout: 'auto', compute: { module: this.module, entryPoint: entry } }); }
}
