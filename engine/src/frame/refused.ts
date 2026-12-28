// A browser can refuse a frame that another browser draws: its own check of the commands says no, and the frame draws nothing. The
// first frames then leave out one part after another until one passes, so that there is a picture, and the refusals say which part it
// was. A frame refused later, or with every part left out, is the engine's error as before.

/** the words of an error: Safari's `stack` has no message in it */
export function wordsOf(e: unknown): string {
  const x = e as Error | null, m = String(x?.message ?? e), s = x?.stack; return !s ? m : s.includes(m) ? s : `${m}\n${s}`;
}
/** whether the browser refused the commands of a frame (typeshade/runtime, Frame.submit) */
export const isRefusal = (e: unknown): boolean => String((e as Error | null)?.message ?? '').startsWith('The frame did not validate');

/** the most frames it looks at: past them a refusal has another cause than a part that this browser never takes */
const FIRST = 120;
export class Refusals {
  /** what was refused, and what the next try left out */
  readonly notes: string[] = [];
  #at = 0;
  #last = '';
  /** `parts`: [name, how to leave it out], in the order they are tried */
  constructor(readonly parts: readonly (readonly [name: string, leave: () => void])[]) {}
  /** a refused frame: true when a part was left out and the next frame is worth a try. `more`: other messages of the device */
  next(e: unknown, frame: number, more: readonly string[] = []): boolean {
    if (!isRefusal(e) || frame > FIRST) return false;
    const m = [String((e as Error).message).replace(/^The frame did not validate: /, ''), ...more].join(' | ').slice(0, 600), p = this.parts[this.#at++];
    this.notes.push((m === this.#last ? 'same' : m) + (p ? `, without ${p[0]}:` : '')); this.#last = m; if (!p) return false;
    p[1](); return true;
  }
  /** one line, with what came of the last try: '' when nothing was refused */
  line(drawn: boolean): string { return this.notes.length ? `refused: ${this.notes.join(' ')}${this.#at <= this.parts.length ? (drawn ? ' ok' : ' ?') : ''}` : ''; }
}
