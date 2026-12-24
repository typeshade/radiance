import { describe, expect, test } from 'bun:test';
import { CaughtUp, hudLine, Settle, viewNumbers, Window } from './metrics.ts';

describe('metrics', () => {
  test('the settle rule: more than three calm frames after the last change was ranked', () => {
    const s = new Settle(); const calm = { owed: 0, pending: 0, rankedFrame: 5, changeFrame: 5 };
    for (let i = 0; i < 3; i++) expect(s.frame(calm)).toBe(false);
    expect(s.frame(calm)).toBe(true);
    expect(s.frame({ ...calm, rankedFrame: 4 })).toBe(false);
    expect(s.frame(calm)).toBe(false);
  });
  test('view numbers and the HUD line', () => {
    const n = viewNumbers('deep', {
      stored: { store: 54.8e6, code: 2e5, codeGzip: 6e4 }, owed: 2,
      stats: { requests: 216, wireBytes: 36.5e6, byKind: {}, inFlight: 0, slow: 0, mostInFlight: 6, gpuBytes: 0, gpuFirstBytes: 0, budgetBytes: 0, evictions: 0, refetches: 0, deferred: 1, tooLarge: 0, cancelled: 0, aborted: 0, late: 0, heldBytes: 0, leaks: 0, refusals: 0, poolFull: 0, failed: [], stale: false, highBytes: 0, externalBytes: 0, holdMs: 2000, drained: 0, drainingBytes: 0 },
      first: { requests: 54, bytes: 4e6 },
      gpu: { total: 649e6, peak: 683e6, byCategory: { images: 330e6, targets: 87e6, far: 68e6, geometry: 57.5e6, instances: 36.5e6, shadow: 32e6, culling: 27.3e6, terrain: 9.2e6, work: 0, canvas: 0, pools: 0, readback: 0, other: 0 }, refusals: 0 },
      frame: { cpuMs: 2, gpuMs: 15, passMs: {} },
    });
    expect(hudLine(n)).toBe('deep  net 216 req 36.5 MB  GPU 649.0 MB (images 330.0, targets 87.0, far 68.0, geometry 57.5)  frame 2.0 ms GPU 15.0 ms  2 units to come, 1 over budget');
    const w = new Window(3); [5, 1, 9, 7].forEach((x) => w.push(x)); expect(w.median).toBe(7);
  });
  test('caught up under a moving camera: the camera does not reset it, the stream does', () => {
    const c = new CaughtUp(), s = new Settle();
    // a camera that moves every frame: changeFrame is always this frame, so Settle never settles
    for (let f = 10; f < 20; f++) { c.frame({ owed: 0, pending: 0, rankedFrame: f, streamFrame: 5 }); s.frame({ owed: 0, pending: 0, rankedFrame: f - 1, changeFrame: f }); }
    expect(c.caught).toBe(true);
    expect(s.settled).toBe(false);
    // a unit owed, or in flight, or a stream change not yet ranked: not caught up
    expect(c.frame({ owed: 1, pending: 0, rankedFrame: 20, streamFrame: 5 })).toBe(false);
    for (let f = 21; f < 30; f++) c.frame({ owed: 0, pending: 1, rankedFrame: f, streamFrame: 5 });
    expect(c.caught).toBe(false);
    for (let f = 30; f < 40; f++) c.frame({ owed: 0, pending: 0, rankedFrame: 29, streamFrame: 30 });
    expect(c.caught).toBe(false);
    // three calm frames are not enough, four are
    for (let f = 40; f < 43; f++) c.frame({ owed: 0, pending: 0, rankedFrame: f, streamFrame: 30 });
    expect(c.caught).toBe(false);
    expect(c.frame({ owed: 0, pending: 0, rankedFrame: 43, streamFrame: 30 })).toBe(true);
  });
});
