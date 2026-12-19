import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ProjectLabels } from '@greatping/protocol';
import { type AlertHost, LIMITS } from '@greatping/protocol/constants';
import type { z } from 'zod';
import { configDir, confirmConfigLock, withConfigLock } from './config';
import { lazySchemas, zod } from './lazy-zod';
import { ensurePrivateStateDirectory } from './private-state';

/**
 * What a computer derives locally to describe an alert without revealing what
 * it is about: opaque ids for chat threads, prompts and projects, and the
 * project labels the user allows. Raw session ids and paths never leave the
 * computer; ids are keyed with a per-computer secret, so they cannot be
 * guessed from a known path or session id.
 */

const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Built on first use: reading or changing the settings validates them in
 * full, but a hook that never touches the file does not load `zod` for them.
 */
const schemas = lazySchemas((z) => {
  const overrideSchema = z.union([
    z.strictObject({ name: z.string().trim().min(1).max(LIMITS.projectLabelMaxLength) }),
    z.strictObject({ hidden: z.literal(true) }),
  ]);
  const recentSchema = z.strictObject({ root: z.string(), seenAt: z.number() });
  /** The newest device command applied to a project, by its signed time and id. */
  const appliedSchema = z.strictObject({ at: z.number(), id: z.string() });

  const settingsSchema = z.object({
    version: z.literal(1),
    secret: z.string().regex(SECRET_PATTERN),
    /** The computer's project-label mode as the server last reported it. */
    projectLabels: z.enum(['folder', 'hidden']).default('hidden'),
    /** Per-project overrides, keyed by the project root path. */
    projects: z.record(z.string(), overrideSchema).default({}),
    /**
     * Projects alerts named recently, by opaque key: lets a device's command for
     * a key reach the project's root, and the report list them. Local only.
     */
    recent: z.record(z.string(), recentSchema).default({}),
    /**
     * The newest device command applied per project key, from any device. A
     * relay could deliver a signed command again or late; a command that would
     * show or rename a project takes effect only if it is newer than this.
     */
    applied: z.record(z.string(), appliedSchema).default({}),
    /**
     * The newest command applied per project key and signing device. Device
     * clocks differ, so a Hide is compared only with its own device's earlier
     * commands: a replay is refused, a later Hide from a slower clock is not.
     */
    appliedBy: z.record(z.string(), z.record(z.string(), appliedSchema)).default({}),
  });
  return { overrideSchema, recentSchema, appliedSchema, settingsSchema };
});

export type ProjectOverride = z.infer<ReturnType<typeof schemas>['overrideSchema']>;
type Settings = z.infer<ReturnType<typeof schemas>['settingsSchema']>;

export const identityPath = () => join(configDir(), 'alerts.json');

/**
 * Writes the settings whole under a temporary name, so concurrent hooks never
 * read half a file. `exclusive` publishes only if no file exists yet.
 */
function save(settings: Settings, exclusive = false): boolean {
  const dir = configDir();
  ensurePrivateStateDirectory(dir);
  const temporary = `${identityPath()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  // The file holds the settings' secret: its temporary copy never stays behind.
  try {
    // A project command may already have been acknowledged on the Worker.
    // Flush the new file before publishing it or deleting its sealed batch.
    writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600, flush: true });
    chmodSync(temporary, 0o600);
    if (!exclusive) {
      confirmConfigLock();
      renameSync(temporary, identityPath());
      return true;
    }
    try {
      linkSync(temporary, identityPath());
      return true;
    } catch {
      return false;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function entries(value: unknown): [string, unknown][] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
}

/**
 * Settings with an invalid entry keep their secret and every valid choice.
 * An override that no longer validates hides its project: the user may have
 * hidden it, so its folder name is never shown on that guess.
 */
function salvage(raw: unknown): Settings | null {
  const z = zod().z;
  const { overrideSchema, recentSchema, appliedSchema, settingsSchema } = schemas();
  const base = z
    .object({ version: z.literal(1), secret: settingsSchema.shape.secret })
    .safeParse(raw);
  if (!base.success) return null;
  const value = raw as Record<string, unknown>;
  const valid = <T>(schema: z.ZodType<T>, from: unknown) =>
    Object.fromEntries(
      entries(from).flatMap(([key, item]) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [[key, parsed.data]] : [];
      }),
    ) as Record<string, T>;
  return {
    ...base.data,
    projectLabels: value.projectLabels === 'folder' ? 'folder' : 'hidden',
    projects: Object.fromEntries(
      entries(value.projects).map(([root, override]) => [
        root,
        overrideSchema.safeParse(override).data ?? { hidden: true as const },
      ]),
    ),
    recent: valid(recentSchema, value.recent),
    applied: valid(appliedSchema, value.applied),
    appliedBy: Object.fromEntries(
      entries(value.appliedBy).map(([key, senders]) => [key, valid(appliedSchema, senders)]),
    ),
  };
}

class CorruptAlertSettingsError extends Error {
  constructor() {
    // Never the parser's message: it would quote the secret.
    super('Unreadable alert settings.');
  }
}

function read(): Settings | null {
  if (process.platform === 'win32' && existsSync(identityPath()))
    ensurePrivateStateDirectory(configDir());
  let text: string;
  try {
    text = readFileSync(identityPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    // Transient or permission FS errors (EBUSY, EACCES, EMFILE, etc.) must not
    // be mistaken for corrupt JSON/schema or overwrite alerts.json.
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CorruptAlertSettingsError();
  }
  const parsed = schemas().settingsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const salvaged = salvage(raw);
  if (!salvaged) throw new CorruptAlertSettingsError();
  return salvaged;
}

function readRawIdentity(): (Record<string, unknown> & { secret: string }) | null {
  // Read-only fast path for closing hooks: skip Windows PowerShell ACL repair
  // here so PostToolUse does not spawn powershell.exe on every tool call.
  // Credential reads (`loadConfig`) and all settings writes enforce the ACL.
  try {
    const raw = JSON.parse(readFileSync(identityPath(), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (obj.version !== 1 || typeof obj.secret !== 'string' || !SECRET_PATTERN.test(obj.secret))
      return null;
    return obj as Record<string, unknown> & { secret: string };
  } catch {
    return null;
  }
}

/**
 * Only the per-computer secret, when valid settings exist; never writes and
 * never loads `zod`. Closing hooks need nothing else from the settings.
 */
export function readSecret(): string | null {
  return readRawIdentity()?.secret ?? null;
}

/** The settings if they exist; never writes. Commands that only look use this. */
export function readSettings(): Settings | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function freshSettings(): Settings {
  return {
    version: 1,
    secret: randomBytes(32).toString('base64url'),
    projectLabels: 'hidden',
    projects: {},
    recent: {},
    applied: {},
    appliedBy: {},
  };
}

function replaceCorruptSettings(): Settings {
  return withConfigLock(
    () => {
      try {
        const existing = read();
        if (existing) return existing;
      } catch (error) {
        if (!(error instanceof CorruptAlertSettingsError)) throw error;
      }
      const fresh = freshSettings();
      save(fresh);
      return fresh;
    },
    5000,
    'Local alert settings are busy. Retry the command.',
  );
}

/**
 * Local alert settings, created with a fresh secret on first use. Hooks start
 * in parallel: only the first creator publishes its secret, the others read it.
 */
export function loadSettings(): Settings {
  try {
    const existing = read();
    if (existing) return existing;
  } catch (error) {
    if (!(error instanceof CorruptAlertSettingsError)) throw error;
    // Corrupt JSON/schema: re-check and replace only under the config lock.
    // The secret only keys ids of alerts still open.
    return replaceCorruptSettings();
  }
  const fresh = freshSettings();
  if (save(fresh, true)) return fresh;
  try {
    const existing = read();
    if (existing) return existing;
  } catch (error) {
    if (!(error instanceof CorruptAlertSettingsError)) throw error;
    return replaceCorruptSettings();
  }
  return replaceCorruptSettings();
}

/**
 * Changes the settings under the cross-process lock, re-reading them inside
 * it: hooks, commands and device commands write concurrently, and an unlocked
 * read-modify-write could publish an old copy over a hide the user just set.
 * A change that returns false leaves the file as it is.
 */
function update(change: (settings: Settings) => unknown, waitMs = 5000): Settings {
  return withConfigLock(
    () => {
      const settings = loadSettings();
      if (change(settings) !== false) save(settings);
      return settings;
    },
    waitMs,
    'Local alert settings are busy. Retry the command.',
  );
}

/** A 22-character id derived from the secret; the same input always gives the same id. */
function opaque(secret: string, ...parts: string[]): string {
  const hash = createHash('sha256').update(secret);
  for (const part of parts) hash.update('\0').update(part);
  return hash.digest('base64url').slice(0, 22);
}

/** Thread id of a host's chat session. */
export function threadId(host: AlertHost, sessionId: string, secret = loadSettings().secret) {
  return opaque(secret, 'thread', host, sessionId);
}

/** Id of one prompt within a thread, from whatever correlates its events. */
export function correlationId(
  host: AlertHost,
  sessionId: string,
  correlation: string,
  secret = loadSettings().secret,
) {
  return opaque(secret, 'prompt', host, sessionId, correlation);
}

/**
 * The git directory a `.git` file names (`gitdir:`), resolved as git does:
 * from the real folder, since a relative path is relative to where the file
 * really is, not to a symbolic link leading to it.
 */
function gitdirOf(dotGit: string): string | null {
  const gitdir = readFileSync(dotGit, 'utf8').match(/^gitdir:[ \t]*(.+?)\s*$/m)?.[1];
  return gitdir ? resolve(realpathSync(dirname(dotGit)), gitdir) : null;
}

/**
 * The main working tree of the linked worktree whose `.git` file this is, or
 * null: `gitdir:` names the worktree's private directory, whose `commondir`
 * names the repository. The main tree is the folder whose own `.git` is that
 * repository, as a directory (`repo/.git`, bare or not) or a `.git` file
 * (`repo/.bare` next to `repo/.git`). A submodule (no `commondir`) or a bare
 * repository nothing points at stays its own project.
 */
function mainWorktree(dotGit: string): string | null {
  try {
    if (!statSync(dotGit).isFile()) return null;
    const own = gitdirOf(dotGit);
    if (!own) return null;
    const common = readFileSync(join(own, 'commondir'), 'utf8').trim();
    if (!common) return null;
    const repository = resolve(own, common);
    const real = realpathSync(repository);
    const root = dirname(repository);
    const marker = join(root, '.git');
    const named = statSync(marker).isFile() ? gitdirOf(marker) : marker;
    return named && realpathSync(named) === real ? root : null;
  } catch {
    return null;
  }
}

/**
 * The checkout a directory is in: the nearest folder with a `.git` directory
 * or file (a repository, a linked worktree or a submodule), otherwise the
 * directory itself.
 */
export function projectCheckout(directory: string): string {
  let current = resolve(directory);
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(directory);
    current = parent;
  }
}

/**
 * The real path, spelled as the file system stores it: on a case-insensitive
 * volume `/users/a` and `/Users/a` are one folder and one project.
 */
const real = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/**
 * Where a directory's project is. `root` is its checkout, where a linked git
 * worktree counts as the repository's main working tree, so every worktree of
 * one repository shares its key, label and overrides. It is found from the
 * real path, since git records worktrees by real path: a repository or any
 * folder in it reached through a symbolic link is the same project.
 * `former` are the other names this project's checkout had before (the
 * worktree itself, a checkout by its linked path), whose overrides still
 * apply. A linked path's walk can also end in another repository (a link
 * from inside it to here); that one is not this project and is left out.
 * Pass every spelling of the directory that is known.
 */
export function projectPlace(...directories: string[]): { root: string; former: string[] } {
  const first = directories[0] ?? '.';
  const checkout = projectCheckout(real(resolve(first)));
  const root = real(mainWorktree(join(checkout, '.git')) ?? checkout);
  const former = new Set<string>([checkout]);
  for (const directory of directories) {
    const named = projectCheckout(directory);
    const target = real(named);
    if (target === checkout || target === root) former.add(named);
  }
  former.delete(root);
  return { root, former: [...former] };
}

/** Whether two paths name the same folder. */
export function samePlace(a: string, b: string): boolean {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/**
 * The spellings of a hook's directory: the host's, and the shell's PWD when
 * it is the same folder by a linked path an override may be keyed by.
 */
function spellings(directory: string): string[] {
  const shell = process.env.PWD;
  return shell && shell !== directory && samePlace(shell, directory)
    ? [directory, shell]
    : [directory];
}

/**
 * The override alerts from this place follow: a Hide on the root or on any
 * former checkout wins, then the root's name, then a former checkout's.
 */
export function placeOverride(
  overrides: Record<string, ProjectOverride>,
  place: { root: string; former: string[] },
): ProjectOverride | undefined {
  const all = [place.root, ...place.former].flatMap((path) => overrides[path] ?? []);
  return all.find((override) => 'hidden' in override) ?? all[0];
}

/** What an alert says about its project, under the computer's mode and overrides. */
export function projectFields(
  directory: string | undefined,
  given?: Settings,
): { projectKey?: string; projectLabel?: string } {
  // Labels are off until chosen; only then is a secret needed for the key.
  if (!directory || (given ?? readSettings())?.projectLabels !== 'folder') return {};
  const settings = given ?? loadSettings();
  let place: { root: string; former: string[] };
  try {
    if (!statSync(directory).isDirectory()) return {};
    place = projectPlace(...spellings(directory));
  } catch {
    return {};
  }
  const { root } = place;
  const projectKey = opaque(settings.secret, 'project', root);
  // A hidden former checkout does not list the repository to devices, which
  // would show it as not hidden.
  if (
    place.former.some((path) => {
      const override = settings.projects[path];
      return override && 'hidden' in override;
    })
  )
    return {};
  noteRecent(settings, projectKey, root);
  const override = placeOverride(settings.projects, place);
  if (override && 'hidden' in override) return {};
  const label = (override?.name ?? basename(root)).slice(0, LIMITS.projectLabelMaxLength).trim();
  return { projectKey, ...(label ? { projectLabel: label } : {}) };
}

/** Projects listed to devices: seen within the history window, newest first. */
const RECENT_DAYS = LIMITS.historyRetentionDays;
const RECENT_MAX = 50;
/** A project already listed is re-stamped at most this often, to keep hook writes rare. */
const RECENT_REFRESH_MS = 3600 * 1000;

function noteRecent(settings: Settings, key: string, root: string, now = Date.now()) {
  const known = settings.recent[key];
  if (known && known.root === root && now - known.seenAt < RECENT_REFRESH_MS) return;
  try {
    update((current) => {
      current.recent[key] = { root, seenAt: now };
      const cutoff = now - RECENT_DAYS * 24 * 3600 * 1000;
      const kept = Object.entries(current.recent)
        .filter(([, project]) => project.seenAt > cutoff)
        .sort(([, a], [, b]) => b.seenAt - a.seenAt)
        .slice(0, RECENT_MAX);
      current.recent = Object.fromEntries(kept);
    });
  } catch {
    // Listing is a convenience; an alert never fails over it.
  }
}

/** The recent projects as devices see them: folder name, a set name, hidden. */
export function recentProjects(now = Date.now()) {
  const settings = readSettings();
  if (!settings) return [];
  const cutoff = now - RECENT_DAYS * 24 * 3600 * 1000;
  return Object.entries(settings.recent)
    .filter(([, project]) => project.seenAt > cutoff)
    .sort(([, a], [, b]) => b.seenAt - a.seenAt)
    .slice(0, RECENT_MAX)
    .flatMap(([key, { root }]) => {
      const label = basename(root).slice(0, LIMITS.projectLabelMaxLength).trim();
      if (!label) return [];
      const override = settings.projects[root];
      return [
        {
          key,
          label,
          ...(override && 'name' in override ? { name: override.name } : {}),
          ...(override && 'hidden' in override ? { hidden: true } : {}),
        },
      ];
    });
}

/** How long a device's project command stays valid: the server's queue keeps it this long. */
/**
 * Mirrors the envelope clock tolerance of `@greatping/protocol/crypto`, whose
 * cryptography a hook does not load only for this number (a test compares
 * the two).
 */
export const ENVELOPE_MAX_SKEW_MS = 10 * 60 * 1000;
const COMMAND_MAX_AGE_MS = LIMITS.historyRetentionDays * 24 * 3600 * 1000 + ENVELOPE_MAX_SKEW_MS;

/** Whether a signed command is not after the mark: the same command again, or an older one. */
const notAfter = (
  signed: { id: string; at: number },
  mark: { id: string; at: number } | undefined,
) => mark !== undefined && (signed.at < mark.at || (signed.at === mark.at && signed.id <= mark.id));

/**
 * Applies a device's rename or hide of a recent project to the local
 * overrides `greatping project` uses. `signed` is the command envelope's
 * signed id, time and sender. A command outside the queue's lifetime, or not
 * newer than the last one its device sent, is a replay and is ignored. Device
 * clocks differ, so ordering across devices fails closed for privacy: a Hide
 * always takes effect, while a command that shows or renames the project must
 * also be newer than the last command applied from any device.
 * Returns whether the command took effect.
 */
export function applyProjectCommand(
  key: string,
  command: { name?: string | null | undefined; hidden?: boolean | undefined },
  signed: { id: string; at: number; sender: string },
  now = Date.now(),
): boolean {
  let name: string | null | undefined = command.name;
  if (typeof name === 'string') {
    const parsed = schemas().overrideSchema.safeParse({ name });
    if (!parsed.success || !('name' in parsed.data)) return false;
    name = parsed.data.name;
  }
  if (signed.at < now - COMMAND_MAX_AGE_MS || signed.at > now + ENVELOPE_MAX_SKEW_MS) return false;
  // A transient read error must keep the batch for retry, just like a failed write.
  if (!read()?.recent[key]) return false;
  const hides = command.hidden === true;
  let applied = false;
  update((settings) => {
    const root = settings.recent[key]?.root;
    const newest = settings.applied[key];
    if (!root || notAfter(signed, settings.appliedBy[key]?.[signed.sender])) return false;
    if (!hides && notAfter(signed, newest)) return false;
    const current = settings.projects[root];
    let next: ProjectOverride | null = current ?? null;
    if (hides) next = { hidden: true };
    else if (command.hidden === false && next && 'hidden' in next) next = null;
    if (name !== undefined && !hides) next = name === null ? null : { name };
    if (next) settings.projects[root] = next;
    else delete settings.projects[root];
    // The newest mark only moves forward: lowering it for a late Hide would let
    // an older Show from another device through again.
    if (!notAfter(signed, newest)) settings.applied[key] = { at: signed.at, id: signed.id };
    settings.appliedBy[key] = {
      ...settings.appliedBy[key],
      [signed.sender]: { at: signed.at, id: signed.id },
    };
    // Older marks guard nothing: commands that old are refused by age.
    const cutoff = now - COMMAND_MAX_AGE_MS;
    for (const [other, mark] of Object.entries(settings.applied))
      if (mark.at < cutoff) delete settings.applied[other];
    for (const [other, senders] of Object.entries(settings.appliedBy)) {
      for (const [sender, mark] of Object.entries(senders))
        if (mark.at < cutoff) delete senders[sender];
      if (Object.keys(senders).length === 0) delete settings.appliedBy[other];
    }
    applied = true;
  }, 0); // A busy writer leaves the batch for a later hook.
  return applied;
}

export function cachedProjectLabels(): ProjectLabels {
  return readRawIdentity()?.projectLabels === 'folder' ? 'folder' : 'hidden';
}

/** Records the mode the server reported, so hooks need not ask before every alert. */
export function rememberProjectLabels(mode: ProjectLabels): void {
  if (cachedProjectLabels() !== mode) {
    update((settings) => {
      settings.projectLabels = mode;
    });
  }
}

export function projectOverrides(): Record<string, ProjectOverride> {
  return readSettings()?.projects ?? {};
}

/** Sets a project's override; `clear` removes former ones in the same write. */
export function setProjectOverride(
  root: string,
  override: ProjectOverride | null,
  clear: string[] = [],
): void {
  update((settings) => {
    for (const path of clear) delete settings.projects[path];
    if (override) settings.projects[root] = override;
    else delete settings.projects[root];
  });
}
