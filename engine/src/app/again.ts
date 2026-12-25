// A phone's browser can take the GPU device away while the page runs: it ends its GPU process when that holds too much or works
// too long. The page then loads once more, at the same place, with half of the memory and of the frame (open()'s `low`). The
// word for it is kept with the tab, so a page that loses the device there too stops and says so.
export interface Again { readonly at: string; readonly pos: readonly [number, number, number]; readonly yaw: number; readonly pitch: number; readonly note: string }
type Store = Pick<Storage, 'getItem' | 'setItem'>;
const KEY = 'radiance-again';

/** what the page of this address wrote down before it loaded once more, or null */
export function again(store: Store | null, at: string): Again | null {
  try { const a = JSON.parse(store?.getItem(KEY) ?? 'null') as Again | null; return a && a.at === at && a.pos.length === 3 && [...a.pos, a.yaw, a.pitch].every(Number.isFinite) ? a : null; } catch { return null; }
}
/** write it down: false when it cannot be kept (then the page must not load again: it would not know) */
export function keep(store: Store | null, a: Again): boolean {
  try { store?.setItem(KEY, JSON.stringify(a)); return again(store, a.at) !== null; } catch { return false; }
}
