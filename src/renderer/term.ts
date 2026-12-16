import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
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
}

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

  constructor(parent: HTMLElement, font: { family: string; size: number }, private handlers: TermHandlers) {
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
    return 'dom';
  }

  write(data: string, done?: () => void) {
    this.term.write(data, done);
  }

  setFont(family: string, size: number) {
    this.term.options.fontFamily = family;
    this.term.options.fontSize = size;
    this.fit();
  }

  get visible(): boolean {
    return !this.pane.classList.contains('hidden');
  }

  show() {
    this.pane.classList.remove('hidden');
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
    this.ro.disconnect();
    this.term.dispose();
    this.pane.remove();
  }
}
