import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import type { HostAlertAttempt } from '@greatping/protocol';
import { ALERT_PROBLEMS, type AlertProblem, LIMITS } from '@greatping/protocol/constants';
import { configDir, processRunning } from '../config';
import type { ProfileHostId } from './hosts/ids';

/**
 * Local marks of the alerts a host's hooks opened, so the events that close a
 * prompt reach the server only when something may be open. The server owns
 * the alerts; a mark is a file `hook-state/<host>/<thread>/<prompt>` named by
 * the opaque ids that were sent, holding only when it was marked and how its
 * creation went. Nothing from the prompt is stored.
 *
 * Invariants (docs/agent-integrations.md, "Overlapping prompts"):
 * - A mark stays until a hook that closes its own prompt or its whole thread
 *   has resolved it, its creation was refused or not sent, or it is pruned by
 *   age. A newer prompt of the thread never removes it, so every prompt's own
 *   closer can still close its alert.
 * - Closers resolve strictly by prompt (correlation), and only the openings
 *   they read when they started; their closing intent names exactly those
 *   openings. A prompt opened later is never closed by them. Only the end of
 *   a turn or session, when nothing newer can be waiting, also resolves the
 *   whole thread.
 * - Creates of one thread reach the server in mark order (`runSteps`), so the
 *   server's newest-wins per thread keeps the newest prompt's alert.
 */

/** Hosts with a hand-written entry in each table. */
export type BuiltinHostId =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'qwen'
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'cursor';
export type HostId = BuiltinHostId | ProfileHostId;

export type AlertAttempt = HostAlertAttempt;
// Store no event payloads, server messages, credentials or session identifiers.
const attemptPath = (host: HostId) => join(root(), `${host}.alert.json`);
/** Returns whether a newly accepted alert replaced a recorded failure. */
export function recordAlert(host: HostId, problem: AlertProblem | null): boolean {
  const recovered = problem === null && lastAlert(host)?.outcome === 'failed';
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeAtomic(
      attemptPath(host),
      JSON.stringify({ at: Date.now(), outcome: problem ? 'failed' : 'accepted', problem }),
    );
    return recovered;
  } catch {
    // Diagnostics must never block or fail a host.
    return false;
  }
}
export function lastAlert(host: HostId): AlertAttempt | null {
  try {
    const value = JSON.parse(readFileSync(attemptPath(host), 'utf8'));
    if (!Number.isSafeInteger(value.at) || value.at < 0) return null;
    if (
      (value.outcome === 'accepted' && value.problem === null) ||
      (value.outcome === 'failed' && ALERT_PROBLEMS.includes(value.problem))
    )
      return { at: value.at, outcome: value.outcome, problem: value.problem };
  } catch {
    /* No verified diagnostic yet. */
  }
  return null;
}

function root(): string {
  return join(configDir(), 'hook-state');
}

function threadDir(host: HostId, thread: string): string {
  return join(root(), host, thread);
}

/**
 * An opening of a prompt's alert on this computer: a closer of the prompt or
 * of its thread asks the server to close it. Kept from before its create
 * leaves until a closer closed it, whatever the create's outcome (an alert
 * may exist even when the request failed). Marks of earlier releases carry
 * a state, which no longer matters; empty ones are dated by their file.
 */
export interface Mark {
  correlation: string;
  /** The host's time of the prompt: identifies this opening, and is its alert's `at`. */
  at: number;
  /** A turn's finished or error alert, which closing only the prompts leaves. */
  turn?: true;
  /**
   * Its create may have reached the service (set before it leaves, kept when
   * the prompt is reported again). Without it the opener has sent nothing,
   * and will see a closing recorded now before it does, so a closer need not
   * ask the service.
   */
  sent?: true;
  /**
   * The host its create names on the wire, when it is not the handler's own:
   * `other` for an agent the account's devices cannot open yet, or the host
   * the thread's open alert was created under (`markOpen`). Its closings go
   * out under the same host, or they would miss it.
   */
  wire?: string;
  /**
   * Hosts an earlier create of this opening went out as before it moved to
   * `wire` (a refused host whose create may still arrive): closings go out
   * under these too.
   */
  former?: string[];
}
/** Marks and intents are named by base64url ids; temporary files carry a dot. */
const isEntry = (name: string) => !name.includes('.');

/**
 * How long a hook the host waits for waits for a thread lock before the
 * event is handled anyway; well within the eight seconds an adapter gives
 * each hook process. Detached copies wait until their own deadline.
 */
const LOCK_WAIT_MS = 3000;
const LOCK_POLL_MS = 25;
/**
 * Locks are taken over only from an owner that is no longer running. Every
 * owner's life is bounded: a detached copy exits 60 s after it started
 * (runner.ts), and a hook the host waits for is stopped by the host's hook
 * timeout. A lock older than this can only name a process id that was
 * reused after its owner died, and is taken over too.
 */
const OWNER_LIFETIME_MS = 10 * 60 * 1000;

function lockOwner(path: string): { pid: number; at: number; token: string } | null {
  try {
    const token = readFileSync(join(path, 'owner'), 'utf8');
    const [pid = Number.NaN, at = Number.NaN] = token.split(' ').map(Number);
    return Number.isInteger(pid) && Number.isFinite(at) ? { pid, at, token } : null;
  } catch {
    return null;
  }
}

/**
 * Runs `work` while holding the thread's lock, so native events of one thread
 * are handled one at a time across processes: a stopped host's tail and a new
 * run of the session cannot interleave their order checks and requests. The
 * lock is a directory (created atomically) with its owner; one whose owner
 * died is taken over. If it cannot be had within `waitMs`, `work` runs
 * anyway: an alert problem must never stall a hook the host waits for.
 */
export async function withThreadLock<T>(
  host: HostId,
  thread: string,
  work: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  if (markLockHeld.getStore()) throw new Error('A thread lock is never taken inside a mark lock.');
  const path = join(root(), host, `${thread}.lock`);
  const deadline = Date.now() + waitMs;
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  let held = false;
  try {
    mkdirSync(join(root(), host), { recursive: true, mode: 0o700 });
    while (!held && Date.now() < deadline) {
      held = attemptLock(path, token) === 'held';
      if (!held) await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
    }
  } catch {
    // The folder cannot be used at all: work runs unlocked.
  }
  try {
    return await work();
  } finally {
    if (held) releaseLock(path, token);
  }
}

function lockAge(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * The newest native event time handled for a thread, or null. A time far in
 * the future is a clock that went back and no longer orders anything.
 */
export function latestEvent(host: HostId, thread: string, now = Date.now()): number | null {
  try {
    const value = Number(readFileSync(join(root(), host, `${thread}.order`), 'utf8'));
    return Number.isFinite(value) && value - now <= CLOCK_SKEW_MS ? value : null;
  } catch {
    return null;
  }
}
const CLOCK_SKEW_MS = 60_000;

/**
 * Native adapters stamp each event with the host's time. Events of one thread
 * can reach the CLI out of order when a stopping host hands its last events to
 * a separate process; an event older than one already handled describes a
 * state the thread has left, so it is dropped. Returns whether to handle it.
 */
export function claimEvent(host: HostId, thread: string, at: number): boolean {
  const path = join(root(), host, `${thread}.order`);
  const latest = latestEvent(host, thread);
  // Adapters stamp strictly increasing times, so an equal one is a replay.
  if (latest !== null && at <= latest) return false;
  try {
    mkdirSync(join(root(), host), { recursive: true, mode: 0o700 });
    writeAtomic(path, String(Math.max(at, latest ?? at)));
  } catch {
    // Ordering is best effort; the event is still handled.
  }
  return true;
}

/** Replaces a file in one step, so a concurrent reader sees the old or the new text. */
export function writeAtomic(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readMark(host: HostId, thread: string, correlation: string): Mark | null {
  const path = join(threadDir(host, thread), correlation);
  try {
    const text = readFileSync(path, 'utf8');
    if (text) {
      const value = JSON.parse(text) as {
        at?: unknown;
        turn?: unknown;
        sent?: unknown;
        wire?: unknown;
        former?: unknown;
      };
      if (Number.isSafeInteger(value.at)) {
        const mark: Mark = { correlation, at: value.at as number };
        if (value.turn === true) mark.turn = true;
        // Marks of earlier releases name a state; any of them may have been sent.
        if (value.sent === true || 'state' in value) mark.sent = true;
        if (typeof value.wire === 'string' && WIRE_HOST.test(value.wire)) mark.wire = value.wire;
        if (Array.isArray(value.former)) {
          const former = value.former.filter(
            (item): item is string => typeof item === 'string' && WIRE_HOST.test(item),
          );
          if (former.length > 0) mark.former = former.slice(0, 4);
        }
        return mark;
      }
    }
    return { correlation, at: Math.floor(statSync(path).mtimeMs), sent: true };
  } catch {
    return null;
  }
}

/**
 * A mark is read and then replaced or removed by processes that run at once
 * (hook copies of one session, an opener and its closer): each such check and
 * write happens under the thread's mark lock (`<thread>.marks.lock`), so an
 * old process never replaces or removes a newer opening it did not read. It
 * guards a few file operations, never a request. The lock is never
 * skipped: a holder that is alive is waited for (its life is bounded, see
 * OWNER_LIFETIME_MS), and only a lock whose owner died is taken over, by
 * moving it aside and checking it is still the one judged stale.
 *
 * Lock order: a process may take a mark lock while it holds the thread lock
 * (`withThreadLock`), never the thread lock while it holds a mark lock, and
 * never a second mark lock; both are enforced.
 */
/** The first wait between attempts at a mark lock, and how long one wait grows to. */
const MARK_LOCK_POLL_MS = 5;
const MARK_LOCK_POLL_MAX_MS = 25;
/**
 * How long a hook waits for a mark lock. Its holder needs a few file
 * operations, so a wait this long means a holder that was suspended (a
 * sleeping laptop): the event then fails like any other local state problem
 * instead of keeping the host's hook process alive. A detached copy exits at
 * its own deadline and waits until then (`setMarkLockWait`).
 */
const MARK_LOCK_WAIT_MS = 5000;
let markLockWaitMs = MARK_LOCK_WAIT_MS;

/** How long this process waits for a mark lock; detached copies wait until they exit. */
export function setMarkLockWait(ms: number): void {
  markLockWaitMs = ms;
}
/** Set while the current async context holds a mark lock. */
const markLockHeld = new AsyncLocalStorage<true>();

/**
 * Lets go of a lock this process holds, in one step: moved aside, then
 * removed. Removing it in place empties it first, and a process contending
 * for the lock can move its own into the empty folder in between, which
 * would fail the removal of a lock that did its work.
 */
function releaseLock(path: string, token: string): void {
  if (lockOwner(path)?.token !== token) return;
  const aside = `${path}.${randomUUID()}.released`;
  try {
    renameSync(path, aside);
    // Taken over since the check (only after OWNER_LIFETIME_MS): put it back.
    // As with attemptLock, a third process taking the path in that moment
    // leaves the moved lock aside; pruning never treats it as a lock and
    // sweeps it once its owner file is old.
    if (lockOwner(aside)?.token !== token) {
      renameSync(aside, path);
      return;
    }
    rmSync(aside, { recursive: true, force: true });
  } catch {
    // A lock that cannot be removed now never fails the work it guarded.
  }
}

/**
 * One attempt at a lock directory with its owner token: `held`, `busy` (a
 * live owner has it), or throws when the folder cannot be used at all. A
 * lock with no readable owner, older than a second, or one whose owner is no
 * longer running, is taken over: moved aside, and put back if it turns out
 * to be a lock someone took meanwhile. Known limit: if a third process takes
 * the free path in the moment between moving such a lock aside and putting
 * it back, the lock moved aside is lost and its owner and the third process
 * both hold one; this needs three processes contending for a lock whose
 * owner died, within microseconds.
 */
function attemptLock(path: string, token: string): 'held' | 'busy' {
  // Built aside with its owner, then put in place in one step: a lock never
  // exists without the owner that took it.
  const staged = `${path}.${randomUUID()}.new`;
  try {
    mkdirSync(staged, { mode: 0o700 });
    writeFileSync(join(staged, 'owner'), token, { mode: 0o600 });
    renameSync(staged, path);
    return 'held';
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    // ENOENT: the staged folder went before it was put in place; try again.
    if (code === 'ENOENT') return 'busy';
    // Windows reports a lock directory another process is moving or holding
    // open as EACCES as well.
    if (
      code !== 'EEXIST' &&
      code !== 'ENOTEMPTY' &&
      code !== 'EPERM' &&
      !(code === 'EACCES' && process.platform === 'win32')
    )
      throw error;
  }
  const owner = lockOwner(path);
  if (
    owner === null
      ? lockAge(path) > 1000
      : !processRunning(owner.pid) || Date.now() - owner.at > OWNER_LIFETIME_MS
  ) {
    // Moved aside, never deleted in place: of two takers only one succeeds,
    // and one that moved a lock just taken by someone else puts it back.
    const aside = `${path}.${randomUUID()}.stale`;
    try {
      renameSync(path, aside);
      if (lockOwner(aside)?.token !== owner?.token) renameSync(aside, path);
      else rmSync(aside, { recursive: true, force: true });
    } catch {
      // Another process took it over first.
    }
  }
  return 'busy';
}

/** Thrown when a thread's mark lock stays busy past its wait budget. */
export class MarkLockBusyError extends Error {}

export async function withMarkLock<T>(
  host: HostId,
  thread: string,
  work: () => T | Promise<T>,
  waitMs = markLockWaitMs,
): Promise<T> {
  if (markLockHeld.getStore()) throw new Error('Mark locks are never nested.');
  const path = join(root(), host, `${thread}.marks.lock`);
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  mkdirSync(join(root(), host), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  let poll = MARK_LOCK_POLL_MS;
  while (attemptLock(path, token) !== 'held') {
    if (Date.now() >= deadline) throw new MarkLockBusyError('The thread’s alert marks are busy.');
    await new Promise((done) => setTimeout(done, poll));
    poll = Math.min(MARK_LOCK_POLL_MAX_MS, Math.ceil(poll * 1.6));
  }
  try {
    return await markLockHeld.run(true, work);
  } finally {
    releaseLock(path, token);
  }
}

/**
 * Marks a prompt's alert as being opened at the host's time `at`; null, and
 * nothing written, when a newer opening of the prompt is marked already (a
 * late copy of an earlier report). The same prompt reported again takes the
 * mark over, and `sent` says an earlier report under it may have created
 * the alert. The marks of the thread's other prompts stay: each is closed by
 * its own prompt's closer or by the thread's.
 */
export async function markOpen(
  host: HostId,
  thread: string,
  correlation: string,
  at: number,
  turn = false,
): Promise<{ at: number; sent: boolean } | null> {
  const dir = threadDir(host, thread);
  return withMarkLock(host, thread, () => {
    const current = readMark(host, thread, correlation);
    if ((current?.at ?? Number.NEGATIVE_INFINITY) > at) return null;
    const text = JSON.stringify({
      at,
      ...(turn ? { turn: true } : {}),
      ...(current?.sent ? { sent: true } : {}),
      // The prompt asked again keeps the host its earlier report went out as.
      ...(current?.sent && current.wire ? { wire: current.wire } : {}),
      ...(current?.sent && current.former ? { former: current.former } : {}),
    });
    // Pruning removes an empty thread folder only while it holds this lock
    // (`pruneAlerts`), so the folder made here stays until the mark is in it.
    // An older CLI sharing this state (a host's hooks still starting a 0.5
    // release) prunes without the lock, so the folder is made again once if
    // it went; with the mark's temporary file in it, no pruning removes it.
    for (let attempt = 0; ; attempt++) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        writeAtomic(join(dir, correlation), text);
        break;
      } catch (error) {
        if (attempt > 0 || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return { at, sent: current?.sent === true };
  });
}

/**
 * Rewrites a refused opening as `other`, only if it is still the same
 * opening and nothing closed it meanwhile. The refused host is kept as a
 * former one: an earlier create under it may still arrive, so closings go out
 * under both. Closers read the marks under the same lock, so a closer either
 * recorded its closing before this check or reads the new host. A thread may
 * show two cards for a moment while its earlier alert under the refused host
 * waits for its own closing; a prompt never goes without one.
 */
export function rehostMark(
  host: HostId,
  thread: string,
  correlation: string,
  at: number,
  /** The host the refused create named. */
  from: string,
  wire: string,
  closed: () => boolean,
): Promise<boolean> {
  return withMarkLock(host, thread, () => {
    const current = readMark(host, thread, correlation);
    if (current?.at !== at || current.wire === wire || closed()) return false;
    // A mark moves to `other` at most once per refusal, so a few former
    // hosts cover every transition a real thread sees; reads keep four too.
    const former = [...new Set([...(current.former ?? []), from])].slice(-4);
    writeAtomic(
      join(threadDir(host, thread), correlation),
      JSON.stringify({ at, ...(current.turn ? { turn: true } : {}), sent: true, wire, former }),
    );
    return true;
  });
}

/** The marks of one prompt, or of the whole thread, read under the mark lock. */
export function marksNow(host: HostId, thread: string, correlation?: string): Promise<Mark[]> {
  return withMarkLock(host, thread, () => marksOf(host, thread, correlation));
}

/** Wire host ids as the protocol accepts them (`hostIdSchema`). */
const WIRE_HOST = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * Marks the opening at `at` as about to send its create; false when the mark
 * is no longer this opening (a newer report of the prompt took it over, and
 * sends for it).
 */
export function markSent(
  host: HostId,
  thread: string,
  correlation: string,
  at: number,
  /** The host the create should name when the thread has none yet: `other`, or the own. */
  proposed?: string,
): Promise<{ wire?: string } | null> {
  return withMarkLock(host, thread, () => {
    const current = readMark(host, thread, correlation);
    if (current?.at !== at) return null;
    // Chosen here, with the mark lock held, so two openings of one thread
    // never pick different hosts: a prompt reported again keeps the host it
    // went out as, and a thread with an alert that may be open keeps the
    // host of its newest one (the service finds a thread's open alert by
    // host and thread, so another host would show a second card).
    const sent = current.sent
      ? current
      : marksOf(host, thread)
          .filter((mark) => mark.sent && mark.correlation !== correlation)
          .sort((a, b) => b.at - a.at)[0];
    const wire = sent ? sent.wire : proposed;
    writeAtomic(
      join(threadDir(host, thread), correlation),
      JSON.stringify({
        at,
        ...(current.turn ? { turn: true } : {}),
        sent: true,
        ...(wire ? { wire } : {}),
        ...(current.former ? { former: current.former } : {}),
      }),
    );
    return wire ? { wire } : {};
  });
}

/** The marks of one prompt, or of the whole thread, as they are now. */
export function marksOf(host: HostId, thread: string, correlation?: string): Mark[] {
  const names = correlation ? [correlation] : readdirSafe(threadDir(host, thread)).filter(isEntry);
  return names.flatMap((name) => readMark(host, thread, name) ?? []);
}

/** Removes a mark only if it is still the same opening. */
export function forgetMark(host: HostId, thread: string, mark: Mark): Promise<void> {
  return withMarkLock(host, thread, () => {
    if (readMark(host, thread, mark.correlation)?.at === mark.at)
      rmSync(join(threadDir(host, thread), mark.correlation), { force: true });
  });
}

/**
 * Closings on this computer, kept apart from the marks. A closer records its
 * closing (dated by the host's time of its event) before it reads the marks,
 * and an opener marks itself before it reads the closings, so an opener the
 * closer did not see finds the closing and sends nothing. They save requests
 * only: the service keeps its own record of every closing it was sent and
 * orders alerts by the same rule (apps/api/src/lib/closings.ts). Tie rule, as
 * there: a closing ends openings dated strictly before it.
 */
const closedDir = (host: HostId, thread: string) => join(root(), host, `${thread}.closed`);
/** Intents matter only while an opener can still be creating its alert. */
const CLOSED_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * A Worker from before alerts were ordered by host time refuses the times
 * (runner.ts); remembered per service for an hour, so a hook process does not
 * send every request twice to find out. Kept out of pruning (`.seen`).
 */
const datedRefusalPath = () => join(root(), 'dated-times-refused.seen');
const DATED_REFUSAL_MS = 3600_000;

export function datedTimesRefused(apiUrl: string, now = Date.now()): boolean {
  try {
    const value = JSON.parse(readFileSync(datedRefusalPath(), 'utf8')) as {
      apiUrl?: unknown;
      at?: unknown;
    };
    return (
      value.apiUrl === apiUrl &&
      typeof value.at === 'number' &&
      now - value.at >= 0 &&
      now - value.at < DATED_REFUSAL_MS
    );
  } catch {
    return false;
  }
}

export function rememberDatedTimesRefused(apiUrl: string, now = Date.now()): void {
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeAtomic(datedRefusalPath(), JSON.stringify({ apiUrl, at: now }));
  } catch {
    // Found out again by the next process.
  }
}

/**
 * Records a closing of one prompt at the host's time `at`. Under the mark
 * lock: two closers of one prompt that read the same time must not write
 * back in the wrong order and leave the earlier one.
 */
export async function recordClosing(
  host: HostId,
  thread: string,
  correlation: string,
  at: number,
): Promise<void> {
  try {
    await withMarkLock(host, thread, () => writeClosing(host, thread, correlation, at));
  } catch {
    // The opener then sends its alert, which the service closes.
  }
}

function writeClosing(host: HostId, thread: string, correlation: string, at: number): void {
  const dir = closedDir(host, thread);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, correlation);
  writeAtomic(path, String(Math.max(at, closingAt(path) ?? at)));
}

/**
 * Hooks handed to detached copies (runner.ts) are handled in any order. A
 * message or the end of a turn closes every opening of its thread dated
 * before it, including one whose copy marks it only later. Each closing is
 * its own empty file named by its time and process, so concurrent copies
 * never overwrite each other's; the names contain dots, so they never count
 * as per-prompt intents, and they are pruned with them.
 */
const THREAD_CLOSING = /^\.(thread|prompts|exit)\.(\d+)\.(\d+)$/;

/** How soon after its turn's end a session ending counts as ending by itself. */
export const EXIT_WINDOW_MS = 5000;

/**
 * `thread`: a message or the end of a turn or session, which closes
 * everything before it. `prompts`: a tool result, which closes the prompts
 * but not the turn's own alerts. `exit`: a session that ended by itself while
 * nobody is known to be at the computer: it closes the prompts, and a turn's
 * alert only when that turn ended more than EXIT_WINDOW_MS before it, the
 * same rule the session's end applies to an alert already marked.
 */
export type ThreadClosing = 'thread' | 'prompts' | 'exit';

export async function recordThreadClosing(
  host: HostId,
  thread: string,
  at: number,
  kind: ThreadClosing = 'thread',
): Promise<void> {
  try {
    // Under the mark lock, which pruning holds to remove an empty folder.
    await withMarkLock(host, thread, () => writeThreadClosing(host, thread, at, kind));
  } catch {
    // The opener then sends its alert, which the next closer of the thread closes.
  }
}

function writeThreadClosing(host: HostId, thread: string, at: number, kind: ThreadClosing): void {
  const dir = closedDir(host, thread);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `.${kind}.${Math.floor(at)}.${process.pid}`;
  writeFileSync(join(dir, name), '', { mode: 0o600 });
}

/**
 * A closing recorded and the marks it concerns read in one hold of the mark
 * lock: a closer needs both, in this order, and two holds cost two rounds of
 * lock files. A closing that cannot be written is not an error (the opener
 * then sends its alert, which the service closes); the marks that cannot be
 * read are.
 */
export function recordClosingAndMarks(
  host: HostId,
  thread: string,
  closing: { correlation: string } | { thread: ThreadClosing } | null,
  at: number,
  correlation?: string,
): Promise<Mark[]> {
  return withMarkLock(host, thread, () => {
    if (closing) {
      try {
        if ('correlation' in closing) writeClosing(host, thread, closing.correlation, at);
        else writeThreadClosing(host, thread, at, closing.thread);
      } catch {
        // Found by the opener, or closed by the next closer of the thread.
      }
    }
    return marksOf(host, thread, correlation);
  });
}

/**
 * Whether a message or turn end dated after `markedAt` closed the thread. The
 * event that ends a turn also opens its finished alert, with the same time:
 * that closing does not close it, nor does a second handler's of that event.
 */
function threadClosedSince(
  host: HostId,
  thread: string,
  markedAt: number,
  prompt: boolean,
): boolean {
  return readdirSafe(closedDir(host, thread)).some((name) => {
    const match = THREAD_CLOSING.exec(name);
    if (!match || (match[1] === 'prompts' && !prompt)) return false;
    const at = Number(match[2]);
    if (match[1] === 'exit' && !prompt) return at - markedAt > EXIT_WINDOW_MS;
    return at > markedAt;
  });
}

function closingAt(path: string): number | null {
  try {
    const value = Number(readFileSync(path, 'utf8'));
    return Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

/** Whether a closing of this prompt or its thread dated after `markedAt` was recorded here. */
export function closedSince(
  host: HostId,
  thread: string,
  correlation: string,
  markedAt: number,
  /** A prompt, not a turn's finished or error alert, which only a whole-thread close ends. */
  prompt = true,
): boolean {
  const closed = closingAt(join(closedDir(host, thread), correlation));
  return (
    (closed !== null && closed > markedAt) || threadClosedSince(host, thread, markedAt, prompt)
  );
}

/** How long ago the prompt's alert was opened here, or null if it is not marked. */
export function openedAgo(
  host: HostId,
  thread: string,
  correlation?: string,
  now = Date.now(),
): number | null {
  const marks = marksOf(host, thread, correlation);
  if (marks.length === 0) return null;
  return Math.max(0, now - Math.max(...marks.map((mark) => mark.at)));
}

/** Forgets one prompt's mark, or the whole thread's. */
export function forget(host: HostId, thread: string, correlation?: string): void {
  rmSync(correlation ? join(threadDir(host, thread), correlation) : threadDir(host, thread), {
    recursive: true,
    force: true,
  });
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Removes alerts older than the longest an attention alert can stay open (the
 * server has expired them by then) and files from the previous flat layout.
 */
export function pruneAlerts(now = Date.now()): void {
  const maxAge = LIMITS.attentionTimeoutSec * 1000;
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const info = statSync(path);
        if (info.isDirectory()) {
          // A thread lock is its holder's to remove, and empty for a moment
          // after it is taken; only one left far behind is swept.
          if (/\.(lock|new)$/.test(name) && now - info.mtimeMs < OWNER_LIFETIME_MS) continue;
          // Three levels below the state folder: a host's thread marks and
          // closings, and a hook host's own folders (Kimi Code's approvals
          // of one session).
          if (depth < 3) walk(path, depth + 1);
          // A thread's marks or closings are written into their folder under
          // the thread's mark lock: an empty one is removed only while that
          // lock is held here, and left for later when a hook holds it.
          const thread = depth === 1 ? threadOfFolder(name) : null;
          if (thread !== null) removeEmptyUnderMarkLock(dir, thread, path);
          // Never recursive: a hook may have written into it since it was read.
          else if (depth > 0 && readdirSync(path).length === 0) rmdirSync(path);
        } else if (
          depth === 0
            ? !name.endsWith('.seen') &&
              !name.endsWith('.alert.json') &&
              name !== PENDING_CLOSES_FILE &&
              // Another process's write in progress, renamed in a moment.
              !(name.endsWith('.tmp') && now - info.mtimeMs < OWNER_LIFETIME_MS)
            : now - info.mtimeMs > (dir.endsWith('.closed') ? CLOSED_MAX_AGE_MS : maxAge)
        ) {
          rmSync(path, { force: true });
        }
      } catch {
        // Another hook may have removed it.
      }
    }
  };
  walk(root(), 0);
  prunePendingCloses(now);
}

/** The thread whose marks (`<thread>`) or closings (`<thread>.closed`) a host folder entry holds. */
function threadOfFolder(name: string): string | null {
  if (isEntry(name)) return name;
  return name.endsWith('.closed') && isEntry(name.slice(0, -'.closed'.length))
    ? name.slice(0, -'.closed'.length)
    : null;
}

function removeEmptyUnderMarkLock(hostDir: string, thread: string, path: string): void {
  if (readdirSync(path).length !== 0) return;
  const lock = join(hostDir, `${thread}.marks.lock`);
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  if (attemptLock(lock, token) !== 'held') return;
  try {
    if (readdirSync(path).length === 0) rmdirSync(path);
  } finally {
    releaseLock(lock, token);
  }
}

function heartbeatPath(host: HostId): string {
  return join(root(), `${host}.seen`);
}

/** When one of the host's hooks last ran here, or null if never. */
export function lastHookAt(host: HostId): number | null {
  try {
    return Math.floor(statSync(heartbeatPath(host)).mtimeMs);
  } catch {
    return null;
  }
}

/**
 * Records that a hook ran. Returns the previous run time, null when none of
 * the host's hooks ran here before.
 */
export function touchHeartbeat(host: HostId, now = Date.now()): number | null {
  const previous = lastHookAt(host);
  // A busy session runs hooks constantly; a minute's precision is enough.
  if (previous !== null && now - previous < 60_000) return previous;
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    if (previous === null) writeFileSync(heartbeatPath(host), '', { mode: 0o600 });
    else utimesSync(heartbeatPath(host), now / 1000, now / 1000);
  } catch {
    // Informational only.
  }
  return previous;
}

// `.seen` keeps stamps out of `pruneAlerts`, like the per-host heartbeats.
const stampPath = (name: string) => join(root(), `${name}.seen`);

/**
 * Claims a periodic slot named `name` when `intervalMs` has passed since the
 * last claim, so hooks running at once do not all do the same work. The
 * `.seen` file survives pruning.
 */
export function claimStamp(name: string, intervalMs: number, now = Date.now()): boolean {
  const path = stampPath(name);
  try {
    const last = statSync(path).mtimeMs;
    if (now - last < intervalMs) return false;
    utimesSync(path, now / 1000, now / 1000);
  } catch {
    try {
      mkdirSync(root(), { recursive: true, mode: 0o700 });
      writeFileSync(path, '', { mode: 0o600 });
      utimesSync(path, now / 1000, now / 1000);
    } catch {
      return false;
    }
  }
  return true;
}

/** Whether `claimStamp(name, intervalMs)` would succeed now, without claiming it. */
export function claimDue(name: string, intervalMs: number, now = Date.now()): boolean {
  try {
    return now - statSync(stampPath(name)).mtimeMs >= intervalMs;
  } catch {
    return true;
  }
}

/**
 * Whether the hourly machine report is due. It keeps its own clock: hooks of a
 * busy session run every few minutes, so the time since the last hook never
 * reaches an hour while the computer is in use.
 */
export function claimReport(intervalMs: number, now = Date.now()): boolean {
  return claimStamp('report', intervalMs, now);
}

const alertReportName = (host: HostId) => `${host}.alert-report`;
const pendingAlertReport = (host: HostId) => stampPath(`${alertReportName(host)}.pending`);
const confirmedAlertReport = (host: HostId) => stampPath(`${alertReportName(host)}.confirmed`);

function writeReportTicket(path: string, ticket: string): void {
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeAtomic(path, ticket);
  } catch {
    // Alert diagnostics are best effort.
  }
}

function reportTicket(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

export function requestAlertReport(host: HostId): void {
  writeReportTicket(pendingAlertReport(host), randomUUID());
}

function unconfirmedAlertReport(host: HostId): string | null {
  const pending = reportTicket(pendingAlertReport(host));
  return pending && pending !== reportTicket(confirmedAlertReport(host)) ? pending : null;
}

export function confirmAlertReport(host: HostId, ticket: string): void {
  // Keep the acknowledged ticket separately. Removing the pending file could
  // race with a new alert that queued its own report during this PATCH.
  writeReportTicket(confirmedAlertReport(host), ticket);
}

export function alertReportDue(host: HostId, intervalMs: number): boolean {
  return Boolean(claimDue(alertReportName(host), intervalMs) && unconfirmedAlertReport(host));
}

/** Claim a queued attempt without waiting. Only a successful PATCH confirms it. */
export function claimAlertReport(host: HostId, intervalMs: number): string | null {
  if (!alertReportDue(host, intervalMs)) return null;
  const name = alertReportName(host);
  const path = join(root(), `${name}.lock`);
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  try {
    if (attemptLock(path, token) !== 'held') return null;
    try {
      const pending = unconfirmedAlertReport(host);
      return pending && claimStamp(name, intervalMs) ? pending : null;
    } finally {
      releaseLock(path, token);
    }
  } catch {
    return null;
  }
}

/**
 * Durable retry queue for closing requests (`POST /requests/resolve`) that
 * failed transiently (network / timeout / 5xx), e.g. at session end when no
 * later hook for that session will ever run. Each entry keeps its original
 * `before` timestamp so a delayed retry never closes a newer prompt in the
 * same thread.
 */
export interface PendingClose {
  id: string;
  host: HostId;
  wireHost: string;
  thread: string;
  before?: number;
  correlation?: string;
  prompts?: true;
  marks: Mark[];
  queuedAt: number;
  attempts: number;
  nextAttemptAt?: number;
}

const PENDING_CLOSES_FILE = 'pending-closes.json';
const PENDING_CLOSE_TTL_MS = LIMITS.attentionTimeoutSec * 1000;
const MAX_PENDING_CLOSES = 64;
const PENDING_CLOSE_LOCK_WAIT_MS = 2000;

export const pendingClosesPath = () => join(root(), PENDING_CLOSES_FILE);
const pendingClosesLockPath = () => join(root(), 'pending-closes.lock');
const drainClosesLockPath = () => join(root(), 'drain-closes.lock');

/** Fast check (single stat, no read/parse/zod) for whether any closes await retry. */
export function hasPendingCloses(): boolean {
  return existsSync(pendingClosesPath());
}

function parseMark(raw: unknown): Mark | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.correlation !== 'string' ||
    !value.correlation ||
    value.correlation.length > 128 ||
    !Number.isSafeInteger(value.at)
  )
    return null;
  const mark: Mark = { correlation: value.correlation, at: value.at as number };
  if (value.turn === true) mark.turn = true;
  if (value.sent === true) mark.sent = true;
  if (typeof value.wire === 'string' && WIRE_HOST.test(value.wire)) mark.wire = value.wire;
  if (Array.isArray(value.former)) {
    const former = value.former.filter(
      (item): item is string => typeof item === 'string' && WIRE_HOST.test(item),
    );
    if (former.length > 0) mark.former = former.slice(0, 4);
  }
  return mark;
}

function parsePendingClose(raw: unknown, now: number): PendingClose | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    value.id.length > 64 ||
    typeof value.host !== 'string' ||
    !WIRE_HOST.test(value.host) ||
    typeof value.wireHost !== 'string' ||
    !WIRE_HOST.test(value.wireHost) ||
    typeof value.thread !== 'string' ||
    !value.thread ||
    value.thread.length > 128 ||
    !Number.isSafeInteger(value.queuedAt) ||
    (value.queuedAt as number) <= 0 ||
    !Number.isSafeInteger(value.attempts) ||
    (value.attempts as number) < 0
  )
    return null;
  if (now - (value.queuedAt as number) > PENDING_CLOSE_TTL_MS) return null;
  const before =
    value.before === undefined
      ? undefined
      : Number.isSafeInteger(value.before) && (value.before as number) > 0
        ? (value.before as number)
        : null;
  if (before === null) return null;
  const correlation =
    value.correlation === undefined
      ? undefined
      : typeof value.correlation === 'string' &&
          value.correlation.length > 0 &&
          value.correlation.length <= 128
        ? value.correlation
        : null;
  if (correlation === null) return null;
  const prompts = value.prompts === undefined ? undefined : value.prompts === true ? true : null;
  if (prompts === null || (prompts && correlation)) return null;
  const nextAttemptAt =
    value.nextAttemptAt === undefined
      ? undefined
      : Number.isSafeInteger(value.nextAttemptAt) && (value.nextAttemptAt as number) >= 0
        ? (value.nextAttemptAt as number)
        : null;
  if (nextAttemptAt === null) return null;
  const marks = Array.isArray(value.marks)
    ? value.marks.flatMap((item) => parseMark(item) ?? [])
    : [];
  return {
    id: value.id,
    host: value.host as HostId,
    wireHost: value.wireHost,
    thread: value.thread,
    ...(before !== undefined ? { before } : {}),
    ...(correlation !== undefined ? { correlation } : {}),
    ...(prompts ? { prompts: true as const } : {}),
    marks,
    queuedAt: value.queuedAt as number,
    attempts: value.attempts as number,
    ...(nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
  };
}

function readPendingClosesRaw(now: number): PendingClose[] {
  try {
    const parsed = JSON.parse(readFileSync(pendingClosesPath(), 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => parsePendingClose(item, now) ?? []);
  } catch {
    return [];
  }
}

function writePendingClosesRaw(entries: PendingClose[]): void {
  const capped =
    entries.length > MAX_PENDING_CLOSES
      ? [...entries].sort((a, b) => a.queuedAt - b.queuedAt).slice(-MAX_PENDING_CLOSES)
      : entries;
  if (capped.length === 0) {
    rmSync(pendingClosesPath(), { force: true });
    return;
  }
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  writeAtomic(pendingClosesPath(), JSON.stringify(capped));
}

async function withPendingClosesLock<T>(
  work: () => T | Promise<T>,
  waitMs = PENDING_CLOSE_LOCK_WAIT_MS,
): Promise<T | null> {
  const path = pendingClosesLockPath();
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const deadline = Date.now() + waitMs;
  let poll = MARK_LOCK_POLL_MS;
  let held = false;
  try {
    while (!held) {
      held = attemptLock(path, token) === 'held';
      if (held) break;
      if (Date.now() >= deadline) return null;
      await new Promise((done) => setTimeout(done, poll));
      poll = Math.min(MARK_LOCK_POLL_MAX_MS, Math.ceil(poll * 1.6));
    }
  } catch {
    return null;
  }
  try {
    return await work();
  } finally {
    releaseLock(path, token);
  }
}

/** Reads valid, non-expired pending closes (fail-open). */
export function readPendingCloses(now = Date.now()): PendingClose[] {
  if (!hasPendingCloses()) return [];
  return readPendingClosesRaw(now);
}

function mergeMarks(existing: Mark[], added: Mark[]): Mark[] {
  const seen = new Set(existing.map((mark) => `${mark.correlation}\0${mark.at}`));
  const merged = [...existing];
  for (const mark of added) {
    const key = `${mark.correlation}\0${mark.at}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(mark);
    }
  }
  return merged;
}

/**
 * Persists a failed closing intent for retry. Fail-open: returns false if the
 * queue lock or filesystem cannot be written, without throwing.
 */
export async function enqueuePendingClose(
  entry: Omit<PendingClose, 'id' | 'queuedAt' | 'attempts'> & {
    id?: string;
    queuedAt?: number;
    attempts?: number;
  },
  now = Date.now(),
): Promise<boolean> {
  if (entry.before === undefined) return false;
  const next: PendingClose = {
    id: entry.id ?? randomUUID(),
    host: entry.host,
    wireHost: entry.wireHost,
    thread: entry.thread,
    ...(entry.before !== undefined ? { before: entry.before } : {}),
    ...(entry.correlation !== undefined ? { correlation: entry.correlation } : {}),
    ...(entry.prompts ? { prompts: true as const } : {}),
    marks: entry.marks,
    queuedAt: entry.queuedAt ?? now,
    attempts: entry.attempts ?? 0,
    ...(entry.nextAttemptAt !== undefined ? { nextAttemptAt: entry.nextAttemptAt } : {}),
  };
  const result = await withPendingClosesLock(() => {
    const current = readPendingClosesRaw(now);
    const match = current.find(
      (item) =>
        item.host === next.host &&
        item.wireHost === next.wireHost &&
        item.thread === next.thread &&
        item.before === next.before &&
        item.correlation === next.correlation &&
        item.prompts === next.prompts,
    );
    if (match) {
      match.marks = mergeMarks(match.marks, next.marks);
      if (next.nextAttemptAt !== undefined)
        match.nextAttemptAt = Math.min(
          match.nextAttemptAt ?? next.nextAttemptAt,
          next.nextAttemptAt,
        );
    } else {
      current.push(next);
    }
    writePendingClosesRaw(current);
    return true;
  });
  return result === true;
}

/** Atomically reads, transforms, and persists the pending close queue. */
export async function updatePendingCloses(
  change: (entries: PendingClose[]) => PendingClose[],
  now = Date.now(),
): Promise<PendingClose[]> {
  const result = await withPendingClosesLock(() => {
    const current = readPendingClosesRaw(now);
    const updated = change(current).filter((item) => now - item.queuedAt <= PENDING_CLOSE_TTL_MS);
    writePendingClosesRaw(updated);
    return updated;
  });
  return result ?? readPendingCloses(now);
}

/** Best-effort synchronous TTL prune of `pending-closes.json`. */
export function prunePendingCloses(now = Date.now()): void {
  if (!hasPendingCloses()) return;
  const path = pendingClosesLockPath();
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  try {
    if (attemptLock(path, token) !== 'held') return;
    try {
      const parsed = JSON.parse(readFileSync(pendingClosesPath(), 'utf8')) as unknown;
      const valid = Array.isArray(parsed)
        ? parsed.flatMap((item) => parsePendingClose(item, now) ?? [])
        : [];
      if (!Array.isArray(parsed) || valid.length !== parsed.length) writePendingClosesRaw(valid);
    } catch {
      rmSync(pendingClosesPath(), { force: true });
    } finally {
      releaseLock(path, token);
    }
  } catch {
    // Best effort.
  }
}

/** Fast check for whether a detached close drainer process is already alive. */
export function isCloseDrainerRunning(): boolean {
  const path = drainClosesLockPath();
  if (!existsSync(path)) return false;
  const owner = lockOwner(path);
  if (!owner) return lockAge(path) <= 1000;
  return processRunning(owner.pid) && Date.now() - owner.at <= OWNER_LIFETIME_MS;
}

/**
 * Holds the exclusive drainer lock while `work` runs. Returns null immediately
 * when another drainer process already holds it.
 */
export function withCloseDrainLock<T>(work: () => Promise<T>): Promise<T | null> {
  return withDrainLock(drainClosesLockPath(), work);
}

/** Hooks and explicit commands share one ordered queue, independent of alert closings. */
export function withProjectCommandLock<T>(work: () => Promise<T>): Promise<T | null> {
  return withDrainLock(join(root(), 'project-commands.lock'), work);
}

async function withDrainLock<T>(path: string, work: () => Promise<T>): Promise<T | null> {
  const token = `${process.pid} ${Date.now()} ${randomUUID()}`;
  try {
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    // Two tries in case a dead owner's stale lock was just moved aside on the first.
    let held = attemptLock(path, token) === 'held';
    if (!held) held = attemptLock(path, token) === 'held';
    if (!held) return null;
  } catch {
    return null;
  }
  try {
    return await work();
  } finally {
    releaseLock(path, token);
  }
}
