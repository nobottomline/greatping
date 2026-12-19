import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_API_URL } from '../src/config.ts';
import { rememberProjectLabels } from '../src/identity.ts';
import {
  alertReportDue,
  lastAlert,
  markOpen,
  marksOf,
  pruneAlerts,
  recordAlert,
  requestAlertReport,
} from '../src/integrations/state.ts';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const transport = fileURLToPath(new URL('./fixtures/hook-fetch.mjs', import.meta.url));
const stop = { hook_event_name: 'Stop', session_id: 'fixture-session' };

const HOOK_HOSTS = [
  'claude',
  'codex',
  'gemini',
  'qwen',
  'copilot',
  'antigravity',
  'opencode',
  'pi',
  'cursor',
];
/**
 * A computer whose agents have run and alerted before: the hourly report was
 * just sent, and no first hook run queues one of its own. Machine reporting
 * is covered by its own tests.
 */
function settle(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'report.seen'), '');
  for (const host of HOOK_HOSTS) {
    writeFileSync(join(stateDir, `${host}.seen`), '');
    writeFileSync(
      join(stateDir, `${host}.alert.json`),
      JSON.stringify({ at: Date.now(), outcome: 'accepted', problem: null }),
    );
  }
}

function withHook(run) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-hook-runner-'));
  const configHome = join(home, '.config');
  const configDir = join(configHome, 'greatping');
  const records = join(home, 'requests.ndjson');
  mkdirSync(join(configDir, 'hook-state'), { recursive: true });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      apiUrl: DEFAULT_API_URL,
      machineId: 'test-machine',
      machineToken: 'test-token',
      // Every device of the account opens any agent's alerts, unless a test says not.
      hostReadiness: { headerSeen: true, ready: true },
    }),
    { mode: 0o600 },
  );
  // Machine reporting is covered separately; keep this fixture on the alert path.
  settle(join(configDir, 'hook-state'));
  const calls = () =>
    existsSync(records)
      ? readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  const hook = (
    input,
    {
      finished = true,
      entrypoint,
      disable,
      fail = false,
      host = 'claude',
      hookDepth,
      env: extra = {},
    } = {},
  ) => {
    const result = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', host, ...(finished ? ['--finished'] : [])],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: records,
          GREATPING_TEST_HOSTS_READY: '1',
          ...(entrypoint === undefined ? {} : { CLAUDE_CODE_ENTRYPOINT: entrypoint }),
          ...(disable === undefined ? {} : { GREATPING_DISABLE: disable }),
          ...(fail ? { GREATPING_TEST_FETCH_FAIL: '1' } : {}),
          ...(hookDepth ? { COPILOT_HOOK_DEPTH: hookDepth } : {}),
          ...extra,
        },
        input: typeof input === 'string' ? input : JSON.stringify(input),
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.ok(
      calls().every((call) => !call.unexpected),
      'unexpected API call',
    );
    return calls();
  };
  try {
    run(hook, calls, { configDir });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

for (const entrypoint of [undefined, 'cli', 'sdk-ts', 'sdk-py', 'sdk-cli', 'custom-host']) {
  test(`explicit finished alerts work with entrypoint ${entrypoint ?? '(unset)'}`, () => {
    withHook((hook) => {
      const calls = hook({ ...stop, last_assistant_message: 'private reply' }, { entrypoint });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].path, '/v1/requests');
      assert.equal(calls[0].entrypoint, entrypoint ?? null);
      assert.equal(calls[0].body.kind, 'attention');
      assert.equal(calls[0].body.host, 'claude-code');
      assert.equal(calls[0].body.reason, 'finished');
      // Without a project label an attention alert has no content to seal.
      assert.equal(calls[0].body.envelope, undefined);
      assert.ok(calls[0].body.thread);
      assert.ok(!JSON.stringify(calls).includes('private reply'));
      assert.ok(!JSON.stringify(calls).includes(stop.session_id));
    });
  });
}

test('SDK completion alerts remain opt-in and support a session opt-out', () => {
  for (const options of [{ finished: false }, { disable: '1' }, { disable: 'true' }]) {
    withHook((hook) => assert.deepEqual(hook(stop, { entrypoint: 'sdk-ts', ...options }), []));
  }
  withHook((hook) => assert.equal(hook(stop, { entrypoint: 'sdk-ts', disable: '0' }).length, 1));
});

test('SDK hooks resolve completion alerts when the next prompt arrives', () => {
  withHook((hook) => {
    const [opened] = hook(stop, { entrypoint: 'sdk-ts' });
    const calls = hook(
      { hook_event_name: 'UserPromptSubmit', session_id: stop.session_id },
      { entrypoint: 'sdk-ts' },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, '/v1/requests/resolve');
    // The thread, dated by the next prompt's hook: the alerts reported before it.
    assert.deepEqual(calls[1].body, {
      host: 'claude-code',
      thread: opened.body.thread,
      before: calls[1].body.before,
    });
    assert.ok(calls[1].body.before > opened.body.at);
  });
});

test('a recursive Stop resolves the SDK alert without opening another', () => {
  withHook((hook) => {
    const [opened] = hook(stop, { entrypoint: 'sdk-ts' });
    const calls = hook({ ...stop, stop_hook_active: true }, { entrypoint: 'sdk-ts' });
    // The whole thread once, dated by this hook: the turn's alert closes.
    assert.equal(calls.length, 2);
    const { thread, at } = opened.body;
    assert.equal(calls[1].path, '/v1/requests/resolve');
    assert.deepEqual(calls[1].body, { host: 'claude-code', thread, before: calls[1].body.before });
    assert.ok(calls[1].body.before > at);
  });
});

test("Claude Code hooks that Copilot CLI runs from a repository's .claude settings alert nothing", () => {
  withHook((hook) => {
    assert.deepEqual(hook(stop, { hookDepth: '1' }), []);
    assert.equal(hook(stop).length, 1);
  });
});

test('runs an autonomous agent drives alert nothing; a person at its TUI keeps alerts', () => {
  withHook((hook, _calls, { configDir }) => {
    rmSync(join(configDir, 'hook-state', 'claude.seen'));
    const permission = {
      session_id: 'driven-session',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'deploy' },
    };
    assert.equal(hook(stop, { env: { OPENCLAW_SHELL: 'exec' } }).length, 0);
    assert.equal(hook(permission, { env: { HERMES_SESSION_PLATFORM: 'telegram' } }).length, 0);
    const drops = JSON.parse(
      readFileSync(join(configDir, 'hook-state', 'attribution.seen'), 'utf8'),
    );
    assert.deepEqual(drops.map((drop) => [drop.handler, drop.host, drop.rule]).sort(), [
      ['claude', 'hermes', 'driver'],
      ['claude', 'openclaw', 'driver'],
    ]);
    // A driven run never counts as Claude Code's heartbeat.
    assert.equal(existsSync(join(configDir, 'hook-state', 'claude.seen')), false);
    const calls = hook(stop, { env: { OPENCLAW_SHELL: 'tui-local' } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.reason, 'finished');
  });
});

test('Claude Code hooks Cursor imports neither alert nor count as Claude Code runs', () => {
  withHook((hook, _calls, { configDir }) => {
    rmSync(join(configDir, 'hook-state', 'claude.seen'));
    assert.equal(hook({ ...stop, cursor_version: '3.20.1' }).length, 0);
    assert.equal(existsSync(join(configDir, 'hook-state', 'claude.seen')), false);
  });
});

test('hook transport failures remain silent and do not fail Claude', () => {
  withHook((hook) => assert.equal(hook(stop, { entrypoint: 'sdk-ts', fail: true }).length, 1));
});

test('malformed or oversized hook input never reaches the transport', () => {
  withHook((hook) => {
    assert.deepEqual(hook('not JSON'), []);
    assert.deepEqual(hook(JSON.stringify({ ...stop, padding: 'x'.repeat(32 * 1024 * 1024) })), []);
  });
});

test('a permission with large tool input and output still opens and closes its alert', () => {
  withHook((hook) => {
    const tool = {
      session_id: 'fixture-session',
      tool_name: 'Write',
      tool_input: { file_path: '/private/file', content: 'x'.repeat(512 * 1024) },
    };
    const [opened] = hook({ ...tool, hook_event_name: 'PermissionRequest' });
    assert.equal(opened.path, '/v1/requests');
    const calls = hook({
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_response: { output: 'y'.repeat(2 * 1024 * 1024) },
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, '/v1/requests/resolve');
    assert.equal(calls[1].body.correlation, opened.body.correlation);
  });
});

for (const host of ['opencode', 'pi', 'cursor']) {
  test(`${host} reports an issuer mismatch without sending credentials or creating alert marks`, () => {
    withHook((hook, _calls, { configDir }) => {
      const config = join(configDir, 'config.json');
      const saved = {
        apiUrl: 'https://fixture-wrong-issuer.invalid',
        machineId: 'private-machine',
        machineToken: 'private-token',
      };
      writeFileSync(config, JSON.stringify(saved));
      const input =
        host === 'cursor'
          ? {
              hook_event_name: 'stop',
              conversation_id: 'private-conversation',
              status: 'completed',
            }
          : {
              hook_event_name: 'PromptOpen',
              session_id: 'private-session',
              correlation: 'private-id',
              reason: 'question',
            };
      assert.deepEqual(hook(input, { host }), []);
      const attempt = JSON.parse(readFileSync(join(configDir, 'hook-state', `${host}.alert.json`)));
      assert.equal(attempt.outcome, 'failed');
      assert.equal(attempt.problem, 'environment_mismatch');
      assert.equal(existsSync(join(configDir, 'hook-state', host)), false);
      assert.deepEqual(JSON.parse(readFileSync(config)), saved);
      assert.ok(!JSON.stringify(attempt).includes('private'));
    });
  });
}

test('alert diagnostics distinguish transport failure, observed closure and service acceptance', () => {
  withHook((hook, _calls, { configDir }) => {
    const health = join(configDir, 'hook-state/claude.alert.json');
    hook(stop, { fail: true });
    const failed = JSON.parse(readFileSync(health));
    assert.equal(failed.problem, 'network');
    assert.equal(failed.outcome, 'failed');
    hook({ hook_event_name: 'UserPromptSubmit', session_id: stop.session_id });
    assert.deepEqual(
      JSON.parse(readFileSync(health)),
      failed,
      'closure is not proof of sending another alert',
    );
    hook(stop);
    const accepted = JSON.parse(readFileSync(health));
    assert.equal(accepted.outcome, 'accepted');
    assert.equal(accepted.problem, null);
    assert.ok(accepted.at >= failed.at);
  });
});

test('Cursor only alerts for completed stop and resolves the next prompt, with no private content', () => {
  withHook((hook, calls) => {
    const input = {
      hook_event_name: 'stop',
      conversation_id: 'private-conversation',
      workspace_roots: [],
      transcript_path: 'private-transcript',
      user_email: 'private-email',
    };
    for (const status of ['error', 'aborted', undefined])
      assert.deepEqual(hook({ ...input, status }, { host: 'cursor' }), []);
    const [opened] = hook({ ...input, status: 'completed' }, { host: 'cursor' });
    assert.equal(opened.body.host, 'cursor');
    assert.equal(opened.body.reason, 'finished');
    const resolved = hook({ ...input, hook_event_name: 'beforeSubmitPrompt' }, { host: 'cursor' });
    assert.deepEqual(resolved[1].body, {
      host: 'cursor',
      thread: opened.body.thread,
      before: resolved[1].body.before,
    });
    assert.ok(resolved[1].body.before > opened.body.at);
    assert.ok(!JSON.stringify(calls()).includes('private'));
  });
});

test('health diagnostics redact unknown fields, reject unknown categories and survive mark pruning', () => {
  withHook((_hook, _calls, { configDir }) => {
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(configDir, '..');
    try {
      const path = join(configDir, 'hook-state/opencode.alert.json');
      writeFileSync(
        path,
        JSON.stringify({
          at: 1,
          outcome: 'failed',
          problem: 'network',
          details: 'private-payload',
        }),
      );
      assert.deepEqual(lastAlert('opencode'), { at: 1, outcome: 'failed', problem: 'network' });
      // Exercise the actual CLI entrypoint too, including an installed archive.
      mkdirSync(join(configDir, '..', 'opencode'));
      const bin = join(configDir, '..', '..', 'bin');
      const windows = process.platform === 'win32';
      mkdirSync(bin);
      writeFileSync(
        join(bin, windows ? 'opencode.cmd' : 'opencode'),
        windows ? '@echo 1.17.0\r\n' : '#!/bin/sh\nprintf "1.17.0\\n"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({
          apiUrl: 'https://fixture-wrong-issuer.invalid',
          machineId: 'test-machine',
          machineToken: 'test-token',
        }),
      );
      const status = spawnSync(process.execPath, [cli, 'status', '--json'], {
        env: {
          PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
          HOME: join(configDir, '..', '..'),
          USERPROFILE: join(configDir, '..', '..'),
          XDG_CONFIG_HOME: join(configDir, '..'),
        },
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(status.status, 1, status.stderr);
      assert.deepEqual(
        JSON.parse(status.stdout).plugins.find((p) => p.id === 'opencode').lastAlert,
        { at: 1, outcome: 'failed', problem: 'network' },
      );
      assert.ok(!status.stdout.includes('private-payload'));
      pruneAlerts();
      assert.ok(existsSync(path));
      writeFileSync(path, JSON.stringify({ at: 1, outcome: 'failed', problem: 'private-payload' }));
      assert.equal(lastAlert('opencode'), null);
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
    }
  });
});

test('a native batch waits for the hook before it, then handles its events in order', () => {
  const home = mkdtempSync(join(tmpdir(), 'greatping-hook-batch-'));
  try {
    const configHome = join(home, '.config');
    const configDir = join(configHome, 'greatping');
    const records = join(home, 'requests.ndjson');
    mkdirSync(join(configDir, 'hook-state'), { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        apiUrl: DEFAULT_API_URL,
        machineId: 'test-machine',
        machineToken: 'test-token',
      }),
      { mode: 0o600 },
    );
    settle(join(configDir, 'hook-state'));
    const capabilities = spawnSync(process.execPath, [cli, 'adapter-capabilities'], {
      encoding: 'utf8',
    });
    assert.ok(capabilities.stdout.trim().split(',').includes('hook-batch'));
    // Stands in for the hook process that handles the events before the batch.
    const earlier = spawnSync(
      process.execPath,
      [
        '-e',
        "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},1500)'],{detached:true,stdio:'ignore'});c.unref();console.log(c.pid)",
      ],
      { encoding: 'utf8' },
    );
    const pid = earlier.stdout.trim();
    const session = { session_id: 'batch-session', cwd: home };
    const lines = [
      { ...session, hook_event_name: 'PromptOpen', correlation: 'form:1', reason: 'question' },
      'not json',
      { ...session, hook_event_name: 'PromptClose', correlation: 'form:1' },
      { ...session, hook_event_name: 'Finished' },
    ].map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
    const started = Date.now();
    const result = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', 'opencode', '--finished', '--batch', '--after', pid],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: records,
        },
        input: `${lines.join('\n')}\n`,
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Date.now() - started >= 1000, 'the batch waited for the earlier hook');
    const calls = readFileSync(records, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(calls.every((call) => !call.unexpected));
    assert.deepEqual(
      calls.map((call) => [call.path, call.body.reason ?? call.body.correlation ?? null]),
      [
        ['/v1/requests', 'question'],
        ['/v1/requests/resolve', calls[1].body.correlation],
        // Nothing else is open here: the finished turn closes nothing more.
        ['/v1/requests', 'finished'],
      ],
    );
    assert.equal(calls[1].body.correlation, calls[0].body.correlation);
    // Each event of the batch is dated after the one before it.
    assert.ok(calls[0].body.at < calls[1].body.before);
    assert.ok(calls[1].body.before < calls[2].body.at);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a native event older than one already handled for its thread is dropped', () => {
  withHook((hook, calls) => {
    const session = { session_id: 'ordered-session' };
    const options = { host: 'opencode', finished: true };
    // A new run of the session opens a prompt first.
    hook(
      {
        ...session,
        hook_event_name: 'PromptOpen',
        correlation: 'p',
        reason: 'permission',
        at: 3000,
      },
      options,
    );
    // The previous run's finished turn arrives late from its stopped host.
    hook({ ...session, hook_event_name: 'Finished', at: 2000 }, options);
    assert.deepEqual(
      calls().map((call) => [call.path, call.body.reason ?? null]),
      [['/v1/requests', 'permission']],
    );
    // Events from adapters that do not stamp them are handled as before.
    hook({ ...session, hook_event_name: 'Finished' }, options);
    assert.equal(calls().at(-1).body.reason, 'finished');
  });
});

test('a late native event neither closes nor supersedes openings of newer events', () => {
  withHook((hook, calls, { configDir }) => {
    const session = { session_id: 'overlap-session' };
    const options = { host: 'opencode', finished: true };
    // An equal time is a replay, not a newer event.
    hook({ ...session, hook_event_name: 'Started', at: 1000 }, options);
    hook({ ...session, hook_event_name: 'Finished', at: 1000 }, options);
    assert.equal(calls().length, 0);
    hook(
      {
        ...session,
        hook_event_name: 'PromptOpen',
        correlation: 'p',
        reason: 'permission',
        at: 3000,
      },
      options,
    );
    assert.equal(calls().length, 1);
    // The old run's tail passed its order check before this prompt existed
    // and acts only now: forget the order record to replay that interleaving.
    const states = join(configDir, 'hook-state', 'opencode');
    for (const name of readdirSync(states)) if (name.endsWith('.order')) rmSync(join(states, name));
    hook({ ...session, hook_event_name: 'Finished', at: 2000 }, options);
    // Its closing and its finished alert are dated before the newer prompt:
    // the service keeps that prompt's alert and ends the late finished one.
    assert.deepEqual(
      calls()
        .slice(1)
        .map((call) => [call.path, call.body.reason, call.body.at ?? call.body.before]),
      [
        ['/v1/requests/resolve', undefined, 2000],
        ['/v1/requests', 'finished', 2000],
      ],
    );
    // A clock that went back far does not block the thread for good.
    for (const name of readdirSync(states))
      if (name.endsWith('.order'))
        writeFileSync(join(states, name), String(Date.now() + 10 * 60_000));
    hook({ ...session, hook_event_name: 'PromptClose', correlation: 'p', at: 4000 }, options);
    assert.equal(calls().at(-1).path, '/v1/requests/resolve');
  });
});

test('native events of one thread run one at a time across processes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'greatping-hook-lock-'));
  try {
    const configHome = join(home, '.config');
    const configDir = join(configHome, 'greatping');
    const records = join(home, 'requests.ndjson');
    mkdirSync(join(configDir, 'hook-state'), { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        apiUrl: DEFAULT_API_URL,
        machineId: 'test-machine',
        machineToken: 'test-token',
      }),
      { mode: 0o600 },
    );
    settle(join(configDir, 'hook-state'));
    const { spawn } = await import('node:child_process');
    const run = (input, extra = {}) =>
      new Promise((done) => {
        const child = spawn(
          process.execPath,
          ['--import', transport, cli, 'hook', 'opencode', '--finished'],
          {
            cwd: home,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              XDG_CONFIG_HOME: configHome,
              GREATPING_TEST_SERVICE: DEFAULT_API_URL,
              GREATPING_TEST_RECORD: records,
              ...extra,
            },
            stdio: ['pipe', 'ignore', 'ignore'],
          },
        );
        child.on('close', done);
        child.stdin.end(JSON.stringify(input));
      });
    const session = { session_id: 'locked-session' };
    await run({
      ...session,
      hook_event_name: 'PromptOpen',
      correlation: 'a',
      reason: 'question',
      at: 1000,
    });
    // The old run's end, its closes slowed by the network, and the new run's
    // prompt right behind it in another process.
    const tail = run(
      { ...session, hook_event_name: 'Finished', at: 2000 },
      { GREATPING_TEST_RESOLVE_DELAY_MS: '1500' },
    );
    await new Promise((done) => setTimeout(done, 300));
    const prompt = run({
      ...session,
      hook_event_name: 'PromptOpen',
      correlation: 'b',
      reason: 'permission',
      at: 3000,
    });
    await Promise.all([tail, prompt]);
    const calls = readFileSync(records, 'utf8').trim().split('\n').map(JSON.parse);
    const last = calls.at(-1);
    assert.equal(last.path, '/v1/requests');
    assert.equal(last.body.reason, 'permission', 'the new prompt reached the server last');
    assert.ok(calls.every((call) => !call.unexpected));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pruning leaves a fresh thread lock to its holder and sweeps one left behind', () => {
  const home = mkdtempSync(join(tmpdir(), 'greatping-lock-prune-'));
  const before = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = home;
    const host = join(home, 'greatping', 'hook-state', 'opencode');
    const fresh = join(host, 'fresh-thread.lock');
    const old = join(host, 'old-thread.lock');
    mkdirSync(fresh, { recursive: true });
    mkdirSync(old, { recursive: true });
    // Older than any owner can live.
    const past = new Date(Date.now() - 11 * 60_000);
    utimesSync(old, past, past);
    pruneAlerts();
    assert.ok(existsSync(fresh), 'a lock just taken is not swept');
    assert.ok(!existsSync(old), 'an empty lock left behind is swept');
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a Claude permission denied at once (claude -p) never alerts; one left waiting does', async () => {
  const home = mkdtempSync(join(tmpdir(), 'greatping-hook-hold-'));
  try {
    const configHome = join(home, '.config');
    const configDir = join(configHome, 'greatping');
    const records = join(home, 'requests.ndjson');
    mkdirSync(join(configDir, 'hook-state'), { recursive: true });
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({
        apiUrl: DEFAULT_API_URL,
        machineId: 'test-machine',
        machineToken: 'test-token',
      }),
      { mode: 0o600 },
    );
    settle(join(configDir, 'hook-state'));
    const { spawn } = await import('node:child_process');
    const run = (input) =>
      new Promise((done) => {
        const child = spawn(process.execPath, ['--import', transport, cli, 'hook', 'claude'], {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            XDG_CONFIG_HOME: configHome,
            GREATPING_TEST_SERVICE: DEFAULT_API_URL,
            GREATPING_TEST_RECORD: records,
          },
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.on('close', done);
        child.stdin.end(JSON.stringify(input));
      });
    const calls = () =>
      existsSync(records)
        ? readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [];
    const call = { tool_name: 'Bash', tool_input: { command: 'private' } };
    const asked = { session_id: 'held', hook_event_name: 'PermissionRequest', ...call };
    const denied = run(asked);
    await new Promise((done) => setTimeout(done, 300));
    await run({ session_id: 'held', hook_event_name: 'PostToolBatch', tool_calls: [call] });
    await denied;
    assert.deepEqual(calls(), [], 'nothing reached the server');
    await run({ ...asked, tool_input: { command: 'waiting' } });
    assert.deepEqual(
      calls().map((c) => [c.path, c.body.reason]),
      [['/v1/requests', 'permission']],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** Whether someone used this Mac in the last two minutes, as the CLI decides. */
function presentNow() {
  if (process.platform !== 'darwin') return false;
  const out = spawnSync(
    '/usr/sbin/ioreg',
    ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'],
    {
      encoding: 'utf8',
    },
  ).stdout;
  const match = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  return match ? Number(match[1]) / 1e9 < 120 : false;
}

/** A paired fixture home whose hook processes may outlive the hook that started them. */
async function withDetachedHook(run) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-detached-hook-'));
  const configHome = join(home, '.config');
  const records = join(home, 'requests.ndjson');
  mkdirSync(join(configHome, 'greatping', 'hook-state'), { recursive: true });
  writeFileSync(
    join(configHome, 'greatping', 'config.json'),
    JSON.stringify({
      apiUrl: DEFAULT_API_URL,
      machineId: 'test-machine',
      machineToken: 'test-token',
      hostReadiness: { headerSeen: true, ready: true },
    }),
    { mode: 0o600 },
  );
  settle(join(configHome, 'greatping', 'hook-state'));
  const calls = () =>
    existsSync(records)
      ? readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  const hook = (host, input, args = [], env = {}) => {
    const started = Date.now();
    const result = spawnSync(
      process.execPath,
      ['--import', transport, cli, 'hook', host, '--finished', ...args],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: configHome,
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: records,
          GREATPING_TEST_HOSTS_READY: process.env.GREATPING_TEST_HOSTS_READY ?? '1',
          ...env,
        },
        input: JSON.stringify(input),
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    return Date.now() - started;
  };
  const until = async (count, ready = () => true) => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
      if (calls().length >= count && ready()) return calls();
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.fail(`expected ${count} requests, saw ${JSON.stringify(calls())}`);
  };
  try {
    await run(hook, until, calls, { home, configDir: join(configHome, 'greatping') });
  } finally {
    // Let the last detached copy finish writing before the home goes away.
    await new Promise((done) => setTimeout(done, 300));
    rmSync(home, { recursive: true, force: true });
  }
}

function recordedSkills(context, hosts) {
  const assets = hosts.map((host) => {
    const path = join(context.home, `.${host}`, 'skills', 'greatping');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), 'name: greatping');
    return { kind: 'skill', path, host };
  });
  writeFileSync(
    join(context.configDir, 'installation.json'),
    JSON.stringify({ version: 1, assets }),
  );
}

const reportedAttempt = (calls, host) =>
  calls.findLast(({ method }) => method === 'PATCH')?.body.hosts.find(({ id }) => id === host)
    ?.lastAlert;

test('a failure before the alert is sent is recorded as local and reported', async () => {
  await withDetachedHook(async (hook, until, _calls, context) => {
    recordedSkills(context, ['claude']);
    // The thread marks cannot be written: a file stands where their folder goes.
    const state = join(context.configDir, 'hook-state');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'claude'), '');
    hook('claude', { ...stop, session_id: 'blocked' }, [], { GREATPING_TEST_REPORT: '1' });
    const sent = await until(1);
    // Nothing reached the service but the report of the failure.
    assert.equal(sent[0].method, 'PATCH');
    assert.equal(
      sent.some(({ method }) => method === 'POST'),
      false,
    );
    assert.equal(reportedAttempt(sent, 'claude-code').problem, 'local');
  });
});

test('rejected and local alert failures report immediately, once per host per ten minutes', async () => {
  await withDetachedHook(async (hook, until, calls, context) => {
    recordedSkills(context, ['claude', 'qwen']);
    const send = (host, outcome, session) =>
      hook(host, { ...stop, session_id: session }, [], {
        GREATPING_TEST_REPORT: '1',
        GREATPING_TEST_ALERT_OUTCOME: outcome,
      });
    send('claude', 'rejected', 'reject-first');
    const first = await until(3);
    assert.deepEqual(
      first.map(({ method }) => method),
      ['POST', 'PATCH', 'GET'],
    );
    assert.notEqual(first[0].pid, first[1].pid, 'the synchronous Stop hook must not report itself');
    assert.equal(reportedAttempt(first, 'claude-code').problem, 'rejected');

    send('claude', 'local', 'reject-second');
    assert.equal(calls().filter(({ method }) => method === 'PATCH').length, 1);

    // Qwen is already detached and has its own slot despite Claude's cooldown.
    send('qwen', 'local', 'qwen-local');
    const second = await until(7);
    assert.equal(second.filter(({ method }) => method === 'PATCH').length, 2);
    assert.equal(reportedAttempt(second, 'qwen-code').problem, 'local');

    send('claude', 'accepted', 'recovered');
    const state = join(context.configDir, 'hook-state');
    const pending = join(state, 'claude.alert-report.pending.seen');
    assert.equal(existsSync(pending), true);
    assert.equal(calls().filter(({ method }) => method === 'PATCH').length, 2);

    const old = new Date(Date.now() - 601_000);
    utimesSync(join(state, 'claude.alert-report.seen'), old, old);
    hook('claude', { hook_event_name: 'UnrecognizedHook' }, [], { GREATPING_TEST_REPORT: '1' });
    const confirmed = join(state, 'claude.alert-report.confirmed.seen');
    const recovered = await until(
      10,
      () => readFileSync(confirmed, 'utf8') === readFileSync(pending, 'utf8'),
    );
    assert.equal(reportedAttempt(recovered, 'claude-code').outcome, 'accepted');
    assert.equal(reportedAttempt(recovered, 'claude-code').problem, null);
    send('claude', 'accepted', 'still-accepted');
    assert.equal(calls().filter(({ method }) => method === 'PATCH').length, 3);
  });
});

test('concurrent pruning preserves a pending report before its atomic rename', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-alert-marker-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const state = join(root, 'greatping', 'hook-state');
  mkdirSync(state, { recursive: true });
  const stale = join(state, 'leftover.alert-report.tmp');
  writeFileSync(stale, '');
  const old = new Date(1_000_000);
  utimesSync(stale, old, old);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (/\.alert-report\..+\.tmp$/.test(from)) pruneAlerts();
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    requestAlertReport('claude');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(existsSync(stale), false);
  assert.equal(alertReportDue('claude', 600_000), true);
});

test('pruning keeps writes other processes have in progress and sweeps only old temporaries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-prune-temp-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const state = join(root, 'greatping', 'hook-state');
  mkdirSync(state, { recursive: true });
  // Attribution diagnostics and the refused-times note write through such temporaries.
  const fresh = join(state, 'attribution.seen.0b1c.tmp');
  const old = join(state, 'dated-times-refused.seen.9f2e.tmp');
  writeFileSync(fresh, '[]');
  writeFileSync(old, '{}');
  const then = new Date(1_000_000);
  utimesSync(old, then, then);
  pruneAlerts();
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(old), false);
});

test('pruning leaves a thread folder alone while a hook writes its first mark', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-mark-prune-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const host = join(root, 'greatping', 'hook-state', 'claude');
  const thread = join(host, 'thread-a');
  const write = fs.writeFileSync;
  let prunes = 0;
  const mock = t.mock.method(fs, 'writeFileSync', (path, ...rest) => {
    // Two prunes find the new folder still empty, one after the other.
    if (dirname(String(path)) === thread && prunes === 0) {
      prunes++;
      pruneAlerts();
      pruneAlerts();
      assert.equal(existsSync(thread), true, 'the marks lock is held');
    }
    return write(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await markOpen('claude', 'thread-a', 'prompt-a', 1000), {
      at: 1000,
      sent: false,
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    marksOf('claude', 'thread-a').map((mark) => mark.at),
    [1000],
  );
  // Once nobody holds the lock, an empty thread folder is removed.
  mkdirSync(join(host, 'thread-b'));
  mkdirSync(join(host, 'thread-b.closed'));
  pruneAlerts();
  assert.equal(existsSync(join(host, 'thread-b')), false);
  assert.equal(existsSync(join(host, 'thread-b.closed')), false);
  assert.equal(existsSync(join(host, 'thread-b.marks.lock')), false);
});

test('a failed write of the alert settings leaves no copy of their secret behind', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-settings-write-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  rememberProjectLabels('folder');
  const rename = fs.renameSync;
  let attempted = false;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!String(to).endsWith('alerts.json')) return rename(from, to);
    attempted = true;
    throw Object.assign(new Error('Synthetic rename failure'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => rememberProjectLabels('hidden'), /Synthetic rename failure/);
    assert.equal(attempted, true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const dir = join(root, 'greatping');
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith('alerts.json.')),
    [],
  );
});

test('hooks a host changed during setup stay recognized with the launcher they run', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-hook-rollback-'));
  const previous = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const { HOSTS, installHooks } = await import('../src/integrations/host-hooks.ts');
  const { ownedAssets } = await import('../src/integrations/ownership.ts');
  const settings = HOSTS.claude.settingsPath();
  mkdirSync(join(root, 'claude'), { recursive: true });
  writeFileSync(settings, '{}');
  // A development launcher only the journal identifies as GreatPing's.
  const custom = { command: process.execPath, args: [join(root, 'dev', 'greatping.js')] };
  installHooks(HOSTS.claude, custom, true);
  const launcher = () => ownedAssets().find((asset) => asset.path === settings)?.launcher;
  assert.deepEqual(launcher(), custom);
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, 'writeFileSync', (path, ...rest) => {
    // Claude Code saves its settings while GreatPing writes them.
    if (String(path).startsWith(`${settings}.`) && String(path).endsWith('.tmp'))
      write(settings, `${fs.readFileSync(settings, 'utf8')}\n`);
    return write(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const next = { command: process.execPath, args: [join(root, 'next', 'greatping.js')] };
    assert.throws(() => installHooks(HOSTS.claude, next, true), /changed/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(launcher(), custom);
  assert.match(readFileSync(settings, 'utf8'), /dev[\\/]greatping\.js/);
});

test('a thread folder an older CLI prunes without the lock is made again for the mark', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-old-prune-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const thread = join(root, 'greatping', 'hook-state', 'claude', 'thread-old');
  const write = fs.writeFileSync;
  let removed = 0;
  const mock = t.mock.method(fs, 'writeFileSync', (path, ...rest) => {
    // A 0.5 release's pruning: the empty folder goes, whatever lock is held.
    if (dirname(String(path)) === thread && removed++ === 0) fs.rmdirSync(thread);
    return write(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await markOpen('claude', 'thread-old', 'prompt-a', 1000), {
      at: 1000,
      sent: false,
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(removed, 2);
  assert.deepEqual(
    marksOf('claude', 'thread-old').map((mark) => mark.at),
    [1000],
  );
});

test('concurrent pruning preserves an alert attempt before its atomic rename', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-alert-attempt-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (/\.alert\.json\.[^.]+\.tmp$/.test(from)) pruneAlerts();
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    recordAlert('codex', 'timeout');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(lastAlert('codex')?.problem, 'timeout');
});

test('the hourly report of a synchronous Stop hook is sent by a detached copy', async () => {
  await withDetachedHook(async (hook, until, _calls, context) => {
    recordedSkills(context, ['claude']);
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(context.configDir, 'hook-state', 'report.seen'), old, old);
    hook('claude', { ...stop, session_id: 'hourly' }, [], { GREATPING_TEST_REPORT: '1' });
    const sent = await until(3);
    assert.deepEqual(
      sent.map(({ method }) => method),
      ['POST', 'PATCH', 'GET'],
    );
    assert.notEqual(sent[0].pid, sent[1].pid, 'Claude Code waits for this hook: no report in it');
  });
});

test('a failed expedited PATCH leaves the report queued for another hook', async () => {
  await withDetachedHook(async (hook, until, calls, context) => {
    recordedSkills(context, ['claude']);
    const state = join(context.configDir, 'hook-state');
    const pending = join(state, 'claude.alert-report.pending.seen');
    const confirmed = join(state, 'claude.alert-report.confirmed.seen');
    hook('claude', stop, [], {
      GREATPING_TEST_REPORT: '1',
      GREATPING_TEST_ALERT_OUTCOME: 'rejected',
      GREATPING_TEST_REPORT_FAIL: '1',
    });
    assert.deepEqual(
      (await until(2)).map(({ method }) => method),
      ['POST', 'PATCH'],
    );
    assert.equal(existsSync(pending), true);
    assert.equal(existsSync(confirmed), false);
    const noop = () =>
      hook('claude', { hook_event_name: 'UnrecognizedHook' }, [], { GREATPING_TEST_REPORT: '1' });
    noop();
    assert.equal(calls().length, 2);

    const old = new Date(Date.now() - 601_000);
    utimesSync(join(state, 'claude.alert-report.seen'), old, old);
    noop();
    await until(4, () => existsSync(confirmed));
    assert.equal(readFileSync(confirmed, 'utf8'), readFileSync(pending, 'utf8'));
    noop();
    assert.equal(calls().length, 4);
  });
});

const reportedHost = (calls, host) =>
  calls.findLast(({ method }) => method === 'PATCH')?.body.hosts.find(({ id }) => id === host);

test('a host’s first accepted alert sends no report of its own: the service fills it in', async () => {
  await withDetachedHook(async (hook, until, calls, context) => {
    recordedSkills(context, ['qwen']);
    rmSync(join(context.configDir, 'hook-state', 'qwen.alert.json'));
    hook('qwen', { ...stop, session_id: 'first' }, [], {
      GREATPING_TEST_REPORT: '1',
      GREATPING_TEST_ALERT_OUTCOME: 'accepted',
    });
    await until(1);
    await new Promise((done) => setTimeout(done, 500));
    assert.deepEqual(
      calls().map(({ method }) => method),
      ['POST'],
    );
  });
});

test('a host’s first hook run here reports, so devices stop saying it never ran', async () => {
  await withDetachedHook(async (hook, until, calls, context) => {
    recordedSkills(context, ['claude']);
    const state = join(context.configDir, 'hook-state');
    rmSync(join(state, 'claude.seen'));
    const idle = () =>
      hook('claude', { hook_event_name: 'UnrecognizedHook' }, [], { GREATPING_TEST_REPORT: '1' });
    idle();
    const [report] = await until(1);
    assert.equal(report.method, 'PATCH');
    assert.equal(typeof reportedHost([report], 'claude-code').lastHookAt, 'number');
    // Later runs wait for the hourly report.
    idle();
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(calls().filter(({ method }) => method === 'PATCH').length, 1);
  });
});

test('an unpaired computer queues no first-run report', async () => {
  await withDetachedHook(async (hook, _until, calls, context) => {
    recordedSkills(context, ['qwen']);
    const state = join(context.configDir, 'hook-state');
    rmSync(join(state, 'qwen.seen'));
    // Hooks stay installed after `greatping logout`.
    const configPath = join(context.configDir, 'config.json');
    const { machineToken: _token, ...unpaired } = JSON.parse(readFileSync(configPath, 'utf8'));
    writeFileSync(configPath, JSON.stringify(unpaired));
    hook('qwen', { hook_event_name: 'PreCompress', session_id: 'q' }, [], {
      GREATPING_TEST_REPORT: '1',
    });
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(existsSync(join(state, 'qwen.seen')), true);
    assert.equal(existsSync(join(state, 'qwen.alert-report.pending.seen')), false);
    assert.equal(calls().length, 0);
  });
});

test('transient and pairing alert failures do not trigger an expedited report', async () => {
  await withDetachedHook(async (hook, until, calls, context) => {
    recordedSkills(context, ['claude']);
    const state = join(context.configDir, 'hook-state');
    const stamp = join(state, 'claude.alert-report.seen');
    const send = (outcome) =>
      hook('claude', { ...stop, session_id: outcome }, [], {
        GREATPING_TEST_REPORT: '1',
        GREATPING_TEST_ALERT_OUTCOME: outcome,
      });
    for (const outcome of ['network', 'timeout', 'rate_limited', 'service', 'revoked']) {
      send(outcome);
      assert.equal(existsSync(stamp), false, outcome);
      const attempt = JSON.parse(readFileSync(join(state, 'claude.alert.json'), 'utf8'));
      assert.equal(attempt.problem, outcome);
    }
    assert.equal(calls().length, 5);
    // An earlier network-class failure was not reported, but the next
    // accepted alert still publishes the recovery while the hour is not due.
    send('accepted');
    assert.equal(reportedAttempt(await until(8), 'claude-code').outcome, 'accepted');

    const configPath = join(context.configDir, 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    rmSync(stamp);
    const { machineToken: _token, ...unpaired } = config;
    writeFileSync(configPath, JSON.stringify(unpaired));
    send('unpaired');
    assert.equal(existsSync(stamp), false);
    writeFileSync(
      configPath,
      JSON.stringify({ ...config, apiUrl: 'https://wrong-issuer.invalid' }),
    );
    send('environment_mismatch');
    assert.equal(existsSync(stamp), false);
    assert.equal(calls().length, 8);
  });
});

test('an agent the account cannot open yet alerts as other, and closes under the host it went out as', async () => {
  await withDetachedHook(async (hook, until) => {
    const ask = (command) => ({
      hook_event_name: 'PermissionRequest',
      session_id: 'pinned',
      tool_name: 'run_shell_command',
      tool_input: { command },
    });
    hook('qwen', ask('first'));
    const [first] = await until(1);
    assert.equal(first.body.host, 'qwen-code');
    // A device that cannot open Qwen Code's alerts joins: the service refuses
    // the host, and the prompt goes out again as `other`, keeping Qwen Code's ids.
    const refused = { GREATPING_TEST_HOSTS_READY: '0', GREATPING_TEST_REFUSE_HOSTS: 'qwen-code' };
    hook('qwen', ask('second'), [], refused);
    const [, retry, second] = await until(3);
    assert.deepEqual(
      [retry.path, retry.body.host, second.path, second.body.host],
      ['/v1/requests', 'qwen-code', '/v1/requests', 'other'],
    );
    assert.equal(second.body.thread, first.body.thread);
    assert.equal(second.body.correlation, retry.body.correlation);
    // The turn's end closes the thread under each host its alerts went out as.
    hook('qwen', { hook_event_name: 'Stop', session_id: 'pinned' }, ['--finished'], refused);
    const closings = (await until(5))
      .slice(3)
      .filter((call) => call.path === '/v1/requests/resolve');
    assert.deepEqual(closings.map((call) => call.body.host).sort(), ['other', 'qwen-code']);
    assert.ok(closings.every((call) => call.body.thread === first.body.thread));
    // A new thread goes out as `other` from the start now that the service said so.
    hook('qwen', { ...ask('third'), session_id: 'fresh' }, [], refused);
    const third = (await until(7)).find(
      (call) => call.path === '/v1/requests' && call.body.thread !== first.body.thread,
    );
    assert.equal(third.body.host, 'other');
  });
});

test('Devin closes the alerts its session opened earlier as Claude Code', async () => {
  await withDetachedHook(async (hook, until, records) => {
    const waitFor = async (predicate) => {
      for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        if (records().some(predicate)) return;
        await new Promise((done) => setTimeout(done, 50));
      }
      throw new Error(`Timed out: ${JSON.stringify(records())}`);
    };
    const session = 'devin-session';
    // An older setup: Devin ran a shell-form Claude Code hook for its turn.
    hook('claude', {
      hook_event_name: 'PermissionRequest',
      session_id: session,
      tool_name: 'exec',
      tool_input: { command: 'deploy' },
    });
    const [legacy] = await until(1);
    assert.equal(legacy.body.host, 'claude-code');
    // Devin's own hooks now report the turn's end.
    hook('devin', { hook_event_name: 'Stop', session_id: session }, ['--finished']);
    const calls = await until(3);
    const closing = calls.find(
      (call) =>
        call.path === '/v1/requests/resolve' &&
        call.body.host === 'claude-code' &&
        call.body.thread === legacy.body.thread,
    );
    assert.ok(closing, JSON.stringify(calls));
    assert.ok(calls.some((call) => call.body?.host === 'devin' && call.body.reason === 'finished'));

    // A failed create of Devin's own alert still closes the older ones.
    const other = 'devin-session-2';
    hook('claude', {
      hook_event_name: 'PermissionRequest',
      session_id: other,
      tool_name: 'exec',
      tool_input: { command: 'build' },
    });
    await waitFor(
      (call) =>
        call.body?.host === 'claude-code' &&
        call.body.reason === 'permission' &&
        call.body.thread !== legacy.body.thread,
    );
    const opened = records().find(
      (call) =>
        call.body?.host === 'claude-code' &&
        call.body.reason === 'permission' &&
        call.body.thread !== legacy.body.thread,
    );
    hook('devin', { hook_event_name: 'Stop', session_id: other }, ['--finished'], {
      GREATPING_TEST_ALERT_OUTCOME: 'service',
    });
    await waitFor(
      (call) =>
        call.path === '/v1/requests/resolve' &&
        call.body.host === 'claude-code' &&
        call.body.thread === opened.body.thread,
    );
  });
});

test('Qwen Code and Copilot CLI hooks return at once and deliver from a detached copy', async () => {
  await withDetachedHook(async (hook, until, calls) => {
    // The 1.5 s hold of a prompt runs in the copy, not in the host's hook.
    const call = { tool_name: 'run_shell_command', tool_input: { command: 'private' } };
    assert.ok(
      hook('qwen', { hook_event_name: 'PermissionRequest', session_id: 'q', ...call }) < 1500,
    );
    const [opened] = await until(1);
    assert.equal(opened.body.host, 'qwen-code');
    assert.equal(opened.body.reason, 'permission');
    hook('qwen', {
      hook_event_name: 'PostToolBatch',
      session_id: 'q',
      tool_calls: [{ ...call, status: 'cancelled' }],
    });
    const [, closed] = await until(2);
    assert.equal(closed.path, '/v1/requests/resolve');
    assert.equal(closed.body.correlation, opened.body.correlation);

    // Copilot names the event on the command line; its payload does not.
    hook('copilot', { sessionId: 'c', notification_type: 'permission_prompt' }, [
      '--event',
      'notification',
    ]);
    const permission = (await until(3))[2];
    assert.equal(permission.body.host, 'copilot');
    assert.equal(permission.body.reason, 'permission');
    hook('copilot', { sessionId: 'c', toolName: 'bash' }, ['--event', 'postToolUse']);
    // A tool result closes the thread's prompts as of its time.
    const prompts = (await until(4))[3].body;
    assert.equal(prompts.thread, permission.body.thread);
    assert.equal(prompts.prompts, true);
    assert.ok(prompts.before > permission.body.at);
    hook('copilot', { sessionId: 'c', stopReason: 'end_turn' }, ['--event', 'agentStop']);
    // No thread-wide sweep: a detached copy cannot know nothing newer waits.
    const finished = (await until(5)).find((c) => c.body.reason === 'finished');
    assert.equal(finished.body.host, 'copilot');
    // A `-p` session ends right after each turn: the turn's finished alert
    // stays unless someone is at the computer.
    const present = presentNow();
    hook('copilot', { sessionId: 'c', reason: 'complete' }, ['--event', 'sessionEnd']);
    await new Promise((done) => setTimeout(done, 1500));
    // With nobody there, its prompts close now and the turn's alert only if
    // it ended 5 s earlier: the alert, dated just before, stays.
    const ends = calls().slice(5);
    assert.equal(ends.length, present ? 1 : 2);
    if (!present) assert.ok(ends.some((c) => c.body.before <= finished.body.at));
    assert.ok(calls().every((c) => !c.unexpected));
    const sent = JSON.stringify(calls());
    for (const secret of ['private', '"q"', '"c"']) assert.ok(!sent.includes(secret));
  });
});

test('a detached hook handled after a later event never closes what that event opened', async () => {
  await withDetachedHook(async (hook, until, calls) => {
    const now = Date.now();
    // A fast `-p` turn: the copy for its prompt runs after the turn's end.
    hook('copilot', { sessionId: 'c', timestamp: now }, ['--event', 'agentStop']);
    const [finished] = await until(1);
    assert.equal(finished.body.reason, 'finished');
    hook('copilot', { sessionId: 'c', prompt: 'private', timestamp: now - 1000 }, [
      '--event',
      'userPromptSubmitted',
    ]);
    hook('qwen', {
      hook_event_name: 'Stop',
      session_id: 'q',
      timestamp: new Date(now).toISOString(),
    });
    await until(2);
    hook('qwen', {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'q',
      timestamp: new Date(now - 1000).toISOString(),
    });
    await new Promise((done) => setTimeout(done, 1500));
    // The late prompts' closings are dated before the turn ends they follow:
    // the service keeps those alerts.
    assert.deepEqual(
      calls()
        .filter((call) => call.path === '/v1/requests')
        .map((call) => call.body.reason),
      ['finished', 'finished'],
    );
    const ends = calls().filter((call) => call.body.reason === 'finished');
    for (const close of calls().filter((call) => call.path === '/v1/requests/resolve'))
      assert.ok(
        ends.every(
          (end) => end.body.thread !== close.body.thread || close.body.before < end.body.at,
        ),
      );
    const seenBefore = calls().length;
    // `copilot -p` reports a prompt it denies 10 ms later, then ends the
    // turn; whichever copy runs first, nothing alerts for that prompt.
    hook(
      'copilot',
      { sessionId: 'c', notification_type: 'permission_prompt', timestamp: now - 30 },
      ['--event', 'notification'],
    );
    // A dialog answered so fast that its close is handled before its opening.
    const call = { tool_name: 'run_shell_command', tool_input: { command: 'private' } };
    hook('qwen', {
      hook_event_name: 'PostToolBatch',
      session_id: 'q2',
      tool_calls: [call],
      timestamp: new Date(now).toISOString(),
    });
    await new Promise((done) => setTimeout(done, 500));
    hook('qwen', {
      hook_event_name: 'PermissionRequest',
      session_id: 'q2',
      ...call,
      timestamp: new Date(now - 200).toISOString(),
    });
    await new Promise((done) => setTimeout(done, 2500));
    assert.equal(calls().length, seenBefore);
    // `-p`: the session's end right after the turn, handled before the turn's
    // end, closes prompts only while nobody is at the computer; the finished
    // alert then still goes out, as it would had the turn's end come first.
    const present = presentNow();
    hook('copilot', { sessionId: 'c3', reason: 'complete', timestamp: now + 5 }, [
      '--event',
      'sessionEnd',
    ]);
    await new Promise((done) => setTimeout(done, 500));
    hook('copilot', { sessionId: 'c3', timestamp: now }, ['--event', 'agentStop']);
    let index = seenBefore;
    if (!present) {
      const ended = (await until(seenBefore + 1))[seenBefore];
      assert.equal(ended.body.reason, 'finished');
      assert.notEqual(ended.body.thread, finished.body.thread);
      index = seenBefore + 1;
    } else {
      await new Promise((done) => setTimeout(done, 2000));
      assert.equal(
        calls().length,
        seenBefore,
        'with someone at the computer, nothing for the ended run',
      );
    }
    // The next prompt, later than the turn's end, closes it.
    hook('copilot', { sessionId: 'c', timestamp: Date.now() }, ['--event', 'userPromptSubmitted']);
    const closed = (await until(index + 1))[index];
    assert.equal(closed.path, '/v1/requests/resolve');
    // The thread, as of the prompt: the turn's alert was reported before it.
    assert.equal(closed.body.thread, finished.body.thread);
    assert.ok(closed.body.before > finished.body.at);
  });
});

test('two handlers of one turn end, dated alike, never close each other’s finished alert', async () => {
  await withDetachedHook(async (hook, until, calls) => {
    const t = Date.now() - 60_000;
    hook('copilot', { sessionId: 'twice', notification_type: 'permission_prompt', timestamp: t }, [
      '--event',
      'notification',
    ]);
    await until(1);
    // The same agentStop, handled by two installed hooks in two processes.
    const stop = { sessionId: 'twice', timestamp: t + 1000 };
    hook('copilot', stop, ['--event', 'agentStop']);
    hook('copilot', stop, ['--event', 'agentStop']);
    await new Promise((done) => setTimeout(done, 3000));
    const finished = calls().filter((c) => c.body.reason === 'finished');
    assert.ok(finished.length >= 1, 'the turn alerts');
    assert.ok(finished.every((c) => c.body.at === t + 1000));
    assert.equal(new Set(finished.map((c) => c.body.correlation)).size, 1);
    // Their closings are dated by the same event: the service keeps an alert
    // reported at that very time (apps/api/src/lib/closings.ts).
    const closings = calls().filter((c) => c.path === '/v1/requests/resolve');
    assert.ok(closings.every((c) => c.body.before === t + 1000));
  });
});

test('a detached profile hook preserves the time of its original process', async () => {
  await withDetachedHook(async (hook, until) => {
    const at = Date.now() - 10_000;
    hook(
      'vibe',
      {
        hook_event_name: 'notification',
        session_id: 'dated-profile',
        timestamp: at,
        steps: [{ op: 'notify', correlation: 'tool-digest', reason: 'permission' }],
      },
      ['--detached'],
    );
    const [opening] = await until(1);
    assert.equal(opening.body.at, at);
  });
});

test('a Qwen Code call asked again while open reuses its alert; asked after its completion, it alerts anew', async () => {
  await withDetachedHook(async (hook, until) => {
    const now = Date.now();
    const call = { tool_name: 'run_shell_command', tool_input: { command: 'private' } };
    const event = (hook_event_name, ago) => ({
      hook_event_name,
      session_id: 'q',
      ...call,
      timestamp: new Date(now - ago).toISOString(),
    });
    hook('qwen', event('PermissionRequest', 6000));
    const [first] = await until(1);
    assert.equal(first.path, '/v1/requests');
    // The host asks again while the first is open: the same alert.
    hook('qwen', event('PermissionRequest', 5000));
    const [, again] = await until(2);
    assert.equal(again.path, '/v1/requests');
    assert.equal(again.body.correlation, first.body.correlation);
    hook('qwen', event('PostToolUse', 4000));
    const [, , closed] = await until(3);
    assert.equal(closed.path, '/v1/requests/resolve');
    assert.equal(closed.body.correlation, first.body.correlation);
    // Asked after its completion: a new alert, which a late copy of the
    // first completion never closes.
    hook('qwen', event('PermissionRequest', 3000));
    const [, , , second] = await until(4);
    assert.equal(second.path, '/v1/requests');
    hook('qwen', event('PostToolUse', 2000));
    const [, , , , closedSecond] = await until(5);
    assert.equal(closedSecond.path, '/v1/requests/resolve');
  });
});

const geminiEvent = (input, at) => ({
  session_id: 'gemini-session',
  cwd: '/private/project',
  transcript_path: '/private/transcript.json',
  timestamp: new Date(at).toISOString(),
  ...input,
});

test('Gemini CLI hooks return at once; each confirmation alerts and a completed call closes it', async () => {
  await withDetachedHook(async (hook, until) => {
    const t = Date.now() - 60_000;
    // A call that never asked: nothing to close.
    hook('gemini', geminiEvent({ hook_event_name: 'AfterTool', tool_name: 'read_file' }, t));
    const took = hook(
      'gemini',
      geminiEvent(
        {
          hook_event_name: 'Notification',
          notification_type: 'ToolPermission',
          message: 'Tool Shell requires execution',
          details: { type: 'exec', title: 'Confirm Shell Command', command: 'private-command' },
        },
        t + 1000,
      ),
    );
    // Held 1.5 s by the detached copy, never by the hook Gemini waits for.
    assert.ok(took < 1500, `the hook returned after ${took} ms`);
    const [opened] = await until(1);
    assert.equal(opened.path, '/v1/requests');
    assert.equal(opened.body.host, 'gemini-cli');
    assert.equal(opened.body.reason, 'permission');
    hook(
      'gemini',
      geminiEvent(
        {
          hook_event_name: 'AfterTool',
          tool_name: 'run_shell_command',
          tool_input: { command: 'private-command' },
          tool_response: { llmContent: 'private-output' },
        },
        t + 5000,
      ),
    );
    const closed = await until(2);
    // The thread's prompts as of the call's result.
    assert.deepEqual(closed[1].body, {
      host: 'gemini-cli',
      thread: opened.body.thread,
      prompts: true,
      before: t + 5000,
    });
    hook(
      'gemini',
      geminiEvent({ hook_event_name: 'AfterAgent', prompt: 'private-prompt' }, t + 9000),
    );
    const all = await until(3);
    assert.equal(all[2].body.reason, 'finished');
    assert.ok(all.every((c) => !c.unexpected));
    const sent = JSON.stringify(all);
    for (const secret of ['private-command', 'private-output', 'private-prompt', 'gemini-session'])
      assert.ok(!sent.includes(secret), `${secret} stayed on the computer`);
  });
});

test('a Gemini CLI confirmation answered before its copy marked it never alerts', async () => {
  await withDetachedHook(async (hook, _until, calls) => {
    const t = Date.now() - 60_000;
    hook(
      'gemini',
      geminiEvent(
        {
          hook_event_name: 'Notification',
          notification_type: 'ToolPermission',
          details: { type: 'exec' },
        },
        t,
      ),
    );
    // The next hook starts at once, before the first copy can have marked anything.
    hook(
      'gemini',
      geminiEvent({ hook_event_name: 'AfterTool', tool_name: 'run_shell_command' }, t + 200),
    );
    await new Promise((done) => setTimeout(done, 4000));
    assert.deepEqual(calls(), [], 'nothing reached the server');
  });
});

test('a Gemini CLI session the user clears right after a finished turn leaves nothing open', async () => {
  await withDetachedHook(async (hook, _until, calls) => {
    const t = Date.now() - 60_000;
    hook('gemini', geminiEvent({ hook_event_name: 'AfterAgent' }, t));
    hook('gemini', geminiEvent({ hook_event_name: 'SessionEnd', reason: 'clear' }, t + 300));
    await new Promise((done) => setTimeout(done, 4000));
    // Whichever copy ran first: no finished alert, or one that was closed.
    const created = calls().filter((c) => c.path === '/v1/requests');
    for (const alert of created)
      assert.ok(
        calls().some(
          (c) =>
            c.path === '/v1/requests/resolve' &&
            c.body.thread === alert.body.thread &&
            (c.body.correlation === alert.body.correlation || !c.body.correlation),
        ),
        JSON.stringify(calls()),
      );
  });
});

/** An Antigravity hook payload (agy 1.5.17), camelCase and without a time. */
const antigravityEvent = (hookEventName, fields = {}) => ({
  conversationId: 'agy-conversation',
  workspacePaths: ['/private-workspace'],
  transcriptPath: '/private-workspace/transcript.jsonl',
  artifactDirectoryPath: '/private-workspace/artifacts',
  modelName: 'gemini-3.1-pro-low',
  lastUserInput: 'private-prompt',
  hookEventName,
  ...fields,
});

test('Antigravity hooks print nothing, return at once and alert from a detached copy', async () => {
  await withDetachedHook(async (hook, until, calls) => {
    const agy = (event, fields) =>
      hook('antigravity', antigravityEvent(event, fields), ['--event', event]);
    const question = {
      id: 'call-1',
      name: 'ask_question',
      args: { questions: [{ question: 'private-question', options: ['a', 'b'] }] },
    };
    // The hook Antigravity waits for returns within a Node start; the 1.5 s
    // hold runs in the copy. The hook itself prints nothing: Antigravity
    // takes any output of a PreToolUse hook as its decision.
    const took = agy('PreToolUse', { toolCall: question, stepIdx: 2 });
    assert.ok(took < 1500, `the hook returned after ${took} ms`);
    const [opened] = await until(1);
    assert.equal(opened.path, '/v1/requests');
    assert.equal(opened.body.host, 'antigravity');
    assert.equal(opened.body.reason, 'question');
    assert.ok(Number.isSafeInteger(opened.body.at), 'dated by the hook’s start');
    agy('PostToolUse', { toolCall: question, stepIdx: 2, error: '' });
    const closed = (await until(2))[1];
    assert.equal(closed.path, '/v1/requests/resolve');
    assert.equal(closed.body.correlation, opened.body.correlation);
    assert.ok(closed.body.before > opened.body.at);
    // The model call after the answer is part of the same turn.
    agy('PreInvocation', { invocationNum: 1, initialNumSteps: 3 });
    agy('Stop', {
      executionNum: 0,
      terminationReason: 'NO_TOOL_CALL',
      error: '',
      fullyIdle: true,
      continuationActive: false,
    });
    const finished = (await until(3))[2];
    assert.equal(finished.body.reason, 'finished');
    assert.equal(finished.body.host, 'antigravity');
    assert.equal(finished.body.thread, opened.body.thread);
    // The user's next message: the first model call of the next execution.
    agy('PreInvocation', { invocationNum: 0, initialNumSteps: 5 });
    const swept = (await until(4))[3];
    assert.equal(swept.path, '/v1/requests/resolve');
    assert.equal(swept.body.thread, finished.body.thread);
    assert.equal(swept.body.correlation, undefined);
    assert.ok(swept.body.before > finished.body.at);
    // A turn that failed on the model: an error alert.
    agy('Stop', { terminationReason: 'ERROR', error: 'private-error', fullyIdle: true });
    const failed = (await until(5)).at(-1);
    assert.equal(failed.body.reason, 'error');
    // Cancelled by the user, or still running in the background: no alert.
    agy('Stop', { terminationReason: 'USER_CANCELED', fullyIdle: true });
    agy('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: false });
    await new Promise((done) => setTimeout(done, 2000));
    assert.equal(
      calls().filter((c) => c.path === '/v1/requests').length,
      3,
      JSON.stringify(calls()),
    );
    assert.ok(calls().every((c) => !c.unexpected));
    const sent = JSON.stringify(calls());
    for (const secret of [
      'private-question',
      'private-prompt',
      'private-workspace',
      'private-error',
      'agy-conversation',
      'call-1',
    ])
      assert.ok(!sent.includes(secret), `${secret} stayed on the computer`);
  });
});

test('an Antigravity question answered within the hold, as agy -p skips it, never alerts', async () => {
  await withDetachedHook(async (hook, _until, calls) => {
    const question = { id: 'call-p', name: 'ask_question', args: { questions: [] } };
    // `agy -p` skips a question at once: both tool hooks within milliseconds.
    hook('antigravity', antigravityEvent('PreToolUse', { toolCall: question }), [
      '--event',
      'PreToolUse',
    ]);
    hook('antigravity', antigravityEvent('PostToolUse', { toolCall: question }), [
      '--event',
      'PostToolUse',
    ]);
    await new Promise((done) => setTimeout(done, 3500));
    assert.deepEqual(calls(), [], 'nothing reached the server');
  });
});

test('an Antigravity payload names its own event when the command does not', async () => {
  await withDetachedHook(async (hook, until) => {
    hook(
      'antigravity',
      antigravityEvent('Stop', { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }),
    );
    const [finished] = await until(1);
    assert.equal(finished.body.reason, 'finished');
    assert.equal(finished.body.host, 'antigravity');
  });
});

test('an Antigravity turn another Stop hook continues alerts at its real end, not before', async () => {
  await withDetachedHook(async (hook, until, calls) => {
    const agy = (event, fields) =>
      hook('antigravity', antigravityEvent(event, fields), ['--event', event]);
    const stop = { terminationReason: 'NO_TOOL_CALL', fullyIdle: true };
    agy('Stop', { ...stop, executionNum: 0, continuationActive: false });
    // The other hook said "continue": the next model call (agy 1.5.17
    // numbers it 1) comes before the stop's alert is sent, which is never.
    agy('PreInvocation', { invocationNum: 1 });
    await new Promise((done) => setTimeout(done, 3500));
    assert.deepEqual(
      calls().filter((c) => c.path === '/v1/requests'),
      [],
      'the early stop sends nothing, also while nobody is at the computer',
    );
    // The continuation's own end alerts, whatever continuationActive says.
    agy('Stop', { ...stop, executionNum: 1, continuationActive: true });
    const [last] = (await until(1)).filter((c) => c.path === '/v1/requests');
    assert.equal(last?.body.reason, 'finished');
    await new Promise((done) => setTimeout(done, 1500));
    assert.ok(
      !calls().some(
        (c) =>
          c.path === '/v1/requests/resolve' &&
          (c.body.correlation === last.body.correlation ||
            (!c.body.correlation && c.body.before > last.body.at)),
      ),
      'the real end stays open',
    );
  });
});
