// Declarations of the Node APIs that tools/b3 uses beyond engine/types/bun-test.d.ts (Bun implements them).
declare module 'node:zlib' {
  export const constants: { BROTLI_PARAM_QUALITY: number };
  export function brotliCompressSync(b: Uint8Array, o?: { params?: Record<number, number> }): Uint8Array;
  export function deflateRawSync(b: Uint8Array, o?: { level?: number }): Uint8Array;
  export function deflateSync(b: Uint8Array): Uint8Array;
}
declare module 'node:child_process' {
  export function spawnSync(cmd: string, args: string[], o?: { maxBuffer?: number }): { status: number | null; stdout: Uint8Array; stderr: Uint8Array };
}
declare module 'node:v8' {
  export function serialize(x: unknown): Uint8Array;
  export function deserialize(b: Uint8Array): unknown;
}
declare class Worker { constructor(url: string); postMessage(x: unknown): void; terminate(): void; onmessage: ((e: { data: never }) => void) | null; onerror: ((e: { message?: string }) => void) | null }
