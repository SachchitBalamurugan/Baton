import type { AgentState } from './live';

/** Longest OSC 9 payload kept; anything longer is dropped (it isn't a notification). */
const MAX_PAYLOAD = 2048;

/**
 * Finds OSC 9 notifications (ESC ] 9 ; text BEL, or ending in ST: ESC \) in a stream of
 * terminal output. Codex prints these when `tui.notification_method = "osc9"`. The output
 * itself is not changed; this only watches it, and a sequence may be split across chunks.
 *
 * OSC 9 with a number subcommand (ConEmu and Windows Terminal: 9;4 progress, 9;9 current
 * folder) is not a notification and is skipped.
 */
export class Osc9Parser {
  /** 0 text, 1 after ESC, 2 in OSC, 3 in OSC after ESC. */
  private st = 0;
  private buf = '';
  private overflow = false;

  feed(chunk: string): string[] {
    const out: string[] = [];
    // Fast path: nothing to look at.
    if (this.st === 0 && chunk.indexOf('\x1b') < 0) return out;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      switch (this.st) {
        case 0:
          if (ch === '\x1b') this.st = 1;
          break;
        case 1:
          if (ch === ']') this.begin();
          else this.st = ch === '\x1b' ? 1 : 0;
          break;
        case 2:
          if (ch === '\x07') this.end(out);
          else if (ch === '\x1b') this.st = 3;
          else this.add(ch);
          break;
        case 3:
          if (ch === '\\') this.end(out);
          else {
            // A new escape sequence cut the OSC short: drop it and read this one.
            this.reset();
            if (ch === ']') this.begin();
            else if (ch === '\x1b') this.st = 1;
          }
          break;
      }
    }
    return out;
  }

  private begin() {
    this.st = 2;
    this.buf = '';
    this.overflow = false;
  }

  private add(ch: string) {
    if (this.overflow) return;
    // Only OSC 9 is of interest: stop collecting as soon as the number differs.
    if ((this.buf.length === 0 && ch !== '9') || (this.buf.length === 1 && ch !== ';')) {
      this.overflow = true;
      return;
    }
    if (this.buf.length >= MAX_PAYLOAD) {
      this.overflow = true;
      return;
    }
    this.buf += ch;
  }

  private end(out: string[]) {
    if (!this.overflow && this.buf.startsWith('9;')) {
      const text = this.buf.slice(2);
      if (text && !/^\d+(;|$)/.test(text)) out.push(text);
    }
    this.reset();
  }

  private reset() {
    this.st = 0;
    this.buf = '';
    this.overflow = false;
  }
}

/**
 * What a Codex notification means. Codex says "Approval requested: <command>", "Codex wants
 * to edit ..." and the like when it waits on you, and the end of its reply (or "Agent turn
 * complete") when a turn finishes.
 */
export function classifyCodexNotice(text: string): Exclude<AgentState, 'working'> {
  return /\b(approval|approve|permission|wants to|requested|needs? (your )?input|waiting for (you|input)|confirm)/i.test(text) ? 'blocked' : 'done';
}

/**
 * True when data written to a tab came from the person typing, not from the terminal
 * answering a query (focus in/out reports, cursor position and device attribute replies).
 */
export function isUserInput(data: string): boolean {
  if (!data) return false;
  const rest = data.replace(/\x1b\[[IO]|\x1b\[\??[\d;]*[cRn]|\x1b\[>[\d;]*c|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g, '');
  return rest.length > 0;
}
