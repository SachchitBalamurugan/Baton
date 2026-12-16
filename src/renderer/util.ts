import type { BatonApi } from '../preload/api';

declare global {
  interface Window {
    baton: BatonApi;
  }
}

export const api = (): BatonApi => window.baton;

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> & { class?: string; style?: string };

/** Tiny element builder: h('div.foo', {title: 'x', onclick}, 'text', child). */
export function h<K extends keyof HTMLElementTagNameMap>(sel: K | `${K}.${string}`, attrs?: Attrs | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const [tag, ...classes] = sel.split('.');
  const el = document.createElement(tag as K);
  if (classes.length) el.className = classes.join(' ');
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'style') el.setAttribute('style', String(v));
      else if (k in el && typeof v !== 'string') (el as any)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

export function clear(el: Element) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function fmtAgo(ms: number, now = Date.now()): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const hr = Math.round(m / 60);
  if (hr < 48) return `${hr}h ago`;
  const d = Math.round(hr / 24);
  if (d < 60) return `${d}d ago`;
  return new Date(ms).toLocaleDateString();
}

let HOME = '';
export function setHome(h: string) {
  HOME = h.replace(/[\\/]+$/, '');
}
export function shortPath(p: string): string {
  if (HOME && (p === HOME || p.startsWith(HOME + '/') || p.startsWith(HOME + '\\'))) return '~' + p.slice(HOME.length);
  return p;
}
export function baseName(p: string): string {
  const t = p.replace(/[\\/]+$/, '');
  const i = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\'));
  return (i >= 0 ? t.slice(i + 1) : t) || p;
}
export function sameDir(a: string, b: string): boolean {
  const n = (s: string) => {
    let t = s.replace(/[\\/]+$/, '');
    if (/^[a-zA-Z]:/.test(t) || t.includes('\\')) t = t.replace(/\//g, '\\').toLowerCase();
    return t;
  };
  return n(a) === n(b);
}

export function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/**
 * Fuzzy match score: characters of the query must appear in order. Rewards matches at word
 * starts and runs of consecutive characters. Returns -1 when it doesn't match.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct - t.length * 0.1 + (direct === 0 || /[\s/\\\-_.:·]/.test(t[direct - 1]) ? 200 : 0);
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    const boundary = found === 0 || /[\s/\\\-_.:·]/.test(t[found - 1]);
    run = found === ti ? run + 1 : 0;
    score += 10 + run * 6 + (boundary ? 12 : 0) - Math.min(8, found - ti);
    ti = found + 1;
  }
  return score - t.length * 0.1;
}

export const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex', shell: 'Shell' } as const;
export const AGENT_SHORT = { claude: 'Claude', codex: 'Codex', shell: 'Shell' } as const;
export const AGENT_BADGE = { claude: 'CC', codex: 'CX', shell: 'SH' } as const;

export function isMac(): boolean {
  return navigator.platform.toLowerCase().includes('mac');
}
