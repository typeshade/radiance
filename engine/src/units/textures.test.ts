// The image formats of a texture pair (units/ground.ts) and the ledger's bytes of the block formats it uses.
import { expect, test } from 'bun:test';
import { Encoder, loadScratch, pairFormats } from './ground.ts';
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

test('the encoder runs at most `slots` encodes at a time, after its pipelines; a failed encode lets its slot go', async () => {
  let made = 0;
  const eg = { raster: { module: () => ({}), computeAsync: async () => { made++; return {}; } } } as unknown as ConstructorParameters<typeof Encoder>[0];
  const enc = new Encoder(eg, { wgsl: '', bindings: [], entries: [] }, false, 2);
  let now = 0, most = 0;
  const work = (fail: boolean) => enc.lock(async () => {
    expect(made).toBe(4);                                   // bc1, bc3, bc7, texels: made before the first encode
    now++; most = Math.max(most, now);
    await new Promise((ok) => setTimeout(ok, 5));
    now--; if (fail) throw new Error('lost');
    return 1;
  });
  const r = await Promise.allSettled([work(false), work(true), work(false), work(false), work(true), work(false)]);
  expect(r.map((x) => x.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
  expect(most).toBe(2);
  expect(await work(false)).toBe(1);                        // the failed ones gave their slots back
  enc.hold(10); enc.hold(5); enc.hold(-15); enc.hold(3);
  expect(enc.stats.scratchPeak).toBe(15);
});

test('load scratch: the packed normal image, and with a block format the rgba8 pair, the blocks and the parameters', () => {
  const S = 1024, levels = 11, chain = textureBytes(S, S, 1, 'rgba8unorm', levels);
  expect(loadScratch(S, 'rgba8unorm')).toBe(S * S * 12);
  let blocks1 = 0; for (let l = 0; l < levels; l++) for (const f of ['bc1-rgba-unorm', 'bc7-rgba-unorm']) { const y = levelLayout(f, S, S, l); blocks1 += Math.ceil(y.bytesPerRow / 256) * 256 * y.rows; }
  expect(loadScratch(S, 'bc1-rgba-unorm')).toBe(S * S * 12 + 2 * chain + blocks1 + 2 * levels * 256);
  // 25.9 MB for a 1024 image; two encodes at a time held 51.76 MB at view deep (out/report/b2s3, scratchPeak)
  expect(Math.abs(2 * loadScratch(S, 'bc1-rgba-unorm') - 51.76e6)).toBeLessThan(0.02e6);
  expect(loadScratch(S, 'bc3-rgba-unorm')).toBeGreaterThan(loadScratch(S, 'bc1-rgba-unorm'));
});
