import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, sep, win32 } from 'node:path';

export function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every executable named `name` on PATH, in order, like `which -a`. Relative
 * entries (`.`, `node_modules/.bin`) are skipped: a path found through them
 * would resolve against whichever project a later hook or command runs in.
 */
function splitPath(path: string, windows: boolean): string[] {
  if (!windows) return path.split(delimiter);
  // Windows allows double quotes around a PATH entry that contains `;` or spaces.
  const entries: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of path) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (ch === ';' && !quoted) {
      entries.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  entries.push(current);
  return entries;
}

/** True Windows absolute paths: drive-letter root or UNC share (never drive-relative `\bin`). */
export const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[/\\]|\\\\[^\\]+\\[^\\]+)/;

function isAbsoluteDir(dir: string, windows: boolean): boolean {
  if (!windows) return isAbsolute(dir);
  if (WINDOWS_ABSOLUTE.test(dir)) return true;
  // On real Windows (`sep === '\\'`), `/bin` and `\bin` are drive-relative.
  // On POSIX hosts mocking `process.platform = 'win32'`, real temp dirs start with `/`.
  return sep === '/' && dir.startsWith('/');
}

function* iterOnPath(name: string, path: string): Generator<string> {
  const windows = process.platform === 'win32';
  const extensions = windows
    ? [
        // A name that already has one (`node.exe`) is a file as it stands.
        ...(win32.extname(name) ? [''] : []),
        ...(process.env.PATHEXT ?? '.EXE;.CMD').split(';').filter(Boolean),
      ]
    : [''];
  const seen = new Set<string>();
  for (const dir of splitPath(path, windows)) {
    if (!dir || !isAbsoluteDir(dir, windows)) continue;
    for (const extension of extensions) {
      const candidate = join(dir, `${name}${extension}`);
      if (!seen.has(candidate) && isExecutable(candidate)) {
        seen.add(candidate);
        yield candidate;
      }
    }
  }
}

export function findAllOnPath(name: string, path = process.env.PATH ?? ''): string[] {
  return [...iterOnPath(name, path)];
}

export function findOnPath(name: string, path = process.env.PATH ?? ''): string | null {
  for (const candidate of iterOnPath(name, path)) return candidate;
  return null;
}

function fallbackDirs(additionalDirs: string[] = []): string {
  const home = homedir();
  return [
    ...(process.platform === 'win32'
      ? process.env.APPDATA
        ? [join(process.env.APPDATA, 'npm')]
        : []
      : ['/opt/homebrew/bin', '/usr/local/bin']),
    ...['.local/bin', '.npm-global/bin', '.bun/bin', '.volta/bin'].map((dir) => join(home, dir)),
    dirname(process.execPath),
    ...additionalDirs,
  ].join(delimiter);
}

/** Yields candidate executables lazily: PATH first, then standard install directories. */
export function* eachCommandCandidate(
  names: readonly string[],
  additionalDirs: string[] = [],
): Generator<string> {
  const seen = new Set<string>();
  const envPath = process.env.PATH ?? '';
  for (const name of names) {
    for (const candidate of iterOnPath(name, envPath)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      yield candidate;
    }
  }
  const dirs = fallbackDirs(additionalDirs);
  for (const name of names) {
    for (const candidate of iterOnPath(name, dirs)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      yield candidate;
    }
  }
}

/** A deleted app's folder is not an installation. Require a bundle and launcher. */
export function findMacApp(names: readonly string[]): string | null {
  if (process.platform !== 'darwin') return null;
  for (const name of names) {
    for (const parent of ['/Applications', join(homedir(), 'Applications')]) {
      const path = join(parent, `${name}.app`);
      const launchers = join(path, 'Contents', 'MacOS');
      try {
        if (
          statSync(join(path, 'Contents', 'Info.plist')).isFile() &&
          readdirSync(launchers).some(
            (name) => !name.startsWith('.') && isExecutable(join(launchers, name)),
          )
        )
          return path;
      } catch {
        // Not an installed bundle.
      }
    }
  }
  return null;
}

/**
 * A program that ships with Windows, by its full path. Windows looks for a
 * bare name in the working directory before PATH, and that directory is often
 * a project the user did not write.
 */
export function windowsSystemProgram(...segments: string[]): string {
  const root = process.env.SystemRoot ?? '';
  return win32.join(
    /^[A-Za-z]:(?:\\[\w.() -]+)+$/.test(root) ? root : 'C:\\Windows',
    'System32',
    ...segments,
  );
}
