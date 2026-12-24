import { expect, test } from 'bun:test';
import { materialPart } from './clusters.ts';

test('a library part draws with the material it names, or with the assembly part', () => {
  const asm = { part: 2 };
  // a branch of two library parts, bark (the model's part 0) and leaves (the assembly's part 2)
  expect(materialPart({ part: 0, lib: 1, matPart: 0 }, asm, 4)).toBe(0);
  expect(materialPart({ part: 1, lib: 1 }, asm, 4)).toBe(2);
  // a part of the model keeps its own material, and an index past the model's parts takes the last
  expect(materialPart({ part: 1 }, asm, 4)).toBe(1);
  expect(materialPart({ part: 7 }, null, 4)).toBe(3);
  expect(materialPart({ part: 0, lib: 1, matPart: 9 }, asm, 4)).toBe(3);
});
