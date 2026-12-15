// The image formats of a texture pair (units/ground.ts) and the ledger's bytes of the block formats it uses.
import { expect, test } from 'bun:test';
import { pairFormats } from './ground.ts';
import { textureBytes, levelLayout } from '../gpu/ledger.ts';

test('pair formats: BC1 opaque colour, BC3 alpha-tested colour, BC7 nra; rgba8 without the encoder or below a block', () => {
  expect(pairFormats(true, false, 1024)).toEqual({ color: 'bc1-rgba-unorm', nra: 'bc7-rgba-unorm' });
  expect(pairFormats(true, true, 256)).toEqual({ color: 'bc3-rgba-unorm', nra: 'bc7-rgba-unorm' });
  expect(pairFormats(false, true, 256)).toEqual({ color: 'rgba8unorm', nra: 'rgba8unorm' });
  expect(pairFormats(true, false, 2)).toEqual({ color: 'rgba8unorm', nra: 'rgba8unorm' });
});

test('block-format bytes: a full mip chain, levels under a block count one whole block', () => {
  const S = 1024, levels = Math.log2(S) + 1;
  const rgba = textureBytes(S, S, 1, 'rgba8unorm', levels);
  // levels 1024..4 are whole blocks (1/8 and 1/4 of rgba8); 2x2 and 1x1 take one block each
  let bc1 = 0, bc3 = 0; for (let l = 0; l < levels; l++) { bc1 += levelLayout('bc1-rgba-unorm', S, S, l).bytes; bc3 += levelLayout('bc3-rgba-unorm', S, S, l).bytes; }
  expect(textureBytes(S, S, 1, 'bc1-rgba-unorm', levels)).toBe(bc1);
  expect(textureBytes(S, S, 1, 'bc3-rgba-unorm', levels)).toBe(bc3);
  expect(textureBytes(S, S, 1, 'bc7-rgba-unorm', levels)).toBe(bc3);
  expect(levelLayout('bc1-rgba-unorm', S, S, 10)).toEqual({ bytesPerRow: 8, rows: 1, copy: [4, 4], bytes: 8 });
  expect(rgba / bc1).toBeGreaterThan(7.99);
  expect(rgba / bc3).toBeGreaterThan(3.99);
});
