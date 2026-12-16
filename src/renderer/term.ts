import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { api, h } from './util';

export const THEME: ITheme = {
  background: '#161616',
  foreground: '#ecebe8',
  cursor: '#f07fc6',
  cursorAccent: '#161616',
  selectionBackground: '#b77fe855',
  selectionInactiveBackground: '#b77fe830',
  black: '#222222',
  red: '#ef6b73',
  green: '#8fcf7e',
  yellow: '#ffc56b',
  blue: '#9fb8ff',
  magenta: '#b77fe8',
  cyan: '#7fd8e6',
  white: '#d6d4d0',
  brightBlack: '#6a6865',
  brightRed: '#ff8088',
  brightGreen: '#a6e092',
  brightYellow: '#ffd88f',
  brightBlue: '#bccdff',
  brightMagenta: '#f07fc6',
  brightCyan: '#9fe6f0',
  brightWhite: '#f7f6f3',
  scrollbarSliderBackground: '#ffffff18',
  scrollbarSliderHoverBackground: '#ffffff28',
  scrollbarSliderActiveBackground: '#ffffff38',
};

export interface TermHandlers {
  onInput(data: string): void;
  onResize(cols: number, rows: number): void;
  /** Return true if the key is an app shortcut that xterm must ignore. */
  isAppKey(e: KeyboardEvent): boolean;
  onCopied?(chars: number): void;
  /** OSC 9;4 progress (ConEmu / Windows Terminal): state 0 clear, 1 normal, 2 error, 3 busy, 4 paused. */
  onProgress?(state: number, percent: number): void;
}

// Chromium keeps only about 16 WebGL contexts per page. Like Ghostty, which frees GPU resources for
// surfaces that aren't on screen, only the most recently shown tabs keep their GPU renderer.
// Split panes that are on screen count too: past the cap, extra visible panes draw with the DOM
// renderer until a GPU slot frees up.
const MAX_GPU_VIEWS = 6;
const gpuViews: TermView[] = [];
let webglBroken = false;
let contextLosses = 0;

/** One xterm instance with its addons, a find bar and a banner slot. Stays alive while hidden. */
export class TermView {
  readonly pane: HTMLDivElement;
  readonly banners: HTMLDivElement;
  readonly host: HTMLDivElement;
  readonly term: Terminal;
  private fitAddon = new FitAddon();
  private search = new SearchAddon();
  private findBar: HTMLDivElement;
  private findInput: HTMLInputElement;
  private findCount: HTMLSpanElement;
  private ro: ResizeObserver;
  private lastSize = '';
  private fitTimer = 0;
  private webgl: WebglAddon | null = null;
  private gpu: boolean;
  private baseFontSize: number;

  constructor(parent: HTMLElement, font: { family: string; size: number; gpu?: boolean }, private handlers: TermHandlers) {
    this.gpu = font.gpu !== false;
    this.baseFontSize = font.size;
    this.banners = h('div.banners');
    this.host = h('div.term-host');
    this.findInput = h('input.find-input', { placeholder: 'Find', spellcheck: false });
    this.findCount = h('span.find-count');
    this.findBar = h(
      'div.findbar.hidden',
      null,
      this.findInput,
      this.findCount,
      h('button.icon-btn', { title: 'Previous (Shift+Enter)', onclick: () => this.findPrev() }, '↑'),
      h('button.icon-btn', { title: 'Next (Enter)', onclick: () => this.findNext() }, '↓'),
      h('button.icon-btn', { title: 'Close (Esc)', onclick: () => this.closeFind() }, '×'),
    );
    this.pane = h('div.pane.hidden', null, this.banners, this.host, this.findBar);
    parent.append(this.pane);

    this.term = new Terminal({
      fontFamily: font.family,
      fontSize: font.size,
      lineHeight: 1.15,
      scrollback: 10000,
      cursorBlink: true,
      cursorStyle: 'bar',
      allowProposedApi: true,
      allowTransparency: false,
      macOptionIsMeta: true,
      drawBoldTextInBrightColors: false,
      minimumContrastRatio: 1,
      theme: THEME,
      windowsPty: navigator.userAgent.includes('Windows') ? { backend: 'conpty' } : undefined,
      // OSC 8 hyperlinks (Claude Code prints file and PR links this way). Only web links open.
      linkHandler: {
        activate: (ev, uri) => {
          ev.preventDefault();
          if (/^https?:\/\//i.test(uri)) window.open(uri, '_blank');
        },
      },
    });
    // Unicode 11 widths, so emoji and spinner glyphs take the same cells the agents expect.
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    // OSC 52: let programs (an agent over ssh, tmux, vim) copy to the clipboard. Reads are refused,
    // as in Ghostty's default (clipboard-read = ask), since a read would leak the clipboard.
    // OSC 9;4 progress, the ConEmu sequence Ghostty also reads (osc9.zig): winget, some CLIs and
    // agents report a percentage this way. Baton shows it on the tab and on the taskbar button.
    this.term.parser.registerOscHandler(9, (data) => {
      const m = /^4;([0-4])(?:;(\d{1,3}))?/.exec(data);
      if (m) this.handlers.onProgress?.(Number(m[1]), Math.min(100, Number(m[2] || 0)));
      return false;
    });
    this.term.parser.registerOscHandler(52, (data) => {
      const i = data.indexOf(';');
      const b64 = i < 0 ? '' : data.slice(i + 1);
      if (!b64 || b64 === '?' || b64.length > 1_400_000) return true;
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        api().clipboardWrite(new TextDecoder().decode(bytes));
      } catch {
        /* not base64 */
      }
      return true;
    });
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(this.search);
    this.term.loadAddon(
      new WebLinksAddon((ev, uri) => {
        ev.preventDefault();
        if (/^https?:\/\//i.test(uri)) window.open(uri, '_blank');
      }),
    );
    this.term.open(this.host);
    this.term.attachCustomKeyEventHandler((e) => this.keyFilter(e));
    this.term.onData((d) => this.handlers.onInput(d));
    this.term.onResize(({ cols, rows }) => this.handlers.onResize(cols, rows));
    this.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      this.findCount.textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : this.findInput.value ? 'no results' : '';
    });

    // Windows Terminal style: right-click copies a selection, or pastes when there is none.
    this.host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.term.hasSelection()) this.copySelection();
      else this.paste();
    });

    this.findInput.addEventListener('input', () => this.findNext(true));
    this.findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) this.findPrev();
        else this.findNext();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeFind();
      }
    });

    this.ro = new ResizeObserver(() => this.fitSoon());
    this.ro.observe(this.host);
  }

  private keyFilter(e: KeyboardEvent): boolean {
    if (this.handlers.isAppKey(e)) return false;
    if (e.type !== 'keydown') return true;
    const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
    const k = e.key.toLowerCase();
    if (ctrl && e.shiftKey && k === 'c') {
      e.preventDefault();
      this.copySelection();
      return false;
    }
    if (ctrl && e.shiftKey && k === 'v') {
      e.preventDefault();
      this.paste();
      return false;
    }
    // Ctrl+C copies when something is selected; otherwise it goes through as an interrupt.
    if (ctrl && !e.shiftKey && k === 'c' && this.term.hasSelection()) {
      e.preventDefault();
      this.copySelection();
      return false;
    }
    return true;
  }

  copySelection() {
    const s = this.term.getSelection();
    if (!s) return;
    api().clipboardWrite(s);
    this.term.clearSelection();
    this.handlers.onCopied?.(s.length);
  }

  async paste() {
    const text = await api().clipboardRead();
    if (text) this.term.paste(text);
    this.term.focus();
  }

  /** Which xterm renderer draws this tab. */
  rendererName(): string {
    return this.webgl ? 'webgl' : 'dom';
  }

  /** Turn the GPU renderer on or off (the gpu setting). */
  setGpu(on: boolean) {
    this.gpu = on;
    if (on && this.visible) this.attachGpu();
    if (!on) this.detachGpu();
  }

  /** Try the GPU renderer again for a pane that is on screen (a slot may have freed up). */
  retryGpu() {
    if (this.visible) this.attachGpu();
  }

  private attachGpu() {
    if (this.webgl || !this.gpu || webglBroken) return;
    // Make room by dropping the GPU renderer of views that are off screen, oldest first.
    while (gpuViews.length >= MAX_GPU_VIEWS) {
      const old = gpuViews.find((v) => !v.visible);
      if (!old) return; // every GPU slot is on screen: this one stays on the DOM renderer
      old.detachGpu();
    }
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        // The GPU reset or the driver gave up: drop to the DOM renderer for this tab. A second loss
        // means the GPU isn't usable here, so every tab stays on the DOM renderer from then on.
        if (++contextLosses >= 2) webglBroken = true;
        this.detachGpu();
      });
      this.term.loadAddon(addon);
      this.webgl = addon;
    } catch {
      webglBroken = true;
      return;
    }
    const i = gpuViews.indexOf(this);
    if (i >= 0) gpuViews.splice(i, 1);
    gpuViews.push(this);
  }

  private detachGpu() {
    const i = gpuViews.indexOf(this);
    if (i >= 0) gpuViews.splice(i, 1);
    if (!this.webgl) return;
    try {
      this.webgl.dispose();
    } catch {
      /* already gone */
    }
    this.webgl = null;
  }

  write(data: string, done?: () => void) {
    this.term.write(data, done);
  }

  setFont(family: string, size: number) {
    this.baseFontSize = size;
    this.term.options.fontFamily = family;
    this.term.options.fontSize = size;
    this.fit();
  }

  /** Ghostty-style font zoom: +1/-1 step, or 0 to go back to the settings size. */
  zoom(step: number) {
    const next = step === 0 ? this.baseFontSize : Math.min(40, Math.max(6, (this.term.options.fontSize || this.baseFontSize) + step));
    if (next === this.term.options.fontSize) return;
    this.term.options.fontSize = next;
    this.lastSize = '';
    this.fit();
  }

  get visible(): boolean {
    return !this.pane.classList.contains('hidden');
  }

  show() {
    this.pane.classList.remove('hidden');
    this.attachGpu();
    this.fit();
    this.term.refresh(0, this.term.rows - 1);
  }

  hide() {
    this.pane.classList.add('hidden');
  }

  focus() {
    this.term.focus();
  }

  private fitSoon() {
    if (this.fitTimer) cancelAnimationFrame(this.fitTimer);
    this.fitTimer = requestAnimationFrame(() => {
      this.fitTimer = 0;
      this.fit();
    });
  }

  fit() {
    if (!this.visible || !this.host.clientWidth || !this.host.clientHeight) return;
    try {
      const dims = this.fitAddon.proposeDimensions();
      if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return;
      const key = `${dims.cols}x${dims.rows}`;
      if (key === this.lastSize) return;
      this.lastSize = key;
      this.fitAddon.fit();
    } catch {
      /* renderer not ready yet */
    }
  }

  get cols() {
    return this.term.cols;
  }
  get rows() {
    return this.term.rows;
  }

  openFind() {
    this.findBar.classList.remove('hidden');
    const sel = this.term.getSelection();
    if (sel && !sel.includes('\n')) this.findInput.value = sel;
    this.findInput.focus();
    this.findInput.select();
    if (this.findInput.value) this.findNext(true);
  }

  closeFind() {
    this.findBar.classList.add('hidden');
    this.search.clearDecorations();
    this.findCount.textContent = '';
    this.term.focus();
  }

  private opts(incremental = false) {
    return {
      incremental,
      decorations: {
        matchBackground: '#4a3f1f',
        matchBorder: '#8a7340',
        matchOverviewRuler: '#e6c07b',
        activeMatchBackground: '#8a6a1f',
        activeMatchBorder: '#e6c07b',
        activeMatchColorOverviewRuler: '#ffd27a',
      },
    };
  }

  findNext(incremental = false) {
    const q = this.findInput.value;
    if (!q) {
      this.search.clearDecorations();
      this.findCount.textContent = '';
      return;
    }
    this.search.findNext(q, this.opts(incremental));
  }

  findPrev() {
    const q = this.findInput.value;
    if (q) this.search.findPrevious(q, this.opts());
  }

  dispose() {
    this.detachGpu();
    this.ro.disconnect();
    this.term.dispose();
    this.pane.remove();
  }
}
