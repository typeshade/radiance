import { describe, expect, test } from 'bun:test';
import { PackCache } from './packs.ts';
import type { Fetcher } from './types.ts';

const opts = (reload = false) => ({ timeoutMs: 0, reload, signal: new AbortController().signal });
const setup = (max: number) => {
  const asked: string[] = [], net: Fetcher = async (url) => { asked.push(url); return new Uint8Array(Number(url.split('/')[1])); };
  const c = new PackCache(max, (u) => u.startsWith('pack')); return { asked, c, get: c.wrap(net) };
};

describe('packed files', () => {
  test('a file asked for again is read from memory; a file of one unit is not kept', async () => {
    const { asked, c, get } = setup(100);
    await get('pack/40', opts()); expect((await get('pack/40', opts())).length).toBe(40); await get('page/9', opts()); await get('page/9', opts());
    expect(asked).toEqual(['pack/40', 'page/9', 'page/9']); expect(c.stats).toEqual({ hits: 1, hitBytes: 40 }); expect(c.bytes).toBe(40);
  });
  test('the bytes stay under the bound: the file asked for the longest ago goes first', async () => {
    const { asked, c, get } = setup(100);
    await get('pack/40', opts()); await get('pack/50', opts()); await get('pack/40', opts()); await get('pack/30', opts());
    expect(c.bytes).toBe(70); await get('pack/50', opts()); expect(asked).toEqual(['pack/40', 'pack/50', 'pack/30', 'pack/50']);
    await get('pack/101', opts()); await get('pack/101', opts()); expect(asked.filter((x) => x === 'pack/101').length).toBe(2); expect(c.bytes).toBeLessThanOrEqual(100);
  });
  test('a damaged file is fetched past the cache and takes its place', async () => {
    const { asked, c, get } = setup(100);
    await get('pack/40', opts()); await get('pack/40', opts(true)); expect(asked.length).toBe(2); expect(c.bytes).toBe(40); c.clear(); expect(c.bytes).toBe(0);
  });
});
