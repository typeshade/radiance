import { expect, test } from 'bun:test';
import { PagePool } from './pool.ts';
const host = () => ({ ledger: { setExternal() {} }, buffer: (size: number) => ({ size }) as unknown as GPUBuffer, range: (n: number) => ({ n }), free() {} });
for (const [align, bytes] of [[4, 65536], [4, 65532], [12, 65532], [12, 49152], [4, 32772]] as const) test(`PagePool: ranges of ${bytes} B, align ${align}`, () => {
  const p = new PagePool(host() as never, 'v', 4 << 20, 0, 'geometry', align, { maxChunks: 1 });
  let k = 0; try { for (let i = 0; i < 1000; i++) { p.alloc(bytes, 'u' + k); k++; } } catch (e) { }
  console.log(`PagePool align ${align}, ${bytes} B: ${k} fit in one 4 MiB chunk (64 pages) = ${(k * bytes / (4 << 20) * 100).toFixed(1)} % used; largePages ${p.stats.largePages}`);
  expect(k).toBeGreaterThan(0);
});
