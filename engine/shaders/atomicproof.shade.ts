"use typeshade";

// The proof of the native `atomic<vec2u>` form (compiler change 0194) on a device: many threads store 64-bit keys (y the high
// word, x the low word) into few cells, and the largest key of each cell stays. tools/vis/atomic_proof.ts compares the cells
// with a CPU reference.
import { pcg32 } from "./math/random.shade.ts";

declare const cells: storage<array<atomic<vec2u>>, "read_write">;

@compute([64, 1, 1])
export function store(gid: builtin<"global_invocation_id">): void {
  const i = gid.x + gid.y * 65536;
  // the high word takes eight values only, so the low word decides most of the stores
  atomicStoreMax(cells[pcg32(i) % cells.length], vec2u(pcg32(i ^ 0x5bd1e995), pcg32(i * 3 + 1) & 7));
}
