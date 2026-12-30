import { describe, expect, test } from 'bun:test';
import { tierOf, voxelBound } from '../frame/graph.ts';
import { readSwitches } from './switches.ts';

describe('the switch vtau', () => {
  test('absent: it reads as 0, the tier\'s value', () => {
    expect(readSwitches('').vtau).toBe(0);
    for (const [tier, v] of [['desktop', 1.5], ['laptop', 1.5], ['phone', 1.5]] as const) expect(voxelBound(tierOf({ override: tier }), readSwitches(`?tier=${tier}`).vtau)).toBe(v);
  });
  test('given: it wins over the tier', () => {
    const sw = readSwitches('?tier=phone&vtau=1'); expect(sw.vtau).toBe(1); expect(voxelBound(tierOf({ override: sw.tier }), sw.vtau)).toBe(1);
  });
});
describe('the switch shadow', () => {
  test('absent: the tier says it, the cone on a desktop, soft on a laptop and narrow on a phone', () => {
    expect(readSwitches('').shadow).toBe('');
    expect((['desktop', 'laptop', 'phone'] as const).map((tier) => tierOf({ override: tier }).edge)).toEqual(['rays', 'soft', 'narrow']);
  });
  test('given: soft or narrow', () => { expect(readSwitches('?shadow=narrow').shadow).toBe('narrow'); expect(readSwitches('?shadow=soft').shadow).toBe('soft'); });
});
