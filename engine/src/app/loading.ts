// The loading screen: the rows of the engine's log (src/engine/loading.ts) as a debug overlay shows them. The page itself holds the
// box and its first row (index.html), so that it is up before this file is. Written a few times a second, and only what changed.
import type { LoadLog, LoadRow, LoadView, RowName } from '../engine/loading.ts';

const EN: Readonly<Record<RowName, string>> = { code: 'code', gpu: 'GPU device', scene: 'scene', shaders: 'shaders', terrain: 'terrain', geometry: 'geometry', textures: 'textures', instances: 'instances', light: 'GI' };
const KO: Readonly<Record<RowName, string>> = { code: '코드', gpu: 'GPU 장치', scene: '장면 정보', shaders: '셰이더', terrain: '지형', geometry: '지오메트리', textures: '텍스처', instances: '배치', light: '간접광' };
const mb = (b: number, unit = true): string => (b / 1e6).toFixed(b < 995e4 ? 2 : 1) + (unit ? ' MB' : ''), sec = (ms: number): string => (ms / 1000).toFixed(1) + ' s';

export interface Line { readonly label: string; readonly value: string; readonly time: string; /** 0 to 1; null: no share is known */ readonly share: number | null; readonly state: LoadRow['state'] }
export interface Panel { readonly head: string; readonly lines: readonly Line[]; /** after a failure: the reason, and the GPU's memory by part */ readonly note: string; readonly failed: boolean }

function line(r: LoadRow, ko: boolean, held: number | null): Line {
  const parts: string[] = r.name === 'gpu' && held !== null ? [`${(held / 1e6).toFixed(0)} MB`] : [], b = r.bytes, all = b?.[1] ?? null, i = r.items;
  if (i) parts.push(i[0] < i[1] || r.name !== 'light' ? `${i[0]} / ${i[1]}` : '');
  if (b && (b[0] > 0 || all)) parts.push(all !== null && b[0] < all ? `${mb(b[0], false)} / ${mb(all)}` : mb(b[0]));
  if (r.upload && (all === null || b![0] >= all)) parts.push(`${ko ? '업로드' : 'upload'} ${r.upload}`);
  if (r.missing) parts.push(`${ko ? '실패' : 'failed'} ${r.missing}`);
  const share = r.state === 'done' ? 1 : i && r.name !== 'scene' ? i[0] / Math.max(1, i[1]) : b && all ? b[0] / all : null;
  return { label: (ko ? KO : EN)[r.name], value: parts.filter(Boolean).join('  '), time: r.ms !== null ? sec(r.ms) : '', share, state: r.state };
}
/** what the box says */
export function panelOf(v: LoadView, ko: boolean): Panel {
  const f = v.failed, m = v.memory;
  const head = f ? [ko ? '실패' : 'FAILED', (ko ? KO : EN)[f.row], sec(v.ms), v.about]
    : [ko ? '로딩' : 'loading', sec(v.ms), v.rate !== null ? `${mb(v.rate)}/s` : '', v.left !== null ? (ko ? `다운로드 남음 ${sec(v.left)}` : `download ${sec(v.left)} left`) : ''];
  const note = f ? [f.reason.replace(/https?:\/\/[^/\s]+\//g, ''), `${m ? `GPU ${(m.total / 1e6).toFixed(0)} MB  ${ko ? '최대' : 'peak'} ${(m.peak / 1e6).toFixed(0)}  ${ko ? '한도' : 'budget'} ${(m.ceiling / 1e6).toFixed(0)}  ` : ''}${ko ? '프레임' : 'frames'} ${v.frames}`, m ? m.parts.map(([n, b]) => `${n}\u00a0${(b / 1e6).toFixed(1)}`).join('  ') : ''].filter(Boolean).join('\n') : '';
  return { head: head.filter(Boolean).join('  '), lines: v.rows.map((r) => line(r, ko, m?.total ?? null)), note, failed: !!f };
}

/** The box on the page. `start` writes it every 200 ms until `stop`; a failure stays on the screen, also one that comes after `stop`. */
export class LoadPanel {
  readonly #root: HTMLElement; readonly #log: LoadLog; readonly #ko: boolean; readonly #rows: HTMLElement[] = []; #timer: ReturnType<typeof setInterval> | null = null;
  constructor(root: HTMLElement, log: LoadLog, ko: boolean) { this.#root = root; this.#log = log; this.#ko = ko; }
  get shown(): boolean { return !this.#root.hidden; }
  start(): void { this.#root.dataset['on'] = ''; this.write(); this.#timer = setInterval(() => { this.write(); }, 200); }
  write(): void {
    const p = panelOf(this.#log.read(), this.#ko), R = this.#root, set = (e: Element | null, t: string) => { if (e && e.textContent !== t) e.textContent = t; };
    set(R.querySelector('.head'), p.head); set(R.querySelector('.note'), p.note); if (p.failed) { R.hidden = false; R.dataset['failed'] = ''; this.#end(); }
    const box = R.querySelector('.rows')!;
    while (this.#rows.length < p.lines.length) { const e = (box.children[this.#rows.length] ?? box.appendChild(box.children[0]!.cloneNode(true))) as HTMLElement; this.#rows.push(e); }
    this.#rows.forEach((e, i) => {
      const l = p.lines[i]; e.hidden = !l; if (!l) return;
      [l.label, l.value, l.time].forEach((t, k) => { set(e.children[k]!, t); });
      if (e.dataset['is'] !== l.state) e.dataset['is'] = l.state;
      const w = l.share === null ? '0' : l.share.toFixed(3); if (e.style.getPropertyValue('--at') !== w) e.style.setProperty('--at', w);
    });
  }
  #end(): void { if (this.#timer !== null) clearInterval(this.#timer); this.#timer = null; }
  /** the view is here */
  stop(): void { this.#end(); this.#log.closed = true; this.#root.hidden = true; }
  fail(reason: string): void { this.#log.fail(reason); this.write(); }
}
