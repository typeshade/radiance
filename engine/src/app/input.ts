// The page's mouse, fingers and keys, for the two ways to move (controls.ts).
//   walk  mouse: a click takes the mouse, then it looks round (Esc gives it back; where a page may not take it, a drag
//         looks). W A S D or the arrows, Shift runs, Space jumps. Fingers: the left side of the picture is a stick, the rest looks.
//   map   mouse: the left button moves the ground, the wheel zooms to the pointer, the right button (or Ctrl and the
//         left) turns and tilts. One finger moves the ground, two zoom, turn and (both up or down) tilt.
//         Keys: W A S D or the arrows move, + and - zoom, Q and E turn.
//   M changes between the two; 1 to 8 are the scene's views.
import { aloft, between, landed, MapMove, Walk, type Ground, type Pose, type Vec3 } from './controls.ts';

export type Mode = 'walk' | 'map';
export interface Input { readonly mode: Mode; set(mode: Mode): void; /** the pose was set from outside (a view): the mode that suits its height, or the one given */ placed(mode?: Mode): void; tick(dt: number): void }
const STICK = 56, MOVES: Record<string, readonly [number, number]> = { KeyW: [1, 0], ArrowUp: [1, 0], KeyS: [-1, 0], ArrowDown: [-1, 0], KeyD: [0, 1], ArrowRight: [0, 1], KeyA: [0, -1], ArrowLeft: [0, -1] };

export function input(canvas: HTMLCanvasElement, stick: HTMLElement | null, pose: Pose, ground: Ground, changed: (mode: Mode) => void, maps = true): Input {
  const walk = new Walk(pose, ground), map = new MapMove(pose, ground), keys = new Set<string>();
  let mode: Mode = 'walk', dragged = 0, way: { from: Pose; to: Pose; at: number } | null = null, jump = false;
  const copy = (): Pose => ({ ...pose, pos: [...pose.pos] }), locked = () => document.pointerLockElement === canvas;
  type Finger = { x: number; y: number; readonly x0: number; readonly y0: number; readonly does: 'look' | 'stick' | 'pan' | 'turn' };
  const down = new Map<number, Finger>();
  let hold: Vec3 | null = null, last: { t: number; x: number; z: number }[] = [], two: { d: number; a: number; mx: number; my: number; does: '' | 'pinch' | 'tilt'; /** the turn so far: the map follows it past 0.15, a pinch is never quite straight */ turned: number } | null = null, push: [number, number] = [0, 0];
  const nd = (x: number, y: number): [number, number] => { const r = canvas.getBoundingClientRect(); map.aspect = r.width / Math.max(1, r.height); return [(x - r.left) / r.width * 2 - 1, 1 - (y - r.top) / r.height * 2]; };
  const lens = () => pose.fov / Math.max(1, canvas.clientHeight);   // radians a pixel in the picture's middle
  const drop = () => { down.clear(); hold = null; two = null; push = [0, 0]; if (stick) stick.classList.remove('on'); canvas.classList.remove('held'); };
  const take = (m: Mode) => { drop(); walk.stop(); map.stop(); jump = false; mode = m; if (m === 'map' && locked()) document.exitPointerLock(); changed(m); };
  const pair = () => { const [a, b] = [...down.values()] as [Finger, Finger]; return { d: Math.max(20, Math.hypot(b.x - a.x, b.y - a.y)), a: Math.atan2(b.y - a.y, b.x - a.x), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; };
  // the fingers that are down take hold of the ground anew: each time one comes or goes
  const regrab = () => { last = []; two = null; hold = null; if (down.size === 1) { const f = [...down.values()][0]!; hold = map.grab(...nd(f.x, f.y)); } else if (down.size === 2) { two = { ...pair(), does: '', turned: 0 }; hold = map.grab(...nd(two.mx, two.my)); } };

  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
  canvas.addEventListener('pointerdown', (ev) => {
    if (way && mode === 'map') way = null;   // (on the way up: the map is held where it is)
    if (way || locked() || down.size > 1) return;
    dragged = 0; const mouse = ev.pointerType === 'mouse', r = canvas.getBoundingClientRect();
    const does = mode === 'map' ? (mouse && (ev.button === 2 || ev.ctrlKey) ? 'turn' : 'pan') : !mouse && ev.clientX - r.left < r.width * 0.45 && ![...down.values()].some((f) => f.does === 'stick') ? 'stick' : 'look';
    canvas.setPointerCapture(ev.pointerId); down.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY, does }); canvas.classList.add('held');
    if (does === 'stick' && stick) { stick.style.left = `${ev.clientX}px`; stick.style.top = `${ev.clientY}px`; stick.classList.add('on'); }
    if (does === 'turn') { map.stop(); hold = map.under(0, 0); } else if (does === 'pan') regrab();
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (way) return;
    // (a browser may report one wild jump when it takes the mouse)
    if (locked()) { if (Math.abs(ev.movementX) + Math.abs(ev.movementY) < 400) walk.look(ev.movementX * 0.0022, -ev.movementY * 0.0022); return; }
    const f = down.get(ev.pointerId); if (!f) return;
    const dx = ev.clientX - f.x, dy = ev.clientY - f.y; f.x = ev.clientX; f.y = ev.clientY; dragged += Math.abs(dx) + Math.abs(dy);
    if (f.does === 'look') { const k = lens() * (ev.pointerType === 'mouse' ? 1.6 : 2.4); walk.look(dx * k, -dy * k); }
    else if (f.does === 'stick') { const x = f.x - f.x0, y = f.y - f.y0, l = Math.hypot(x, y), k = Math.min(1, l / STICK) / (l || 1); push = [-y * k, x * k]; if (stick) stick.style.setProperty('--at', `${x * k * STICK}px, ${y * k * STICK}px`); }
    else if (f.does === 'turn') { if (hold) map.turn(dx * 0.006, -dy * 0.005, hold); }
    else if (two && hold && down.size === 2) {
      const n = pair(), zoomed = Math.abs(n.d - two.d), moved = Math.abs(n.my - two.my), turned = Math.atan2(Math.sin(n.a - two.a), Math.cos(n.a - two.a));
      if (!two.does) { if (moved > 14 && moved > 2 * zoomed && Math.abs(turned) < 0.12) two.does = 'tilt'; else if (zoomed > 10 || Math.abs(turned) > 0.12 || Math.abs(n.mx - two.mx) > 14) two.does = 'pinch'; else return; if (two.does === 'tilt') hold = map.under(0, 0); two = { ...two, ...n }; return; }
      if (two.does === 'tilt') map.turn(0, -(n.my - two.my) * 0.006, hold);
      else { map.zoom(two.d / n.d, hold); if (Math.abs(two.turned) < 0.15) two.turned += turned; else map.turn(-turned, 0, hold); map.drag(hold, ...nd(n.mx, n.my)); }
      two = { ...two, ...n };
    } else if (hold && down.size === 1) { map.drag(hold, ...nd(f.x, f.y)); last.push({ t: ev.timeStamp, x: pose.pos[0], z: pose.pos[2] }); if (last.length > 8) last.shift(); }
  });
  for (const up of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(up, (ev) => {
    const f = down.get(ev.pointerId); if (!f) return; down.delete(ev.pointerId); if (!down.size) canvas.classList.remove('held');
    if (f.does === 'stick') { push = [0, 0]; if (stick) { stick.classList.remove('on'); stick.style.left = stick.style.top = ''; stick.style.removeProperty('--at'); } }
    if (f.does !== 'pan') { if (f.does === 'turn') hold = null; return; }
    const recent = last.filter((p) => ev.timeStamp - p.t < 90), a = recent[0], b = recent[recent.length - 1]; regrab();
    if (!down.size && up === 'pointerup' && a && b && b.t - a.t > 8) { const s = 1000 / (b.t - a.t); map.slide((b.x - a.x) * s, (b.z - a.z) * s); }
  });
  canvas.addEventListener('click', (ev) => {
    if (mode !== 'walk' || way || dragged > 6 || locked() || (ev as PointerEvent).pointerType !== 'mouse' || !canvas.requestPointerLock) return;
    // (refused: in a frame that may not, or too soon after Esc. A drag looks round then)
    try { void (canvas.requestPointerLock() as unknown as Promise<void> | undefined)?.catch(() => {}); } catch { /* the same */ }
  });
  document.addEventListener('pointerlockchange', () => { drop(); keys.clear(); changed(mode); });
  canvas.addEventListener('dblclick', (ev) => { if (mode === 'map' && !way) map.zoomBy(-0.7, ...nd(ev.clientX, ev.clientY)); });
  canvas.addEventListener('wheel', (ev) => { ev.preventDefault(); if (mode !== 'map') return; way = null; const px = ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1); map.zoomBy(Math.min(Math.max(px * (ev.ctrlKey ? 0.01 : 0.0018), -0.6), 0.6), ...nd(ev.clientX, ev.clientY)); }, { passive: false });
  addEventListener('keydown', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.code === 'KeyM' && !ev.repeat) { api.set(mode === 'walk' ? 'map' : 'walk'); return; }
    if (ev.code === 'Space' && (ev.target as Element | null)?.tagName !== 'BUTTON') { ev.preventDefault(); if (!ev.repeat) jump = true; }
    if (ev.code.startsWith('Arrow')) ev.preventDefault();
    keys.add(ev.code);
  });
  addEventListener('keyup', (ev) => keys.delete(ev.code));
  addEventListener('blur', () => { keys.clear(); drop(); });

  const api: Input = {
    get mode() { return mode; },
    set(m) {
      if (m === mode || (m === 'map' && !maps)) return;
      if (way) { Object.assign(pose, way.to, { fov: pose.fov }); way = null; }
      nd(0, 0); const from = copy(), to = m === 'map' ? aloft(pose, ground) : landed(map); take(m);
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) Object.assign(pose, to); else way = { from, to, at: 0 };
    },
    placed(m) { way = null; take(maps ? m ?? (pose.eye > 6 ? 'map' : 'walk') : 'walk'); },
    tick(dt) {
      if (way) { way.at += dt / 0.9; Object.assign(pose, between(way.from, way.to, Math.min(1, way.at))); if (way.at >= 1) way = null; jump = false; return; }
      let ahead = push[0], side = push[1]; for (const k of keys) { const m = MOVES[k]; if (m) { ahead += m[0]; side += m[1]; } }
      ahead = Math.min(1, Math.max(-1, ahead)); side = Math.min(1, Math.max(-1, side));
      const hurry = keys.has('ShiftLeft') || keys.has('ShiftRight');
      if (mode === 'walk') { walk.tick(dt, { ahead, side, run: hurry || Math.hypot(...push) > 0.97, jump }); jump = false; return; }
      jump = false; map.tick(dt); if (ahead || side) map.push(dt * (hurry ? 2.5 : 1), ahead, side);
      const turn = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0), near = (keys.has('Equal') || keys.has('NumpadAdd') ? 1 : 0) - (keys.has('Minus') || keys.has('NumpadSubtract') ? 1 : 0);
      if (turn) map.turn(turn * dt * 1.2, 0, map.under(0, 0)); if (near) map.zoom(Math.exp(-near * dt * 1.5), map.under(0, 0));
    },
  };
  return api;
}
