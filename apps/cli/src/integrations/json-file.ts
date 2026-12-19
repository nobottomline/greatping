import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { type ParseError, parse } from 'jsonc-parser';
import { forgetAsset, recordAsset } from './ownership';

export type Json = Record<string, unknown>;

/** Reads a host's JSON settings; a missing file is empty, a broken one throws. */
export function readJson(path: string, options: { jsonc?: boolean } = {}): Json {
  return readJsonSnapshot(path, options).value;
}

/**
 * A settings file as it was read: its text (null when missing), the file it
 * resolves to and that file's identity. A write given this snapshot replaces
 * the file only if it is still exactly this, so a change the host made in
 * the meantime is never overwritten with older data.
 */
export interface Snapshot {
  text: string | null;
  target: string;
  identity: string | null;
}

function identity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.mode}`;
  } catch {
    return null;
  }
}

export function snapshot(path: string, attempts = 5): Snapshot {
  const target = writeTarget(path);
  const before = identity(target);
  const text = existsSync(target) ? readFileSync(target, 'utf8') : null;
  // A write between the two reads shows up as a changed identity; read
  // again. A file that keeps changing yields an identity no later check
  // can match, so a write against it is refused.
  if (identity(target) !== before)
    return attempts > 1 ? snapshot(path, attempts - 1) : { text, target, identity: 'changing' };
  return { text, target, identity: before };
}

/**
 * Reads JSON settings together with the snapshot to write them back against.
 * `empty`: an empty file reads as an empty object (Antigravity creates its
 * `mcp_config.json` empty). `jsonc`: the host reads comments and trailing
 * commas (Gemini CLI, Qwen Code, Antigravity's MCP servers); anything else
 * malformed is still refused.
 */
export function readJsonSnapshot(
  path: string,
  options: { empty?: boolean; jsonc?: boolean } = {},
): { value: Json; snapshot: Snapshot } {
  const read = snapshot(path);
  if (read.text === null || (options.empty && read.text.replace(/^\uFEFF/, '').trim() === ''))
    return { value: {}, snapshot: read };
  // A byte order mark some editors add (Qwen Code reads past it too).
  const text = read.text.replace(/^\uFEFF/, '');
  const parsed = parseJsonText(path, text, options.jsonc === true);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object.`);
  }
  return { value: parsed as Json, snapshot: read };
}

/** The line and column (from 1) of an offset in a text. */
export function lineColumn(text: string, offset: number): string {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return `line ${line}, column ${offset - before.lastIndexOf('\n')}`;
}

/**
 * Parses a settings file's text. An error names only the file and where:
 * never the parser's message, which quotes the text around it, and a
 * setting next to it may be a token. `jsonc`: comments and trailing commas,
 * as Gemini CLI, Qwen Code and Antigravity's MCP servers read them.
 */
export function parseJsonText(path: string, text: string, jsonc = false): unknown {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: jsonc, disallowComments: !jsonc });
  const [first] = errors;
  if (first) throw new Error(`${path} is not valid JSON (${lineColumn(text, first.offset)}).`);
  if (jsonc) return value;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
}

/** The settings file changed after it was read; nothing was written. */
export class ConcurrentChange extends Error {
  constructor(path: string) {
    super(
      `${path} changed while GreatPing was updating it, so nothing was written. Close the app that edits it or run the command again.`,
    );
  }
}

/** Whether the file is still exactly what this snapshot read. */
export function unchanged(path: string, expected: Snapshot): boolean {
  // A file that kept changing while it was read has no stable version to
  // write against: refuse instead of comparing two 'changing' markers.
  if (expected.identity === 'changing') return false;
  const now = snapshot(path);
  return (
    now.target === expected.target &&
    now.identity === expected.identity &&
    now.text === expected.text
  );
}

/**
 * The file a write replaces. Settings kept as a link (a dotfiles manager's
 * symlink) are written at the link's target, so the link and the user's
 * dotfiles keep receiving changes; a link to a missing file is refused.
 */
function writeTarget(path: string): string {
  try {
    if (!lstatSync(path).isSymbolicLink()) return path;
  } catch {
    return path;
  }
  try {
    return realpathSync(path);
  } catch {
    throw new Error(`${path} is a link to a missing file. Fix or remove the link, then retry.`);
  }
}

/** Writes atomically, keeping one backup of the user's original file. */
export function writeJson(
  path: string,
  value: Json,
  options: { backup?: boolean; expected?: Snapshot } = {},
): void {
  writeText(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * Writes a host's settings file atomically, keeping one backup of the
 * user's original. With `expected`, the file is compared with the snapshot it
 * was edited from right before the replace, and a changed file is refused
 * (ConcurrentChange). Without a lock the host could still write in the last
 * instant before the rename; the window is as small as a check can make it.
 * The mode is set exactly, not filtered by the umask.
 */
const textFingerprint = (text: string) =>
  createHash('sha256').update('\0').update(text).digest('hex');

export function writeText(
  path: string,
  text: string,
  options: { backup?: boolean; mode?: number; expected?: Snapshot } = {},
): void {
  mkdirSync(dirname(path), { recursive: true });
  const target = writeTarget(path);
  const { expected } = options;
  if (expected && (expected.target !== target || !unchanged(path, expected)))
    throw new ConcurrentChange(path);
  const original =
    options.backup !== false && existsSync(path)
      ? (expected?.text ?? readFileSync(path, 'utf8'))
      : null;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    chmodSync(temp, options.mode ?? 0o600);
    if (expected && !unchanged(path, expected)) throw new ConcurrentChange(path);
    // An empty file (Antigravity creates its mcp_config.json so) has nothing to keep.
    let createdBackup: string | null = null;
    if (original !== null && original.trim() !== '') {
      const backup = `${path}.greatping-backup`;
      try {
        writeFileSync(backup, original, { mode: 0o600, flag: 'wx' });
        createdBackup = backup;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (createdBackup)
        recordAsset({
          kind: 'backup',
          path: createdBackup,
          fingerprint: textFingerprint(original),
        });
    }
    // `recordAsset` above may wait up to 5 s for the config lock; re-verify the
    // settings file immediately before replacing it so a concurrent host save wins.
    if (expected && !unchanged(path, expected)) {
      if (createdBackup) {
        try {
          rmSync(createdBackup, { force: true });
          forgetAsset('backup', createdBackup);
        } catch {
          // Best-effort cleanup; the ConcurrentChange below still aborts the write.
        }
      }
      throw new ConcurrentChange(path);
    }
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** One matcher group of a Claude Code, Codex or Gemini CLI hook event. */
export interface HookGroup {
  matcher?: string;
  hooks: HookHandler[];
}

export interface HookHandler {
  type: 'command' | 'process';
  /** Gemini CLI: how /hooks lists the handler and turns it off. */
  name?: string;
  description?: string;
  /** Claude Code, Codex and Qwen Code; Copilot CLI uses `bash` and `powershell`. */
  command?: string;
  args?: string[];
  bash?: string;
  powershell?: string;
  async?: boolean;
  timeout?: number;
  /** Copilot CLI's timeout, in seconds. */
  timeoutSec?: number;
  /** Copilot CLI keeps the matcher on the entry itself. */
  matcher?: string;
}

export function hookGroups(settings: Json): Record<string, HookGroup[]> {
  const hooks = settings.hooks;
  return hooks && typeof hooks === 'object' && !Array.isArray(hooks)
    ? (hooks as Record<string, HookGroup[]>)
    : {};
}
