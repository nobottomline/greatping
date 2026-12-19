import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '@greatping/protocol/constants';
import { DEFAULT_API_URL, saveConfig } from '../src/config.ts';
import { correlationId, readSecret, threadId } from '../src/identity.ts';
import {
  drainPendingCloses,
  flushPendingCloses,
  runSteps,
  serviceOrdersAlerts,
} from '../src/integrations/runner.ts';
import {
  enqueuePendingClose,
  hasPendingCloses,
  isCloseDrainerRunning,
  latestEvent,
  markOpen,
  markSent,
  marksOf,
  pendingClosesPath,
  pruneAlerts,
  readPendingCloses,
  withCloseDrainLock,
  withMarkLock,
} from '../src/integrations/state.ts';
import { pairedConfig } from './fixtures/account.mjs';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const transport = fileURLToPath(new URL('./fixtures/hook-fetch.mjs', import.meta.url));

async function withHome(run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-close-retry-'));
  const prior = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  const originalFetch = globalThis.fetch;
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  serviceOrdersAlerts(true);
  const config = pairedConfig(DEFAULT_API_URL);
  saveConfig(config);
  try {
    await run({ root, config });
  } finally {
    globalThis.fetch = originalFetch;
    serviceOrdersAlerts(true);
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('failed session-end resolve queues close intent with original before timestamp and recovers on flush', async () =>
  withHome(async ({ config }) => {
    const calls = [];
    let failResolve = true;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body ?? 'null');
      calls.push({ path, body });
      if (path === '/v1/requests' && init.method === 'POST') {
        return Response.json(
          { id: 'req_1', status: 'pending' },
          { headers: { 'x-greatping-hosts-ready': '1' } },
        );
      }
      if (path === '/v1/requests/resolve' && init.method === 'POST') {
        if (failResolve) return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        return Response.json({ resolved: 1 }, { headers: { 'x-greatping-hosts-ready': '1' } });
      }
      throw new Error(`Unexpected route ${path}`);
    };

    const openedAt = 1_700_000_001_000;
    const closedAt = 1_700_000_005_000;
    await runSteps(
      'claude',
      'sess-end-1',
      [{ op: 'notify', correlation: 'perm-1', reason: 'permission' }],
      config,
      undefined,
      () => openedAt,
    );
    const secret = readSecret();
    assert.ok(secret);
    const thread = threadId('claude-code', 'sess-end-1', secret);
    assert.equal(marksOf('claude', thread).length, 1);

    // Session ends while server is returning 503.
    let queuedCount = 0;
    await runSteps(
      'claude',
      'sess-end-1',
      [{ op: 'resolve-session' }],
      config,
      undefined,
      () => closedAt,
      undefined,
      0,
      () => true,
      closedAt,
      true,
      0,
      undefined,
      () => {
        queuedCount++;
      },
    );

    assert.equal(queuedCount, 1);
    assert.equal(hasPendingCloses(), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(pendingClosesPath()).mode & 0o777, 0o600);
    }
    const queued = readPendingCloses();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].wireHost, 'claude-code');
    assert.equal(queued[0].thread, thread);
    assert.equal(queued[0].before, closedAt);
    assert.equal(queued[0].marks.length, 1);
    // Mark stays until close is confirmed.
    assert.equal(marksOf('claude', thread).length, 1);

    // Server recovers; retry flush resolves with exact original `before` and cleans up.
    failResolve = false;
    const result = await flushPendingCloses(config);
    assert.deepEqual(result, {
      attempted: 1,
      resolved: 1,
      dropped: 0,
      remaining: 0,
      authFailed: false,
    });
    assert.equal(hasPendingCloses(), false);
    assert.equal(existsSync(pendingClosesPath()), false);
    assert.equal(marksOf('claude', thread).length, 0);
    const resolves = calls.filter((call) => call.path === '/v1/requests/resolve');
    assert.equal(resolves.length, 2);
    assert.equal(resolves[0].body.strictBefore, undefined);
    assert.equal(resolves[1].body.before, closedAt);
    assert.equal(resolves[1].body.strictBefore, true);
    assert.equal(resolves[1].body.thread, thread);
    assert.equal(resolves[1].body.host, 'claude-code');
  }));

test('before timestamp is preserved across multiple retries and never forgets a newer prompt mark', async () =>
  withHome(async ({ config }) => {
    let resolveAttempts = 0;
    const seenBefores = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body ?? 'null');
      if (path === '/v1/requests') {
        return Response.json(
          { id: 'req_new', status: 'pending' },
          { headers: { 'x-greatping-hosts-ready': '1' } },
        );
      }
      if (path === '/v1/requests/resolve') {
        seenBefores.push(body.before);
        resolveAttempts++;
        if (resolveAttempts <= 2) throw new Error('Network down');
        return Response.json({ resolved: 1 }, { headers: { 'x-greatping-hosts-ready': '1' } });
      }
      throw new Error(`Unexpected route ${path}`);
    };

    const t1 = 1_700_000_010_000;
    const closeAt = 1_700_000_020_000;
    const t2 = 1_700_000_030_000;

    await runSteps(
      'claude',
      'sess-preserve',
      [{ op: 'notify', correlation: 'prompt-same', reason: 'permission' }],
      config,
      undefined,
      () => t1,
    );
    await runSteps(
      'claude',
      'sess-preserve',
      [{ op: 'resolve-session' }],
      config,
      undefined,
      () => closeAt,
      undefined,
      0,
      () => true,
      closeAt,
    );
    assert.equal(readPendingCloses().length, 1);

    // A newer prompt with the SAME correlation opens later in the same thread.
    await runSteps(
      'claude',
      'sess-preserve',
      [{ op: 'notify', correlation: 'prompt-same', reason: 'permission' }],
      config,
      undefined,
      () => t2,
    );
    const thread = threadId('claude-code', 'sess-preserve', readSecret());
    assert.equal(marksOf('claude', thread)[0]?.at, t2);

    // First retry fails (network), bumping attempts while keeping original `before`.
    const firstRetry = await flushPendingCloses(config);
    assert.equal(firstRetry.remaining, 1);
    assert.equal(readPendingCloses()[0].attempts, 1);
    assert.equal(readPendingCloses()[0].before, closeAt);

    // Second retry succeeds via drainPendingCloses with short delays.
    await drainPendingCloses({ delaysMs: [5, 5], maxDurationMs: 2000 });
    assert.equal(hasPendingCloses(), false);
    assert.deepEqual(seenBefores, [closeAt, closeAt, closeAt]);
    // The newer prompt's mark (at t2) must NOT be deleted when the older close (at t1) finishes!
    assert.equal(marksOf('claude', thread).length, 1);
    assert.equal(marksOf('claude', thread)[0].at, t2);
  }));

test('stale/expired entries and 401/403/404/426 errors are cleaned up and never queued', async () =>
  withHome(async ({ config }) => {
    const now = Date.now();
    // Expired entry (older than LIMITS.attentionTimeoutSec) is dropped by prune and flush.
    await enqueuePendingClose(
      {
        host: 'claude',
        wireHost: 'claude-code',
        thread: 'thread-expired',
        before: 1000,
        marks: [],
        queuedAt: now - LIMITS.attentionTimeoutSec * 1000 - 10_000,
      },
      now - LIMITS.attentionTimeoutSec * 1000 - 10_000,
    );
    assert.equal(existsSync(pendingClosesPath()), true);
    pruneAlerts(now);
    assert.equal(hasPendingCloses(), false);

    // Non-transient errors (401/403/404/426) during initial resolve are NOT queued.
    for (const status of [401, 403, 404, 426]) {
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        if (path === '/v1/requests') {
          return Response.json(
            { id: `req_${status}`, status: 'pending' },
            { headers: { 'x-greatping-hosts-ready': '1' } },
          );
        }
        return Response.json({ error: { code: 'rejected' } }, { status });
      };
      await runSteps(
        'claude',
        `sess-${status}`,
        [{ op: 'notify', correlation: 'p1', reason: 'permission' }],
        config,
        undefined,
        () => 1000,
      );
      await runSteps(
        'claude',
        `sess-${status}`,
        [{ op: 'resolve-session' }],
        config,
        undefined,
        () => 2000,
        undefined,
        0,
        () => true,
        2000,
      );
      assert.equal(hasPendingCloses(), false, `HTTP ${status} must not be queued`);
    }

    // Queued entries that later hit 404 or 401 on flush are cleaned up, and 401
    // stops dispatching further batches beyond the bounded concurrency window.
    await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-404',
      before: 1000,
      marks: [],
    });
    for (let i = 0; i < 9; i++) {
      await enqueuePendingClose({
        host: 'claude',
        wireHost: 'claude-code',
        thread: `thread-401-${i}`,
        before: 2000 + i,
        marks: [],
      });
    }

    const seenThreads = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      seenThreads.push(body.thread);
      if (body.thread === 'thread-404')
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      return Response.json({ error: { code: 'unauthorized' } }, { status: 401 });
    };

    const result = await flushPendingCloses(config);
    assert.equal(result.authFailed, true);
    assert.equal(result.dropped, 10);
    assert.equal(result.remaining, 0);
    assert.equal(hasPendingCloses(), false);
    // Bounded concurrency=4 stops dispatching remaining entries once 401 is seen.
    assert.ok(
      seenThreads.length <= 5,
      `expected <=5 requests before 401 stop, got ${seenThreads.length}`,
    );
    assert.equal(seenThreads.includes('thread-401-8'), false);
  }));

test('queue size is bounded and drain lock prevents concurrent drainers', async () =>
  withHome(async () => {
    const now = Date.now();
    for (let i = 0; i < 80; i++) {
      await enqueuePendingClose(
        {
          host: 'claude',
          wireHost: 'claude-code',
          thread: `thread-${i}`,
          before: 1000 + i,
          marks: [],
          queuedAt: now + i,
        },
        now + i,
      );
    }
    const entries = readPendingCloses(now + 100);
    assert.equal(entries.length, 64);
    assert.equal(entries[0].thread, 'thread-16');
    assert.equal(entries.at(-1).thread, 'thread-79');

    // Exclusive drain lock blocks a second drainer while held.
    let release;
    const held = withCloseDrainLock(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    assert.equal(isCloseDrainerRunning(), true);
    const second = await withCloseDrainLock(async () => 'ran');
    assert.equal(second, null);
    release('done');
    assert.equal(await held, 'done');
    assert.equal(isCloseDrainerRunning(), false);
  }));

test('older Worker rejecting before with 400 never queues or retries undated resolves', async () =>
  withHome(async ({ config }) => {
    // 1) During runSteps, a 400 invalid_request for `before` falls back once immediately,
    //    and if that undated fallback fails transiently, nothing is queued in pending-closes.json.
    const resolveBodies = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(init.body ?? 'null');
      if (path === '/v1/requests') {
        return Response.json({ id: 'req_old_worker', status: 'pending' });
      }
      if (path === '/v1/requests/resolve') {
        resolveBodies.push(body);
        if (body.before !== undefined) {
          return Response.json(
            { error: { code: 'invalid_request', message: 'Unrecognized key: before' } },
            { status: 400 },
          );
        }
        return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
      }
      throw new Error(`Unexpected route ${path}`);
    };
    await runSteps(
      'claude',
      'sess-old-worker',
      [{ op: 'notify', correlation: 'perm-old', reason: 'permission' }],
      config,
      undefined,
      () => 1_700_000_001_000,
    );
    let queuedCount = 0;
    await runSteps(
      'claude',
      'sess-old-worker',
      [{ op: 'resolve-session' }],
      config,
      undefined,
      () => 1_700_000_005_000,
      undefined,
      0,
      () => true,
      1_700_000_005_000,
      true,
      0,
      undefined,
      () => {
        queuedCount++;
      },
    );
    assert.equal(queuedCount, 0);
    assert.equal(hasPendingCloses(), false);
    assert.equal(existsSync(pendingClosesPath()), false);
    assert.equal(
      resolveBodies.some((body) => body.before !== undefined),
      true,
    );

    // 2) enqueuePendingClose itself refuses undated entries.
    const enqueuedUndated = await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-undated',
      correlation: 'corr-1',
      marks: [{ correlation: 'corr-1', at: 1000, sent: true }],
    });
    assert.equal(enqueuedUndated, false);
    assert.equal(hasPendingCloses(), false);

    // 3) flushPendingCloses sends strictBefore: true and drops on 400 invalid_request without any fallback.
    await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-dated-400',
      before: 1_700_000_050_000,
      marks: [{ correlation: 'corr-1', at: 1_700_000_040_000, sent: true }],
    });
    const flushBodies = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/resolve') {
        flushBodies.push(JSON.parse(init.body));
        return Response.json(
          { error: { code: 'invalid_request', message: 'Unrecognized key: strictBefore' } },
          { status: 400 },
        );
      }
      throw new Error(`Unexpected route ${path}`);
    };
    const flushResult = await flushPendingCloses(config);
    assert.deepEqual(flushResult, {
      attempted: 1,
      resolved: 0,
      dropped: 1,
      remaining: 0,
      authFailed: false,
    });
    assert.equal(hasPendingCloses(), false);
    assert.equal(flushBodies.length, 1);
    assert.equal(flushBodies[0].before, 1_700_000_050_000);
    assert.equal(flushBodies[0].strictBefore, true);

    // 4) A legacy undated entry already on disk is dropped without sending any request.
    mkdirSync(join(process.env.XDG_CONFIG_HOME, 'greatping', 'hook-state'), { recursive: true });
    writeFileSync(
      pendingClosesPath(),
      JSON.stringify([
        {
          id: 'legacy-undated',
          host: 'claude',
          wireHost: 'claude-code',
          thread: 'thread-legacy-undated',
          correlation: 'corr-legacy',
          marks: [],
          queuedAt: Date.now(),
          attempts: 0,
        },
      ]),
      { mode: 0o600 },
    );
    let legacyCalls = 0;
    globalThis.fetch = async () => {
      legacyCalls++;
      return Response.json({ resolved: 1 });
    };
    const legacyResult = await flushPendingCloses(config);
    assert.deepEqual(legacyResult, {
      attempted: 0,
      resolved: 0,
      dropped: 1,
      remaining: 0,
      authFailed: false,
    });
    assert.equal(legacyCalls, 0);
    assert.equal(hasPendingCloses(), false);
  }));

test('hook spawns detached drainer without racing lock owner and hook --drain-closes drains cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-close-subproc-'));
  const priorXdg = process.env.XDG_CONFIG_HOME;
  try {
    const configHome = join(root, '.config');
    process.env.XDG_CONFIG_HOME = configHome;
    const dir = join(configHome, 'greatping');
    const stateDir = join(dir, 'hook-state');
    const records = join(root, 'requests.ndjson');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        apiUrl: DEFAULT_API_URL,
        machineId: 'test-machine',
        machineToken: 'test-token',
        hostReadiness: { headerSeen: true, ready: true },
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(stateDir, 'report.seen'), '');
    writeFileSync(join(stateDir, 'claude.seen'), '');
    const originalBefore = 1_700_000_099_000;
    const queueFile = join(stateDir, 'pending-closes.json');
    const writeQueue = (id, thread, before) =>
      writeFileSync(
        queueFile,
        JSON.stringify([
          {
            id,
            host: 'claude',
            wireHost: 'claude-code',
            thread,
            before,
            marks: [],
            queuedAt: Date.now(),
            attempts: 0,
            nextAttemptAt: 0,
          },
        ]),
        { mode: 0o600 },
      );
    writeQueue('queued-1', 'opaque-thread-12345678', originalBefore);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: configHome,
      NO_UPDATE_NOTIFIER: '1',
      GREATPING_TEST_SERVICE: DEFAULT_API_URL,
      GREATPING_TEST_RECORD: records,
      GREATPING_TEST_HOSTS_READY: '1',
    };
    const hookInput = JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'other-session',
      tool_name: 'Bash',
    });

    // 1) While another drainer holds the lock, a hook exits cleanly without flushing synchronously or racing it.
    let releaseLock;
    const lockHeld = withCloseDrainLock(
      () =>
        new Promise((resolve) => {
          releaseLock = resolve;
        }),
    );
    assert.equal(isCloseDrainerRunning(), true);
    const raced = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', 'claude', '--finished'],
      { cwd: root, env, input: hookInput, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(raced.status, 0, raced.stderr);
    assert.equal(raced.stderr, '');
    assert.equal(existsSync(records), false, 'hook must not send resolve synchronously');
    assert.equal(existsSync(queueFile), true, 'queue must remain for the lock owner');
    releaseLock();
    await lockHeld;
    assert.equal(isCloseDrainerRunning(), false);

    // 2) With no drainer running, the hook spawns the detached background drainer to drain the queue.
    const spawned = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', 'claude', '--finished'],
      { cwd: root, env, input: hookInput, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(spawned.status, 0, spawned.stderr);
    assert.equal(spawned.stderr, '');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (existsSync(queueFile) || isCloseDrainerRunning())) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(existsSync(queueFile), false);
    assert.equal(existsSync(records), true);
    const calls = readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/requests/resolve');
    assert.equal(calls[0].body.before, originalBefore);
    assert.equal(calls[0].body.strictBefore, true);
    assert.equal(calls[0].body.thread, 'opaque-thread-12345678');

    // 3) Direct `greatping hook --drain-closes` holds the lock, drains a queued close, and exits cleanly when empty.
    const secondBefore = 1_700_000_123_000;
    writeQueue('queued-2', 'opaque-thread-87654321', secondBefore);
    const drain = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', '--drain-closes'],
      { cwd: root, env, encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(drain.status, 0, drain.stderr);
    assert.equal(drain.stdout + drain.stderr, '');
    assert.equal(existsSync(queueFile), false);
    const allCalls = readFileSync(records, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(allCalls.length, 2);
    assert.equal(allCalls[1].body.before, secondBefore);
    assert.equal(allCalls[1].body.strictBefore, true);
    assert.equal(allCalls[1].body.thread, 'opaque-thread-87654321');

    const emptyDrain = spawnSync(process.execPath, [cli, 'hook', '--drain-closes'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(emptyDrain.status, 0, emptyDrain.stderr);
    assert.equal(emptyDrain.stdout + emptyDrain.stderr, '');
  } finally {
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
    rmSync(root, { recursive: true, force: true });
  }
});

test('drainPendingCloses picks up an entry enqueued right as a drain pass finishes without stranding it', async () =>
  withHome(async () => {
    const resolved = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/resolve') {
        resolved.push(JSON.parse(init.body));
        return Response.json({ resolved: 1 });
      }
      throw new Error(`Unexpected route ${path}`);
    };

    await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-race-1',
      before: 1_700_000_200_000,
      marks: [],
    });

    // Inject a second pending close right as the drainer is releasing
    // `drain-closes.lock` after seeing `remaining === 0`: a hook at that exact
    // moment sees `isCloseDrainerRunning() === true` and skips spawning.
    const originalRename = fs.renameSync;
    let injected = false;
    let sawRunningDuringInjection = false;
    fs.renameSync = (from, to) => {
      if (
        !injected &&
        typeof from === 'string' &&
        from.endsWith('drain-closes.lock') &&
        typeof to === 'string' &&
        to.endsWith('.released')
      ) {
        injected = true;
        sawRunningDuringInjection = isCloseDrainerRunning();
        writeFileSync(
          pendingClosesPath(),
          JSON.stringify([
            {
              id: 'race-entry-2',
              host: 'claude',
              wireHost: 'claude-code',
              thread: 'thread-race-2',
              before: 1_700_000_210_000,
              marks: [],
              queuedAt: Date.now(),
              attempts: 0,
            },
          ]),
          { mode: 0o600 },
        );
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try {
      await drainPendingCloses({ delaysMs: [5, 5], maxDurationMs: 2000 });
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }

    assert.equal(injected, true);
    assert.equal(sawRunningDuringInjection, true);
    assert.equal(hasPendingCloses(), false);
    assert.equal(isCloseDrainerRunning(), false);
    assert.deepEqual(
      resolved.map((body) => ({
        thread: body.thread,
        before: body.before,
        strictBefore: body.strictBefore,
      })),
      [
        { thread: 'thread-race-1', before: 1_700_000_200_000, strictBefore: true },
        { thread: 'thread-race-2', before: 1_700_000_210_000, strictBefore: true },
      ],
    );

    // Exhausted transient failures still exit cleanly instead of re-entering the outer loop.
    let failAttempts = 0;
    globalThis.fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/resolve') {
        failAttempts++;
        return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
      }
      throw new Error(`Unexpected route ${path}`);
    };
    await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-still-failing',
      before: 1_700_000_220_000,
      marks: [],
    });
    await drainPendingCloses({ delaysMs: [5, 5], maxDurationMs: 2000 });
    assert.equal(failAttempts, 3);
    assert.equal(hasPendingCloses(), true);
    assert.equal(isCloseDrainerRunning(), false);

    // A fresh entry enqueued while the drainer finishes its final retry is not stranded.
    let finalEntryResolved = false;
    let injectedFresh = false;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/resolve') {
        const body = JSON.parse(init.body ?? 'null');
        if (body.thread === 'thread-still-failing') {
          if (!injectedFresh) {
            injectedFresh = true;
            await enqueuePendingClose({
              host: 'claude',
              wireHost: 'claude-code',
              thread: 'thread-fresh-late',
              before: 1_700_000_230_000,
              marks: [],
            });
          }
          return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        }
        if (body.thread === 'thread-fresh-late') {
          finalEntryResolved = true;
          return Response.json({ resolved: 1 });
        }
      }
      throw new Error(`Unexpected route ${path}`);
    };
    let handoffs = 0;
    await drainPendingCloses({
      delaysMs: [5],
      maxDurationMs: 2000,
      handoff: () => {
        handoffs++;
      },
    });
    assert.equal(injectedFresh, true);
    assert.equal(finalEntryResolved, true);
    assert.equal(handoffs, 0);

    // A fresh entry enqueued AFTER final readPendingCloses() but BEFORE drain-closes.lock
    // is released (when outcome === 'stop') is still picked up after lock release.
    let lateAfterStopResolved = false;
    let injectedDuringStopRelease = false;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/resolve') {
        const body = JSON.parse(init.body ?? 'null');
        if (body.thread === 'thread-still-failing') {
          return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        }
        if (body.thread === 'thread-stop-lock-race') {
          lateAfterStopResolved = true;
          return Response.json({ resolved: 1 });
        }
      }
      throw new Error(`Unexpected route ${path}`);
    };
    const originalRename2 = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (
        !injectedDuringStopRelease &&
        typeof from === 'string' &&
        from.endsWith('drain-closes.lock') &&
        typeof to === 'string' &&
        to.endsWith('.released')
      ) {
        injectedDuringStopRelease = true;
        const existing = JSON.parse(readFileSync(pendingClosesPath(), 'utf8'));
        existing.push({
          id: 'race-stop-release',
          host: 'claude',
          wireHost: 'claude-code',
          thread: 'thread-stop-lock-race',
          before: 1_700_000_240_000,
          marks: [],
          queuedAt: Date.now(),
          attempts: 0,
        });
        writeFileSync(pendingClosesPath(), JSON.stringify(existing), { mode: 0o600 });
      }
      return originalRename2(from, to);
    };
    syncBuiltinESMExports();
    try {
      await drainPendingCloses({
        delaysMs: [5],
        maxDurationMs: 2000,
        handoff: () => {
          handoffs++;
        },
      });
    } finally {
      fs.renameSync = originalRename2;
      syncBuiltinESMExports();
    }
    assert.equal(injectedDuringStopRelease, true);
    assert.equal(lateAfterStopResolved, true);
  }));

test('flushPendingCloses selects candidates fairly without starving entries beyond 16, bounds concurrency to 4, and computes backoff from failure time', async () =>
  withHome(async ({ config }) => {
    const base = Date.now();
    // 1) Enqueue 24 entries: entries 0..15 fail transiently (503), entries 16..23 succeed.
    for (let i = 0; i < 24; i++) {
      await enqueuePendingClose(
        {
          host: 'claude',
          wireHost: 'claude-code',
          thread: `thread-fair-${i}`,
          before: 1_700_000_000_000 + i,
          marks: [],
          queuedAt: base + i,
        },
        base + i,
      );
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvedThreads = [];
    globalThis.fetch = async (_url, init) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((done) => setTimeout(done, 20));
        const body = JSON.parse(init.body);
        const index = Number(body.thread.replace('thread-fair-', ''));
        if (index < 16) return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        resolvedThreads.push(body.thread);
        return Response.json({ resolved: 1 });
      } finally {
        inFlight--;
      }
    };

    // First flush tries 16 entries (0..15), which all fail and move to attempts=1.
    const first = await flushPendingCloses(config);
    assert.equal(first.attempted, 16);
    assert.equal(first.resolved, 0);
    assert.equal(first.remaining, 24);
    assert.equal(maxInFlight, 4, 'HTTP flush concurrency must be bounded to 4');

    // Second flush prioritizes the 8 fresh attempts=0 entries (16..23) instead of starving them.
    const second = await flushPendingCloses(config);
    assert.equal(second.resolved, 8);
    assert.equal(second.remaining, 16);
    assert.equal(resolvedThreads.length, 8);
    for (let i = 16; i < 24; i++) {
      assert.ok(resolvedThreads.includes(`thread-fair-${i}`), `thread-fair-${i} must not starve`);
    }

    // 2) Stale `now` regression: nextAttemptAt must be computed from failure time, not pre-loop time.
    rmSync(pendingClosesPath(), { force: true });
    await enqueuePendingClose({
      host: 'claude',
      wireHost: 'claude-code',
      thread: 'thread-stale-now',
      before: 1_700_000_500_000,
      marks: [],
    });
    let failureAt = 0;
    globalThis.fetch = async () => {
      await new Promise((done) => setTimeout(done, 80));
      failureAt = Date.now();
      return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
    };
    const startedAt = Date.now();
    await flushPendingCloses(config);
    const [bumped] = readPendingCloses();
    assert.ok(bumped, 'failed entry stays queued');
    assert.equal(bumped.attempts, 1);
    assert.ok(
      bumped.nextAttemptAt >= failureAt + 2000 - 10,
      `expected nextAttemptAt (${bumped.nextAttemptAt}) >= failureAt+2000 (${failureAt + 2000}), startedAt=${startedAt}`,
    );
  }));

test('drainPendingCloses drains >16 entries on late recovery without stranding and avoids cascading handoffs on persistent failure', async () =>
  withHome(async () => {
    const base = Date.now();
    for (let i = 0; i < 24; i++) {
      await enqueuePendingClose(
        {
          host: 'claude',
          wireHost: 'claude-code',
          thread: `thread-late-${i}`,
          before: 1_700_001_000_000 + i,
          marks: [],
          queuedAt: base + i,
          nextAttemptAt: base + 60_000,
        },
        base + i,
      );
    }
    // Fail during the first delay (16 entries), then recover on the LAST delay: all 24 must drain.
    let calls = 0;
    const resolved = new Set();
    globalThis.fetch = async (_url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      if (calls <= 16) return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
      resolved.add(body.thread);
      return Response.json({ resolved: 1 });
    };
    let handoffs = 0;
    await drainPendingCloses({
      delaysMs: [5, 5],
      maxDurationMs: 5000,
      handoff: () => {
        handoffs++;
      },
    });
    assert.equal(hasPendingCloses(), false, 'all 24 entries must drain on late recovery');
    assert.equal(resolved.size, 24);
    assert.equal(handoffs, 0);

    // Persistent failure with >16 entries: every entry is attempted and no cascading handoff spawns.
    for (let i = 0; i < 24; i++) {
      await enqueuePendingClose(
        {
          host: 'claude',
          wireHost: 'claude-code',
          thread: `thread-fail-${i}`,
          before: 1_700_002_000_000 + i,
          marks: [],
          queuedAt: base + i,
          nextAttemptAt: base + 60_000,
        },
        base + i,
      );
    }
    globalThis.fetch = async () =>
      Response.json({ error: { code: 'unavailable' } }, { status: 503 });
    await drainPendingCloses({
      delaysMs: [5, 5],
      maxDurationMs: 5000,
      handoff: () => {
        handoffs++;
      },
    });
    const remaining = readPendingCloses();
    assert.equal(remaining.length, 24);
    assert.ok(
      remaining.every((entry) => entry.attempts >= 1),
      'every entry must be attempted before stopping',
    );
    assert.equal(handoffs, 0, 'genuinely failing queue must not cascade handoff spawns');
  }));

test('foreground claude closing retry after MarkLockBusyError preserves original eventAt and does not close a newer prompt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-lock-retry-'));
  const configHome = join(root, '.config');
  const gpDir = join(configHome, 'greatping');
  const records = join(root, 'requests.ndjson');
  const priorXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  try {
    mkdirSync(join(gpDir, 'hook-state'), { recursive: true });
    writeFileSync(
      join(gpDir, 'config.json'),
      JSON.stringify({
        ...pairedConfig(DEFAULT_API_URL),
        hostReadiness: { headerSeen: true, ready: true },
      }),
      { mode: 0o600 },
    );
    const secret = 'b'.repeat(43);
    writeFileSync(
      join(gpDir, 'alerts.json'),
      JSON.stringify({
        version: 1,
        secret,
        projectLabels: 'hidden',
        projects: {},
        recent: {},
        applied: {},
        appliedBy: {},
      }),
      { mode: 0o600 },
    );
    writeFileSync(join(gpDir, 'hook-state', 'report.seen'), '');
    writeFileSync(join(gpDir, 'hook-state', 'claude.seen'), '');

    const session = 'sess-lock-retry-claude';
    const thread = threadId('claude-code', session, secret);
    const toolInput = { command: 'echo hi' };
    const rawCorrelation = JSON.stringify(['tool', 'Bash', JSON.stringify(toolInput)]);
    const corr = correlationId('claude-code', session, rawCorrelation, secret);
    const oldAt = Date.now() - 10_000;
    await markOpen('claude', thread, corr, oldAt);
    await markSent('claude', thread, corr, oldAt);

    // Hold the mark lock so the foreground PostToolUse hook hits MarkLockBusyError (5s wait)
    // and hands off a stripped detached retry preserving its original event timestamp.
    let releaseMarkLock;
    const held = withMarkLock(
      'claude',
      thread,
      () =>
        new Promise((done) => {
          releaseMarkLock = done;
        }),
    );
    await new Promise((done) => setTimeout(done, 25));

    const exited = join(root, 'retry-exited');
    const env = {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: configHome,
      NO_UPDATE_NOTIFIER: '1',
      GREATPING_TEST_SERVICE: DEFAULT_API_URL,
      GREATPING_TEST_RECORD: records,
      GREATPING_TEST_HOSTS_READY: '1',
      GREATPING_TEST_OBSERVER_EXIT: exited,
    };
    const payload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: session,
      tool_name: 'Bash',
      tool_input: toolInput,
      // Oversized tool output must be stripped before piping to the detached retry child.
      tool_response: 'x'.repeat(2 * 1024 * 1024),
    });

    const beforeSpawn = Date.now();
    const child = spawn(process.execPath, ['--import', transport, cli, 'hook', 'claude'], {
      cwd: root,
      env,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(payload);
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const afterForeground = Date.now();
    assert.equal(exitCode, 0, stderr);
    assert.equal(stderr, '');

    // While the mark lock is still held (after the foreground hook exited ~5s later),
    // simulate a newer opening of the SAME prompt created at `newerAt > afterForeground`.
    const newerAt = afterForeground + 500;
    const markFile = join(gpDir, 'hook-state', 'claude', thread, corr);
    writeFileSync(markFile, JSON.stringify({ at: newerAt, sent: true }), { mode: 0o600 });

    releaseMarkLock();
    await held;

    // The resolve request is recorded before the retry finishes updating state.
    const waitDeadline = Date.now() + 10_000;
    while (Date.now() < waitDeadline && !existsSync(exited)) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.ok(existsSync(exited), 'detached retry must finish before teardown');
    assert.equal(existsSync(records), true, 'detached retry must send resolve');
    const calls = readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/requests/resolve');
    assert.equal(calls[0].body.correlation, corr);
    // Original foreground hook's eventAt was preserved (strictly earlier than newerAt and well before afterForeground).
    assert.ok(
      calls[0].body.before < afterForeground - 1000 && calls[0].body.before <= beforeSpawn + 2000,
      `expected original eventAt near ${beforeSpawn}, got ${calls[0].body.before} (afterForeground=${afterForeground})`,
    );
    assert.ok(calls[0].body.before < newerAt);
    // The newer prompt mark (opened during the lock wait) must NOT be deleted by the older close!
    const marks = marksOf('claude', thread, corr);
    assert.equal(marks.length, 1);
    assert.equal(marks[0].at, newerAt);
    // Foreground retry must NOT create/touch the native `.order` log.
    assert.equal(latestEvent('claude', thread), null);
  } finally {
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
    rmSync(root, { recursive: true, force: true });
  }
});
