// The part of bun's test API the engine's tests use (bun-types is not installed: only typescript and @webgpu/types are).
declare module 'bun:test' {
  interface Matchers {
    toBe(v: unknown): void;
    toEqual(v: unknown): void;
    toBeGreaterThan(v: number): void;
    toBeGreaterThanOrEqual(v: number): void;
    toBeLessThan(v: number): void;
    toBeLessThanOrEqual(v: number): void;
    toBeCloseTo(v: number, digits?: number): void;
    toContain(v: unknown): void;
    toHaveLength(n: number): void;
    toThrow(m?: string | RegExp | (new (...a: never[]) => Error)): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeDefined(): void;
    toBeUndefined(): void;
    toBeNull(): void;
    toBeInstanceOf(c: abstract new (...a: never[]) => unknown): void;
    toMatch(r: RegExp | string): void;
    readonly not: Matchers;
    readonly rejects: { toThrow(m?: string | RegExp): Promise<void> };
  }
  export function expect(v: unknown): Matchers;
  export function test(name: string, fn: () => void | Promise<void>, timeout?: number): void;
  export function describe(name: string, fn: () => void): void;
  export function setDefaultTimeout(ms: number): void;
}
declare module 'node:zlib' {
  export function gzipSync(b: Uint8Array, o?: { level?: number }): Uint8Array;
}
declare module 'node:fs' {
  export function readFileSync(p: string): Uint8Array;
  export function readFileSync(p: string, enc: 'utf8'): string;
  export function writeFileSync(p: string, d: string | Uint8Array): void;
  export function readdirSync(p: string, o?: { recursive?: boolean }): string[];
  export function statSync(p: string): { isFile(): boolean; isDirectory(): boolean; size: number };
  export function mkdirSync(p: string, o?: { recursive?: boolean }): void;
  export function existsSync(p: string): boolean;
  export function cpSync(a: string, b: string, o?: { recursive?: boolean }): void;
  export function rmSync(p: string, o?: { recursive?: boolean; force?: boolean }): void;
}
declare const process: { argv: string[]; execPath: string; pid: number; exit(code?: number): never; chdir(d: string): void; cwd(): string; env: Record<string, string | undefined> };
declare const Buffer: { from(b: ArrayBufferLike | Uint8Array): { equals(o: unknown): boolean } };
declare const Bun: { gc(force: boolean): void; hash(b: Uint8Array | string): bigint; deflateSync(b: Uint8Array, o?: { level?: number; library?: 'zlib' | 'libdeflate' }): Uint8Array; spawnSync(cmd: string[], o?: { cwd?: string; stdout?: 'pipe' | 'inherit'; stderr?: 'pipe' | 'inherit'; env?: Record<string, string | undefined> }): { exitCode: number; stdout: { toString(): string }; stderr: { toString(): string } }; build(o: unknown): Promise<{ success: boolean; logs: unknown[]; outputs: { path: string; size: number; kind: string; arrayBuffer(): Promise<ArrayBuffer> }[] }> };
declare module 'node:zlib' {
  export function inflateRawSync(b: Uint8Array): Uint8Array;
}
declare module 'node:path' {
  export function join(...p: string[]): string;
  export function dirname(p: string): string;
  export function relative(from: string, to: string): string;
  export function resolve(...p: string[]): string;
}
declare module 'node:url' {
  export function fileURLToPath(u: string | URL): string;
}
interface ImportMeta { readonly dir: string }
