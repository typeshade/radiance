// The work of a frame says the same to the browser as before, from objects that are made once (design record 0113, section 11, rule 4).
import { expect, test } from 'bun:test';
import { PassClock } from './clock.ts';
import type { EngineGpu } from './device.ts';
import type { RasterOps } from './ext.ts';
import type { Buf, View } from './handles.ts';
import { Work, type Commands } from './work.ts';

/** a device that writes down each call as it is made */
function stand(timed: boolean) {
  const calls: string[] = [], say = (who: string, name: string, args: unknown[]): void => { calls.push(`${who}.${name} ${JSON.stringify(args)}`); };
  let passes = 0; const maps: (() => void)[] = [];
  const pass = (): object => { const who = `pass${passes++}`; return new Proxy({}, { get: (_, name) => (...a: unknown[]) => say(who, String(name), a) }); };
  const encoder = (who: string): object => new Proxy({}, { get: (_, name) => (...a: unknown[]) => { say(who, String(name), a); return /^begin/.test(String(name)) ? pass() : undefined; } });
  const times = new BigUint64Array([0n, 1_000_000n, 2_000_000n, 5_000_000n, 5_000_000n, 6_000_000n]);
  const ops = { timestamps: timed ? 'frame times' : null, querySet: () => (timed ? 'pass times' : null), nativeEncoder: (e: object) => e, nativePass: (p: object) => p, encoder, queue: { submit() {} } } as unknown as RasterOps;
  const buffer = (_n: number, _u: number, _a: string, _b: string, label: string) => ({ label, getMappedRange: () => times.buffer, unmap() {}, mapAsync: () => ({ then: (ok: () => void) => { maps.push(ok); } }) });
  return { calls, maps, encoder, pass, work: new Work(ops), eg: { raster: ops, buffer } as unknown as EngineGpu<'texprep'> };
}

test('each pass gets its own label, picture and times, also when the object that says them is used again', () => {
  const s = stand(true), clock = new PassClock(s.eg, 3, 'c'), c = s.work.of(s.encoder('A')), pic = (n: string): View => n as unknown as View;
  clock.begin();
  c.compute('a', [clock, 'x']).end(); c.compute('a').end(); c.compute().end(); c.compute('b', [clock, 'x']).over(3).end();
  c.over('o', pic('p1'), [clock, 'y']).end(); c.over('o', pic('p2')).end(); c.fresh('f', pic('p3')).end();
  const w = (k: number) => ({ querySet: 'pass times', beginningOfPassWriteIndex: 2 * k, endOfPassWriteIndex: 2 * k + 1 });
  expect(s.calls.filter((l) => l.startsWith('A.')).map((l) => JSON.parse(l.slice(l.indexOf('[')))[0])).toEqual([
    { label: 'a', timestampWrites: w(0) }, { label: 'a' }, {}, { label: 'b', timestampWrites: w(1) },
    { label: 'o', colorAttachments: [{ view: 'p1', loadOp: 'load', storeOp: 'store' }], timestampWrites: w(2) }, { label: 'o', colorAttachments: [{ view: 'p2', loadOp: 'load', storeOp: 'store' }] },
    { label: 'f', colorAttachments: [{ view: 'p3', loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] }]);
  expect(s.calls).toContain('pass3.dispatchWorkgroups [3]');
});

test('a list of its own in the middle of a pass leaves the pass of the frame alone', () => {
  const s = stand(false), cp = s.work.of(s.encoder('A')).compute('frame');
  s.work.now('own', (c) => c.compute('other').over(1).end());
  cp.over(2).end();
  expect(s.calls.filter((l) => l.startsWith('pass'))).toEqual(['pass1.dispatchWorkgroups [1]', 'pass1.end []', 'pass0.dispatchWorkgroups [2]', 'pass0.end []']);
});

test('a frame uses the objects of the last one', () => {
  const s = stand(false), a = s.work.of(s.encoder('A')), p = a.compute('x'), d = s.work.within(s.pass());
  expect(s.work.of(s.encoder('B'))).toBe(a); expect(a.compute('y')).toBe(p); expect(s.work.within(s.pass())).toBe(d);
  a.copy('u' as unknown as Buf, 0, 'v' as unknown as Buf, 0, 4); expect(s.calls.at(-1)!.startsWith('B.copyBufferToBuffer')).toBe(true);
});

test('the clock tells the times of the frame that it read, while later frames go on', () => {
  const s = stand(true), clock = new PassClock(s.eg, 3, 'c'), got: number[][] = []; clock.seen = (ms, work) => got.push([ms, work]);
  const frame = (kinds: readonly string[], work: number): void => { const c: Commands = s.work.of(s.encoder('A')); clock.begin(); for (const k of kinds) c.compute(k, [clock, k]).end(); c.time(clock, work); clock.read(); };
  frame(['a', 'b', 'a'], 7); frame(['b'], 8); frame(['a'], 9);   // (both read-back buffers are out: the third says nothing)
  expect(s.maps.length).toBe(2); s.maps[0]!(); s.maps[1]!();
  expect(got).toEqual([[5, 7], [1, 8]]); expect(clock.ms).toEqual({ frame: [5, 1], a: [2], b: [3, 1] });
  frame(['b'], 10); expect(s.maps.length).toBe(3); s.maps[2]!(); expect(got.at(-1)).toEqual([1, 10]);
});
