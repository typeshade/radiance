// In place of the kernels of shaders/gisee.shade.ts where no picture is (gpu.ts): a look finds cells until so many took a set in all. It is a text, for
// the type check does not know the names of a shader.
export const COUNT = `"use typeshade";
import { LISTED, ROOM_AT } from "../../shaders/lib-gifine.shade.ts";

declare const asked: storage<array<atomic<u32>>, "read_write">;
declare const took: storage<array<u32>, "read_write">;
const WANT: u32 = 20000;

@compute([1, 1, 1])
export function count(): void {
  const n = min(atomicLoad(asked[ROOM_AT]), WANT - min(took[0], WANT));
  atomicStore(asked[LISTED], n);
  took[0] = took[0] + n;
}
`;
