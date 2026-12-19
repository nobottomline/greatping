import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { SERVICE_ORIGIN } from '@greatping/protocol/constants';
import type { Manifest } from '@greatping/protocol/crypto';
import { UsageError } from './commands/usage';
import { ensurePrivateStateDirectory } from './private-state';

export const DEFAULT_API_URL = SERVICE_ORIGIN;

/** Local readiness only: no credential, request, or phone delivery claim. */
export function pairingProblem(config: Config): 'unpaired' | 'environment_mismatch' | null {
  if (!isPaired(config)) return 'unpaired';
  return config.apiUrl === DEFAULT_API_URL ? null : 'environment_mismatch';
}

export type QuestionCancellation =
  | { requestId: string; expiresAt: number }
  | { idempotencyKey: string; createdAt: number; expiresAt?: number };

export interface Config {
  apiUrl: string;
  machineId?: string;
  machineToken?: string;
  /** Tied to this config's machine id and API origin, not shared across pairings. */
  hostReadiness?: { headerSeen: boolean; ready: boolean };
  /** This computer's secret keys (base64url), created at pairing (docs/device-keys.md). */
  keys?: { sign: string; enc: string };
  /** The latest account manifest version this computer verified. */
  manifest?: Manifest;
  /** Exact final tag awaiting acknowledgement; replayed without another ceremony. */
  pendingCeremonyTag?: string;
  /** Only questions this caller explicitly cancelled; no prompt or answer content. */
  pendingQuestionCancellations?: QuestionCancellation[];
}

/**
 * The manifest encoding this CLI verifies (docs/pairing-v2.md). A manifest
 * saved without it was pinned by CLI 0.4 or earlier under the v1 encoding,
 * whose pairings nobody confirmed: it is ignored and the computer pairs again.
 */
const MANIFEST_ENCODING = 2;

export function configDir(): string {
  const base =
    process.env.XDG_CONFIG_HOME ||
    (platform() === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : join(homedir(), '.config'));
  return join(base, 'greatping');
}

export function configPath(): string {
  return join(configDir(), 'config.json');
}

/**
 * Only whether a machine credential is saved: no field of it is returned or used,
 * and there is no Windows permission repair (which starts PowerShell), so the
 * hook of a host that waits for it can ask cheaply. Whatever sends something
 * loads the config in full, repair included.
 */
export function hasSavedPairing(): boolean {
  try {
    const value = JSON.parse(readFileSync(configPath(), 'utf-8'));
    return Boolean(
      value &&
        typeof value.machineId === 'string' &&
        value.machineId &&
        typeof value.machineToken === 'string' &&
        value.machineToken,
    );
  } catch {
    return false;
  }
}

/**
 * The service is built in. A saved URL binds an existing credential to its
 * issuer. On Windows, reading first repairs the folder's access rules; a
 * preview that promises to change nothing passes `protect: false`.
 */
export function loadConfig(options: { protect?: boolean } = {}): Config {
  if (options.protect !== false && platform() === 'win32' && existsSync(configPath()))
    ensurePrivateStateDirectory(configDir());
  let saved: Record<string, unknown> = {};
  try {
    if (existsSync(configPath())) {
      const value: unknown = JSON.parse(readFileSync(configPath(), 'utf-8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        saved = value as Record<string, unknown>;
      }
    }
  } catch {
    // An unreadable config is treated as unpaired; never infer a credential's issuer.
  }
  const machineId = typeof saved.machineId === 'string' ? saved.machineId : undefined;
  const machineToken = typeof saved.machineToken === 'string' ? saved.machineToken : undefined;
  const paired = Boolean(machineId && machineToken);
  const apiUrl = paired
    ? typeof saved.apiUrl === 'string'
      ? saved.apiUrl.trim().replace(/\/+$/, '')
      : ''
    : DEFAULT_API_URL;
  if (!machineId || !machineToken) return { apiUrl };
  const config: Config = { apiUrl, machineId, machineToken };
  const hostReadiness = saved.hostReadiness as Record<string, unknown> | undefined;
  if (typeof hostReadiness?.headerSeen === 'boolean' && typeof hostReadiness.ready === 'boolean')
    config.hostReadiness = { headerSeen: hostReadiness.headerSeen, ready: hostReadiness.ready };
  const keys = saved.keys as Record<string, unknown> | undefined;
  if (keys && typeof keys.sign === 'string' && typeof keys.enc === 'string')
    config.keys = { sign: keys.sign, enc: keys.enc };
  // Re-verified against the chain whenever it is used; a damaged one is dropped.
  if (
    saved.manifest &&
    typeof saved.manifest === 'object' &&
    !Array.isArray(saved.manifest) &&
    saved.manifestEncoding === MANIFEST_ENCODING
  ) {
    const manifest = saved.manifest as Record<string, unknown>;
    if (
      Number.isSafeInteger(manifest.version) &&
      (manifest.version as number) >= 1 &&
      typeof manifest.account === 'string' &&
      manifest.account.length > 0 &&
      Array.isArray(manifest.members)
    )
      config.manifest = saved.manifest as Manifest;
  }
  if (
    typeof saved.pendingCeremonyTag === 'string' &&
    /^[A-Za-z0-9_-]{86}$/.test(saved.pendingCeremonyTag)
  )
    config.pendingCeremonyTag = saved.pendingCeremonyTag;
  if (Array.isArray(saved.pendingQuestionCancellations)) {
    const pending: QuestionCancellation[] = [];
    for (const value of saved.pendingQuestionCancellations) {
      if (value === null || typeof value !== 'object') continue;
      const item = value as Record<string, unknown>;
      if (
        typeof item.requestId === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(item.requestId) &&
        Number.isSafeInteger(item.expiresAt) &&
        (item.expiresAt as number) > 0
      ) {
        pending.push({ requestId: item.requestId, expiresAt: item.expiresAt as number });
      } else if (
        typeof item.idempotencyKey === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(item.idempotencyKey) &&
        Number.isSafeInteger(item.createdAt) &&
        (item.createdAt as number) > 0 &&
        (item.expiresAt === undefined ||
          (Number.isSafeInteger(item.expiresAt) && (item.expiresAt as number) > 0))
      ) {
        pending.push({
          idempotencyKey: item.idempotencyKey,
          createdAt: item.createdAt as number,
          ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt as number } : {}),
        });
      }
    }
    if (pending.length) config.pendingQuestionCancellations = pending;
  }
  return config;
}

/** Never send an existing credential to another environment or a config-supplied host. */
export function requireServer(config: Config): void {
  if (config.apiUrl === DEFAULT_API_URL) return;
  throw new UsageError(
    null,
    'This pairing belongs to a different or unknown GreatPing environment.',
    'Run greatping logout, then greatping login to pair with this version of GreatPing.',
  );
}

/** The complete local credential identity; manifest refreshes never replace it. */
export function samePairing(a: Config, b: Config): boolean {
  return (
    isPaired(a) &&
    isPaired(b) &&
    a.apiUrl === b.apiUrl &&
    a.machineId === b.machineId &&
    a.machineToken === b.machineToken &&
    a.keys?.sign === b.keys?.sign &&
    a.keys?.enc === b.keys?.enc &&
    a.manifest?.account === b.manifest?.account
  );
}

/** Whether a process with this id exists (one of another user's counts). */
export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A writer holds its ticket for at most its wait (seconds) and a few file
 * operations. An older ticket names a process id that was reused after its
 * writer died, and would otherwise keep every later writer busy. A live
 * writer suspended that long (a sleeping laptop) loses its ticket too, and
 * then must not write: see `confirmConfigLock`.
 */
const TICKET_LIFETIME_MS = 60_000;

/** The ticket this process holds while its change runs, and the busy message. */
let heldTicket: { path: string; busy: string } | null = null;

/**
 * Called inside a locked change right before each write that publishes it
 * (a rename or a removal). Throws the lock's busy error when the ticket is
 * gone: another writer judged it stale and may have written since, so
 * publishing older data now could undo its change, such as a new pairing.
 */
export function confirmConfigLock(): void {
  if (heldTicket && !existsSync(heldTicket.path)) throw new Error(heldTicket.busy);
}

/**
 * Cross-process bakery lock: each writer owns a unique, atomically published
 * ticket. Unlike stealing a shared stale mutex, ignoring a dead writer cannot
 * remove a new writer's lock. Only synchronous filesystem work runs inside,
 * and a change may take the lock again (it already has it).
 */
export function withConfigLock<T>(
  change: () => T,
  timeoutMs = 5000,
  busy = 'Local pairing is busy. Retry the command.',
): T {
  // Already held further up this synchronous call: everything inside the
  // lock is synchronous, so nothing else of this process can be in it.
  if (heldTicket) return change();
  const dir = configDir();
  ensurePrivateStateDirectory(dir);
  const prefix = '.config-lock-';
  const name = `${prefix}${process.pid}-${randomUUID()}`;
  const path = join(dir, name);
  const temporary = `${path}.tmp`;
  const deadline = Date.now() + timeoutMs;
  const pause = () => {
    if (Date.now() >= deadline) throw new Error(busy);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  };
  const tickets = () => readdirSync(dir).filter((n) => n.startsWith(prefix) && !n.endsWith('.tmp'));
  const read = (other: string): number | null => {
    const pid = Number(other.slice(prefix.length).split('-')[0]);
    const published = statSync(join(dir, other), { throwIfNoEntry: false })?.mtimeMs;
    if (published === undefined) return null;
    if (!processRunning(pid) || Date.now() - published > TICKET_LIFETIME_MS) {
      // This exact unique name can never belong to a later writer.
      rmSync(join(dir, other), { force: true });
      rmSync(join(dir, `${other}.tmp`), { force: true });
      return null;
    }
    try {
      const value = readFileSync(join(dir, other), 'utf8');
      return value === '' ? 0 : Number(value);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (platform() === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'))
        return 0;
      throw error;
    }
  };
  // Empty means this writer is choosing its ticket; peers wait for publication.
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  try {
    let ticket = 1;
    for (const other of tickets()) {
      const value = read(other);
      if (value !== null && Number.isSafeInteger(value)) ticket = Math.max(ticket, value + 1);
    }
    writeFileSync(temporary, String(ticket), { mode: 0o600, flag: 'wx' });
    for (;;) {
      try {
        renameSync(temporary, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (platform() === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
          pause();
          continue;
        }
        throw error;
      }
    }
    for (const other of tickets()) {
      if (other === name) continue;
      for (;;) {
        const value = read(other);
        if (value === null || (value > 0 && (value > ticket || (value === ticket && other > name))))
          break;
        pause();
      }
    }
    heldTicket = { path, busy };
    try {
      return change();
    } finally {
      heldTicket = null;
    }
  } finally {
    rmSync(temporary, { force: true });
    rmSync(path, { force: true });
  }
}

function writeConfig(config: Config): void {
  const temporary = `${configPath()}.${randomUUID()}.tmp`;
  const saved = config.manifest ? { ...config, manifestEncoding: MANIFEST_ENCODING } : config;
  try {
    writeFileSync(temporary, JSON.stringify(saved, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
      flag: 'wx',
    });
    confirmConfigLock();
    renameSync(temporary, configPath());
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Explicit pairing/replacement, atomically readable and private to this user. */
export function saveConfig(config: Config): void {
  const { hostReadiness: _previous, ...newPairing } = config;
  withConfigLock(() => writeConfig(newPairing));
}

/**
 * Saves a pairing `login` just made, only while no other is saved: two
 * logins started on an unpaired computer must not both succeed, the later
 * write leaving the first one's server pairing without its keys here.
 * Returns whether it was saved.
 */
export function saveNewPairing(config: Config): boolean {
  const { hostReadiness: _previous, ...newPairing } = config;
  return withConfigLock(() => {
    if (isPaired(loadConfig())) return false;
    writeConfig(newPairing);
    return true;
  });
}

/** Updates only the still-current pairing, preserving concurrent local changes. */
export function updateConfig(
  expected: Config,
  change: (current: Config) => Config | undefined,
  timeoutMs = 5000,
): Config {
  return withConfigLock(() => {
    const current = loadConfig();
    if (!samePairing(expected, current))
      throw new Error('Local pairing changed. Retry the command with the current pairing.');
    const next = change(current);
    if (next) writeConfig(next);
    return next ?? current;
  }, timeoutMs);
}

/** Removal uses the same lock as refresh and never deletes a newly paired identity. */
export function removeConfig(expected: Config): void {
  withConfigLock(() => {
    const current = loadConfig();
    if (isPaired(expected) ? !samePairing(expected, current) : isPaired(current))
      throw new Error('Local pairing changed. Retry removal with the current pairing.');
    confirmConfigLock();
    rmSync(configPath(), { force: true });
  });
}

export function isPaired(
  config: Config,
): config is Config & { machineId: string; machineToken: string } {
  return Boolean(config.machineId && config.machineToken);
}
