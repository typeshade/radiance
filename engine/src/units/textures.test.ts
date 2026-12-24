// The image formats of a texture pair (units/ground.ts) and the ledger's bytes of the block formats it uses.
import { expect, test } from 'bun:test';
import { BLOCK_FORMATS, blocksOf, Encoder, loadScratch, NRA_CODEC, pairFormats } from './ground.ts';
import { textureBytes, levelLayout } from '../gpu/ledger.ts';

test('pair formats: BC1 opaque colour, BC3 alpha-tested colour, two BC5 planes (or BC7); rgba8 without the encoder or below a block', () => {
  expect(NRA_CODEC).toBe('bc5');
  expect(pairFormats('bc', false, 1024)).toEqual({ color: 'bc1-rgba-unorm', nra: 'bc5-rg-unorm', ro: 'bc5-rg-unorm' });
  expect(pairFormats('bc', true, 256)).toEqual({ color: 'bc3-rgba-unorm', nra: 'bc5-rg-unorm', ro: 'bc5-rg-unorm' });
  // the BC7 option: one array of all four planes, no ro array (the pair's 1 x 1 stand-in says so to the shaders)
  expect(pairFormats('bc', false, 1024, 'bc7')).toEqual({ color: 'bc1-rgba-unorm', nra: 'bc7-rgba-unorm', ro: null });
  expect(pairFormats(null, true, 256)).toEqual({ color: 'rgba8unorm', nra: 'rgba8unorm', ro: null });
  expect(pairFormats('bc', false, 2)).toEqual({ color: 'rgba8unorm', nra: 'rgba8unorm', ro: null });
});

test('GPU bytes of the planes: two BC5 are 2 B a texel, twice BC7 and half of rgba8', () => {
  const S = 1024, levels = Math.log2(S) + 1;
  const bc5 = textureBytes(S, S, 1, 'bc5-rg-unorm', levels), bc7 = textureBytes(S, S, 1, 'bc7-rgba-unorm', levels);
  expect(bc5).toBe(bc7);
  const rgba = textureBytes(S, S, 1, 'rgba8unorm', levels);
  expect(rgba / (2 * bc5)).toBeGreaterThan(1.99);
  expect(rgba / (2 * bc5)).toBeLessThan(2.01);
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

test('a device without BC takes ETC2 and EAC, and their blocks have the same bytes', () => {
  expect(blocksOf({ bc: true, etc2: true })).toBe('bc'); expect(blocksOf({ bc: false, etc2: true })).toBe('etc2'); expect(blocksOf({ bc: false, etc2: false })).toBe(null); expect(blocksOf({ bc: true, etc2: true }, false)).toBe(null);
  expect(pairFormats('etc2', false, 1024)).toEqual({ color: 'etc2-rgb8unorm', nra: 'eac-rg11unorm', ro: 'eac-rg11unorm' });
  expect(pairFormats('etc2', true, 1024)).toEqual({ color: 'etc2-rgba8unorm', nra: 'eac-rg11unorm', ro: 'eac-rg11unorm' });
  for (const k of ['rgb', 'rgba', 'rg'] as const) for (let l = 0; l < 11; l++) expect(levelLayout(BLOCK_FORMATS.etc2[k], 1024, 1024, l)).toEqual(levelLayout(BLOCK_FORMATS.bc[k], 1024, 1024, l));
});

test('the encoder runs at most `slots` encodes at a time, after its pipelines; a failed encode lets its slot go', async () => {
  let made = 0;
  const eg = { raster: { module: () => ({}), computeAsync: async () => { made++; return {}; } } } as unknown as ConstructorParameters<typeof Encoder>[0];
  const enc = new Encoder(eg, { wgsl: '', bindings: [], entries: [] }, false, 2);
  let now = 0, most = 0;
  const work = (fail: boolean) => enc.lock(async () => {
    expect(made).toBe(6);                                   // bc1, bc3, bc5, bc5ba, bc7, texels: made before the first encode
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
  const blocksOf = (fs: string[]) => { let b = 0; for (let l = 0; l < levels; l++) for (const f of fs) { const y = levelLayout(f, S, S, l); b += Math.ceil(y.bytesPerRow / 256) * 256 * y.rows; } return b; };
  // BC7 option: colour and one BC7 image; 25.9 MB for a 1024 image, two encodes at a time held 51.76 MB at view deep
  // (out/report/b2s3, scratchPeak)
  expect(loadScratch(S, 'bc1-rgba-unorm', 'bc7')).toBe(S * S * 12 + 2 * chain + blocksOf(['bc1-rgba-unorm', 'bc7-rgba-unorm']) + 2 * levels * 256);
  expect(Math.abs(2 * loadScratch(S, 'bc1-rgba-unorm', 'bc7') - 51.76e6)).toBeLessThan(0.02e6);
  // two BC5 (the default): one image of blocks more
  expect(loadScratch(S, 'bc1-rgba-unorm')).toBe(S * S * 12 + 2 * chain + blocksOf(['bc1-rgba-unorm', 'bc5-rg-unorm', 'bc5-rg-unorm']) + 3 * levels * 256);
  expect(loadScratch(S, 'bc3-rgba-unorm')).toBeGreaterThan(loadScratch(S, 'bc1-rgba-unorm'));
});
