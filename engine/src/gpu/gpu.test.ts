import { describe, expect, test } from 'bun:test';
import { Ledger, textureBytes, bytesPerTexel, levelLayout, formatInfo } from './ledger.ts';
import { Allocator } from './allocator.ts';
import { deviceRequest, WANTED_LIMITS } from './ext.ts';
import { misfit, needsFragment } from './compat.ts';

describe('ledger', () => {
  test('bytes of textures: levels, layers, samples, whole blocks', () => {
    expect(textureBytes(1024, 1024, 1, 'rgba8unorm', 11)).toBe(4 * 1398101);
    expect(textureBytes(1920, 1080, 1, 'bgra8unorm', 1, 4)).toBe(1920 * 1080 * 16);
    expect(textureBytes(4, 2, 3, 'r8unorm', 3)).toBe((8 + 2 + 1) * 3);
    // BC7: 16 B a 4x4 block; levels below 4x4 still take a whole block
    expect(textureBytes(16, 16, 1, 'bc7-rgba-unorm', 5)).toBe((16 + 4 + 1 + 1 + 1) * 16);
    expect(bytesPerTexel('bc7-rgba-unorm')).toBe(1);
    expect(bytesPerTexel('bc1-rgba-unorm')).toBe(0.5);
    expect(() => bytesPerTexel('nope')).toThrow('no texel size');
    expect(formatInfo('astc-4x4-unorm').renderable).toBe(false);
    expect(formatInfo('rgba8unorm').renderable).toBe(true);
  });
  test('the copy layout of a level: rows of blocks and the copy size in whole blocks', () => {
    expect(levelLayout('rgba8unorm', 256, 128, 1)).toEqual({ bytesPerRow: 512, rows: 64, copy: [128, 64], bytes: 32768 });
    expect(levelLayout('bc7-rgba-unorm', 256, 256, 0)).toEqual({ bytesPerRow: 1024, rows: 64, copy: [256, 256], bytes: 65536 });
    // level 7 of 256: 2x2 texels, one block, copied as 4x4
    expect(levelLayout('bc7-rgba-unorm', 256, 256, 7)).toEqual({ bytesPerRow: 16, rows: 1, copy: [4, 4], bytes: 16 });
    expect(levelLayout('astc-6x6-unorm', 100, 100, 0).bytesPerRow).toBe(17 * 16);
  });
  test('categories, owners (indexed), external amounts, peak; a refusal lowers the limit and raise lifts it', () => {
    const l = new Ledger(1000);
    const a = l.add('images', 'img:x', 400), b = l.add('geometry', 'lod:y', 300);
    expect(l.byCategory().images).toBe(400); expect(l.byOwner('lod:y')).toBe(300);
    l.remove(a); l.remove(a);
    expect(l.total).toBe(300); expect(l.peak).toBe(700); expect(l.byOwner('img:x')).toBe(0);
    l.setExternal('canvas', 'canvas', 100); l.setExternal('canvas', 'canvas', 150);
    expect(l.total).toBe(450); expect(l.byCategory().canvas).toBe(150);
    l.refused(); expect(l.limit).toBe(450); expect(l.fits(1)).toBe(false);
    l.remove(b); l.raise(800); expect(l.fits(350)).toBe(true); expect(l.refusals).toBe(1);
  });
  test('the allocator: free by handle or by owner; a refusal leaves the account and is thrown once by takeRefusal', () => {
    const al = new Allocator(), freed: string[] = [];
    const t1 = al.add({ n: 1 }, 100, 'images', 'u1', 'a', () => freed.push('t1'));
    al.add({ n: 2 }, 50, 'images', 'u1', 'b', () => freed.push('t2'));
    al.add({ n: 3 }, 70, 'targets', 'msaa', 'c', () => freed.push('t3'));
    expect(al.bytesOf('u1')).toBe(150);
    expect(al.freeOwner('u1')).toBe(150); expect(freed).toEqual(['t1', 't2']);
    al.free(t1); expect(freed.length).toBe(2);
    let hit = 0; al.onRefused((b) => { hit = b; });
    const big = al.add({ n: 4 }, 900, 'images', 'u2', 'd', () => {});
    al.refuse(big, 'out of memory');
    expect(hit).toBe(900); expect(al.ledger.total).toBe(70); expect(al.ledger.refusals).toBe(1);
    expect(() => al.takeRefusal()).toThrow('out of memory'); expect(() => al.takeRefusal()).not.toThrow();
  });
  test('the allocator: allocations of a run (explicit or through a scope across awaits) are freed by freeRun', async () => {
    const al = new Allocator(), freed: string[] = [];
    al.add({ n: 1 }, 100, 'images', 'u1', 'a', () => freed.push('a'), 7);
    const scope = al.withRun(8);
    scope.add({ n: 2 }, 40, 'images', 'u2', 'b', () => freed.push('b'));
    await Promise.resolve();
    const c = scope.add({ n: 3 }, 60, 'images', 'u2', 'c', () => freed.push('c'));
    al.add({ n: 4 }, 5, 'targets', 'frame', 'd', () => freed.push('d'));   // no run
    expect(al.bytesOfRun(8)).toBe(100); expect(al.bytesOfRun(7)).toBe(100);
    al.free(c); expect(al.bytesOfRun(8)).toBe(40);
    expect(al.freeRun(8)).toBe(40); expect(al.freeRun(8)).toBe(0);
    expect(al.bytesOf('u2')).toBe(0); expect(al.bytesOf('u1')).toBe(100);
    expect(al.freeOwner('u1')).toBe(100); expect(al.freeRun(7)).toBe(0);   // freed by owner: the run holds nothing
    expect(freed).toEqual(['c', 'b', 'a']); expect(al.ledger.total).toBe(5);
  });
});

describe('device request', () => {
  test('limits up to the adapter, optional features when present, as typed flags', () => {
    const adapterLimits: Record<string, number> = { maxBufferSize: 4 * 2 ** 30, maxStorageBufferBindingSize: 2 ** 31, maxTextureDimension2D: 16384, maxTextureArrayLayers: 2048 };
    const r = deviceRequest(new Set(['atomic-vec2u-min-max', 'texture-compression-bc', 'timestamp-query', 'shader-f16']), adapterLimits);
    expect(r.limits['maxBufferSize']).toBe(4 * 2 ** 30); expect(r.limits['maxStorageBufferBindingSize']).toBe(2 ** 31);
    expect(r.features.sort()).toEqual(['atomic-vec2u-min-max', 'shader-f16', 'texture-compression-bc', 'timestamp-query']);
    expect(r.caps).toEqual({ atomicVec2u: true, bc: true, astc: false, etc2: false, timestamp: true, f16: true, float32Filterable: false, rg11b10: false, subgroups: false });
    // a test of a device that lacks a feature: the cap is off and the feature is not asked for
    const w = deviceRequest(new Set(['atomic-vec2u-min-max', 'timestamp-query']), adapterLimits, ['atomicVec2u']);
    expect(w.features).toEqual(['timestamp-query']); expect(w.caps.atomicVec2u).toBe(false);
    expect(WANTED_LIMITS).toContain('maxBufferSize');
  });
});

describe('compat', () => {
  const main = { colors: ['bgra8unorm'], depth: 'depth32float', samples: 4 };
  test('a pipeline that fits, and the reasons one does not', () => {
    expect(misfit(main, { ...main, fragment: true, label: 'opaque' })).toBe('');
    expect(misfit(main, { colors: [], depth: 'depth32float', samples: 1, fragment: false, label: 'shadow' })).toMatch(/1 samples/);
    expect(misfit(main, { ...main, depth: null, fragment: true, label: 'x' })).toMatch(/depth none/);
    expect(misfit(main, { ...main, colors: ['rgba8unorm'], fragment: true, label: 'x' })).toMatch(/colour 0/);
  });
  test('WebKit needs a fragment stage; Chrome does not', () => {
    expect(needsFragment({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1' })).toBe(true);
    expect(needsFragment({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36' })).toBe(false);
    expect(needsFragment({ vendor: 'apple' })).toBe(true);
  });
});
