// A worker of tools/hero/skeleton.ts: the levels of one tube a message.
import { work, type Job } from './skeleton.ts';
declare const self: { onmessage: ((e: { data: Job }) => void) | null; postMessage(x: unknown): void };
self.onmessage = (e) => { self.postMessage(work(e.data)); };
