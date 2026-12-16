import { GHOST_PERIOD, ghostFrame } from '../core/ghost3d';

/** Baton's startup logo: a small ghost and the wordmark, shaded along the theme gradient. */

const GHOST = [
  "   .-'''''''-.   ",
  '  /           \\  ',
  ' |  (o)   (o)  | ',
  ' |             | ',
  ' |     (_)     | ',
  ' |             | ',
  ' |/\\/\\/\\/\\/\\/\\/| ',
];

const WORD = [
  ' ____      _     _____   ___   _   _ ',
  '| __ )    / \\   |_   _| / _ \\ | \\ | |',
  '|  _ \\   / _ \\    | |  | | | ||  \\| |',
  '| |_) | / ___ \\   | |  | |_| || |\\  |',
  '|____/ /_/   \\_\\  |_|   \\___/ |_| \\_|',
];

// Periwinkle, lilac, pink, coral, peach.
const STOPS = [
  [0x9f, 0xb8, 0xff],
  [0xb7, 0x7f, 0xe8],
  [0xf0, 0x7f, 0xc6],
  [0xff, 0x9a, 0x7a],
  [0xff, 0xc5, 0x6b],
];

function shade(t: number): string {
  const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - i;
  const c = STOPS[i].map((a, k) => Math.round(a + (STOPS[i + 1][k] - a) * f));
  return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
}

/** Colour one line, column by column, along a gradient that spans `width` columns. */
function paint(line: string, offset: number, width: number): string {
  let out = '';
  let last = '';
  const chars = Array.from(line);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ') {
      out += ch;
      continue;
    }
    const s = shade((offset + i) / Math.max(1, width - 1));
    if (s !== last) out += s;
    last = s;
    out += ch;
  }
  return out + '\x1b[0m';
}

/** The logo as terminal text for a terminal `cols` wide, or '' when it would not fit. */
export function logoText(cols: number, subtitle: string): string {
  const gw = GHOST[0].length;
  const ww = Array.from(WORD[0]).length;
  const dim = '\x1b[38;2;118;115;111m';
  const lines: string[] = [];
  if (cols >= gw + ww + 6) {
    const width = gw + 3 + ww;
    for (let r = 0; r < GHOST.length; r++) {
      let line = ' ' + paint(GHOST[r], 0, width);
      if (r >= 1 && r <= WORD.length) line += '   ' + paint(WORD[r - 1], gw + 3, width);
      else if (r === WORD.length + 1) line += '   ' + dim + subtitle + '\x1b[0m';
      lines.push(line);
    }
  } else if (cols >= gw + 2) {
    for (const g of GHOST) lines.push(' ' + paint(g, 0, gw));
    lines.push(' ' + dim + subtitle + '\x1b[0m');
  } else return '';
  return '\r\n' + lines.join('\r\n') + '\r\n\r\n';
}

// ---------------------------------------------------------------- twirling intro


const INTRO_COLS = 50;
const INTRO_ROWS = 24;
/** One full turn, played faster than on the welcome page. */
const INTRO_MS = 2400;
const INTRO_FPS = 24;

function rgb(c: number[]): string {
  return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
}

function mix(stops: number[][], t: number): number[] {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  return stops[i].map((a, k) => Math.round(a + (stops[i + 1][k] - a) * f));
}

const RING_STOPS = [
  [0x9f, 0xb8, 0xff],
  [0xb7, 0x7f, 0xe8],
];

/** One ghost frame as coloured terminal lines, with the wordmark beside it when there's room. */
function introLines(t: number, cols: number, subtitle: string): string[] {
  const f = ghostFrame(t, { cols: INTRO_COLS, rows: INTRO_ROWS, aspect: 2.1 });
  const wordAt = Math.floor((INTRO_ROWS - WORD.length) / 2) - 1;
  const showWord = cols >= INTRO_COLS + 4 + Array.from(WORD[0]).length;
  const out: string[] = [];
  for (let r = 0; r < INTRO_ROWS; r++) {
    let line = ' ';
    let last = '';
    for (let c = 0; c < INTRO_COLS; c++) {
      const b = f.body[r][c];
      const g = f.ring[r][c];
      const ch = b !== ' ' ? b : g;
      if (ch === ' ') {
        line += ' ';
        continue;
      }
      // Diagonal gradient, top left to bottom right, like the README.
      const d = (c / INTRO_COLS) * 0.55 + (r / INTRO_ROWS) * 0.45;
      const s = rgb(b !== ' ' ? mix(STOPS, d) : mix(RING_STOPS, d));
      if (s !== last) line += s;
      last = s;
      line += ch;
    }
    line += '\x1b[0m';
    if (showWord) {
      const w = r - wordAt;
      if (w >= 0 && w < WORD.length) line += '   ' + paint(WORD[w], 0, Array.from(WORD[0]).length);
      else if (w === WORD.length + 1) line += '   \x1b[38;2;118;115;111m' + subtitle + '\x1b[0m';
    }
    out.push(line);
  }
  if (!showWord) out.push(' \x1b[38;2;118;115;111m' + subtitle + '\x1b[0m');
  return out;
}

/** Whether a terminal this size can hold the twirling ghost. */
export function introFits(cols: number, rows: number): boolean {
  return cols >= INTRO_COLS + 2 && rows >= INTRO_ROWS + 4;
}

export interface IntroHandle {
  /** Jump to the last frame now (a key was pressed). */
  finish(): void;
}

/**
 * Plays one twirl of the ghost at the top of a terminal, then leaves the last frame (face
 * front) in place as the tab's header and calls `done`. `write` is the terminal's writer.
 */
export function playIntro(
  write: (s: string) => void,
  cols: number,
  subtitle: string,
  animate: boolean,
  done: () => void,
): IntroHandle {
  const height = introLines(0, cols, subtitle).length;
  let finished = false;
  const frame = (t: number) => `\x1b[${height}A` + introLines(t, cols, subtitle).map((l) => '\r\x1b[2K' + l).join('\r\n') + '\r\n';
  write('\r\n\x1b[?25l' + '\r\n'.repeat(height));
  const end = () => {
    if (finished) return;
    finished = true;
    write(frame(0) + '\r\n\x1b[?25h');
    done();
  };
  if (!animate) {
    end();
    return { finish: end };
  }
  const start = performance.now();
  let last = 0;
  const tick = (now: number) => {
    if (finished) return;
    const e = now - start;
    if (e >= INTRO_MS) return end();
    if (now - last >= 1000 / INTRO_FPS) {
      last = now;
      write(frame((e / INTRO_MS) * GHOST_PERIOD));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return { finish: end };
}
