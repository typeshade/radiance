import { describe, expect, test } from 'bun:test';
import { order, runFrame, targetSize, tierOf, TargetPool, TIERS, voxelBound, type PassDecl } from './graph.ts';

describe('pass graph', () => {
  test('the order follows the declared reads and writes, not the declaration order', () => {
    const passes: PassDecl<never>[] = [
      { name: 'resolve', kind: 'render', reads: ['picture'], writes: ['canvas'] },
      { name: 'main', kind: 'render', reads: ['shadowMap', 'visible'], writes: ['picture', 'depth'] },
      { name: 'hzb', kind: 'compute', reads: ['depth'], writes: ['hzb'], optional: true },
      { name: 'shadow', kind: 'render', reads: ['visible'], writes: ['shadowMap'], optional: true },
      { name: 'cull', kind: 'compute', reads: ['hzb@prev'], writes: ['visible'] },
    ];
    expect(order(passes)).toEqual(['cull', 'shadow', 'main', 'resolve', 'hzb']);
    expect(order(passes, new Set(['shadow', 'hzb']))).toEqual(['cull', 'main', 'resolve']);
    expect(() => order(passes, new Set(['main']))).toThrow('cannot be left out');
    // without @prev, cull reading the pyramid main's depth makes is a cycle
    expect(() => order([...passes.slice(0, 4), { name: 'cull', kind: 'compute', reads: ['hzb'], writes: ['visible'] }])).toThrow('cycle');
  });

  test('transient targets are leased from first to last use and reused next frame; a new size drops the old ones', () => {
    const made: string[] = [], dropped: string[] = [], log: string[] = [];
    const pool = new TargetPool((d) => { const t = `${d.format}#${made.length}`; made.push(t); return t; }, (t) => dropped.push(t));
    const passes: PassDecl<string[]>[] = [
      { name: 'resolve', kind: 'render', reads: ['msaa'], writes: ['canvas'], record: (l, t) => l.push(`resolve ${t('msaa')}`) },
      { name: 'main', kind: 'render', reads: [], writes: ['msaa', 'depth'], record: (l, t) => l.push(`main ${t('msaa')} ${t('depth')}`) },
    ];
    const at = (w: number) => ({ msaa: { size: [w, 10] as const, format: 'c', samples: 4 }, depth: { size: [w, 10] as const, format: 'd', samples: 4 } });
    expect(runFrame(passes, log, at(10), pool)).toEqual(['main', 'resolve']);
    expect(log).toEqual(['main c#0 d#1', 'resolve c#0']);
    runFrame(passes, log, at(10), pool);
    expect(made.length).toBe(2); expect(pool.idle).toBe(2);
    runFrame(passes, log, at(20), pool);
    expect(made.length).toBe(4); expect(dropped.sort()).toEqual(['c#0', 'd#1']);
    expect(() => runFrame([{ name: 'x', kind: 'render', reads: [], writes: [], record: (_l, t) => t('msaa') }], log, at(20), pool)).toThrow('did not declare');
  });
  test('a target read as name@prev is the one the last frame wrote, two of them in turn; the first frame and a new size give this frame\'s', () => {
    const made: string[] = [], dropped: string[] = [], log: string[] = [];
    const pool = new TargetPool<string>((d) => { const t = `${d.format}#${made.length}`; made.push(t); return t; }, (t) => dropped.push(t));
    const passes: PassDecl<string[], string>[] = [
      { name: 'main', kind: 'render', reads: [], writes: ['depth'], record: (l, t) => l.push(t('depth')) },
      { name: 'filter', kind: 'render', reads: ['depth', 'depth@prev'], writes: ['canvas'], record: (l, t) => l.push(`${t('depth')} after ${t('depth@prev')}`) },
    ];
    const at = (w: number) => ({ depth: { size: [w, 10] as const, format: 'd', samples: 1 } });
    for (let i = 0; i < 3; i++) runFrame(passes, log, at(10), pool);
    expect(log).toEqual(['d#0', 'd#0 after d#0', 'd#1', 'd#1 after d#0', 'd#0', 'd#0 after d#1']);
    runFrame(passes, log, at(20), pool);
    expect(log.at(-1)).toBe('d#2 after d#2'); expect(dropped.sort()).toEqual(['d#0', 'd#1']);
    pool.trim(new Set()); expect(dropped.length).toBe(3);
  });
});

describe('tiers', () => {
  test('desktop by default with MSAA; phone by form factor or software adapter; laptop by memory or a small adapter; URL override', () => {
    const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0 Safari/537.36';
    const d = tierOf({ userAgent: chrome, mobile: false, adapterMaxBuffer: 4 * 2 ** 30, deviceMemoryGB: 8 });
    expect(d.name).toBe('desktop'); expect(d.samples).toBe(4);
    // the default device limit (256 MiB) is not the adapter's: it does not make a desktop a phone
    expect(tierOf({ userAgent: chrome, adapterMaxBuffer: 2 ** 31 }).name).toBe('desktop');
    expect(tierOf({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/158.0 Mobile Safari/537.36', mobile: true }).name).toBe('phone');
    expect(tierOf({ userAgent: chrome, fallback: true }).name).toBe('phone');
    expect(tierOf({ userAgent: chrome, deviceMemoryGB: 4 }).name).toBe('laptop');
    expect(tierOf({ userAgent: chrome, adapterMaxBuffer: 2 ** 28 }).name).toBe('laptop');
    expect(tierOf({ userAgent: chrome, mobile: true, override: 'desktop' }).name).toBe('desktop');
  });
  test('target sizes', () => {
    expect(targetSize([1920, 1080], 1, TIERS[0]!, 8192)).toEqual([1920, 1080]);
    expect(targetSize([1000, 2000], 3, TIERS[2]!, 8192)).toEqual([800, 1600]);
  });
  test('a 4K page on a desktop is drawn at 2560 x 1440; an asked number of pixels wins; no side passes the tier\'s', () => {
    expect(targetSize([3840, 2160], 1, TIERS[0]!, 8192)).toEqual([2560, 1440]);
    expect(targetSize([1920, 1080], 2, TIERS[0]!, 8192)).toEqual([2560, 1440]);
    expect(targetSize([2560, 1440], 1, TIERS[0]!, 8192)).toEqual([2560, 1440]);
    expect(targetSize([3840, 2160], 1, TIERS[0]!, 8192, 3840 * 2160)).toEqual([3840, 2160]);
    expect(targetSize([7680, 4320], 1, TIERS[0]!, 8192, 1e9)).toEqual([3840, 2160]);
    const [w, h] = targetSize([5120, 1440], 1, TIERS[0]!, 8192); expect(w * h).toBeLessThanOrEqual(2560 * 1440); expect(w / h).toBeCloseTo(5120 / 1440, 2);
  });
});

describe('the voxels\' bound', () => {
  const of = (name: string) => tierOf({ override: name });
  test('comes from the tier: 1.5 on desktop, laptop and phone', () => {
    expect(['desktop', 'laptop', 'phone'].map((n) => voxelBound(of(n)))).toEqual([1.5, 1.5, 1.5]);
  });
  test('an explicit value wins on every tier', () => {
    for (const n of ['desktop', 'laptop', 'phone']) { expect(voxelBound(of(n), 1)).toBe(1); expect(voxelBound(of(n), 2)).toBe(2); }
  });
});
