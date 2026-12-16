import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Parse JSON lines, skipping anything that is not valid JSON (partial last lines, etc.). */
export function parseJsonl(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || (t[0] !== '{' && t[0] !== '[')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* ignore broken line */
    }
  }
  return out;
}

/** Read the first and last `bytes` of a file. Cheap way to list big transcripts. */
export function readHeadTail(file: string, bytes = 64 * 1024): { head: string; tail: string; size: number; whole: boolean } {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= bytes * 2) {
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 0);
      const s = buf.toString('utf8');
      return { head: s, tail: s, size, whole: true };
    }
    const h = Buffer.alloc(bytes);
    fs.readSync(fd, h, 0, bytes, 0);
    const t = Buffer.alloc(bytes);
    fs.readSync(fd, t, 0, bytes, size - bytes);
    let head = h.toString('utf8');
    head = head.slice(0, head.lastIndexOf('\n') + 1);
    let tail = t.toString('utf8');
    tail = tail.slice(tail.indexOf('\n') + 1);
    return { head, tail, size, whole: false };
  } finally {
    fs.closeSync(fd);
  }
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function readJson<T>(file: string, fallback: T): T {
  const t = readText(file);
  if (t == null) return fallback;
  try {
    return JSON.parse(t) as T;
  } catch {
    return fallback;
  }
}

/** Write via temp file + rename so a crash never leaves half a file. */
export function writeFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function writeJson(file: string, value: unknown): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export function shortHash(s: string, n = 8): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
}

export function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

export function listFiles(dir: string, filter: (name: string) => boolean): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && filter(d.name))
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

export function listDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

export function mtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Strip ANSI/VT escape sequences so terminal output can be pattern matched. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '') // DCS/SOS/PM/APC
    .replace(/\x1b[@-Z\\-_]/g, '') // 2-char
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function fmtAgo(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
