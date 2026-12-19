import type { PingRequest } from '@greatping/protocol';
import {
  HOST_NOT_READY_CODE,
  HOSTS_READY_HEADER,
  PROJECT_COMMANDS_HEADER,
  PROJECT_LABELS_HEADER,
} from '@greatping/protocol/constants';
import { type Config, loadConfig, requireServer, samePairing, updateConfig } from './config';
import { rememberProjectLabels } from './identity';
import { VERSION } from './version';

/** API failure with the server's error code when there is one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** How long the service asked callers to wait (`Retry-After`), when it did. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/** A `Retry-After` header (seconds, or a date) in milliseconds, or undefined. */
export function retryAfterMs(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d{1,6}$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : undefined;
}

/**
 * The request's own deadline passed before the service answered. Named like
 * the platform's `TimeoutError`, which callers that set the deadline test for.
 */
export class ApiTimeoutError extends ApiError {
  override readonly name = 'TimeoutError';
  constructor() {
    super(0, 'timeout', 'GreatPing did not respond in time.');
  }
}

export class HostNotReadyError extends ApiError {
  constructor() {
    super(412, HOST_NOT_READY_CODE, 'A device on this account does not support this agent yet.');
  }
}

function readiness(config?: Config): Config['hostReadiness'] {
  try {
    // A read: the folder's access is repaired by what writes (the config lock).
    const current = loadConfig({ protect: false });
    return !config || samePairing(config, current) ? current.hostReadiness : undefined;
  } catch {
    return undefined;
  }
}

/** Whether every device in the current pairing supports open ids. Missing means no. */
export function hostsReady(config?: Config): boolean {
  return readiness(config)?.ready === true;
}

/** Whether this pairing has seen a Worker that supports the wider report format. */
export function wideReports(config?: Config): boolean {
  return readiness(config)?.headerSeen === true;
}

function observeHostReadiness(config: Config, value: string | null): void {
  const seen = value !== null;
  const ready = value === '1';
  // Nothing new to learn: a hook sends many requests and each answers with the
  // header, so the lock is taken only when the saved value is not this one. The
  // saved value is read, not the caller's copy: another process may have
  // changed it since that was loaded.
  try {
    const current = loadConfig({ protect: false });
    if (!samePairing(config, current)) return;
    const known = current.hostReadiness;
    if ((!seen || known?.headerSeen) && (known?.ready ?? false) === ready) return;
  } catch {
    return;
  }
  // An in-flight response from before a logout or re-pair must not change
  // the new pairing. Failure to persist a hint never changes the API result.
  try {
    updateConfig(
      config,
      (saved) => {
        const current = saved.hostReadiness;
        if ((!seen || current?.headerSeen) && (current?.ready ?? false) === ready) return undefined;
        return {
          ...saved,
          hostReadiness: { headerSeen: seen || current?.headerSeen === true, ready },
        };
      },
      50,
    );
  } catch {
    /* Best effort. The Worker checks readiness on every new-host create. */
  }
}

/** The shape of the service's error codes, such as `not_found`. */
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

let commandsWaiting = false;

/** Whether a response said that project commands wait; resets the flag. */
export function takeCommandsWaiting(): boolean {
  const waiting = commandsWaiting;
  commandsWaiting = false;
  return waiting;
}

export async function api<T>(
  config: Config,
  method: string,
  path: string,
  options: {
    body?: unknown;
    token?: string | null;
    signal?: AbortSignal;
    /** Settings previews do not change project settings or mark queued commands. */
    updateLocalSettings?: boolean;
  } = {},
): Promise<T> {
  requireServer(config);
  const token = options.token === undefined ? config.machineToken : options.token;
  // The version lets the server turn away a client it no longer supports with a clear message.
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-greatping-client': `cli/${VERSION}`,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';

  let response: Response;
  try {
    // A redirect must not change the destination of a request or its credential.
    const init: RequestInit = { method, headers, redirect: 'error' };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    if (options.signal) init.signal = options.signal;
    response = await fetch(`${config.apiUrl}/v1${path}`, init);
  } catch (error) {
    // The caller cancelled: not a failure of the service.
    if (error instanceof Error && error.name === 'AbortError') throw error;
    if (error instanceof Error && error.name === 'TimeoutError') throw new ApiTimeoutError();
    throw new ApiError(0, 'network', 'Could not reach GreatPing.');
  }

  // Read from answers the service gave after authenticating the computer: a
  // rate limit or a failure before it says only "not ready" and would send the
  // next alerts as `other` for nothing. A preview changes no local state.
  if (
    token &&
    token === config.machineToken &&
    options.updateLocalSettings !== false &&
    response.status !== 429 &&
    response.status < 500
  )
    observeHostReadiness(config, response.headers.get(HOSTS_READY_HEADER));

  if (!response.ok) {
    // The status is the answer: a body that cannot be read, whatever the
    // reason (the deadline included), only leaves out its code and message,
    // so a 401 still reads as revoked and a 429 as rate limited.
    const payload = (await response.json().catch(() => null)) as {
      error?: string | { code?: string; message?: string };
    } | null;
    const error = payload?.error;
    if (
      response.status === 412 &&
      (error === HOST_NOT_READY_CODE ||
        (typeof error === 'object' && error?.code === HOST_NOT_READY_CODE))
    )
      throw new HostNotReadyError();
    // The code is printed and returned to MCP callers: only a bounded machine
    // identifier is kept, never text that could carry terminal escapes.
    const raw = typeof error === 'object' ? error?.code : undefined;
    const code = typeof raw === 'string' && ERROR_CODE.test(raw) ? raw : 'http_error';
    throw new ApiError(
      response.status,
      code,
      await describe(response.status, code, typeof error === 'object' ? error?.message : undefined),
      retryAfterMs(response.headers.get('retry-after')),
    );
  }
  // The service reports the computer's project-label mode with each alert, so
  // a change made on a device applies from the next alert on.
  const mode = response.headers.get(PROJECT_LABELS_HEADER);
  if (options.updateLocalSettings !== false && (mode === 'folder' || mode === 'hidden')) {
    // Only a cache: the request has already succeeded on the server, so a busy
    // settings lock must not turn its result into an error. A later response
    // reports the mode again.
    try {
      rememberProjectLabels(mode);
    } catch {
      /* Best effort. */
    }
  }
  // A device renamed or hid a project: the caller fetches the commands.
  if (
    options.updateLocalSettings !== false &&
    Number(response.headers.get(PROJECT_COMMANDS_HEADER) ?? 0) > 0
  )
    commandsWaiting = true;
  if (response.status === 204) return undefined as T;
  return body<T>(response);
}

/**
 * Reads and parses a 2xx response's JSON body. Any failure reading or parsing
 * the body (stream drop, truncation, abort, deadline) is surfaced as a
 * transient timeout or network ApiError so callers never mistake a lost 2xx
 * response for a clean non-creating failure.
 */
async function body<T>(response: Response): Promise<T> {
  try {
    const text = await response.text();
    return JSON.parse(text) as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new ApiTimeoutError();
    throw new ApiError(0, 'network', 'Could not read GreatPing response.');
  }
}

async function describe(status: number, code: string, message?: string): Promise<string> {
  if (status === 401) return 'This computer is no longer paired with GreatPing.';
  if (status === 429) return 'Too many requests. Try again in a minute.';
  if (status >= 500) return 'GreatPing is having trouble right now. Try again shortly.';
  // Older servers prescribe npm, which may update a different installed copy.
  // Interpret the stable error code locally, including for JSON and MCP callers.
  if (code === 'client_outdated') {
    const { updateHint } = await import('./update-instructions');
    return `This version of GreatPing is out of date. ${updateHint()}`;
  }
  if (message) {
    const { plain } = await import('./ui');
    const text = plain(message);
    if (text) return text.charAt(0).toUpperCase() + text.slice(1);
  }
  return `Request failed (${status} ${code}).`;
}

/** Watches the request and learns the same capability from either handshake outcome. */
export async function watchRequest(
  config: Config,
  id: string,
  expiresAt: number,
  signal?: AbortSignal,
): Promise<PingRequest> {
  signal?.throwIfAborted();
  // Loaded here: only a command that waits for an answer needs a socket, and
  // a hook never does.
  const { default: WebSocket } = await import('ws');
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${config.apiUrl.replace(/^http/, 'ws')}/v1/requests/${id}/ws`, {
      headers: {
        authorization: `Bearer ${config.machineToken}`,
        'x-greatping-client': `cli/${VERSION}`,
      },
    });
    let settled = false;
    const finish = (request?: PingRequest, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket.terminate();
      if (request) resolve(request);
      else reject(error ?? new Error('Connection closed.'));
    };
    const abort = () => finish(undefined, new Error('Request cancelled.'));
    // Each watch lasts at most 30 s, bounded by the caller's deadline: the
    // caller then reads the request over HTTP, which is authoritative, and watches again.
    const timer = setTimeout(
      () => finish(undefined, new Error('WebSocket watch ended.')),
      Math.min(30000, Math.max(1, expiresAt - Date.now())),
    );
    signal?.addEventListener('abort', abort, { once: true });
    const observeUpgrade = (headers: Record<string, string | string[] | undefined>) => {
      const value = headers[HOSTS_READY_HEADER];
      observeHostReadiness(config, typeof value === 'string' ? value : null);
    };
    socket.on('upgrade', ({ headers }) => observeUpgrade(headers));
    socket.on('unexpected-response', (_request, response) => {
      // As for HTTP: a rate limit or a server failure says nothing about readiness.
      const status = response.statusCode ?? 0;
      if (status !== 429 && status < 500) observeUpgrade(response.headers);
      response.destroy();
      // The status is the answer: a caller that waits fails fast on a refusal
      // that retrying cannot change, and honors a Retry-After.
      const after = response.headers['retry-after'];
      finish(
        undefined,
        new ApiError(
          status,
          'http_error',
          `Unexpected server response: ${response.statusCode}`,
          retryAfterMs(Array.isArray(after) ? after[0] : after),
        ),
      );
    });
    socket.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString()) as { request?: PingRequest };
        if (event.request?.status && event.request.status !== 'pending') finish(event.request);
      } catch {
        finish(undefined, new Error('Invalid WebSocket event.'));
      }
    });
    socket.on('error', (error) => finish(undefined, error));
    socket.on('close', () => finish());
  });
}
