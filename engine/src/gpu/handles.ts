// What a layer above gpu/ holds of the GPU: names without an inside. A unit passes a handle on and gives it back to gpu/, and nothing else can be
// done with it, so no call of WebGPU stands outside this folder (design record 0113, section 5). A handle is the browser's own object and costs
// nothing. The declarations below let an object of WebGPU go where a handle is asked for. The other way takes a cast, which gpu/ alone makes.
declare const kind: unique symbol;
interface Handle<K extends string> { readonly [kind]: K }

export type Buf = Handle<'buffer'>;
export type Tex = Handle<'texture'>;
export type View = Handle<'view'>;
export type Smp = Handle<'sampler'>;
/** a buffer and a view that a file outside gpu/ still reads as the browser's own. They go with the last of those files (src/layers.test.ts OWED) */
export type OldBuf = GPUBuffer;
export type OldView = GPUTextureView;
/** what a kernel or a draw is given by the names of its bindings */
export type Binding = Handle<'binding'>;
/** a buffer, or `size` bytes of it from `offset` */
export interface Bytes { readonly buffer: Buf; readonly offset?: number; readonly size?: number }
/** what one name of a shader can be bound to */
export type Resource = Bytes | View | Smp;
/** the format of a texture, and how a draw is laid over what is there */
export type Format = GPUTextureFormat;
export type Blend = GPUBlendState;

declare global {
  interface GPUBuffer extends Handle<'buffer'> {}
  interface GPUTexture extends Handle<'texture'> {}
  interface GPUTextureView extends Handle<'view'> {}
  interface GPUSampler extends Handle<'sampler'> {}
  interface GPUBindGroup extends Handle<'binding'> {}
}

/** what a buffer is used for */
export const BUF = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 } as const;
/** what a texture is used for */
export const TEX = { COPY_SRC: 1, COPY_DST: 2, READ: 4, STORAGE: 8, TARGET: 16 } as const;
