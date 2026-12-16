import { h } from './util';

let toastHost: HTMLElement | null = null;

export function toast(msg: string, opts: { tone?: 'info' | 'ok' | 'warn' | 'error'; ms?: number; action?: { label: string; run: () => void } } = {}) {
  if (!toastHost) {
    toastHost = h('div.toasts');
    document.body.append(toastHost);
  }
  const el = h('div.toast', { class: `tone-${opts.tone || 'info'}` }, h('span.toast-msg', null, msg));
  if (opts.action) {
    const a = opts.action;
    el.append(
      h('button.btn.btn-small', {
        onclick: () => {
          a.run();
          el.remove();
        },
      }, a.label),
    );
  }
  el.append(h('button.icon-btn', { title: 'Dismiss', onclick: () => el.remove() }, '×'));
  toastHost.append(el);
  setTimeout(() => el.classList.add('leaving'), (opts.ms ?? 5000) - 250);
  setTimeout(() => el.remove(), opts.ms ?? 5000);
}

export interface ModalHandle {
  el: HTMLDivElement;
  close(): void;
}

let openModals = 0;
export function anyModalOpen(): boolean {
  return openModals > 0;
}

/** A centered dialog over a dimmed backdrop. Esc or a click outside closes it. */
export function modal(content: HTMLElement, opts: { cls?: string; onClose?: () => void; top?: boolean } = {}): ModalHandle {
  const box = h('div.modal', { class: opts.cls || '' }, content);
  const back = h('div.backdrop', { class: opts.top ? 'top' : '' }, box);
  let closed = false;
  const prevFocus = document.activeElement as HTMLElement | null;
  const close = () => {
    if (closed) return;
    closed = true;
    openModals--;
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    opts.onClose?.();
    if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) close();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(back);
  openModals++;
  return { el: box, close };
}

export function confirmDialog(title: string, body: string, okLabel = 'OK', danger = false): Promise<boolean> {
  return new Promise((resolve) => {
    let result = false;
    const ok = h('button.btn', { class: danger ? 'btn-danger' : 'btn-primary', onclick: () => ((result = true), m.close()) }, okLabel);
    const content = h(
      'div.confirm',
      null,
      h('h3', null, title),
      h('p', null, body),
      h('div.row-end', null, h('button.btn', { onclick: () => m.close() }, 'Cancel'), ok),
    );
    const m = modal(content, { cls: 'modal-small', onClose: () => resolve(result) });
    content.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        result = true;
        m.close();
      }
    });
    ok.focus();
  });
}

/** Ask for one line of text. Resolves to the trimmed text, or null when cancelled or empty. */
export function promptDialog(title: string, body: string, opts: { placeholder?: string; okLabel?: string; value?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    let result: string | null = null;
    const input = h('input.input', { placeholder: opts.placeholder || '', value: opts.value || '', spellcheck: false });
    const submit = () => {
      const v = input.value.trim();
      if (!v) return input.focus();
      result = v;
      m.close();
    };
    const content = h(
      'form.confirm',
      { onsubmit: (e: Event) => (e.preventDefault(), submit()) },
      h('h3', null, title),
      body ? h('p', null, body) : null,
      input,
      h('div.row-end', null, h('button.btn', { type: 'button', onclick: () => m.close() }, 'Cancel'), h('button.btn.btn-primary', { type: 'submit' }, opts.okLabel || 'OK')),
    );
    const m = modal(content, { cls: 'modal-small', onClose: () => resolve(result) });
    input.focus();
  });
}
