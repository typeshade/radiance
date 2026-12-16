// lib/meshopt_decoder.mjs: a copy of the live site's meshoptimizer decoder (site/meshopt_decoder.mjs, MIT).
declare module '*/meshopt_decoder.mjs' {
  export const MeshoptDecoder: {
    readonly ready: Promise<void>;
    decodeVertexBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array, filter?: string): void;
    decodeIndexBuffer(target: Uint8Array, count: number, size: number, source: Uint8Array): void;
  };
}
