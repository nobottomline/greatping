// Native adapters send only normalized lifecycle metadata to the installed CLI.
// The serial, bounded queue keeps closing events behind opening events without
// awaiting network delivery in host callbacks. No credentials or prompt text.
// Events still queued when the host stops are handed to one detached process.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { childEnvironment, readSettings, settingsPath } from './bridge.mjs';

const QUEUE_LIMIT = 128;
const CHILD_DEADLINE_MS = 8000;
const SHUTDOWN_BUDGET_MS = 8500;
const PROBE_MS = 3000;
/** A local MCP runtime answers `initialize` well within this; other calls share it. */
const STARTUP_MS = 10000;
const disabled = () => process.env.GREATPING_DISABLE && process.env.GREATPING_DISABLE !== '0';
const exited = (child) =>
  new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else {
      child.once('exit', done);
      child.once('error', done);
    }
  });

export function events(host) {
  const queue = [];
  const children = new Set();
  let current = null;
  let draining = null;
  let closed = null;
  let batch = null;
  let stamped = 0;

  const settings = () => {
    try {
      const value = readSettings(host);
      return value && !disabled() ? value : null;
    } catch {
      return null;
    }
  };
  const hook = (value, extra = []) => [
    ...value.launcher.args,
    'hook',
    host,
    ...(value.finished ? ['--finished'] : []),
    ...extra,
  ];
  const options = (value) => ({
    stdio: ['pipe', 'ignore', 'ignore'],
    env: childEnvironment(value.launcher),
    // Hosts stop their server's process group on exit (an OpenCode 2 run
    // signals its private server right after the turn): delivery must outlive
    // that. The CLI bounds its own run.
    detached: process.platform !== 'win32',
    windowsHide: true,
  });

  // Whether the CLI accepts the remaining events as one ordered batch. Asked
  // once per launcher while the host is still running, and remembered on disk
  // for that launcher's files as they are now (a CLI replaced in place is
  // asked again), so later hosts know from their first moment.
  const remembered = () => join(dirname(settingsPath(host)), `${host}.capabilities.json`);
  const identity = (value) => {
    const files = [value.launcher.command, ...value.launcher.args].map((part) => {
      if (!isAbsolute(part)) return part;
      try {
        return `${part}@${statSync(part).mtimeMs}`;
      } catch {
        return part;
      }
    });
    return JSON.stringify(files);
  };
  const batches = (value) => {
    const key = identity(value);
    if (batch?.key === key) return batch.supported;
    // The remembered answer stands in only until this start's own answer
    // arrives: a launcher can stay the same file while the CLI behind it
    // changes (a version manager's shim).
    let saved;
    try {
      const stored = JSON.parse(readFileSync(remembered(), 'utf8'));
      if (stored?.key === key && typeof stored.batch === 'boolean') saved = stored.batch;
    } catch {
      /* Not asked yet. */
    }
    const supported = new Promise((done) => {
      let output = '';
      let child;
      try {
        child = spawn(value.launcher.command, [...value.launcher.args, 'adapter-capabilities'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: childEnvironment(value.launcher),
          // A host stopping right after its first turn must not stop the
          // question before it is answered.
          detached: process.platform !== 'win32',
          // No console window flashes on Windows for each CLI process.
          windowsHide: true,
        });
      } catch {
        // Could not ask (out of processes, say): no answer, not a no.
        done(undefined);
        return;
      }
      // The host may stop meanwhile: the probe never keeps it running.
      const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_MS);
      timer.unref();
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.unref();
      child.stdout.unref?.();
      const finish = (supported) => {
        clearTimeout(timer);
        done(supported);
      };
      child.once('error', () => finish(undefined));
      child.once('close', (code) => {
        // Only a CLI that ran and answered counts; a failed run is no answer.
        if (code !== 0) {
          finish(undefined);
          return;
        }
        const answer = output.trim().split(',').includes('hook-batch');
        if (batch?.key === key) batch.known = answer;
        // Whole or not at all: another host process reads this while it is written.
        const file = remembered();
        const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
        try {
          writeFileSync(temporary, JSON.stringify({ key, batch: answer }), { mode: 0o600 });
          renameSync(temporary, file);
        } catch {
          /* Asked again next time. */
        } finally {
          try {
            rmSync(temporary, { force: true });
          } catch {
            /* Best-effort cleanup never blocks finishing the probe. */
          }
        }
        finish(answer);
      });
    });
    batch = { key, supported, known: saved };
    return supported;
  };
  {
    // Asked up front, so a host stopping soon after its first turn knows.
    const value = settings();
    if (value) batches(value);
  }

  async function drain() {
    while (queue.length) {
      const input = queue.shift();
      const value = settings();
      if (!value) continue;
      batches(value);
      await new Promise((done) => {
        let child;
        try {
          child = spawn(value.launcher.command, hook(value), options(value));
        } catch {
          done();
          return;
        }
        current = child;
        children.add(child);
        const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_DEADLINE_MS);
        const finish = () => {
          clearTimeout(timer);
          children.delete(child);
          if (current === child) current = null;
          done();
        };
        child.once('error', finish);
        child.once('close', finish);
        child.stdin.on('error', () => {});
        child.stdin.end(JSON.stringify(input));
      });
    }
  }
  const run = () => {
    draining ??= drain()
      .catch(() => {})
      .finally(() => {
        draining = null;
        if (queue.length) run();
      });
  };

  return {
    send(input) {
      if (closed !== null || queue.length >= QUEUE_LIMIT) return;
      // Stamped in the order this queue takes events: the CLI drops an event
      // older than one it already handled for the thread, such as the tail of
      // a stopped host arriving after a new run's first events.
      // Strictly increasing even if the clock goes back.
      stamped = Math.max(Date.now(), stamped + 1);
      queue.push({ ...input, at: stamped });
      run();
    },
    close() {
      closed ??= shutdown();
      return closed;
    },
  };

  async function shutdown() {
    const deadline = Date.now() + SHUTDOWN_BUDGET_MS;
    // Shutdown flushes within a fixed budget. Detached hooks (POSIX) finish
    // even when the host exits before that.
    const flush = async (processes) => {
      let timer;
      await Promise.race([
        Promise.all(processes.map(exited)),
        new Promise((done) => {
          timer = setTimeout(done, Math.max(0, deadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
    };
    const rest = queue.splice(0);
    const value = rest.length ? settings() : null;
    if (!value) {
      if (current) await flush([current]);
      return;
    }
    // The host may exit right after this: hand the remaining events to one
    // detached CLI process that handles them in order once the running hook
    // has exited. A finished turn is usually the last event of all.
    // This start's answer decides; until it arrives, the remembered one, and
    // without either (a first run stopping at once) hand over anyway: the CLI
    // that installed the adapter takes batches.
    let timer;
    const pending = batches(value);
    const answer = await Promise.race([
      pending,
      new Promise((done) => {
        timer = setTimeout(done, 250, undefined);
      }),
    ]);
    const supported = answer ?? batch?.known ?? true;
    clearTimeout(timer);
    if (supported) {
      const waiting = current ? [current] : [];
      try {
        const after = current?.pid ? ['--after', String(current.pid)] : [];
        const child = spawn(
          value.launcher.command,
          hook(value, ['--batch', ...after]),
          options(value),
        );
        child.once('error', () => {});
        child.stdin.on('error', () => {});
        child.stdin.end(`${rest.map((input) => JSON.stringify(input)).join('\n')}\n`);
        child.unref();
        waiting.push(child);
      } catch {
        /* Alerts fail open. */
      }
      await flush(waiting);
      return;
    }
    // An older CLI takes one event per process: deliver within a fixed
    // budget, including a hung network or runtime.
    queue.push(...rest);
    run();
    await Promise.race([
      draining,
      new Promise((done) => {
        timer = setTimeout(done, Math.max(0, deadline - Date.now()));
      }),
    ]);
    clearTimeout(timer);
    queue.length = 0;
    for (const child of children) child.kill('SIGKILL');
  }
}

/**
 * How long a host prompt must stay open before it alerts. Hosts and clients
 * answer some prompts themselves within milliseconds: `opencode run` rejects
 * or auto-approves every permission and cancels questions, and auto-accept
 * modes reply at once. Those were never waiting for the user.
 */
export const PROMPT_DELAY_MS = 1500;

/**
 * Prompt alerts of one adapter instance. An opening is sent only once the
 * prompt has stayed open for the delay; a close before then sends nothing.
 * Every other close is sent: the CLI holds the marks and ignores closes it
 * never opened, including across host restarts.
 */
export function prompts(queue, delay = PROMPT_DELAY_MS) {
  const waiting = new Map();
  const opened = new Map();
  /**
   * Drops prompts still within their delay, as after a gap in the host's
   * events. Alerts already sent stay known, so their session's end still
   * closes them although the prompt's own reply may have been missed.
   */
  const cancelPending = () => {
    for (const pending of waiting.values()) clearTimeout(pending.timer);
    waiting.clear();
  };
  return {
    open(input) {
      const { correlation, session_id: session } = input;
      if (waiting.has(correlation) || opened.has(correlation)) return;
      const timer = setTimeout(() => {
        waiting.delete(correlation);
        opened.set(correlation, session);
        queue.send({ ...input, hook_event_name: 'PromptOpen' });
      }, delay);
      // A host exiting with the prompt open was never waiting for the user.
      timer.unref?.();
      waiting.set(correlation, { timer, session });
    },
    close(input) {
      const { correlation } = input;
      const pending = waiting.get(correlation);
      if (pending) {
        clearTimeout(pending.timer);
        waiting.delete(correlation);
        return;
      }
      opened.delete(correlation);
      queue.send({ ...input, hook_event_name: 'PromptClose' });
    },
    /** Forgets the session's prompts; true when one of them had alerted. */
    end(session) {
      for (const [correlation, pending] of waiting)
        if (pending.session === session) {
          clearTimeout(pending.timer);
          waiting.delete(correlation);
        }
      let alerted = false;
      for (const [correlation, owner] of opened)
        if (owner === session) {
          opened.delete(correlation);
          alerted = true;
        }
      return alerted;
    },
    cancelPending,
    clear() {
      cancelPending();
      opened.clear();
    },
  };
}

// A short-lived local MCP connection uses the CLI's authoritative schemas and
// operations. No second transport, pairing store or native-host dependency.
export async function mcp(host, method, params, { signal, cwd, startupMs = STARTUP_MS } = {}) {
  signal?.throwIfAborted();
  const asking = method === 'tools/call' && params?.name === 'ask_user';
  const settings = readSettings(host);
  if (!settings) throw new Error(`Configure GreatPing with greatping setup ${host}.`);
  const child = spawn(settings.launcher.command, [...settings.launcher.args, 'mcp'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: childEnvironment(settings.launcher),
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  let next = 0;
  const waiting = new Map();
  let failure;
  let cancellationTimer;
  let cancellationBudget = 25000;
  let cancelled = false;
  const cancelledIds = new Set();
  const cancellationError = (confirmed = false) =>
    new Error(
      confirmed
        ? 'GreatPing local runtime request was cancelled.'
        : 'GreatPing local runtime request was cancelled, but question withdrawal could not be confirmed. Check GreatPing.',
    );
  const fail = (error = new Error('GreatPing local runtime closed.')) => {
    failure = cancelled ? cancellationError() : error;
    for (const item of waiting.values()) item.reject(failure);
    waiting.clear();
  };
  child.on('error', () => fail());
  child.on('close', () => fail());
  child.stdin.on('error', () => fail());
  const stop = () => {
    child.kill('SIGKILL');
    fail();
  };
  const abort = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(deadline);
    for (const [requestId, item] of waiting) {
      // Initialization cannot have created a phone question.
      if (item.method !== 'tools/call' || !asking) {
        item.reject(cancellationError(true));
        waiting.delete(requestId);
        continue;
      }
      cancelledIds.add(requestId);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId },
        })}\n`,
      );
    }
    // The new runtime acknowledges actual cleanup. Older runtimes receive the
    // standard cancellation too; the fallback bounds recovery and reports that
    // withdrawal is unconfirmed. 25s covers creation (8s), queued project sync
    // (6s), config contention (5s), withdrawal (3s), bounded recovery writes
    // (1s total), and runtime scheduling.
    cancellationTimer = setTimeout(stop, cancellationBudget);
  };
  // Starting the runtime has its own short deadline: a question's answer time
  // starts only once it can be asked.
  let deadline = setTimeout(abort, startupMs);
  signal?.addEventListener('abort', abort, { once: true });
  lines.on('line', (line) => {
    try {
      const response = JSON.parse(line);
      if (response.method === 'notifications/greatping/cancellation') {
        const requestId = response.params?.requestId;
        if (!cancelledIds.has(requestId)) return;
        const item = waiting.get(requestId);
        waiting.delete(requestId);
        item?.reject(cancellationError(response.params.confirmed === true));
        return;
      }
      const item = waiting.get(response.id);
      if (!item) return;
      waiting.delete(response.id);
      if (cancelled)
        item.reject(
          cancellationError(
            ['cancelled', 'answered', 'expired', 'resolved'].includes(
              response.result?.structuredContent?.status,
            ),
          ),
        );
      else if (response.error) item.reject(new Error('GreatPing rejected the local tool request.'));
      else item.resolve(response.result);
    } catch {
      fail();
    }
  });
  const request = (name, value) =>
    new Promise((resolve, reject) => {
      if (failure || cancelled) {
        reject(failure ?? cancellationError(true));
        return;
      }
      const id = ++next;
      waiting.set(id, { resolve, reject, method: name });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: name, params: value })}\n`);
    });
  try {
    const initialized = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: host, version: '0.1.0' },
    });
    const advertised = initialized?.capabilities?.experimental?.['greatping/cancellation'];
    if (
      advertised?.version === 1 &&
      Number.isInteger(advertised.timeoutMs) &&
      advertised.timeoutMs > 0 &&
      advertised.timeoutMs <= cancellationBudget
    )
      cancellationBudget = advertised.timeoutMs;
    signal?.throwIfAborted();
    if (asking) {
      clearTimeout(deadline);
      const raw = params.arguments?.timeoutSeconds;
      const secs =
        typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.min(raw, 86400) : 1800;
      deadline = setTimeout(abort, (secs + 40) * 1000);
    }
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    const value = asking
      ? { ...params, _meta: { ...params._meta, 'greatping/cancellation': 1 } }
      : params;
    return await request(method, value);
  } finally {
    clearTimeout(deadline);
    clearTimeout(cancellationTimer);
    signal?.removeEventListener('abort', abort);
    lines.close();
    child.kill('SIGKILL');
  }
}
