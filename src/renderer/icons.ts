// Small original icons for the sidebar. The agent marks are Baton's own drawings in each
// agent's color, not the official Claude or Codex logos.

const SVG: Record<string, string> = {
  // Speech bubble with a prompt mark.
  claude:
    '<path d="M4.5 3.5h11a2.5 2.5 0 0 1 2.5 2.5v6.5a2.5 2.5 0 0 1-2.5 2.5H10l-3.6 2.8a.5.5 0 0 1-.8-.4V15H4.5A2.5 2.5 0 0 1 2 12.5V6a2.5 2.5 0 0 1 2.5-2.5z" fill="var(--claude)"/>' +
    '<path d="M6.2 7.2l2.3 2-2.3 2" fill="none" stroke="#161616" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M10.2 11.3h3.4" stroke="#161616" stroke-width="1.6" stroke-linecap="round"/>',
  // Rounded hexagon with braces.
  codex:
    '<path d="M8.9 1.9a2.2 2.2 0 0 1 2.2 0l5.3 3.05a2.2 2.2 0 0 1 1.1 1.9v6.3a2.2 2.2 0 0 1-1.1 1.9l-5.3 3.05a2.2 2.2 0 0 1-2.2 0l-5.3-3.05a2.2 2.2 0 0 1-1.1-1.9v-6.3a2.2 2.2 0 0 1 1.1-1.9z" fill="var(--codex)"/>' +
    '<path d="M8.2 6.6c-1 0-1.3.5-1.3 1.3v.9c0 .5-.3.9-.9 1.2.6.3.9.7.9 1.2v.9c0 .8.3 1.3 1.3 1.3M11.8 6.6c1 0 1.3.5 1.3 1.3v.9c0 .5.3.9.9 1.2-.6.3-.9.7-.9 1.2v.9c0 .8-.3 1.3-1.3 1.3" fill="none" stroke="#161616" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  projects:
    '<path d="M2.5 5.5a2 2 0 0 1 2-2h3.2l1.8 2h6a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  usage:
    '<path d="M3.2 14.5a7 7 0 1 1 13.6 0" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    '<path d="M10 12.2l3.2-4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="10" cy="12.6" r="1.4" fill="currentColor"/>',
  // One agent branching into three helpers.
  agents:
    '<circle cx="10" cy="4.8" r="2.3" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<path d="M10 7.1v2.9M4.5 13V10h11v3M10 10v3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="4.5" cy="15.2" r="1.9" fill="currentColor"/><circle cx="10" cy="15.2" r="1.9" fill="currentColor"/><circle cx="15.5" cy="15.2" r="1.9" fill="currentColor"/>',
  settings:
    '<path d="M3 5.5h8M14.5 5.5H17M3 10h2.5M9 10h8M3 14.5h8M14.5 14.5H17" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    '<circle cx="12.7" cy="5.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="7.2" cy="10" r="1.7" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="12.7" cy="14.5" r="1.7" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  ghost:
    '<defs><linearGradient id="bg-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9fb8ff"/><stop offset=".35" stop-color="#b77fe8"/><stop offset=".65" stop-color="#f07fc6"/><stop offset="1" stop-color="#ffc56b"/></linearGradient></defs>' +
    '<path d="M10 2.2a6.3 6.3 0 0 1 6.3 6.3v8.6l-2.1-1.5-2.1 1.5-2.1-1.5-2.1 1.5-2.1-1.5-2.1 1.5V8.5A6.3 6.3 0 0 1 10 2.2z" fill="url(#bg-grad)"/>' +
    '<circle cx="7.6" cy="8.6" r="1.3" fill="#161616"/><circle cx="12.4" cy="8.6" r="1.3" fill="#161616"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  play: '<path d="M7 5l8 5-8 5z" fill="currentColor"/>',
};

export type IconName = keyof typeof SVG;

export function icon(name: IconName | string, size = 18, cls = ''): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = `icon icon-${name}${cls ? ' ' + cls : ''}`;
  span.innerHTML = `<svg viewBox="0 0 20 20" width="${size}" height="${size}" aria-hidden="true">${SVG[name] || ''}</svg>`;
  return span;
}
