// In place of the kernel `finer` of shaders/gi.shade.ts where no voxels are (gpu.ts): it says of each block that is to be counted how many of its cells
// a surface reads. The numbers are made up (rules.ts cellsOf). It is a text, for the type check does not know the names of a shader.
export const COUNT = `"use typeshade";
import { TO_COUNT } from "../../shaders/lib-gifine.shade.ts";
import { bits } from "../../shaders/math/bits.shade.ts";

declare const blocks: storage<array<vec4<i32>>>;
declare const setsW: storage<array<atomic<u32>>, "read_write">;

@compute([1, 1, 1])
export function count(wid: builtin<"workgroup_id">): void {
  const w = u32(blocks[12 + wid.y].w);
  const i = w & 511;
  if (wid.x == 0 && bits(w, 10, 4) == TO_COUNT && i % 5 != 0) {
    atomicOr(setsW[i], u32(1) << (i % 8));
    atomicOr(setsW[i], u32(1) << ((i + 1) % 8));
    atomicAdd(setsW[i], (1 + i % 128) * 256);
  }
}
`;
