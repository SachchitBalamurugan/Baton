/** The twirling ghost on the welcome page, drawn live from the shared 3D model. */
import { GHOST_PERIOD, ghostFrame } from '../core/ghost3d';

const COLS = 60;
const ROWS = 30;
const FPS = 20;

/**
 * A ghost element that animates while it is on screen and the window is visible.
 * Draws one still frame when the system asks for reduced motion.
 */
export function ghostAnimation(): HTMLElement {
  const box = document.createElement('div');
  box.className = 'ghost-anim';
  box.setAttribute('aria-hidden', 'true');
  const ring = document.createElement('pre');
  ring.className = 'ghost-ring';
  const body = document.createElement('pre');
  body.className = 'ghost-body';
  box.append(ring, body);

  const draw = (t: number) => {
    const f = ghostFrame(t, { cols: COLS, rows: ROWS, aspect: 1.9 });
    ring.textContent = f.ring.join('\n');
    body.textContent = f.body.join('\n');
  };
  draw(0);
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return box;

  const start = performance.now();
  let last = 0;
  const tick = (now: number) => {
    if (!box.isConnected) return; // the welcome page was rebuilt or closed
    if (!document.hidden && box.offsetParent && now - last >= 1000 / FPS) {
      last = now;
      draw(((now - start) / 1000) % GHOST_PERIOD);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return box;
}
