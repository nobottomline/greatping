import type { PingRequest } from '@greatping/protocol';
import { ApiError, api } from './api';
import {
  type Config,
  loadConfig,
  type QuestionCancellation,
  samePairing,
  updateConfig,
} from './config';

// Recovery cannot consume the user's question timeout or extend native shutdown
// indefinitely. Initial cancellation costs at most .5s + 3s + .5s after creation;
// a later mutation retries one queued ID with a 1.5s network budget.
const LOCAL_WAIT_MS = 500;
const CANCEL_MS = 3000;
const RETRY_MS = 1500;
const MAX_PENDING = 128;
/** Conservative TTL for key-based cancellations (matches the server's 24h tombstone TTL). */
const KEY_CANCELLATION_TTL_MS = 24 * 60 * 60 * 1000;

function cancellationExpiresAt(intent: QuestionCancellation): number {
  return 'requestId' in intent
    ? intent.expiresAt
    : (intent.expiresAt ?? intent.createdAt + KEY_CANCELLATION_TTL_MS);
}

function sameIntent(a: QuestionCancellation, b: QuestionCancellation): boolean {
  if ('requestId' in a && 'requestId' in b)
    return a.requestId === b.requestId && a.expiresAt === b.expiresAt;
  if ('idempotencyKey' in a && 'idempotencyKey' in b) return a.idempotencyKey === b.idempotencyKey;
  return false;
}

function withPending(current: Config, pending: QuestionCancellation[]): Config {
  const { pendingQuestionCancellations: _pending, ...saved } = current;
  return pending.length ? { ...saved, pendingQuestionCancellations: pending } : saved;
}

function forget(config: Config, intent: QuestionCancellation): void {
  updateConfig(
    config,
    (current) => {
      const pending = current.pendingQuestionCancellations ?? [];
      const kept = pending.filter((item) => !sameIntent(item, intent));
      return kept.length === pending.length ? undefined : withPending(current, kept);
    },
    LOCAL_WAIT_MS,
  );
}

export interface KeyWithdrawalResult {
  requestId?: string;
  status: QuestionEnd | null;
  paused?: boolean;
}

type CancelByKeyResponse = PingRequest | { id: null; status: 'cancelled' };

async function cancelRemoteByKey(
  config: Config,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<KeyWithdrawalResult> {
  let result: CancelByKeyResponse | undefined;
  try {
    result = await api<CancelByKeyResponse | undefined>(config, 'POST', '/requests/cancel-by-key', {
      body: { idempotencyKey },
      signal,
      updateLocalSettings: false,
    });
  } catch (error) {
    // 404 means the request was never created, already absent, or an older Worker lacks the route.
    if (error instanceof ApiError && error.status === 404) return { status: null };
    throw error;
  }
  // Unlike the legacy per-ID route, `/requests/cancel-by-key` always returns
  // JSON (a terminal request or a `{ id: null, status: 'cancelled' }` tombstone).
  // An empty 204 is unconfirmed and must retain recovery.
  if (typeof result !== 'object' || result === null || Array.isArray(result))
    throw new ApiError(
      502,
      'bad_response',
      'Question withdrawal is still unconfirmed; recovery was retained.',
    );
  const { id, status } = result as { id?: unknown; status?: unknown; paused?: unknown };
  const isTombstone = id === null && status === 'cancelled';
  const isTerminalRequest = typeof id === 'string' && id.length > 0 && isQuestionEnd(status);
  if (!isTombstone && !isTerminalRequest)
    throw new ApiError(
      502,
      'bad_response',
      'Question withdrawal is still unconfirmed; recovery was retained.',
    );
  return {
    ...(typeof id === 'string' ? { requestId: id } : {}),
    status: status as QuestionEnd,
    paused: 'paused' in result && result.paused === true,
  };
}

/**
 * A final state or absence is authoritative; a successful pending reply is not.
 * Returns the final state the service reported, or null when it reported none
 * (the request is gone, or an older service answered 204).
 */
async function cancelRemote(
  config: Config,
  intent: QuestionCancellation,
  signal: AbortSignal,
): Promise<QuestionEnd | null> {
  if ('idempotencyKey' in intent) {
    return (await cancelRemoteByKey(config, intent.idempotencyKey, signal)).status;
  }
  let result: PingRequest | undefined;
  try {
    result = await api<PingRequest | undefined>(
      config,
      'POST',
      `/requests/${encodeURIComponent(intent.requestId)}/cancel`,
      {
        signal,
        updateLocalSettings: false,
      },
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  // Older services can acknowledge withdrawal with HTTP 204.
  if (result === undefined) return null;
  if (
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result) ||
    result.id !== intent.requestId ||
    !isQuestionEnd(result.status)
  )
    throw new ApiError(
      502,
      'bad_response',
      'Question withdrawal is still unconfirmed; recovery was retained.',
    );
  return result.status;
}

/** How a question ended; the phone may have answered before the withdrawal arrived. */
export type QuestionEnd = 'answered' | 'expired' | 'cancelled' | 'resolved';
const isQuestionEnd = (status: unknown): status is QuestionEnd =>
  status === 'answered' || status === 'expired' || status === 'cancelled' || status === 'resolved';

/**
 * Persist the exact cancelled question before I/O, then clear only after
 * acknowledgement. Returns the final state the service confirmed, or null
 * when it no longer knows the question.
 */
export async function withdrawQuestion(
  config: Config,
  request: Pick<PingRequest, 'id' | 'expiresAt'>,
): Promise<QuestionEnd | null> {
  const intent = { requestId: request.id, expiresAt: request.expiresAt };
  const errors: unknown[] = [];
  let recorded = false;
  try {
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(intent.requestId) ||
      !Number.isSafeInteger(intent.expiresAt) ||
      intent.expiresAt <= 0
    )
      throw new Error('The question returned invalid cancellation recovery metadata.');
    updateConfig(
      config,
      (current) => {
        const pending = (current.pendingQuestionCancellations ?? []).filter(
          (item) => cancellationExpiresAt(item) > Date.now(),
        );
        if (pending.some((item) => 'requestId' in item && item.requestId === intent.requestId))
          return undefined;
        if (pending.length >= MAX_PENDING)
          throw new Error('Question cancellation recovery is full. Retry a mutating command.');
        return withPending(current, [...pending, intent]);
      },
      LOCAL_WAIT_MS,
    );
    recorded = true;
  } catch (error) {
    errors.push(error);
  }
  let confirmed = false;
  let end: QuestionEnd | null = null;
  try {
    // Even if persisting failed (including a local pairing change), the original
    // credential can withdraw only its own exact question. Never use new keys.
    end = await cancelRemote(config, intent, AbortSignal.timeout(CANCEL_MS));
    confirmed = true;
  } catch (error) {
    errors.push(error);
  }
  if (confirmed) {
    try {
      forget(config, intent);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      confirmed
        ? 'Question withdrawal was accepted, but local cancellation recovery could not be saved. Retry a mutating command.'
        : recorded
          ? 'Question withdrawal could not be confirmed. Saved cancellation recovery will retry on the next mutating command.'
          : 'Question withdrawal could not be confirmed and cancellation recovery could not be saved. Check GreatPing and retry.',
    );
  return end;
}

/**
 * Withdraws an ask question whose creation outcome was ambiguous, keyed by its
 * idempotency key. Persists the intent before HTTP so a transient failure or
 * process termination is reconciled on the next mutating CLI command.
 */
export async function withdrawQuestionByKey(
  config: Config,
  idempotencyKey: string,
  options: { createdAt?: number; expiresAt?: number } = {},
): Promise<KeyWithdrawalResult> {
  const now = Date.now();
  const createdAt = options.createdAt ?? now;
  const expiresAt = options.expiresAt ?? now + KEY_CANCELLATION_TTL_MS;
  const intent: QuestionCancellation = {
    idempotencyKey,
    createdAt,
    expiresAt,
  };
  const errors: unknown[] = [];
  let recorded = false;
  try {
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(idempotencyKey) ||
      !Number.isSafeInteger(createdAt) ||
      createdAt <= 0 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= 0
    )
      throw new Error('The question returned invalid cancellation recovery metadata.');
    updateConfig(
      config,
      (current) => {
        const pending = (current.pendingQuestionCancellations ?? []).filter(
          (item) => cancellationExpiresAt(item) > Date.now(),
        );
        if (
          pending.some((item) => 'idempotencyKey' in item && item.idempotencyKey === idempotencyKey)
        )
          return undefined;
        if (pending.length >= MAX_PENDING)
          throw new Error('Question cancellation recovery is full. Retry a mutating command.');
        return withPending(current, [...pending, intent]);
      },
      LOCAL_WAIT_MS,
    );
    recorded = true;
  } catch (error) {
    errors.push(error);
  }
  let confirmed = false;
  let outcome: KeyWithdrawalResult = { status: null };
  try {
    outcome = await cancelRemoteByKey(config, idempotencyKey, AbortSignal.timeout(CANCEL_MS));
    confirmed = true;
  } catch (error) {
    errors.push(error);
  }
  if (confirmed) {
    try {
      forget(config, intent);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      confirmed
        ? 'Question withdrawal was accepted, but local cancellation recovery could not be saved. Retry a mutating command.'
        : recorded
          ? 'Question withdrawal could not be confirmed. Saved cancellation recovery will retry on the next mutating command.'
          : 'Question withdrawal could not be confirmed and cancellation recovery could not be saved. Check GreatPing and retry.',
    );
  return outcome;
}

/** Only queued cancellation intents are retried; active questions are never enumerated. */
export async function reconcileQuestionCancellations(
  config: Config,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const current = loadConfig();
  if (!samePairing(config, current))
    throw new Error('Local pairing changed. Retry the command with the current pairing.');
  if (!current.pendingQuestionCancellations?.length) return;
  let intent: QuestionCancellation | undefined;
  let localError: unknown;
  try {
    updateConfig(
      config,
      (saved) => {
        const pending = saved.pendingQuestionCancellations ?? [];
        const active = pending.filter((item) => cancellationExpiresAt(item) > Date.now());
        intent = active[0];
        // Failed IDs move to the back so one unavailable request cannot starve others.
        const rotated = intent ? [...active.slice(1), intent] : active;
        if (active.length === pending.length && active.length <= 1) return undefined;
        return withPending(saved, rotated);
      },
      LOCAL_WAIT_MS,
    );
  } catch (error) {
    if (!samePairing(config, loadConfig())) throw error;
    localError = error;
    intent = current.pendingQuestionCancellations.find(
      (item) => cancellationExpiresAt(item) > Date.now(),
    );
  }
  if (intent) {
    const timeout = AbortSignal.timeout(RETRY_MS);
    try {
      await cancelRemote(config, intent, signal ? AbortSignal.any([signal, timeout]) : timeout);
      forget(config, intent);
    } catch (error) {
      signal?.throwIfAborted();
      // Provider/network failures retain the intent without blocking a fresh
      // mutation. Local write failures must remain visible to the user.
      if (
        !(error instanceof ApiError) &&
        !(error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))
      )
        throw error;
    }
  }
  if (localError) throw localError;
}
