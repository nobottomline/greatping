import process from 'node:process';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { createColors } from 'picocolors';

/**
 * Terminal presentation. Everything meant for a person goes to stderr, so
 * stdout carries only command results (an answer, JSON) and stays safe to pipe.
 *
 * Color follows the usual conventions: NO_COLOR disables it, FORCE_COLOR
 * enables it, otherwise it is on only for an interactive stderr. Spinners and
 * prompts appear only when both stdin and stderr are terminals.
 */

const env = process.env;
const out = process.stderr;

function colorSupported(): boolean {
  if ('NO_COLOR' in env || process.argv.includes('--no-color')) return false;
  if ('FORCE_COLOR' in env) return env.FORCE_COLOR !== '0';
  return Boolean(out.isTTY) && env.TERM !== 'dumb';
}

export const colorEnabled = colorSupported();
export const color = createColors(colorEnabled);
export const interactive =
  Boolean(out.isTTY && process.stdin.isTTY) && !env.CI && env.TERM !== 'dumb';

const unicode = process.platform !== 'win32' || Boolean(env.WT_SESSION || env.TERM_PROGRAM);
const glyph = {
  ok: unicode ? '✔' : '√',
  fail: unicode ? '✖' : '×',
  warn: unicode ? '▲' : '!',
  info: unicode ? '●' : '*',
  arrow: unicode ? '→' : '>',
  dot: unicode ? '·' : '-',
};

export function print(line = ''): void {
  out.write(`${line}\n`);
}

/** A command or flag the user can type, e.g. `greatping login`. */
export const command = (text: string) => color.cyan(text);
/** Secondary information. */
export const muted = (text: string) => color.dim(text);
export const strong = (text: string) => color.bold(text);

/**
 * Text that came from the service or another member of the account (a device
 * or computer name, a provider's detail), made safe to print: names are not
 * end-to-end protected, and escape sequences could rewrite the clipboard,
 * insert links or redraw what the user reads. Removes terminal escape
 * sequences, control characters and bidirectional overrides.
 */
export function plain(text: string): string {
  return stripVTControlCharacters(text).replace(
    /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    '',
  );
}

/** The text with its first letter in upper case. */
export const capitalized = (text: string) => (text[0]?.toUpperCase() ?? '') + text.slice(1);

/** "Claude Code", "Claude Code and Codex", "Claude Code, Codex and Pi". */
export function listOf(items: string[]): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * Word-wraps `text` for the terminal; continuation lines start `indent`
 * columns in, under the text rather than at column 0. The first line already
 * has `offset` columns of prefix. The last column stays free so the terminal
 * never wraps on its own. Without a known width (a pipe, a log, a test) or
 * below 40 columns, lines stay whole, so they remain easy to search.
 */
export function wrap(text: string, offset: number, indent = offset): string[] {
  const columns = out.isTTY ? (out.columns ?? 0) : 0;
  // In a very narrow window an indent costs more than it helps; the terminal wraps.
  if (columns < 40 || text.includes('\n')) return [text];
  const limit = columns - 1;
  const visible = (value: string) => stripVTControlCharacters(value).length;
  if (offset + visible(text) <= limit) return [text];
  const lines: string[] = [];
  let line = '';
  let used = offset;
  for (const word of text.split(' ')) {
    const size = visible(word);
    if (line && used + 1 + size > limit) {
      lines.push(line);
      line = word;
      used = indent + size;
    } else {
      line = line ? `${line} ${word}` : word;
      used += (line === word ? 0 : 1) + size;
    }
  }
  lines.push(line);
  return lines;
}

/** Prints `prefix` and `text`, wrapping under the text. */
function block(prefix: string, text: string): void {
  const offset = visibleLength(prefix);
  const [first, ...rest] = wrap(text, offset);
  print(`${prefix}${first ?? ''}`);
  for (const line of rest) print(`${' '.repeat(offset)}${line}`);
}

const visibleLength = (value: string) => stripVTControlCharacters(value).length;

export const ui = {
  /** Screen title for interactive flows: "GreatPing · Pair this computer". */
  heading(title: string) {
    print();
    print(`  ${color.bold('GreatPing')} ${muted(glyph.dot)} ${title}`);
    print();
  },
  success(message: string) {
    block(`  ${color.green(glyph.ok)} `, message);
  },
  info(message: string) {
    block(`  ${color.blue(glyph.info)} `, message);
  },
  warn(message: string) {
    block(`  ${color.yellow(glyph.warn)} `, message);
  },
  error(message: string, hint?: string) {
    block(`  ${color.red(glyph.fail)} `, message);
    // Hints may carry several lines, e.g. a host's own explanation.
    if (hint) for (const line of hint.split('\n')) block('    ', muted(line));
  },
  /** Follow-up suggestion: "→ Run greatping login". */
  next(message: string) {
    block(`  ${muted(glyph.arrow)} `, message);
  },
  /** A plain indented paragraph, wrapped to the terminal. */
  text(message: string) {
    block('  ', message);
  },
  /** Aligned label/value rows; a row with an empty label continues the one above. */
  rows(rows: Array<[label: string, value: string]>) {
    const width = Math.max(...rows.map(([label]) => label.length));
    for (const [label, value] of rows) block(`  ${muted(label.padEnd(width))}  `, value);
  },
  blank() {
    print();
  },
};

const frames = unicode ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] : ['-', '\\', '|', '/'];

export interface Spinner {
  update(text: string): void;
  /** Clears the spinner line; prints nothing. */
  stop(): void;
}

/**
 * Single-line activity indicator. Non-interactive runs get no output at all,
 * so logs and MCP callers only see results and errors.
 */
export function spinner(text: string): Spinner {
  if (!interactive) return { update() {}, stop() {} };
  let label = text;
  let frame = 0;
  let renderedWidth = 0;
  const clear = () => {
    // A terminal can reflow the last frame onto more rows when resized.
    const rows = Math.ceil(renderedWidth / Math.max(1, out.columns ?? 80));
    out.write('\r\x1b[2K');
    for (let row = 1; row < rows; row++) out.write('\x1b[1A\r\x1b[2K');
    renderedWidth = 0;
  };
  const render = () => {
    clear();
    // Spinner labels are internal Latin text. Leave the last column unused so
    // automatic wrapping cannot strand a previous frame in scrollback.
    const width = Math.max(0, (out.columns ?? 80) - 5);
    const singleLine = label.replace(/[\r\n\t]/g, ' ');
    const plain = stripVTControlCharacters(singleLine);
    const fitted =
      plain.length <= width ? singleLine : `${plain.slice(0, Math.max(0, width - 1))}…`;
    if ((out.columns ?? 80) > 5) {
      out.write(`  ${color.cyan(frames[frame % frames.length] ?? '')} ${fitted}`);
      renderedWidth = 4 + stripVTControlCharacters(fitted).length;
    }
    frame++;
  };
  out.write('\x1b[?25l');
  render();
  const timer = setInterval(render, 80);
  const restore = () => out.write('\x1b[?25h');
  process.once('exit', restore);
  let stopped = false;
  return {
    update(next) {
      label = next;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clear();
      restore();
      process.off('exit', restore);
    },
  };
}

/** Yes/no question. Returns `fallback` without asking when not interactive. */
export async function confirm(question: string, fallback: boolean): Promise<boolean> {
  if (!interactive) return fallback;
  const rl = createInterface({ input: process.stdin, output: out });
  const suffix = muted(fallback ? '(Y/n)' : '(y/N)');
  let ended = () => {};
  try {
    // null: input ended (Ctrl+D) without an answer, which is never a yes.
    const answer = await new Promise<string | null>((resolve) => {
      ended = () => {
        print();
        resolve(null);
      };
      rl.question(`  ${color.cyan('?')} ${question} ${suffix} `, resolve);
      rl.once('SIGINT', () => {
        print();
        resolve('');
        process.exitCode = 130;
      });
      rl.once('close', ended);
    });
    if (answer === null) return false;
    const normalized = answer.trim().toLowerCase();
    if (!normalized) return process.exitCode === 130 ? false : fallback;
    return normalized === 'y' || normalized === 'yes';
  } finally {
    rl.off('close', ended);
    rl.close();
  }
}

/** "9:41" style countdown. */
export function countdown(untilMs: number): string {
  const seconds = Math.max(0, Math.round((untilMs - Date.now()) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Elapsed time: "12s", "3m 05s". */
export function elapsed(sinceMs: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}
