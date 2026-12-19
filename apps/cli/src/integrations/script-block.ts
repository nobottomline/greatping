import { spawnSync } from 'node:child_process';
import { linkSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findOnPath } from './executables';
import { ConcurrentChange, type Snapshot, snapshot } from './json-file';

const BEGIN = '# BEGIN GreatPing hooks';
const END = '# END GreatPing hooks';

export function scriptBlock(lines: string): string {
  // Two newlines keep the block separate even after an escaped final newline
  // or a final line without one. The separator belongs to the block.
  return `\n\n${BEGIN}\n${lines}\n${END}\n`;
}

/** Put registrations before user commands that can exit the script. */
export function insertScriptBlock(text: string, block: string): string {
  const firstLine = text.indexOf('\n');
  const offset = !text.startsWith('#!') ? 0 : firstLine < 0 ? text.length : firstLine + 1;
  return text.slice(0, offset) + block + text.slice(offset);
}

/** Reconnect the user text without folding a command into the preceding line. */
export function removeScriptBlock(before: string, after: string): string {
  if (!before || !after) return before + after;
  const newline = before.endsWith('\n');
  const lastLine = newline ? before.slice(0, -1) : before;
  // The first line's shebang is a comment, never a continuation.
  const shebang = /^#![^\n]*$/.test(lastLine);
  const escaped = !shebang && /(?:^|[^\\])(?:\\\\)*\\$/.test(lastLine);
  const needed = Number(!newline) + Number(escaped);
  const present = after.startsWith('\n\n') ? 2 : Number(after.startsWith('\n'));
  return before + '\n'.repeat(Math.max(0, needed - present)) + after;
}

export function scriptSnapshot(path: string): Snapshot {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error(`${path} is not a regular file.`);
  return snapshot(path);
}

export function splitScript(
  path: string,
  text: string,
): { before: string; block: string | null; after: string } {
  const markers = [...text.matchAll(/^# (?:BEGIN|END) GreatPing hooks\r?$/gm)];
  if (markers.length === 0) return { before: text, block: null, after: '' };
  const [begin, end] = markers;
  if (
    markers.length === 2 &&
    begin?.[0] === BEGIN &&
    end?.[0] === END &&
    text.slice(begin.index - 2, begin.index) === '\n\n' &&
    text[end.index + END.length] === '\n'
  ) {
    const start = begin.index - 2;
    const after = end.index + END.length + 1;
    return {
      before: text.slice(0, start),
      block: text.slice(start, after),
      after: text.slice(after),
    };
  }
  throw new Error(
    `The GreatPing hook markers in ${path} are incomplete or ambiguous. The file is left as it is.`,
  );
}

/** Syntax check only. Do not execute the script, Bash startup files or user commands. */
export function validateScript(path: string, text: string): void {
  if (/[\0\uFFFD]/u.test(text)) throw new Error(`${path} is not a UTF-8 shell script.`);
  const bash = findOnPath('bash') ?? '/bin/bash';
  const result = spawnSync(bash, ['--noprofile', '--norc', '-n'], {
    env: {},
    input: text,
    encoding: 'utf8',
    timeout: 3000,
  });
  if (result.error) throw new Error(`Cannot check the syntax of ${path} with ${bash}.`);
  // A missing here-document terminator can warn without failing Bash.
  if (result.status !== 0 || result.stderr)
    throw new Error(`${path} does not pass the Bash syntax check. The file is left as it is.`);
}

/** Removes a script we created whole, but never a replacement or a symlink. */
export function dropScript(path: string, read: Snapshot): void {
  const folder = mkdtempSync(join(dirname(path), '.greatping-removing-'));
  const aside = join(folder, 'script');
  let retained = false;
  try {
    renameSync(path, aside);
    try {
      const moved = scriptSnapshot(aside);
      if (
        read.target === path &&
        moved.target === aside &&
        read.identity === moved.identity &&
        read.text === moved.text
      )
        return;
    } catch {
      // The replacement may not be readable or even be a regular file.
    }
    try {
      linkSync(aside, path);
    } catch {
      retained = true;
      throw new Error(`${path} changed during removal. The previous file is at ${aside}.`);
    }
    throw new ConcurrentChange(path);
  } finally {
    if (!retained) rmSync(folder, { recursive: true, force: true });
  }
}
