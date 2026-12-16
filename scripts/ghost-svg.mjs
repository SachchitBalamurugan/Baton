// Writes assets/ghost.svg: the twirling ghost from src/core/ghost3d.ts as a looping SVG.
// Run after `npm run build` (it reads the compiled module from dist/).
//   node scripts/ghost-svg.mjs [out.svg]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { ghostFrame, GHOST_PERIOD } = require(path.join(root, 'dist', 'src', 'core', 'ghost3d.js'));

const out = process.argv[2] || path.join(root, 'assets', 'ghost.svg');
const FRAMES = 48;
const COLS = 72;
const ROWS = 38;
const FONT = 11;
const CW = FONT * 0.6;
const LH = CW * 1.9;
const PAD = 18;
const W = Math.round(COLS * CW + PAD * 2);
const H = Math.round(ROWS * LH + PAD * 2);
const T = GHOST_PERIOD;

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function lines(rows, cls) {
  let s = '';
  rows.forEach((line, r) => {
    const text = line.trimEnd();
    const lead = text.length - text.trimStart().length;
    if (lead === text.length) return;
    const body = text.slice(lead);
    const x = (PAD + lead * CW).toFixed(1);
    const y = (PAD + (r + 0.8) * LH).toFixed(1);
    // textLength pins every row to the same grid, whatever monospace font the viewer has.
    s += `<text class="${cls}" x="${x}" y="${y}" textLength="${(body.length * CW).toFixed(1)}">${esc(body)}</text>`;
  });
  return s;
}

let frames = '';
for (let i = 0; i < FRAMES; i++) {
  const f = ghostFrame((i / FRAMES) * T, { cols: COLS, rows: ROWS, aspect: LH / CW });
  const delay = ((i / FRAMES) * T - T).toFixed(3);
  frames += `<g class="f" style="animation-delay:${delay}s">${lines(f.ring, 'r')}${lines(f.body, 'b')}</g>\n`;
}

const pct = (100 / FRAMES).toFixed(4);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Baton's ASCII ghost twirling inside a ring of characters">
<defs>
<linearGradient id="gb" gradientUnits="userSpaceOnUse" x1="${PAD}" y1="${PAD}" x2="${W - PAD}" y2="${H - PAD}">
<stop offset="0" stop-color="#9fb8ff"/><stop offset="0.3" stop-color="#b77fe8"/><stop offset="0.55" stop-color="#f07fc6"/><stop offset="0.8" stop-color="#ff9a7a"/><stop offset="1" stop-color="#ffc56b"/>
</linearGradient>
<linearGradient id="gr" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${W}" y2="${H}">
<stop offset="0" stop-color="#9fb8ff"/><stop offset="1" stop-color="#b77fe8"/>
</linearGradient>
<radialGradient id="glow"><stop offset="0" stop-color="#b77fe8" stop-opacity=".22"/><stop offset="1" stop-color="#b77fe8" stop-opacity="0"/></radialGradient>
</defs>
<style>
text{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",Menlo,monospace;font-size:${FONT}px;font-weight:700;white-space:pre}
.b{fill:url(#gb)}.r{fill:url(#gr);opacity:.9}
.f{opacity:0;animation:show ${T}s step-end infinite}
@keyframes show{0%{opacity:1}${pct}%{opacity:0}100%{opacity:0}}
@media (prefers-reduced-motion:reduce){.f{animation:none}.f:first-of-type{opacity:1}}
</style>
<rect width="${W}" height="${H}" rx="14" fill="#111114"/>
<ellipse cx="${W / 2}" cy="${H / 2}" rx="${W * 0.42}" ry="${H * 0.42}" fill="url(#glow)"/>
${frames}</svg>
`;
fs.writeFileSync(out, svg);
console.log(`${path.relative(root, out)}: ${FRAMES} frames, ${(svg.length / 1024).toFixed(0)} KB`);
