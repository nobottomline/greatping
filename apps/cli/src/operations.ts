import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AlertHost,
  Answer,
  CreateRequestBody,
  Envelope,
  HostIntegration,
  MachineMeResponse,
  PauseMachineResponse,
  PingRequest,
} from '@greatping/protocol';
import { isBaselineHost, LIMITS } from '@greatping/protocol/constants';
import { ApiError, ApiTimeoutError, api, HostNotReadyError, hostsReady, watchRequest } from './api';
import { UsageError } from './commands/usage';
import { type Config, isPaired, loadConfig, pairingProblem } from './config';
import { applyWaitingCommands, sealRequest, UnverifiedAnswerError, verifyAnswer } from './content';
import { projectFields } from './identity';
import type { pluginDiagnostics } from './integrations';
import { alertHostOf } from './integrations/alert-hosts';
import { PROFILES } from './integrations/hosts';
import {
  type QuestionEnd,
  reconcileQuestionCancellations,
  withdrawQuestion,
  withdrawQuestionByKey,
} from './question-cancellation';

/** Short backoff before retrying an ambiguous `POST /requests` with the same idempotency key. */
const ASK_CREATE_BACKOFF_MS: readonly number[] = [500, 1500];

function isTransientCreateError(error: unknown): boolean {
  if (error instanceof ApiTimeoutError) return true;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 408 || error.status >= 500;
  }
  return error instanceof Error && error.name === 'TimeoutError';
}

function paired(): Config {
  const config = loadConfig();
  if (!isPaired(config))
    throw new UsageError(null, 'This computer is not paired.', 'Run greatping login first.');
  return config;
}

function bounded(signal?: AbortSignal, ms = 8000): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  if (!signal) return deadline;
  return AbortSignal.any([signal, deadline]);
}

/** Who sends an explicit question or message, and from which directory. */
export interface Origin {
  /** The MCP client's host, or `cli` for the command itself. */
  host: AlertHost;
  /** Its working directory; only a project label allowed by the user is sent. */
  cwd?: string;
}

const COMMAND_ORIGIN: Origin = { host: 'cli' };

/**
 * Maps an MCP client's self-reported name to an alert host, the same one the
 * host's hooks report as (integrations/alert-hosts.ts).
 */
export function hostFromClientName(name: string | undefined): AlertHost {
  const value = (name ?? '').toLowerCase();
  if (value.includes('claude')) return 'claude-code';
  if (value.includes('codex')) return 'codex';
  if (value.includes('cursor')) return 'cursor';
  if (value.includes('opencode')) return 'opencode';
  if (value.includes('gemini')) return 'gemini-cli';
  // Qwen Code names itself qwen-cli-mcp-client-<server>.
  if (value.includes('qwen')) return alertHostOf('qwen');
  if (value.includes('copilot')) return alertHostOf('copilot');
  // The Antigravity CLI names itself antigravity-client (1.5.17).
  if (value.includes('antigravity')) return alertHostOf('antigravity');
  if (/^pi(\b|[-_])/.test(value)) return 'pi';
  const profile = Object.values(PROFILES).find((item) => item.mcpClient?.(value));
  if (profile) return profile.alertHost as AlertHost;
  return 'other';
}

/**
 * Sends a question or message under its agent's host, or as `other` when a
 * device of the account cannot open that agent's content yet: the host is
 * signed into the envelope, so the content is sealed again for the retry
 * (docs/harness-support.md, "Who may send a new id").
 */
async function withOpenHost<T>(
  config: Config,
  host: string,
  send: (host: string) => Promise<T>,
): Promise<T> {
  const wire = isBaselineHost(host) || hostsReady(config) ? host : 'other';
  try {
    return await send(wire);
  } catch (error) {
    if (!(error instanceof HostNotReadyError) || wire === 'other') throw error;
    return send('other');
  }
}

function originFields(origin: Origin): Pick<CreateRequestBody, 'host' | 'projectKey'> & {
  projectLabel?: string;
} {
  const { projectKey, projectLabel } = projectFields(origin.cwd ?? process.cwd());
  return {
    host: origin.host,
    ...(projectKey ? { projectKey } : {}),
    ...(projectLabel ? { projectLabel } : {}),
  };
}

export interface NoticeResult {
  requestId: string;
  status: 'accepted' | 'paused';
}

export async function sendNotice(
  message: string,
  title?: string,
  signal?: AbortSignal,
  origin: Origin = COMMAND_ORIGIN,
): Promise<NoticeResult> {
  if (!message.trim() || message.length > LIMITS.bodyMaxLength)
    throw new UsageError(
      'notify',
      `Write a message of at most ${LIMITS.bodyMaxLength} characters.`,
    );
  if (title !== undefined && title.length > LIMITS.titleMaxLength)
    throw new UsageError('notify', `Titles are limited to ${LIMITS.titleMaxLength} characters.`);
  const config = paired();
  await reconcileQuestionCancellations(config, signal);
  signal?.throwIfAborted();
  const { projectLabel, ...source } = originFields(origin);
  const request = await withOpenHost(config, source.host, async (host) => {
    const envelope = await sealRequest(
      config,
      { kind: 'notify', host, ...(source.projectKey ? { projectKey: source.projectKey } : {}) },
      {
        body: message.trim(),
        ...(title?.trim() ? { title: title.trim() } : {}),
        ...(projectLabel ? { projectLabel } : {}),
      },
      { fresh: true, signal },
    );
    const body: CreateRequestBody = {
      kind: 'notify',
      ...source,
      host,
      envelope,
      timeoutSec: 300,
    };
    return api<PingRequest>(config, 'POST', '/requests', { body, signal: bounded(signal) });
  });
  await applyWaitingCommands(config);
  return { requestId: request.id, status: request.paused ? 'paused' : 'accepted' };
}

export async function changePause(
  durationSeconds: number | null,
  signal?: AbortSignal,
): Promise<PauseMachineResponse> {
  if (
    durationSeconds !== null &&
    (!Number.isInteger(durationSeconds) ||
      durationSeconds < 60 ||
      durationSeconds > LIMITS.pauseMaxSec)
  )
    throw new UsageError('pause', 'Pause for at least a minute and at most 7 days.');
  const config = paired();
  await reconcileQuestionCancellations(config, signal);
  signal?.throwIfAborted();
  return api<PauseMachineResponse>(config, 'PUT', '/machine/me/pause', {
    body: { until: durationSeconds === null ? null : Date.now() + durationSeconds * 1000 },
    signal: bounded(signal),
  });
}

export function readMachine(config: Config, signal?: AbortSignal): Promise<MachineMeResponse> {
  return api<MachineMeResponse>(config, 'GET', '/machine/me', { signal: bounded(signal) });
}

export interface AgentStatus {
  paired: boolean;
  connection: 'unpaired' | 'connected' | 'revoked' | 'unreachable';
  alertsPausedUntil: number | null;
  deviceCount: number | null;
  integrations: HostIntegration[];
  plugins: ReturnType<typeof pluginDiagnostics>;
  pairingProblem: ReturnType<typeof pairingProblem>;
}

/**
 * Read only: no machine report, settings writes (Windows access rules
 * included), credentials or device names.
 */
export async function getAgentStatus(signal?: AbortSignal): Promise<AgentStatus> {
  const config = loadConfig({ protect: false });
  const { hostIntegrations, inspectHosts, pluginDiagnostics } = await import('./integrations');
  // Every host is inspected once for both views.
  const reports = inspectHosts(true);
  const local = {
    alertsPausedUntil: null,
    deviceCount: null,
    integrations: hostIntegrations(true, reports),
    plugins: pluginDiagnostics(true, reports),
    pairingProblem: pairingProblem(config),
  };
  if (!isPaired(config)) return { ...local, paired: false, connection: 'unpaired' };
  try {
    const me = await api<MachineMeResponse>(config, 'GET', '/machine/me', {
      signal: bounded(signal),
      updateLocalSettings: false,
    });
    return {
      ...local,
      paired: true,
      connection: 'connected',
      alertsPausedUntil: me.machine.alertsPausedUntil,
      deviceCount: me.devices.length,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    const revoked = error instanceof ApiError && error.status === 401;
    return { ...local, paired: !revoked, connection: revoked ? 'revoked' : 'unreachable' };
  }
}

export interface QuestionResult {
  requestId: string;
  status: QuestionEnd;
  paused: boolean;
  /**
   * The verified answer. A question the phone answered while the caller was
   * withdrawing it ends `answered` without one: nothing unverified is returned.
   */
  answer?: Answer;
}

export async function askQuestion(
  question: string,
  choices: string[],
  timeoutSeconds: number,
  options: {
    signal?: AbortSignal;
    onCreated?: (request: PingRequest) => void;
    origin?: Origin;
    /** With choices, also accept the user's own words (a question without choices always does). */
    allowText?: boolean;
    /** Backoff delays (ms) for retrying ambiguous POST failures; tests override for speed. */
    createRetryDelaysMs?: readonly number[];
  } = {},
): Promise<QuestionResult> {
  if (!question.trim() || question.length > LIMITS.bodyMaxLength)
    throw new UsageError('ask', `Write a question of at most ${LIMITS.bodyMaxLength} characters.`);
  const trimmed = choices.map((choice) => choice.trim());
  if (
    trimmed.length > LIMITS.choicesMax ||
    trimmed.some((choice) => !choice || choice.length > LIMITS.choiceMaxLength)
  )
    throw new UsageError('ask', 'Invalid question choices.');
  if (new Set(trimmed).size !== trimmed.length)
    throw new UsageError('ask', 'Question choices must be unique.');
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 86400)
    throw new UsageError('ask', 'The timeout must be between 10 seconds and 24 hours.');
  const config = paired(),
    { signal } = options;
  if (signal?.aborted) return { requestId: '', status: 'cancelled', paused: false };
  try {
    await reconcileQuestionCancellations(config, signal);
  } catch (error) {
    if (signal?.aborted) return { requestId: '', status: 'cancelled', paused: false };
    throw error;
  }
  if (signal?.aborted) return { requestId: '', status: 'cancelled', paused: false };
  // Once creation begins, finish it even on cancellation so the returned ID can
  // be withdrawn. Aborting a POST can otherwise orphan a question on the phone.
  const { projectLabel, ...source } = originFields(options.origin ?? COMMAND_ORIGIN);
  // A question without choices always takes the user's own words.
  const allowText = trimmed.length === 0 || options.allowText === true;
  // The server cannot see the choices; the hint tells it which buttons fit.
  const { categoryHint } = await import('@greatping/protocol');
  const hint = categoryHint(trimmed, allowText);
  const idempotencyKey = randomBytes(16).toString('hex');
  const backoff = options.createRetryDelaysMs ?? ASK_CREATE_BACKOFF_MS;
  // Track every locally sealed envelope across `withOpenHost` so a replay of an
  // earlier attempt (e.g. non-baseline host accepted before readiness dropped)
  // verifies against the exact envelope the server kept.
  const sealedEnvelopes = new Map<string, Envelope>();
  let sendKey = true;
  // Once any create attempt fails ambiguously, never skip key withdrawal even
  // if a later retry exits with a non-transient error (e.g. 429) or abort.
  let ambiguous = false;
  let posted = false;
  type CreateOutcome = { request: PingRequest; envelope: Envelope } | { cancelled: QuestionResult };
  let created: CreateOutcome;
  try {
    created = await withOpenHost<CreateOutcome>(config, source.host, async (host) => {
      posted = false;
      const envelope = await sealRequest(
        config,
        {
          kind: 'ask',
          host,
          ...(source.projectKey ? { projectKey: source.projectKey } : {}),
          hint,
        },
        {
          body: question.trim(),
          ...(trimmed.length > 0 ? { choices: trimmed } : {}),
          ...(trimmed.length > 0 && allowText ? { allowText: true } : {}),
          ...(projectLabel ? { projectLabel } : {}),
        },
        // Sealing creates nothing yet: a cancellation may still stop it.
        { fresh: true, signal },
      );
      sealedEnvelopes.set(envelope.id, envelope);
      const baseBody: CreateRequestBody = {
        kind: 'ask',
        ...source,
        host,
        hint,
        envelope,
        timeoutSec: timeoutSeconds,
      };
      let lastError: unknown;
      for (let attempt = 0; attempt <= backoff.length; ) {
        const body: CreateRequestBody = sendKey ? { ...baseBody, idempotencyKey } : baseBody;
        try {
          posted = true;
          const request = await api<PingRequest>(config, 'POST', '/requests', {
            body,
            signal: AbortSignal.timeout(8000),
          });
          if (
            typeof request !== 'object' ||
            request === null ||
            Array.isArray(request) ||
            typeof request.id !== 'string' ||
            !/^[A-Za-z0-9_-]{1,64}$/.test(request.id) ||
            !Number.isSafeInteger(request.expiresAt) ||
            request.expiresAt <= 0
          ) {
            throw new ApiError(0, 'network', 'Malformed response while creating the question.');
          }
          return { request, envelope };
        } catch (error) {
          // Older Workers reject the unknown `idempotencyKey` field with 400 invalid_request.
          if (
            sendKey &&
            !ambiguous &&
            error instanceof ApiError &&
            error.status === 400 &&
            error.code === 'invalid_request'
          ) {
            sendKey = false;
            continue;
          }
          // A late create blocked by a cancel-by-key tombstone returns 409 conflict:
          // the key is already authoritatively cancelled, so no question exists.
          if (
            sendKey &&
            error instanceof ApiError &&
            error.status === 409 &&
            error.code === 'conflict'
          ) {
            ambiguous = false;
            if (signal?.aborted) {
              return {
                cancelled: {
                  requestId: '',
                  status: 'cancelled',
                  paused: false,
                },
              };
            }
            throw error;
          }
          if (!sendKey || !isTransientCreateError(error)) throw error;
          ambiguous = true;
          lastError = error;
          if (signal?.aborted || attempt >= backoff.length) break;
          const waitMs = backoff[attempt] ?? 0;
          attempt++;
          try {
            await delay(waitMs, undefined, { signal });
          } catch {
            // Aborted while waiting to retry an ambiguous POST.
            break;
          }
        }
      }
      throw lastError;
    });
  } catch (error) {
    if (!posted && !ambiguous && signal?.aborted) {
      return { requestId: '', status: 'cancelled', paused: false };
    }
    if (ambiguous && sendKey) {
      if (signal?.aborted) {
        const withdrawn = await withdrawQuestionByKey(config, idempotencyKey);
        return {
          requestId: withdrawn.requestId ?? '',
          status: withdrawn.status ?? 'cancelled',
          paused: withdrawn.paused === true,
        };
      }
      await withdrawQuestionByKey(config, idempotencyKey).catch(() => {});
    }
    throw error;
  }
  if ('cancelled' in created) return created.cancelled;
  const { request, envelope } = created;
  const verifiedEnvelope = request.envelope
    ? sealedEnvelopes.get(request.envelope.id)
    : sealedEnvelopes.size === 1
      ? envelope
      : undefined;
  try {
    if (!verifiedEnvelope) throw new UnverifiedAnswerError('envelope_mismatch');
    options.onCreated?.(request);
    signal?.throwIfAborted();
    await applyWaitingCommands(config);
    const result = await waitForAnswer(config, request, signal, undefined, timeoutSeconds);
    if (result.status === 'pending') throw new Error('The question ended without a final state.');
    const answer =
      result.status === 'answered'
        ? await verifyAnswer(
            config,
            { envelope: verifiedEnvelope, choices: trimmed, allowText },
            result.answerEnvelope,
          )
        : undefined;
    if (answer && !(answer.choice?.trim() || answer.text?.trim()))
      throw new Error('The device returned an empty answer.');
    return {
      requestId: result.id,
      status: result.status,
      paused: request.paused === true,
      ...(answer ? { answer } : {}),
    };
  } catch (error) {
    if (error instanceof UnverifiedAnswerError) {
      // Fail closed: the question is withdrawn, and nothing unverified is returned.
      await withdrawQuestion(config, request).catch(() => {});
      throw error;
    }
    if (!signal?.aborted) throw error;
    // Cancellation is acknowledged only after the server accepts withdrawal,
    // and reports how the question really ended: it may have been answered.
    const end = await withdrawQuestion(config, request);
    return {
      requestId: request.id,
      status: end ?? 'cancelled',
      paused: request.paused === true,
    };
  }
}

/** A refusal that waiting cannot change: the caller stops at once. */
const FATAL_STATUSES: readonly number[] = [401, 403, 404, 426];
/** A watch that ends sooner than this did not get a connection worth the name. */
const FAST_CLOSE_MS = 5000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
/** Retry-After is honored up to this: the question has its own deadline. */
const RETRY_AFTER_MAX_MS = 60_000;

/**
 * How long to wait after the `failures`th failure in a row: 1 s, doubling to
 * 30 s, or as long as the service asked if that is longer.
 */
export function retryDelay(failures: number, retryAfter?: number): number {
  const backoff = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, failures - 1));
  return Math.max(backoff, Math.min(RETRY_AFTER_MAX_MS, retryAfter ?? 0));
}

/**
 * Waits for a question's final state. The HTTP read is authoritative: the
 * request's Durable Object erases its copy of the sealed answer once the
 * answer is stored, so a socket that connects just after that sees `answered`
 * without an envelope. Such a state is confirmed over HTTP instead of being
 * treated as an unverifiable answer.
 *
 * It gives up at its own clock: `timeoutSeconds` after it started, and a
 * little more for the service to end the question. The request's `expiresAt`
 * is the service's clock, which a virtual machine or WSL may be minutes away
 * from, so it only serves when no timeout is given. Failures in a row (the
 * network, the service, sockets that close at once) are retried with growing
 * waits; a refusal that retrying cannot change ends the wait.
 */
export async function waitForAnswer(
  config: Config,
  request: PingRequest,
  signal?: AbortSignal,
  watch = watchRequest,
  timeoutSeconds?: number,
): Promise<PingRequest> {
  const deadline =
    (timeoutSeconds === undefined ? request.expiresAt : Date.now() + timeoutSeconds * 1000) + 10000;
  const remaining = () => Math.max(0, deadline - Date.now());
  let lastError: unknown;
  let failures = 0;
  while (remaining() > 0) {
    signal?.throwIfAborted();
    let failed = false;
    let retryAfter: number | undefined;
    const note = (error: unknown) => {
      if (error instanceof ApiError && FATAL_STATUSES.includes(error.status)) throw error;
      lastError = error;
      failed = true;
      if (error instanceof ApiError && error.retryAfterMs !== undefined)
        retryAfter = Math.max(retryAfter ?? 0, error.retryAfterMs);
    };
    // Poll first: answers often arrive before the socket connects.
    try {
      const state = await api<PingRequest>(config, 'GET', `/requests/${request.id}`, {
        signal: bounded(signal, Math.min(10000, Math.max(1, remaining()))),
      });
      if (state.status !== 'pending') return state;
    } catch (error) {
      note(error);
    }
    signal?.throwIfAborted();
    if (remaining() <= 0) break;
    // Never open a socket immediately after the service asked us to back off.
    if (retryAfter === undefined) {
      const watched = Date.now();
      try {
        const state = await watch(config, request.id, deadline, signal);
        if (state.status !== 'pending' && (state.status !== 'answered' || state.answerEnvelope))
          return state;
      } catch (error) {
        // A watch that lasted is only its turn ending (30 s at most); one that
        // closes at once is a connection that does not hold.
        if (error instanceof ApiError || Date.now() - watched < FAST_CLOSE_MS) note(error);
        else lastError = error;
      }
    }
    failures = failed ? failures + 1 : 0;
    const waitMs = Math.min(failed ? retryDelay(failures, retryAfter) : 250, remaining());
    if (waitMs <= 0) break;
    await delay(waitMs, undefined, { signal });
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('The question ended without a final state.');
}
