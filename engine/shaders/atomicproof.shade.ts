"use typeshade";

// The proof of the native `atomic<vec2u>` form (compiler change 0194) on a device: many threads store 64-bit keys (y the high
// word, x the low word) into few cells, and the largest key of each cell stays. tools/vis/atomic_proof.ts compares the cells
// with a CPU reference.
declare const cells: storage<array<atomic<vec2u>>, "read_write">;

// one step of PCG: every bit of the input moves every bit of the result
export function pcg(x: u32): u32 {
  const h: u32 = x * 747796405 + 2891336453;
  const w: u32 = ((h >> ((h >> 28) + 4)) ^ h) * 277803737;
  return (w >> 22) ^ w;
}

@compute([64, 1, 1])
export function store(gid: builtin<"global_invocation_id">): void {
  const i = gid.x + gid.y * 65536;
  // the high word takes eight values only, so the low word decides most of the stores
  atomicStoreMax(cells[pcg(i) % cells.length], vec2u(pcg(i ^ 0x5bd1e995), pcg(i * 3 + 1) & 7));
}
