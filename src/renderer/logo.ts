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
