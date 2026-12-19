import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import process from 'node:process';
import type { CreateRequestBody, ResolveRequestBody } from '@greatping/protocol';
import {
  type AlertHost,
  type AlertProblem,
  ATTENTION_REASONS,
  type AttentionReason,
  isBaselineHost,
  LIMITS,
} from '@greatping/protocol/constants';
import { ApiError, ApiTimeoutError, api, HostNotReadyError, hostsReady } from '../api';
import {
  type Config,
  hasSavedPairing,
  isPaired,
  loadConfig,
  pairingProblem,
  processRunning,
} from '../config';
import { applyWaitingCommands, sealRequest } from '../content';
import { correlationId, loadSettings, projectFields, readSecret, threadId } from '../identity';
import { alertHostOf } from './alert-hosts';
import { type AttributionContext, attribute, recordDrop } from './attribution';
import {
  antigravitySteps,
  type ClaudeAlert,
  claudeSteps,
  codexSteps,
  copilotSteps,
  cursorSteps,
  FINISHED,
  geminiSteps,
  type HookInput,
  type HookStep,
  nativeSteps,
  qwenSteps,
  STOPPED,
} from './events';
import { observerExit, PROFILES, profileOf } from './hosts';
import { PROFILE_HOST_IDS } from './hosts/ids';
import { isAway, isPresent, type PresenceReading, readPresence } from './presence';
import {
  alertReportDue,
  claimAlertReport,
  claimDue,
  claimEvent,
  claimReport,
  claimStamp,
  closedSince,
  confirmAlertReport,
  datedTimesRefused,
  EXIT_WINDOW_MS,
  enqueuePendingClose,
  forgetMark,
  type HostId,
  hasPendingCloses,
  isCloseDrainerRunning,
  latestEvent,
  type Mark,
  MarkLockBusyError,
  markOpen,
  markSent,
  marksOf,
  pruneAlerts,
  readPendingCloses,
  recordAlert,
  recordClosingAndMarks,
  rehostMark,
  rememberDatedTimesRefused,
  requestAlertReport,
  setMarkLockWait,
  type ThreadClosing,
  touchHeartbeat,
  updatePendingCloses,
  withCloseDrainLock,
  withThreadLock,
} from './state';

/** Hosts whose prompt openings the CLI holds before sending. */
const HELD_HOSTS: readonly HostId[] = [
  'claude',
  'codex',
  'gemini',
  'qwen',
  'copilot',
  'antigravity',
  // Native adapters already hold a prompt in their own queue.
  ...PROFILE_HOST_IDS.filter((id) => !profileOf(id)?.native),
];
const PROMPT_REASONS: readonly string[] = ['permission', 'question', 'input'];
/** As long as native adapters hold a prompt before reporting it. */
const PROMPT_HOLD_MS = 1500;
/**
 * How long an Antigravity turn's finished or error alert waits before it is
 * sent: another Stop hook may make the agent continue, and the
 * continuation's first model call (about 0.3 s later with agy 1.5.17) closes
 * the alert before anything leaves, also while nobody is at the computer.
 */
const TURN_HOLD_MS = 2500;
/**
 * When this hook process started: the host's time of its event, for hosts
 * whose events carry none (Claude Code, Codex, Cursor). Its openings and
 * closings are dated by it, so a prompt of a later event than the one this
 * process handles (the next turn's question after an interrupt) is one a
 * closing step leaves alone.
 */
const STARTED_AT = Math.floor(Date.now() - process.uptime() * 1000);
let lastEventAt: number | null = null;
/**
 * The time of the next event this process handles, for hosts that send
 * none: the process start for the first, and strictly later for each one
 * after it (a native batch), so that a later event's closing ends an
 * earlier one's opening. Steps of one event share it.
 */
function nextEventTime(): number {
  lastEventAt =
    lastEventAt === null ? STARTED_AT : Math.max(lastEventAt + 1, Math.floor(Date.now()));
  return lastEventAt;
}

/** The event `greatping doctor` sends to check that an installed hook runs. */
export const PROBE_EVENT = 'GreatPingProbe';

/** The state folder is swept for old alert marks at most this often. */
const PRUNE_INTERVAL_MS = 5 * 60_000;

/** Refresh what devices show about this computer at most this often from hooks. */
const REPORT_INTERVAL_MS = 3600_000;

/**
 * The largest hook event read. Events repeat the tool's input, and closing
 * events its output as well (a large file read, an MCP result); an event
 * dropped for its size would leave the prompt's alert open until the turn
 * ends. The limit only bounds memory.
 */
const MAX_HOOK_INPUT = 32 * 1024 * 1024;

async function readStdin(): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_HOOK_INPUT) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseInput(text: string): HookInput | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as HookInput)
      : null;
  } catch {
    return null;
  }
}

/** The most events one batch carries; an adapter queue holds at most 128. */
const MAX_BATCH = 256;
/** How long a batch waits for the hook process that ran before it. */
const AFTER_WAIT_MS = 15_000;
/**
 * A hook the host waits for never outlives this, whatever its stdin, the
 * state folder or the network do. Hosts stop a hook at their own timeout,
 * 10 s for the ones GreatPing installs.
 */
const HOOK_DEADLINE_MS = 9000;
/** A detached batch never outlives this, whatever the network does. */
const BATCH_DEADLINE_MS = 60_000;
/**
 * How long this process waits for a thread lock: a hook the host waits for
 * gives up after a few seconds (state.ts); a detached copy or batch, which
 * exits at BATCH_DEADLINE_MS, waits until then and never runs unlocked.
 */
let threadLockWait: number | undefined;

/** The batch's events, one JSON object per line; unreadable lines are skipped. */
function batchEvents(text: string): HookInput[] {
  const events: HookInput[] = [];
  let start = 0;
  while (start < text.length && events.length < MAX_BATCH) {
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? text.length : end);
    start = end === -1 ? text.length : end + 1;
    if (!line.trim()) continue;
    const input = parseInput(line);
    if (input) events.push(input);
  }
  return events;
}

/** Waits, bounded, until the hook process that handles earlier events exits. */
async function waitFor(pid: number): Promise<void> {
  const deadline = Date.now() + AFTER_WAIT_MS;
  while (Date.now() < deadline && processRunning(pid)) await pause(50);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The alert host each hook host reports as (see alert-hosts.ts). */
export const ALERT_HOST = Object.fromEntries(
  (
    [
      'claude',
      'codex',
      'gemini',
      'qwen',
      'copilot',
      'antigravity',
      'opencode',
      'pi',
      'cursor',
      ...PROFILE_HOST_IDS,
    ] as const
  ).map((host) => [host, alertHostOf(host)]),
) as Record<HostId, AlertHost>;

function alertProblem(error: unknown): AlertProblem {
  if (error instanceof ApiTimeoutError) return 'timeout';
  if (error instanceof ApiError) {
    if (error.status === 401) return 'revoked';
    if (error.status === 429) return 'rate_limited';
    if (error.status >= 500) return 'service';
    return error.status === 0 ? 'network' : 'rejected';
  }
  if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
    return 'timeout';
  return 'local';
}

/**
 * Whether the service orders alerts by the host's time (`at`, `before`;
 * docs/agent-integrations.md, "Server-ordered alerts"). A Worker from before
 * that refuses the fields (`400 invalid_request`): the request is sent again
 * without them, and for an hour no hook process sends them to that Worker
 * (state.ts), so each process does not find out again.
 */
let serviceOrders = true;

function ordersAlerts(config: Config): boolean {
  if (serviceOrders && datedTimesRefused(config.apiUrl)) serviceOrders = false;
  return serviceOrders;
}

function refusesTimes(config: Config): void {
  serviceOrders = false;
  rememberDatedTimesRefused(config.apiUrl);
}

const unsupported = (error: unknown) =>
  error instanceof ApiError && error.status === 400 && error.code === 'invalid_request';

/** Whether a failed closing POST may succeed on retry (network, timeout, 408/429/5xx). */
export function isTransientCloseError(error: unknown): boolean {
  if (error instanceof ApiTimeoutError) return true;
  if (error instanceof ApiError) {
    return (
      error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
    );
  }
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

const CLOSE_DRAIN_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000] as const;
const CLOSE_DRAIN_MAX_MS = 3 * 60 * 1000;
const CLOSE_DRAIN_DEADLINE_MS = 4 * 60 * 1000;
const CLOSE_DRAIN_FLAG = '--drain-closes';
const CLOSE_FLUSH_CONCURRENCY = 4;

function closeRetryBackoffMs(attempts: number): number {
  const index = Math.min(CLOSE_DRAIN_DELAYS_MS.length - 1, Math.max(0, attempts - 1));
  return CLOSE_DRAIN_DELAYS_MS[index] ?? 60_000;
}

/**
 * Sends a create with its host time, or without it to an older Worker. A
 * refusal counts as that Worker's only when the same create without the time
 * is accepted: an unrelated `400 invalid_request` (a bad envelope) records
 * nothing.
 */
async function create(config: Config, body: CreateRequestBody, at: number): Promise<void> {
  const send = (payload: object) =>
    api(config, 'POST', '/requests', { body: payload, signal: AbortSignal.timeout(3000) });
  if (!ordersAlerts(config)) {
    await send(body);
    return;
  }
  try {
    await send({ ...body, at });
    return;
  } catch (error) {
    if (!unsupported(error)) throw error;
  }
  await send(body);
  refusesTimes(config);
}

/**
 * An attention alert's create. The project label is the alert's only
 * content, sealed to the account's devices under the host the create names
 * (the envelope signs it). Without it, or if sealing fails, the alert goes
 * without a label.
 */
async function attentionBody(
  config: Config,
  fields: {
    host: string;
    reason: AttentionReason;
    thread: string;
    correlation: string;
    projectKey?: string | undefined;
    projectLabel?: string | undefined;
    away: boolean;
  },
): Promise<CreateRequestBody> {
  const { host, reason, thread, correlation, projectKey, projectLabel, away } = fields;
  const envelope = projectLabel
    ? await sealRequest(
        config,
        { kind: 'attention', host, reason, ...(projectKey ? { projectKey } : {}) },
        { projectLabel },
        { fresh: false },
      ).catch(() => null)
    : null;
  return {
    kind: 'attention',
    host,
    reason,
    thread,
    correlation,
    ...(projectKey ? { projectKey } : {}),
    ...(envelope ? { envelope } : {}),
    timeoutSec: LIMITS.attentionTimeoutSec,
    away,
  };
}

/** Starts a new process's view of the Worker; tests only. */
export function serviceOrdersAlerts(value: boolean): void {
  serviceOrders = value;
}

export async function runSteps(
  host: HostId,
  session: string,
  steps: HookStep[],
  configOrLoader: Config | (() => Config),
  cwd?: string,
  /** When an opening is marked; tests set it to order openings exactly. */
  markClock: () => number = Date.now,
  /** The host's time of a native event; an older one than the thread's last is dropped. */
  eventAt?: number,
  /** How long a prompt's opening waits for a close before it is sent. */
  holdMs = 0,
  /** Whether someone uses the computer now, from the event's reading; tests set it. */
  present: (reading: PresenceReading) => boolean = isPresent,
  /** When this hook process started: the host's time of its event, for hosts that send none. */
  closeBefore?: number,
  /**
   * Native events are also handled one at a time per thread, and a stale one
   * is dropped. Hooks handed to detached copies are handled in any order; the
   * host's time of each orders them.
   */
  exclusive = true,
  /** How long a turn's finished or error alert waits for a close before it is sent. */
  turnHoldMs = 0,
  onAlert?: (problem: AlertProblem | null, recovered: boolean) => void,
  onCloseQueued?: () => void,
): Promise<void> {
  let resolvedConfig: Config | null = typeof configOrLoader === 'function' ? null : configOrLoader;
  const getConfig = (): Config => {
    resolvedConfig ??= (configOrLoader as () => Config)();
    return resolvedConfig;
  };
  const hasNotify = steps.some((step) => step.op === 'notify');
  const alertHost = ALERT_HOST[host];
  // Closing-only events need only the secret, so when alerts.json already
  // exists they never load `zod`. With a lazy config loader they also skip
  // `loadConfig()` (and Windows PowerShell ACL repair) until a sent mark
  // actually needs a network resolve or `alerts.json` must be initialized.
  let paired = false;
  let settings: ReturnType<typeof loadSettings> | null = null;
  let secret: string;
  if (hasNotify || resolvedConfig !== null) {
    const config = getConfig();
    paired = isPaired(config);
    const readiness = pairingProblem(config);
    if (readiness) {
      if (hasNotify) recordAlert(host, readiness);
      if (readiness === 'environment_mismatch') return;
    }
    settings = paired && hasNotify ? loadSettings() : null;
    const resolvedSecret = settings
      ? settings.secret
      : (readSecret() ?? (paired ? loadSettings().secret : null));
    if (!resolvedSecret) return;
    secret = resolvedSecret;
  } else {
    let existingSecret = readSecret();
    if (!existingSecret) {
      if (!hasSavedPairing()) return;
      const config = getConfig();
      const readiness = pairingProblem(config);
      if (readiness === 'environment_mismatch' || !isPaired(config)) return;
      paired = true;
      existingSecret = loadSettings().secret;
    }
    secret = existingSecret;
  }
  const thread = threadId(alertHost, session, secret);
  // Presence is read once per event: every decision this event makes about
  // whether someone is at the computer then agrees.
  let reading: PresenceReading | undefined;
  const sense = () => {
    reading ??= readPresence({ reasons: false });
    return reading;
  };
  let presence: boolean | undefined;
  const here = () => {
    presence ??= present(sense());
    return presence;
  };
  async function handleSteps(): Promise<void> {
    // The host's time of this event: what its closings are dated by. A
    // closing ends the openings dated strictly before it, here and on the
    // service, so one event can close the turn and open its finished alert.
    const closedAt = eventAt ?? closeBefore ?? Date.now();
    for (const step of steps) {
      if (step.op === 'notify') {
        if (!paired || !settings) continue;
        const config = getConfig();
        const correlation = correlationId(alertHost, session, step.correlation, secret);
        const prompt = PROMPT_REASONS.includes(step.reason);
        // Marked before anything leaves, so a closing hook always finds it;
        // never over a newer opening of the same prompt.
        const marked = await markOpen(host, thread, correlation, eventAt ?? markClock(), !prompt);
        if (marked === null) continue;
        const markedAt = marked.at;
        // A prompt a host answers by itself (a `claude -p` run denies every
        // call that would ask) closes within moments: held this long, its
        // close arrives first and it is never sent. Native adapters hold
        // prompts before they reach the CLI.
        const hold = prompt ? holdMs : turnHoldMs;
        if (hold > 0) await pause(hold);
        // Marked as sent before the closings are read: a closer that reads
        // this mark before then asks the service nothing, and its closing,
        // recorded before it read, is found here. A newer report of the
        // prompt took the mark over and sends instead.
        // A host the account's devices cannot open yet goes out as `other`
        // (docs/harness-support.md, "Who may send a new id"); the thread and
        // prompt keep their own host's ids, so two such hosts never merge.
        const proposed = isBaselineHost(alertHost) || hostsReady(config) ? undefined : 'other';
        const claimed = await markSent(host, thread, correlation, markedAt, proposed);
        if (claimed === null) continue;
        // Closed here already: the alert would only notify about a prompt
        // that is over.
        // The mark goes only if nothing was ever sent under it: an earlier
        // report of the prompt may have created the alert (a host's retry),
        // and only a closer, after asking the service, may forget that.
        if (closedSince(host, thread, correlation, markedAt, prompt)) {
          if (!marked.sent) await forgetMark(host, thread, { correlation, at: markedAt });
          continue;
        }
        const { projectKey, projectLabel } = projectFields(cwd, settings);
        const away = isAway(sense());
        const send = (wire: string) =>
          attentionBody(config, {
            host: wire,
            reason: step.reason,
            thread,
            correlation,
            projectKey,
            projectLabel,
            away,
          }).then((body) => create(config, body, markedAt));
        let wire = claimed.wire ?? alertHost;
        try {
          // The service orders it by `at`: a closing dated after it ends it
          // however late it arrives, and an older prompt of the thread never
          // replaces its alert. Whatever the outcome, the mark stays for the
          // closer: a failed request may still have created the alert.
          try {
            await send(wire);
          } catch (error) {
            if (!(error instanceof HostNotReadyError) || wire === 'other') throw error;
            // A device of the account cannot open this agent's alerts (one
            // joined, or new ids were switched off): its alerts go as
            // `other`. An earlier alert of the thread still open under the
            // refused host stays until its own closing or the turn's, which
            // go out under each host the thread's marks name.
            if (
              !(await rehostMark(host, thread, correlation, markedAt, wire, 'other', () =>
                closedSince(host, thread, correlation, markedAt, prompt),
              ))
            )
              continue;
            wire = 'other';
            await send(wire);
          }
        } catch (error) {
          const problem = alertProblem(error);
          recordAlert(host, problem);
          onAlert?.(problem, false);
          throw error;
        }
        const recovered = recordAlert(host, null);
        onAlert?.(null, recovered);
        // An older Worker keeps no closings: a closer that ran meanwhile may
        // have found nothing to close.
        if (!serviceOrders && closedSince(host, thread, correlation, markedAt, prompt))
          await api(config, 'POST', '/requests/resolve', {
            body: { host: wire, thread, correlation },
            signal: AbortSignal.timeout(3000),
          }).catch(() => {});
        await applyWaitingCommands(config);
        continue;
      }
      const named =
        step.op === 'resolve'
          ? correlationId(alertHost, session, step.correlation, secret)
          : undefined;
      // Recorded before the marks are read: an opener this closer does not
      // see finds it (state.ts). A session that may have ended by itself
      // (Gemini's `exit`, Copilot's `complete`) records what it closes with
      // nobody at the computer: the prompts, and a turn's alert only when
      // that turn ended outside the exit window.
      const closing = named
        ? { correlation: named }
        : step.op === 'resolve-session'
          ? {
              thread: (step.prompts === true
                ? 'prompts'
                : step.unattended === true && !here()
                  ? 'exit'
                  : 'thread') as ThreadClosing,
            }
          : null;
      const turnEnds = new Set(
        [FINISHED, STOPPED].map((name) => correlationId(alertHost, session, name, secret)),
      );
      const isTurnEnd = (mark: Mark) => turnEnds.has(mark.correlation) || mark.turn === true;
      // A tool result closes the prompts of the session, not its finished turn.
      const promptsOnly = step.op === 'resolve-session' && step.prompts === true;
      // A session that ended by itself while nobody is known to be at the
      // computer closes its prompts, and its turn's alert only when the turn
      // ended more than EXIT_WINDOW_MS before it; a user quitting has read
      // the answer first, so everything closes.
      const exit = step.op === 'resolve-session' && step.unattended === true && !here();
      // When this closing ends an opening: one dated before this time.
      const endsBefore = (mark: Mark) =>
        !isTurnEnd(mark)
          ? closedAt
          : promptsOnly
            ? Number.NEGATIVE_INFINITY
            : exit
              ? closedAt - EXIT_WINDOW_MS
              : closedAt;
      // Read under the mark lock: an opening moved to `other` meanwhile is
      // read either before this closing was recorded (and then not moved) or
      // with its new host.
      // Recording the closing and reading the marks share one hold of the lock.
      const marks = await recordClosingAndMarks(host, thread, closing, closedAt, named);
      const seen = marks.filter((mark) => mark.at < endsBefore(mark));
      // The service decides by time which alerts this ends, so any opening of
      // the prompt or thread that may have sent its create calls for the
      // request, even one dated after this event (the same prompt asked
      // again took its mark over). Only openings that sent nothing, which
      // find this closing themselves (`markSent`), need none.
      const asking = marks.some((mark) => mark.sent && !(promptsOnly && isTurnEnd(mark)));
      if (!asking) {
        for (const mark of seen) await forgetMark(host, thread, mark);
        continue;
      }
      const config = getConfig();
      const readiness = pairingProblem(config);
      if (readiness === 'environment_mismatch') return;
      if (!isPaired(config)) {
        for (const mark of seen) await forgetMark(host, thread, mark);
        continue;
      }
      // One request per prompt, or for the thread: all of it, its prompts,
      // or, for an unattended exit, its prompts now and the rest
      // EXIT_WINDOW_MS earlier. Each ends exactly the alerts reported before
      // its time, here or arriving later.
      // Under every host the thread's alerts were created under: its own,
      // or `other` for one sent before the account's devices could open it.
      const wires = [
        ...new Set(marks.flatMap((mark) => [mark.wire ?? alertHost, ...(mark.former ?? [])])),
      ];
      const closings: ResolveRequestBody[] = wires.flatMap((wire): ResolveRequestBody[] =>
        named
          ? [{ host: wire, thread, correlation: named, before: closedAt }]
          : promptsOnly
            ? [{ host: wire, thread, prompts: true, before: closedAt }]
            : exit
              ? [
                  { host: wire, thread, prompts: true, before: closedAt },
                  { host: wire, thread, before: closedAt - EXIT_WINDOW_MS },
                ]
              : [{ host: wire, thread, before: closedAt }],
      );
      let failed: Mark[] = [];
      let refused = false;
      if (ordersAlerts(config)) {
        const results = await Promise.allSettled(
          closings.map((body) =>
            api(config, 'POST', '/requests/resolve', { body, signal: AbortSignal.timeout(3000) }),
          ),
        );
        refused = results.some(
          (result) => result.status === 'rejected' && unsupported(result.reason),
        );
        if (!refused && results.some((result) => result.status === 'rejected')) {
          failed = seen;
          const now = Date.now();
          for (const [index, result] of results.entries()) {
            const body = closings[index];
            if (
              !body ||
              body.before === undefined ||
              result.status !== 'rejected' ||
              !isTransientCloseError(result.reason)
            )
              continue;
            const matching = seen.filter((mark) => {
              const markWires = [mark.wire ?? alertHost, ...(mark.former ?? [])];
              if (!markWires.includes(body.host)) return false;
              if (body.correlation) return mark.correlation === body.correlation;
              if (body.prompts) return !isTurnEnd(mark);
              return body.before === undefined || mark.at < body.before;
            });
            if (
              await enqueuePendingClose(
                {
                  host,
                  wireHost: body.host,
                  thread,
                  ...(body.before !== undefined ? { before: body.before } : {}),
                  ...(body.correlation ? { correlation: body.correlation } : {}),
                  ...(body.prompts ? { prompts: true as const } : {}),
                  marks: matching,
                  nextAttemptAt: now + CLOSE_DRAIN_DELAYS_MS[0],
                },
                now,
              )
            )
              onCloseQueued?.();
          }
        }
      }
      // A Worker that keeps no closings would end newer alerts with an
      // undated thread request: one request per opening this closes instead.
      if (refused || !ordersAlerts(config)) {
        const sent = seen.filter((mark) => mark.sent);
        const results = await Promise.all(
          sent.map((mark) =>
            Promise.allSettled(
              [mark.wire ?? alertHost, ...(mark.former ?? [])].map((wire) =>
                api(config, 'POST', '/requests/resolve', {
                  body: { host: wire, thread, correlation: mark.correlation },
                  signal: AbortSignal.timeout(3000),
                }),
              ),
            ),
          ),
        );
        failed = sent.filter((_, index) =>
          results[index]?.some((result) => result.status === 'rejected'),
        );
        // Never queue undated resolves for delayed retry: an undated retry
        // arriving later could close a newer prompt with the same correlation.
        // The refusal was that Worker's only if the requests without times went through.
        if (refused && sent.length > 0 && failed.length === 0) refusesTimes(config);
      }
      // A failed close keeps its mark for the next closer, and never stops
      // the steps after it (a finished turn's own alert).
      for (const mark of seen) if (!failed.includes(mark)) await forgetMark(host, thread, mark);
    }
  }
  if (eventAt === undefined || !exclusive) return handleSteps();
  // A stale event is dropped at once, without waiting for the lock.
  if ((latestEvent(host, thread) ?? Number.NEGATIVE_INFINITY) >= eventAt) return;
  // A native event is ordered against the thread's others and handled whole
  // before the next one, in whatever process that one runs. Do not advance the
  // thread's order stamp when a busy mark lock aborts the attempt so a detached
  // retry with the same `eventAt` is not dropped as stale.
  return withThreadLock(
    host,
    thread,
    async () => {
      if ((latestEvent(host, thread) ?? Number.NEGATIVE_INFINITY) >= eventAt) return;
      try {
        await handleSteps();
        claimEvent(host, thread, eventAt);
      } catch (error) {
        if (!(error instanceof MarkLockBusyError)) claimEvent(host, thread, eventAt);
        throw error;
      }
    },
    threadLockWait,
  );
}

export interface FlushClosesResult {
  attempted: number;
  resolved: number;
  dropped: number;
  remaining: number;
  authFailed: boolean;
}

/**
 * Flushes queued closing intents (`pending-closes.json`), preserving each
 * entry's original `before` timestamp so a delayed retry never closes a newer
 * prompt in the same thread. Permanent errors (401/403/404/426) and expired
 * entries are dropped; transient errors stay queued with backoff.
 */
export async function flushPendingCloses(
  config: Config,
  options: {
    now?: number;
    maxEntries?: number;
    timeoutMs?: number;
    respectBackoff?: boolean;
  } = {},
): Promise<FlushClosesResult> {
  if (!hasPendingCloses())
    return { attempted: 0, resolved: 0, dropped: 0, remaining: 0, authFailed: false };
  const clock = () => options.now ?? Date.now();
  const now = clock();
  if (!isPaired(config) || pairingProblem(config) === 'environment_mismatch') {
    return {
      attempted: 0,
      resolved: 0,
      dropped: 0,
      remaining: readPendingCloses(now).length,
      authFailed: false,
    };
  }
  // Prune expired entries first (and remove the file if none survive).
  const entries = await updatePendingCloses((current) => current, now);
  if (entries.length === 0)
    return { attempted: 0, resolved: 0, dropped: 0, remaining: 0, authFailed: false };

  const maxEntries = options.maxEntries ?? 16;
  const timeoutMs = options.timeoutMs ?? 3000;
  const respectBackoff = options.respectBackoff === true;
  const candidates = entries
    .filter((entry) => !respectBackoff || !entry.nextAttemptAt || now >= entry.nextAttemptAt)
    .sort(
      (a, b) =>
        a.attempts - b.attempts ||
        (a.nextAttemptAt ?? 0) - (b.nextAttemptAt ?? 0) ||
        a.queuedAt - b.queuedAt,
    )
    .slice(0, maxEntries);
  if (candidates.length === 0)
    return { attempted: 0, resolved: 0, dropped: 0, remaining: entries.length, authFailed: false };

  const removeIds = new Set<string>();
  const bumpIds = new Map<string, { attempts: number; nextAttemptAt: number }>();
  let attempted = 0;
  let resolved = 0;
  let dropped = 0;
  let authFailed = false;

  let cursor = 0;
  const workerCount = Math.min(CLOSE_FLUSH_CONCURRENCY, candidates.length);
  const worker = async () => {
    while (!authFailed) {
      const entry = candidates[cursor++];
      if (!entry) return;
      // Never send an undated resolve from the retry queue: a delayed undated
      // resolve could close a newer prompt with the same correlation.
      if (entry.before === undefined) {
        removeIds.add(entry.id);
        dropped++;
        continue;
      }
      attempted++;
      const body: ResolveRequestBody = {
        host: entry.wireHost,
        thread: entry.thread,
        ...(entry.correlation ? { correlation: entry.correlation } : {}),
        ...(entry.prompts ? { prompts: true } : {}),
        before: entry.before,
        strictBefore: true,
      };
      try {
        await api(config, 'POST', '/requests/resolve', {
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        for (const mark of entry.marks)
          await forgetMark(entry.host, entry.thread, mark).catch(() => {});
        removeIds.add(entry.id);
        resolved++;
      } catch (error) {
        if (isTransientCloseError(error)) {
          const nextAttempts = entry.attempts + 1;
          bumpIds.set(entry.id, {
            attempts: nextAttempts,
            nextAttemptAt: clock() + closeRetryBackoffMs(nextAttempts),
          });
          continue;
        }
        // Permanent error, including 400 invalid_request from an older Worker that
        // rejects `before` or `strictBefore`, or an invalid/skewed `before`: drop
        // safely rather than falling back to an unguarded resolve that could close
        // a newer prompt with the same correlation.
        removeIds.add(entry.id);
        dropped++;
        if (error instanceof ApiError && error.status === 401) {
          authFailed = true;
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (authFailed) {
    for (const other of entries) {
      if (!removeIds.has(other.id)) {
        bumpIds.delete(other.id);
        removeIds.add(other.id);
        dropped++;
      }
    }
  }

  const remaining = await updatePendingCloses(
    (current) =>
      current.flatMap((item) => {
        if (removeIds.has(item.id)) return [];
        const bumped = bumpIds.get(item.id);
        return [bumped ? { ...item, ...bumped } : item];
      }),
    clock(),
  );
  return { attempted, resolved, dropped, remaining: remaining.length, authFailed };
}

/** Spawns a single detached background drainer when none is already running. */
function spawnCloseDrainer(): void {
  if (isCloseDrainerRunning()) return;
  try {
    const child = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1] ?? '', 'hook', CLOSE_DRAIN_FLAG],
      {
        stdio: 'ignore',
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    );
    child.once('error', () => {});
    child.unref();
  } catch {
    // Fail open: subsequent hooks will still flush opportunistically.
  }
}

/**
 * Detached background retry loop (`greatping hook --drain-closes`). Guarded by
 * an exclusive lockfile so multiple failures never spawn a stampede, retrying
 * with bounded exponential backoff before exiting cleanly.
 */
export async function drainPendingCloses(
  options: {
    delaysMs?: readonly number[];
    maxDurationMs?: number;
    timeoutMs?: number;
    hardDeadline?: boolean;
    handoff?: () => void;
  } = {},
): Promise<void> {
  if (!hasPendingCloses()) return;
  const delays = options.delaysMs ?? CLOSE_DRAIN_DELAYS_MS;
  const maxDurationMs = options.maxDurationMs ?? CLOSE_DRAIN_MAX_MS;
  const timeoutMs = options.timeoutMs ?? 3000;
  const deadline = Date.now() + maxDurationMs;
  const deadlineTimer = options.hardDeadline
    ? setTimeout(() => process.exit(0), CLOSE_DRAIN_DEADLINE_MS)
    : undefined;
  deadlineTimer?.unref();
  let handoffFresh = false;
  try {
    while (Date.now() < deadline) {
      const outcome = await withCloseDrainLock(
        async (): Promise<'drained' | 'fresh' | 'stop' | 'abort'> => {
          const runFlush = async (
            respectBackoff: boolean,
          ): Promise<{ status: 'drained' | 'abort' | 'pending'; progressed: boolean }> => {
            if (!hasPendingCloses()) return { status: 'drained', progressed: false };
            const config = loadConfig();
            if (!isPaired(config) || pairingProblem(config) === 'environment_mismatch')
              return { status: 'abort', progressed: false };
            const result = await flushPendingCloses(config, { timeoutMs, respectBackoff });
            if (result.authFailed) return { status: 'abort', progressed: false };
            if (result.remaining === 0)
              return {
                status: hasPendingCloses() ? 'pending' : 'drained',
                progressed: result.resolved > 0 || result.dropped > 0,
              };
            return {
              status: 'pending',
              progressed: result.resolved > 0 || result.dropped > 0,
            };
          };
          // Entries already past their backoff (or an expired-only queue) flush at
          // once without waiting for the initial retry delay.
          while (Date.now() < deadline) {
            const pending = readPendingCloses();
            if (
              pending.length > 0 &&
              !pending.some((entry) => !entry.nextAttemptAt || Date.now() >= entry.nextAttemptAt)
            )
              break;
            const { status, progressed } = await runFlush(true);
            if (status === 'drained') return 'drained';
            if (status === 'abort') return 'abort';
            if (!progressed) break;
          }
          for (const delayMs of delays) {
            if (!hasPendingCloses()) return 'drained';
            const waitMs = Math.min(delayMs, deadline - Date.now());
            if (waitMs <= 0) {
              return readPendingCloses().some((entry) => entry.attempts === 0) ? 'fresh' : 'stop';
            }
            await pause(waitMs);
            let result = await runFlush(false);
            if (result.status === 'drained') return 'drained';
            if (result.status === 'abort') return 'abort';
            while (result.progressed && hasPendingCloses() && Date.now() < deadline) {
              result = await runFlush(false);
              if (result.status === 'drained') return 'drained';
              if (result.status === 'abort') return 'abort';
            }
          }
          if (!hasPendingCloses()) return 'drained';
          // If a hook enqueued a brand-new entry (`attempts === 0`) while this
          // drainer held the lock on its final retry, keep draining (or hand off
          // to a fresh drainer after releasing the lock) so it is never stranded.
          return readPendingCloses().some((entry) => entry.attempts === 0) ? 'fresh' : 'stop';
        },
      );
      // Another drainer owns the lock (`null`), or auth/pairing stopped draining (`'abort'`).
      if (outcome === null || outcome === 'abort') break;
      if (outcome === 'fresh') {
        if (Date.now() >= deadline) {
          handoffFresh = true;
          break;
        }
        continue;
      }
      if (outcome === 'stop') {
        // Re-check AFTER releasing `drain-closes.lock`: a hook may have enqueued
        // a brand-new entry right between our final read and lock release, saw
        // `isCloseDrainerRunning() === true`, and skipped spawning a drainer.
        if (readPendingCloses().some((entry) => entry.attempts === 0) && !isCloseDrainerRunning()) {
          if (Date.now() >= deadline) {
            handoffFresh = true;
            break;
          }
          continue;
        }
        break;
      }
      // `outcome === 'drained'`: re-check after releasing `drain-closes.lock`.
      if (!hasPendingCloses() || isCloseDrainerRunning()) break;
    }
    if (
      (handoffFresh ||
        (Date.now() >= deadline && readPendingCloses().some((e) => e.attempts === 0))) &&
      !isCloseDrainerRunning()
    ) {
      (options.handoff ?? spawnCloseDrainer)();
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/**
 * Hosts that wait for hook processes before they go on (Copilot CLI awaits
 * tool, prompt and turn hooks; Qwen Code its synchronous ones, and kills
 * every hook still running when it exits; Antigravity runs every hook inside
 * its agent loop). Their
 * hook hands the event to a detached copy of itself and returns at once, so
 * the agent never waits for the network, and delivery outlives a `-p` run
 * that exits right after its last hook.
 */
const DETACHED_HOSTS: readonly HostId[] = [
  'gemini',
  'qwen',
  'copilot',
  'antigravity',
  ...PROFILE_HOST_IDS.filter((id) => PROFILES[id].detached),
];
/** The internal flag of the detached copy. */
const DETACHED_FLAG = '--detached';

/**
 * The host's time of an event, which the detached copies of one session's
 * hooks may handle in any order. A time in the future is a clock that moved,
 * not an order to keep.
 */
function eventTime(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : value;
  return typeof at === 'number' && Number.isFinite(at) && at > 0 && at <= Date.now() + 1000
    ? at
    : undefined;
}

/** Starts this hook again, detached, with the event on its stdin. */
export function handOff(
  text: string,
  target: HostId,
  spawnProcess: typeof spawn = spawn,
): Promise<void> {
  const omit = profileOf(target)?.omitFromHandoff;
  // Filter names before copying any values. The original hook leaves its
  // environment alone, and the longer-lived observer never receives the key.
  const env = omit?.length
    ? Object.fromEntries(
        Object.keys(process.env)
          .filter((key) => !omit.includes(key.toUpperCase()))
          .map((key) => [key, process.env[key]]),
      )
    : undefined;
  return new Promise((done) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnProcess(
        process.execPath,
        [...process.execArgv, process.argv[1] ?? '', 'hook', target, DETACHED_FLAG],
        {
          stdio: ['pipe', 'ignore', 'ignore'],
          env,
          // The host may stop its process group when it exits.
          detached: process.platform !== 'win32',
          windowsHide: true,
        },
      );
    } catch {
      done();
      return;
    }
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      child.unref();
      done();
    };
    child.once('error', settle);
    if (!child.stdin) {
      settle();
      return;
    }
    child.stdin.once('error', settle);
    // Once the event is in the pipe, the copy reads it whenever it starts.
    child.stdin.end(text, settle);
  });
}

/**
 * Entry point a host runs for each hook event. It stays silent and returns
 * the host's no-decision code even if reporting fails.
 */
export async function runHook(
  host: HostId,
  options: {
    finished: boolean;
    alerts?: ClaudeAlert[];
    batch?: boolean;
    after?: number;
    /** The event, for hosts whose payload does not name it (Copilot CLI). */
    event?: string;
    /** This process is the detached copy a hook handed its event to. */
    detached?: boolean;
  },
): Promise<number> {
  let exitCode = options.detached || options.batch ? 0 : observerExit(host, options.event);
  // A detached batch never outlives its deadline, an open stdin included.
  if (options.batch || options.detached) {
    setTimeout(() => process.exit(0), BATCH_DEADLINE_MS).unref();
    threadLockWait = Number.POSITIVE_INFINITY;
    setMarkLockWait(Number.POSITIVE_INFINITY);
  } else {
    // Armed before stdin is read: a host that never closes it, a lock, or a
    // service that stalls must not keep a hook the host waits for.
    setTimeout(() => process.exit(exitCode), HOOK_DEADLINE_MS).unref();
  }
  try {
    const text = await readStdin();
    if (text === null) return exitCode;
    if (!options.batch) {
      const parsed = parseInput(text);
      // Doctor's probe, whatever event the installed command names.
      if (!parsed || parsed.hook_event_name === PROBE_EVENT) return exitCode;
      // Handed events are already normalized and dated by the first hook,
      // not by when its detached copy finally started.
      const input = options.detached ? parsed : eventInput(host, parsed, options.event);
      // The host reads the exit code of the hook it started: its own
      // no-decision code, whoever the event turns out to belong to.
      if (!options.detached) exitCode = observerExit(host, input.hook_event_name);
      const target = options.detached ? host : await attributed(host, input, options);
      if (target === null) return exitCode;
      if (DETACHED_HOSTS.includes(target) && !options.detached) {
        // The host waits for this process: it never outlives this, whatever
        // spawning the copy takes.
        setTimeout(() => process.exit(exitCode), HAND_OFF_DEADLINE_MS).unref();
        const handed = handedEvent(target, input, options);
        if (handed) await handOff(`${JSON.stringify(handed)}\n`, target);
        return exitCode;
      }
      await handleEvent(target, input, options);
      return exitCode;
    }
    // A batch is one event per line, handled in order once the process that
    // handled the events before it has exited (a closing event must never
    // overtake the opening it closes).
    if (options.after && options.after !== process.pid) await waitFor(options.after);
    for (const input of batchEvents(text)) {
      const target = await attributed(host, input, options);
      if (target !== null) await handleEvent(target, input, options);
    }
  } catch {
    // Deliberately silent.
  }
  return exitCode;
}

/**
 * Alerts a host's events opened through another handler before it had its
 * own (a profile that `reads` that handler: Devin running Claude Code's
 * hooks) live under that handler's thread. While such marks of the session
 * exist, the host's turn and session closings (its end of a turn, the next
 * message, an interrupt, the session's end) close them too. A single prompt's
 * closing does not: the two handlers name a prompt differently.
 */
async function closeImported(
  host: HostId,
  session: string,
  steps: HookStep[],
  config: Config | (() => Config),
  hostTime: number | undefined,
  at: number | undefined,
  exclusive: boolean,
  onCloseQueued?: () => void,
): Promise<void> {
  for (const handler of profileOf(host)?.reads ?? []) {
    const legacy = handler as HostId;
    const secret = readSecret();
    if (!secret || !Object.hasOwn(ALERT_HOST, legacy)) continue;
    const thread = threadId(ALERT_HOST[legacy], session, secret);
    if (marksOf(legacy, thread).length === 0) continue;
    const closings = steps.filter((step) => step.op === 'resolve-session');
    if (closings.length === 0) continue;
    await runSteps(
      legacy,
      session,
      closings,
      config,
      undefined,
      () => hostTime ?? Date.now(),
      at,
      0,
      isPresent,
      hostTime,
      exclusive,
      0,
      undefined,
      onCloseQueued,
    );
  }
}

/** What a host's event means, as steps. */
function stepsFor(
  host: HostId,
  input: HookInput,
  options: { finished: boolean; alerts?: ClaudeAlert[] },
): HookStep[] {
  const alerts = options.alerts ? { alerts: options.alerts } : {};
  switch (host) {
    case 'claude':
      return claudeSteps(input, { finished: options.finished, ...alerts });
    case 'codex':
      return codexSteps(input, { finished: options.finished });
    case 'gemini':
      return geminiSteps(input, { finished: options.finished, ...alerts });
    case 'qwen':
      return qwenSteps(input, { finished: options.finished });
    case 'copilot':
      return copilotSteps(input, { finished: options.finished });
    case 'cursor':
      return cursorSteps(input, { finished: options.finished });
    case 'antigravity':
      return antigravitySteps(input, { finished: options.finished, ...alerts });
    case 'opencode':
    case 'pi':
      return nativeSteps(input, { finished: options.finished });
    default:
      return PROFILES[host].steps(input, { finished: options.finished, ...alerts });
  }
}

/**
 * The event as the steps read it: named by `--event` where the installed
 * command says (Copilot CLI's payloads carry no name), else by Antigravity's
 * own `hookEventName`. Antigravity's payloads carry no time either: its
 * events are dated by when this hook process started, and its folder is the
 * session's working directory, or before 1.5.4 its first workspace.
 */
function eventInput(host: HostId, parsed: HookInput, event?: string): HookInput {
  const profile = profileOf(host);
  if (profile) {
    // A profile host's own time of the event, or none (dated by this process).
    // A detached copy can start after a later event's copy. Carry the original
    // hook's start when the host has no clock of its own.
    const at =
      profile.time?.(parsed) ?? parsed.timestamp ?? (profile.detached ? STARTED_AT : undefined);
    const named = event ? { ...parsed, hook_event_name: event } : parsed;
    return at === undefined ? named : { ...named, timestamp: at };
  }
  if (host !== 'antigravity') return event ? { ...parsed, hook_event_name: event } : parsed;
  const workspaces = Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths : [];
  const cwd =
    typeof parsed.cwd === 'string'
      ? parsed.cwd
      : typeof workspaces[0] === 'string'
        ? workspaces[0]
        : undefined;
  const name = event ?? parsed.hookEventName ?? parsed.hook_event_name;
  return {
    ...parsed,
    ...(name !== undefined ? { hook_event_name: name } : {}),
    ...(cwd ? { cwd } : {}),
    ...(parsed.timestamp === undefined ? { timestamp: STARTED_AT } : {}),
  };
}

/** How long a waiting host's hook may take to hand its event over. */
const HAND_OFF_DEADLINE_MS = 5000;

const sessionOf = (host: HostId, input: HookInput) =>
  profileOf(host)
    ? profileOf(host)?.session(input)
    : host === 'cursor'
      ? (input.conversation_id ?? input.session_id)
      : host === 'copilot'
        ? (input.sessionId ?? input.session_id)
        : host === 'antigravity'
          ? (input.conversationId ?? input.session_id)
          : input.session_id;

/**
 * What the hook of a waiting host hands its detached copy: the steps it
 * worked out, with the names of prompts already reduced to digests, and the
 * event's session, folder and time. The tool's input and output, the prompt
 * and the answer stay in this process. Null when the copy would have nothing
 * to do: no step, and no report due (or none it could send, unpaired).
 */
export function handedEvent(
  host: HostId,
  input: HookInput,
  options: { finished: boolean; alerts?: ClaudeAlert[] },
): HookInput | null {
  firstRunReport(host);
  if (process.env.GREATPING_DISABLE && process.env.GREATPING_DISABLE !== '0') return null;
  const observed = profileOf(host)?.prepare?.(input) ?? input;
  const steps = stepsFor(host, observed, options);
  const session = sessionOf(host, observed);
  if (steps.length === 0 || !session)
    // A queued report can wait on an unpaired computer (after logout, say):
    // no copy for each hook then, since none could send it.
    return (alertReportDue(host, ALERT_REPORT_INTERVAL_MS) ||
      claimDue('report', REPORT_INTERVAL_MS) ||
      (hasPendingCloses() && !isCloseDrainerRunning())) &&
      hasSavedPairing()
      ? { hook_event_name: REPORT_EVENT }
      : null;
  const digest = (name: string) => createHash('sha256').update(name).digest('base64url');
  // A profile host that gives no clock still dates the event before handing
  // it off. Its sequential native callbacks do not order the detached copies.
  const profile = profileOf(host);
  const cwd = profile ? profile.cwd?.(input) : input.cwd;
  const timestamp = profile ? (eventTime(input.timestamp) ?? STARTED_AT) : input.timestamp;
  return {
    hook_event_name: input.hook_event_name ?? '',
    session_id: session,
    ...(cwd ? { cwd } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    steps: steps.map((step) =>
      step.op === 'resolve-session' ? step : { ...step, correlation: digest(step.correlation) },
    ),
  };
}

/**
 * Records that one of the host's hooks ran, and when it is the first time on
 * this computer, queues the host's report: devices show "Not run yet" until
 * one arrives, and the computer's hourly report may just have been sent for
 * another agent. (Alerts need no such report: the service fills in an
 * agent's last alert and hook run from the alerts it accepted.) Only a paired
 * computer queues it, since only a paired one can send it; `login` reports at
 * once anyway.
 */
function firstRunReport(host: HostId): void {
  if (touchHeartbeat(host) === null && hasSavedPairing()) requestAlertReport(host);
}

/** A handed-over event that only sends the hourly report. */
const REPORT_EVENT = 'GreatPingReport';
const ALERT_REPORT_EVENT = 'GreatPingAlertReport';
const ALERT_REPORT_INTERVAL_MS = 10 * 60 * 1000;

/** The machine report is loaded when one is sent: most hooks never send it. */
async function sendMachineReport(
  ...args: Parameters<typeof import('../report').reportMachine>
): Promise<boolean> {
  const { reportMachine } = await import('../report');
  return reportMachine(...args);
}

async function expeditedReport(host: HostId, config: Config, ticket: string): Promise<void> {
  // At most three seconds before the report itself, which then has its own.
  if (await sendMachineReport(config, undefined, { prepareMs: 3000 })) {
    confirmAlertReport(host, ticket);
    claimReport(REPORT_INTERVAL_MS);
  }
}

const STEP_OPS = ['notify', 'resolve', 'resolve-session'];
/** The steps a hook handed over, or null if there are none in the event. */
function handedSteps(value: unknown): HookStep[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(
    (step): step is HookStep =>
      step &&
      typeof step === 'object' &&
      STEP_OPS.includes(step.op) &&
      (step.op === 'resolve-session' ||
        (typeof step.correlation === 'string' &&
          (step.op !== 'notify' || ATTENTION_REASONS.includes(step.reason)))),
  );
}

/**
 * Who the event belongs to (attribution.ts): another host that runs this
 * handler's hooks for its own agent, or an agent that drives this one. Read
 * before anything else, so a foreign event never counts as this host's
 * heartbeat. Null: the event is dropped here.
 */
async function attributed(
  host: HostId,
  input: HookInput,
  options: { finished: boolean; alerts?: ClaudeAlert[] },
): Promise<HostId | null> {
  // Whether the real host's own hooks cover the event is read from their
  // installed configuration, which most events never need: a first pass
  // finds out whether the verdict depends on it.
  let needsCoverage = false;
  let verdict = attribute(host, input, {
    ...ATTRIBUTION,
    covers: () => {
      needsCoverage = true;
      return false;
    },
  });
  if (needsCoverage) {
    // Skip loading coverage-check (jsonc-parser, smol-toml, zod) when the
    // real host's profile has no steps for this event.
    if (
      verdict.action === 'move' &&
      !profileOf(verdict.host)?.prepare &&
      stepsFor(verdict.host, input, options).length === 0
    )
      return null;
    const { coversHost } = await import('./coverage-check');
    verdict = attribute(host, input, { ...ATTRIBUTION, covers: coversHost });
  }
  if (verdict.action === 'keep') return host;
  if (verdict.action === 'move') {
    recordDrop(host, verdict.host, 'moved');
    return verdict.host;
  }
  recordDrop(host, verdict.host, verdict.rule);
  return null;
}

const ATTRIBUTION: AttributionContext = {
  covers: () => false,
  // A profile host whose own events have the importing handler's shape is
  // handled by its own profile: Claude Code's hooks run by Devin carry
  // Devin's payloads, under Claude Code's event names.
  reads: (host, handler): host is HostId =>
    profileOf(host)?.marker?.handlers.includes(handler) === true &&
    profileOf(host)?.reads?.includes(handler) === true,
};

async function handleEvent(
  host: HostId,
  input: HookInput,
  options: { finished: boolean; alerts?: ClaudeAlert[]; detached?: boolean; batch?: boolean },
): Promise<void> {
  try {
    if (input.hook_event_name === PROBE_EVENT) return;
    firstRunReport(host);
    // A session or shell can opt out: GREATPING_DISABLE=1 claude …
    if (process.env.GREATPING_DISABLE && process.env.GREATPING_DISABLE !== '0') return;
    // A detached copy gets the steps its hook already worked out.
    // A detached copy got its event prepared by the hook that handed it over.
    const observed = options.detached ? input : (profileOf(host)?.prepare?.(input) ?? input);
    const steps =
      (options.detached && handedSteps(observed.steps)) || stepsFor(host, observed, options);
    const hasNotify = steps.some((step) => step.op === 'notify');
    const isAlertReport = Boolean(options.detached && input.hook_event_name === ALERT_REPORT_EVENT);
    const reportOrDrainDue =
      isAlertReport ||
      ((alertReportDue(host, ALERT_REPORT_INTERVAL_MS) ||
        claimDue('report', REPORT_INTERVAL_MS) ||
        (hasPendingCloses() && !isCloseDrainerRunning())) &&
        hasSavedPairing());
    // Most events (a tool call, a notification) have nothing to send and no
    // report to queue: no pairing is read for them, and on Windows none is
    // repaired. A queued report (the copy that sends it carries its own
    // event) and the hourly one still go on.
    if (steps.length === 0 && !reportOrDrainDue) return;
    // Enforce private-state ACL before using credentials (apps/cli/README.md).
    // No-op events already exited above, and closing-only events with zero sent
    // marks skip loadConfig() so Windows does not spawn PowerShell on every tool call.
    let loadedConfig: Config | null = null;
    const ensureConfig = (): Config => {
      loadedConfig ??= loadConfig();
      return loadedConfig;
    };
    if (hasNotify || reportOrDrainDue) ensureConfig();
    if (isAlertReport) {
      if (typeof input.reportTicket === 'string')
        await expeditedReport(host, ensureConfig(), input.reportTicket);
      return;
    }
    let expedite = false;
    let attempted = false;
    let failed = false;
    let queuedClose = false;
    const noteQueuedClose = () => {
      queuedClose = true;
    };
    const session = sessionOf(host, observed);
    const profile = profileOf(host);
    const cwd = profile
      ? options.detached
        ? input.cwd
        : profile.cwd?.(observed)
      : host === 'cursor'
        ? (input.workspace_roots?.[0] ?? input.cwd)
        : input.cwd;
    const detached = DETACHED_HOSTS.includes(host);
    const native = host === 'opencode' || host === 'pi' || Boolean(profile?.native);
    const at =
      native && Number.isSafeInteger(input.at)
        ? input.at
        : detached
          ? eventTime(input.timestamp)
          : undefined;
    let hostTime: number | undefined;
    try {
      if (steps.length > 0 && session) {
        const hold = HELD_HOSTS.includes(host) ? PROMPT_HOLD_MS : 0;
        // Native events are ordered by their own times, and so are the events
        // of hosts that wait for their hooks (by the host's timestamp, not by
        // when the detached copy started); a non-native foreground hook retrying
        // in a detached copy after a busy mark lock has `at === undefined`, so
        // it preserves its original event time without touching the native
        // `.order` log, while a native host's detached retry keeps `at` and
        // still runs under `withThreadLock` / `.order`.
        hostTime =
          at === undefined
            ? options.detached && !detached && !native
              ? (eventTime(input.timestamp) ?? nextEventTime())
              : nextEventTime()
            : undefined;
        try {
          await runSteps(
            host,
            session,
            steps,
            ensureConfig,
            cwd,
            () => hostTime ?? Date.now(),
            at,
            hold,
            isPresent,
            hostTime,
            !detached,
            host === 'antigravity' ? TURN_HOLD_MS : 0,
            (problem, recovered) => {
              attempted = true;
              expedite ||= recovered || problem === 'local' || problem === 'rejected';
            },
            noteQueuedClose,
          );
        } finally {
          // Older alerts of the session close whatever became of this event's own.
          await closeImported(
            host,
            session,
            steps,
            ensureConfig,
            hostTime,
            at,
            !detached,
            noteQueuedClose,
          ).catch(() => {});
        }
      }
    } catch (error) {
      failed = true;
      // If a closing event hit a busy mark lock in a foreground hook, retry it
      // in a detached copy with its original time so the open alert still closes.
      if (
        error instanceof MarkLockBusyError &&
        !options.detached &&
        session &&
        steps.some((step) => step.op === 'resolve' || step.op === 'resolve-session')
      ) {
        const eventAt = at ?? hostTime ?? Date.now();
        await handOff(
          `${JSON.stringify({
            hook_event_name: observed.hook_event_name ?? '',
            session_id: session,
            ...(cwd ? { cwd } : {}),
            steps,
            ...(at !== undefined ? { at } : {}),
            timestamp: eventAt,
          })}\n`,
          host,
        ).catch(() => {});
      }
      // Failed on this computer before an alert could be sent (its thread
      // marks could not be written, say): the phone should not keep showing
      // the last success. With the whole state folder unwritable nothing can
      // be recorded. Service errors of other steps say nothing about alerts.
      if (
        !attempted &&
        session &&
        hasNotify &&
        isPaired(ensureConfig()) &&
        alertProblem(error) === 'local'
      ) {
        recordAlert(host, 'local');
        expedite = true;
      }
    }
    if (
      (queuedClose || (hasPendingCloses() && !isCloseDrainerRunning())) &&
      isPaired(ensureConfig()) &&
      pairingProblem(ensureConfig()) !== 'environment_mismatch'
    ) {
      spawnCloseDrainer();
    }
    if (expedite) requestAlertReport(host);
    const ticket =
      input.hook_event_name !== 'Interrupt' &&
      (!failed || expedite) &&
      alertReportDue(host, ALERT_REPORT_INTERVAL_MS) &&
      isPaired(ensureConfig())
        ? claimAlertReport(host, ALERT_REPORT_INTERVAL_MS)
        : null;
    if (ticket) {
      // The host may be waiting for a synchronous Stop hook. Report off
      // its process and after runSteps has released the thread lock.
      if (options.detached || options.batch) await expeditedReport(host, ensureConfig(), ticket);
      else
        await handOff(
          `${JSON.stringify({ hook_event_name: ALERT_REPORT_EVENT, reportTicket: ticket })}\n`,
          host,
        );
    }
    if (failed) return;
    // Sweeping reads the whole state folder: once in a while is enough.
    if (
      steps.some((step) => step.op === 'resolve-session') &&
      claimStamp('prune', PRUNE_INTERVAL_MS)
    )
      pruneAlerts();
    // Codex waits for its Interrupt hook before the next turn: no report there.
    if (ticket || input.hook_event_name === 'Interrupt') return;
    // Up to five requests: never in a hook the host may be waiting for (a
    // synchronous Stop). Its copy claims the report, as a waiting host's does.
    if (options.detached || options.batch) {
      if (claimDue('report', REPORT_INTERVAL_MS)) {
        const config = ensureConfig();
        if (claimReport(REPORT_INTERVAL_MS)) await sendMachineReport(config);
      }
    } else if (claimDue('report', REPORT_INTERVAL_MS) && isPaired(ensureConfig()))
      await handOff(`${JSON.stringify({ hook_event_name: REPORT_EVENT })}\n`, host);
  } catch {
    // Deliberately silent.
  }
}
