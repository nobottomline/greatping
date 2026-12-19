import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ask } from '../src/commands/ask.ts';
import { project } from '../src/commands/project.ts';
import { commandLabel, run } from '../src/commands/run.ts';
import { status } from '../src/commands/status.ts';
import { UsageError } from '../src/commands/usage.ts';
import { configDir, configPath, DEFAULT_API_URL, loadConfig, saveConfig } from '../src/config.ts';
import {
  correlationId,
  identityPath,
  loadSettings,
  projectOverrides,
  setProjectOverride,
  threadId,
} from '../src/identity.ts';
import { detectInstallation, managerOutput } from '../src/installation.ts';
import { BUILTIN_NATIVE_HOSTS, NATIVE_HOST_IDS } from '../src/integrations/capabilities.ts';
import { antigravitySteps } from '../src/integrations/events.ts';
import { PROFILE_HOST_IDS } from '../src/integrations/hosts/ids.ts';
import { profileOf } from '../src/integrations/hosts/index.ts';
import { handOff, runSteps } from '../src/integrations/runner.ts';
import {
  claimEvent,
  latestEvent,
  MarkLockBusyError,
  markOpen,
  markSent,
  marksOf,
  setMarkLockWait,
  withMarkLock,
  withThreadLock,
} from '../src/integrations/state.ts';
import { askQuestion } from '../src/operations.ts';
import { pairedConfig } from './fixtures/account.mjs';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const tsResolve = fileURLToPath(new URL('./ts-resolve.mjs', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}.mjs`, import.meta.url));

async function withHome(fn, { paired = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-cli-audit-'));
  const priorXdg = process.env.XDG_CONFIG_HOME;
  const priorFetch = globalThis.fetch;
  const configHome = join(root, '.config');
  process.env.XDG_CONFIG_HOME = configHome;
  const config = paired ? pairedConfig(DEFAULT_API_URL) : null;
  if (config) saveConfig(config);
  try {
    return await fn({ root, configHome, config });
  } finally {
    globalThis.fetch = priorFetch;
    if (priorXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorXdg;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test('native host MarkLockBusyError does not advance .order and detached retry closes open alert', async () =>
  withHome(async ({ root, configHome, config }) => {
    const gpDir = join(configHome, 'greatping');
    mkdirSync(join(gpDir, 'hook-state'), { recursive: true });
    // hook-fetch.mjs requires Bearer test-token.
    saveConfig({ ...config, machineToken: 'test-token' });
    const secret = 'n'.repeat(43);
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
    writeFileSync(join(gpDir, 'hook-state', 'opencode.seen'), '');

    const session = 'sess-native-lock-retry';
    const thread = threadId('opencode', session, secret);
    const corr = correlationId('opencode', session, 'perm:1', secret);
    const openAt = Date.now() - 10_000;
    const closeAt = Date.now() - 5_000;
    await markOpen('opencode', thread, corr, openAt);
    await markSent('opencode', thread, corr, openAt);

    // 1) Unit check: runSteps failing with MarkLockBusyError must NOT poison .order.
    setMarkLockWait(50);
    try {
      let releaseUnitLock;
      const heldUnit = withMarkLock(
        'opencode',
        thread,
        () =>
          new Promise((done) => {
            releaseUnitLock = done;
          }),
      );
      await new Promise((done) => setTimeout(done, 15));
      await assert.rejects(
        runSteps(
          'opencode',
          session,
          [{ op: 'resolve', correlation: 'perm:1' }],
          config,
          undefined,
          () => closeAt,
          closeAt,
          0,
          () => true,
          undefined,
          true,
        ),
        MarkLockBusyError,
      );
      releaseUnitLock();
      await heldUnit;
      assert.equal(
        latestEvent('opencode', thread),
        null,
        '.order must stay unset on MarkLockBusyError',
      );
    } finally {
      setMarkLockWait(5000);
    }

    // 2) End-to-end subprocess check: foreground native hook hits MarkLockBusyError,
    //    hands off detached retry with `at`, and detached retry sends /v1/requests/resolve.
    const records = join(root, 'requests.ndjson');
    let releaseLock;
    const held = withMarkLock(
      'opencode',
      thread,
      () =>
        new Promise((done) => {
          releaseLock = done;
        }),
    );
    await new Promise((done) => setTimeout(done, 25));

    const child = spawn(
      process.execPath,
      ['--import', fixture('hook-fetch'), cli, 'hook', 'opencode'],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: configHome,
          NO_UPDATE_NOTIFIER: '1',
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: records,
          GREATPING_TEST_HOSTS_READY: '1',
        },
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(
      JSON.stringify({
        hook_event_name: 'PromptClose',
        session_id: session,
        correlation: 'perm:1',
        at: closeAt,
      }),
    );
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0, stderr);
    assert.equal(stderr, '');
    assert.equal(latestEvent('opencode', thread), null);

    releaseLock();
    await held;

    const deadline = Date.now() + 10_000;
    while (
      Date.now() < deadline &&
      (!existsSync(records) || marksOf('opencode', thread, corr).length > 0)
    ) {
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(existsSync(records), true, 'detached native retry must send resolve');
    const calls = readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/requests/resolve');
    assert.equal(calls[0].body.host, 'opencode');
    assert.equal(calls[0].body.correlation, corr);
    assert.equal(calls[0].body.before, closeAt);
    assert.deepEqual(marksOf('opencode', thread, corr), []);
    assert.equal(
      latestEvent('opencode', thread),
      closeAt,
      'detached native retry must advance .order once it runs',
    );
  }));

test('detached native-host retry respects .order and waits on withThreadLock', async () =>
  withHome(async ({ root, configHome, config }) => {
    const gpDir = join(configHome, 'greatping');
    mkdirSync(join(gpDir, 'hook-state'), { recursive: true });
    saveConfig({ ...config, machineToken: 'test-token' });
    const secret = 'm'.repeat(43);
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
    writeFileSync(join(gpDir, 'hook-state', 'opencode.seen'), '');

    const session = 'sess-native-detached-order';
    const thread = threadId('opencode', session, secret);
    const corr = correlationId('opencode', session, 'perm:2', secret);
    const openAt = Date.now() - 20_000;
    const staleCloseAt = Date.now() - 10_000;
    const newerAt = Date.now() - 5_000;
    const freshCloseAt = Date.now() - 1_000;
    await markOpen('opencode', thread, corr, openAt);
    await markSent('opencode', thread, corr, openAt);

    // 1) A detached native-host retry whose `at` is older than `.order` must be dropped.
    claimEvent('opencode', thread, newerAt);
    const staleRecords = join(root, 'stale-requests.ndjson');
    const staleChild = spawn(
      process.execPath,
      ['--import', fixture('hook-fetch'), cli, 'hook', 'opencode', '--detached'],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: configHome,
          NO_UPDATE_NOTIFIER: '1',
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: staleRecords,
          GREATPING_TEST_HOSTS_READY: '1',
        },
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let staleStderr = '';
    staleChild.stderr.on('data', (chunk) => {
      staleStderr += chunk;
    });
    staleChild.stdin.end(
      JSON.stringify({
        hook_event_name: 'PromptClose',
        session_id: session,
        correlation: 'perm:2',
        at: staleCloseAt,
        steps: [{ op: 'resolve', correlation: 'perm:2' }],
      }),
    );
    const staleCode = await new Promise((resolve, reject) => {
      staleChild.once('error', reject);
      staleChild.once('close', resolve);
    });
    assert.equal(staleCode, 0, staleStderr);
    assert.equal(existsSync(staleRecords), false, 'stale detached native retry must be dropped');
    assert.equal(latestEvent('opencode', thread), newerAt);
    assert.equal(marksOf('opencode', thread, corr).length, 1);

    // 2) A detached native-host retry with a newer `at` must wait on `withThreadLock`
    //    and advance `.order` once the thread lock is released.
    const freshRecords = join(root, 'fresh-requests.ndjson');
    let releaseThreadLock;
    const heldThread = withThreadLock(
      'opencode',
      thread,
      () =>
        new Promise((done) => {
          releaseThreadLock = done;
        }),
    );
    await new Promise((done) => setTimeout(done, 25));

    const freshChild = spawn(
      process.execPath,
      ['--import', fixture('hook-fetch'), cli, 'hook', 'opencode', '--detached'],
      {
        cwd: root,
        env: {
          ...process.env,
          HOME: root,
          XDG_CONFIG_HOME: configHome,
          NO_UPDATE_NOTIFIER: '1',
          GREATPING_TEST_SERVICE: DEFAULT_API_URL,
          GREATPING_TEST_RECORD: freshRecords,
          GREATPING_TEST_HOSTS_READY: '1',
        },
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let freshStderr = '';
    freshChild.stderr.on('data', (chunk) => {
      freshStderr += chunk;
    });
    freshChild.stdin.end(
      JSON.stringify({
        hook_event_name: 'PromptClose',
        session_id: session,
        correlation: 'perm:2',
        at: freshCloseAt,
        steps: [{ op: 'resolve', correlation: 'perm:2' }],
      }),
    );
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(
      existsSync(freshRecords),
      false,
      'detached native retry must wait while withThreadLock is held',
    );
    assert.equal(latestEvent('opencode', thread), newerAt);

    releaseThreadLock();
    await heldThread;
    const freshCode = await new Promise((resolve, reject) => {
      freshChild.once('error', reject);
      freshChild.once('close', resolve);
    });
    assert.equal(freshCode, 0, freshStderr);
    assert.equal(existsSync(freshRecords), true, 'detached native retry must resolve after unlock');
    const calls = readFileSync(freshRecords, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/requests/resolve');
    assert.equal(calls[0].body.before, freshCloseAt);
    assert.equal(latestEvent('opencode', thread), freshCloseAt);
    assert.deepEqual(marksOf('opencode', thread, corr), []);
  }));

test('askQuestion returns cancelled cleanly when aborted before POST /v1/requests', async () =>
  withHome(async () => {
    const controller = new AbortController();
    let postCalls = 0;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') {
        controller.abort();
        init.signal?.throwIfAborted();
      }
      if (path === '/v1/requests' && init.method === 'POST') postCalls++;
      throw new Error(`Unexpected fetch ${path}`);
    };
    const result = await askQuestion('Continue?', ['Yes', 'No'], 60, {
      signal: controller.signal,
    });
    assert.deepEqual(result, { requestId: '', status: 'cancelled', paused: false });
    assert.equal(postCalls, 0);
  }));

test('duplicate --choices fails immediately with UsageError before any network call', async () =>
  withHome(async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('network must not be called');
    };
    await assert.rejects(
      askQuestion('Deploy?', ['Yes', ' Yes '], 60),
      (error) => error instanceof UsageError && /unique/i.test(error.message),
    );
    assert.equal(calls, 0);
    await assert.rejects(
      ask('Deploy?', { choices: 'Yes, Yes' }),
      (error) => error instanceof UsageError && /unique/i.test(error.message),
    );
    assert.equal(calls, 0);
  }));

test('status --json reloads manifestVersion after reportMachine advances the manifest', async () =>
  withHome(async ({ config }) => {
    const initialVersion = config.manifest.version;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/machine/me' && init.method === 'GET') {
        return Response.json({
          machine: {
            id: config.machineId,
            name: 'Audit Mac',
            alertsPausedUntil: null,
            presenceDelaySec: 30,
          },
          devices: [],
        });
      }
      if (path === '/v1/machine/me' && init.method === 'PATCH') {
        // Simulate reportMachine advancing manifest on disk during status.
        const onDisk = JSON.parse(readFileSync(configPath(), 'utf8'));
        onDisk.manifest.version = initialVersion + 1;
        writeFileSync(configPath(), JSON.stringify(onDisk, null, 2), { mode: 0o600 });
        return new Response(null, { status: 204 });
      }
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/machine/me/project-commands') return Response.json({ commands: [] });
      return Response.json({ manifests: [] });
    };
    let out = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      out += String(chunk);
      return true;
    };
    try {
      const code = await status({ json: true });
      assert.equal(code, 0);
    } finally {
      process.stdout.write = origWrite;
    }
    const parsed = JSON.parse(out);
    assert.equal(parsed.keys.manifestVersion, initialVersion + 1);
  }));

test('loadConfig drops malformed manifest objects instead of passing {} or [] to followManifest', async () =>
  withHome(async ({ config }) => {
    for (const bad of [{}, [], { version: 0, account: 'a', members: [] }, { version: 1 }]) {
      writeFileSync(
        configPath(),
        JSON.stringify({ ...config, manifest: bad, manifestEncoding: 2 }),
        { mode: 0o600 },
      );
      const loaded = loadConfig({ protect: false });
      assert.equal(
        loaded.manifest,
        undefined,
        `expected malformed manifest to be dropped: ${JSON.stringify(bad)}`,
      );
    }
  }));

test('managerOutput drains full stdout even when process writes and exits immediately', async () => {
  const payload = 'x'.repeat(4096);
  const out = await managerOutput(process.execPath, [
    '-e',
    `process.stdout.write(${JSON.stringify(payload)})`,
  ]);
  assert.equal(out, payload);
});

test('greatping run rejects explicit --title > 90 chars before spawning and truncates auto label', async () => {
  const marker = join(tmpdir(), `greatping-run-should-not-spawn-${Date.now()}`);
  await assert.rejects(
    run([process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], {
      title: 'a'.repeat(91),
    }),
    (error) => error instanceof UsageError && /90 characters/.test(error.message),
  );
  assert.equal(existsSync(marker), false);
  const longCmd = `/${'b'.repeat(120)}`;
  assert.equal(commandLabel([longCmd]).length, 90);
});

test('greatping project hide clears former worktree override', async () =>
  withHome(async ({ root }) => {
    const repo = join(root, 'repo');
    const wt = join(root, 'wt');
    mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
    const realWt = realpathSync.native(wt);
    setProjectOverride(realWt, { name: 'Old Worktree Name' });
    const prevCwd = process.cwd();
    process.chdir(realWt);
    try {
      const code = await project('hide', [], { json: true });
      assert.equal(code, 0);
    } finally {
      process.chdir(prevCwd);
    }
    const overrides = projectOverrides();
    assert.equal(overrides[realWt], undefined, 'former worktree override must be cleared by hide');
    assert.deepEqual(Object.values(overrides), [{ hidden: true }]);
  }));

test('NATIVE_HOST_IDS in capabilities.ts matches host profiles and adapter-capabilities loads no heavy packages', (t) => {
  const expected = [
    ...BUILTIN_NATIVE_HOSTS,
    ...PROFILE_HOST_IDS.filter((id) => Boolean(profileOf(id)?.native)),
  ];
  assert.deepEqual([...NATIVE_HOST_IDS], expected);

  const root = mkdtempSync(join(tmpdir(), 'greatping-cap-trace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trace = join(root, 'trace.txt');
  const res = spawnSync(
    process.execPath,
    ['--import', fixture('module-trace'), cli, 'adapter-capabilities'],
    {
      cwd: root,
      env: {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: join(root, '.config'),
        GREATPING_TEST_TRACE: trace,
      },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), [...NATIVE_HOST_IDS, 'hook-batch'].join(','));
  const loaded = readFileSync(trace, 'utf8').split('\n').filter(Boolean);
  for (const forbidden of ['zod', 'jsonc-parser', 'smol-toml']) {
    assert.equal(
      loaded.some((spec) => spec === forbidden || spec.startsWith(`${forbidden}/`)),
      false,
      `adapter-capabilities must not load ${forbidden}`,
    );
  }
  assert.equal(
    loaded.some((spec) => /^\.\/(?:native-adapters|runner|hosts)-/.test(spec)),
    false,
    `adapter-capabilities must not load native-adapters/runner/hosts: ${loaded.join(', ')}`,
  );
});

test('unpaired no-op hook without report.seen and greatping --help skip Windows PowerShell', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-win-noop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configHome = join(root, '.config');
  const gpDir = join(configHome, 'greatping');
  mkdirSync(join(gpDir, 'hook-state'), { recursive: true });
  // Create an unpaired config.json (no token) and NO report.seen.
  writeFileSync(join(gpDir, 'config.json'), JSON.stringify({ apiUrl: DEFAULT_API_URL }));
  const system = join(root, 'Windows');
  const ps = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ran = join(root, 'ps-ran');
  mkdirSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0'), { recursive: true });
  writeFileSync(ps, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(ps, 0o755);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    NO_UPDATE_NOTIFIER: '1',
    SystemRoot: system,
  };
  const hookRes = spawnSync(
    process.execPath,
    ['--import', fixture('windows-platform'), cli, 'hook', 'claude'],
    {
      cwd: root,
      env,
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash' }),
      encoding: 'utf8',
    },
  );
  assert.equal(hookRes.status, 0, hookRes.stderr);
  assert.equal(
    existsSync(ran),
    false,
    'unpaired no-op hook without report.seen must skip PowerShell',
  );

  const helpRes = spawnSync(
    process.execPath,
    ['--import', fixture('windows-platform'), cli, '--help'],
    { cwd: root, env, encoding: 'utf8' },
  );
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.equal(existsSync(ran), false, 'greatping --help must skip PowerShell');
});

test('syncProjectCommands with zero commands skips loading cryptography', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-nocrypto-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = join(root, 'check.mjs');
  writeFileSync(
    runner,
    `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    loaded.push(specifier);
    return nextResolve(specifier, context);
  },
});
globalThis.fetch = async (url) => {
  const path = new URL(url).pathname;
  if (path === '/v1/machine/me/project-commands') return Response.json({ commands: [] });
  if (path === '/v1/manifests') return Response.json({ manifests: [] });
  throw new Error('Unexpected fetch ' + path);
};
const { DEFAULT_API_URL, saveConfig } = await import(${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)});
const { syncProjectCommands } = await import(${JSON.stringify(new URL('../src/content.ts', import.meta.url).href)});
const config = {
  apiUrl: DEFAULT_API_URL,
  machineId: 'mc_1',
  machineToken: 'tok_1',
  manifest: {
    version: 1,
    account: 'ac_1',
    previousHash: null,
    members: [
      {
        id: 'mc_1',
        kind: 'machine',
        signingPublicKey: 'pk',
        encryptionPublicKey: 'ek',
        addedAt: 1,
        addedBy: 'dv_1',
      },
    ],
    signer: 'dv_1',
    signature: 'sig',
  },
  manifestEncoding: 2,
};
saveConfig(config);
const count = await syncProjectCommands(config);
console.log(JSON.stringify({ count, cryptoLoaded: loaded.some((s) => s.includes('protocol/crypto') || s.includes('@noble')) }));
`,
  );
  const res = spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--no-warnings', '--import', tsResolve, runner],
    {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'cfg') },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.count, 0);
  assert.equal(out.cryptoLoaded, false, 'zero-command sync must not import cryptography');
});

test('managerOutput handles an already-aborted AbortSignal cleanly without ReferenceError', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  await assert.rejects(
    () => managerOutput(process.execPath, ['-e', 'console.log("ok")'], 5000, controller.signal),
    (err) => err instanceof Error && err.message === 'already cancelled',
  );
});

test('detectInstallation recognizes Volta launcher case-insensitively on Windows', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-volta-win-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const volta = join(root, '.volta');
  const pkg = join(volta, 'tools', 'image', 'packages', 'greatping', 'dist', 'index.js');
  const bin = join(volta, 'bin');
  const shim = join(bin, 'greatping.EXE');
  mkdirSync(join(volta, 'tools', 'image', 'packages', 'greatping', 'dist'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(volta, 'tools', 'image', 'packages', 'greatping', 'package.json'),
    JSON.stringify({ name: 'greatping', version: '0.6.0', bin: { greatping: './dist/index.js' } }),
  );
  writeFileSync(pkg, '');
  writeFileSync(shim, '');
  chmodSync(shim, 0o755);
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const info = detectInstallation(pkg, {
      HOME: root,
      USERPROFILE: root,
      VOLTA_HOME: volta,
      PATH: bin,
      PATHEXT: '.EXE;.CMD',
    });
    assert.equal(info.manager, 'volta');
    assert.equal(info.launcher, shim);
  } finally {
    Object.defineProperty(process, 'platform', origPlatform);
  }
});

test('transient FS read errors do not overwrite alerts.json or wipe project hide overrides', async (t) =>
  withHome(async ({ root }) => {
    const secretProject = join(root, 'secret-repo');
    const otherProject = join(root, 'other-repo');
    mkdirSync(secretProject, { recursive: true });
    mkdirSync(otherProject, { recursive: true });
    setProjectOverride(secretProject, { hidden: true });
    const file = identityPath();
    const before = readFileSync(file, 'utf8');

    for (const code of ['EBUSY', 'EACCES', 'EMFILE']) {
      const origReadFileSync = fs.readFileSync;
      const mock = t.mock.method(fs, 'readFileSync', (path, ...rest) => {
        if (String(path) === file) {
          throw Object.assign(new Error(`Synthetic ${code}`), { code });
        }
        return origReadFileSync(path, ...rest);
      });
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => loadSettings(),
          (error) => error?.code === code,
          `loadSettings must propagate ${code}`,
        );
        assert.throws(
          () => setProjectOverride(otherProject, { name: 'Other' }),
          (error) => error?.code === code,
          `setProjectOverride must propagate ${code}`,
        );
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(
        readFileSync(file, 'utf8'),
        before,
        `alerts.json must stay untouched after transient ${code}`,
      );
      assert.deepEqual(projectOverrides(), { [secretProject]: { hidden: true } });
    }
  }));

test('genuinely corrupt alerts.json recovers safely under config lock after re-checking', async () =>
  withHome(async ({ root, configHome }) => {
    const projectDir = join(root, 'hidden-repo');
    mkdirSync(projectDir, { recursive: true });
    const file = identityPath();
    mkdirSync(configDir(), { recursive: true });

    // 1) Corrupt JSON while another process holds the config lock and writes valid settings:
    //    loadSettings must wait for the lock, re-check, and preserve the repaired settings.
    writeFileSync(file, '{corrupt json', { mode: 0o600 });
    const locked = join(root, 'locked');
    const repairedSecret = 'r'.repeat(43);
    const helper = join(root, 'repair-under-lock.mjs');
    writeFileSync(
      helper,
      `import { writeFileSync } from 'node:fs';
import { withConfigLock } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
import { identityPath } from ${JSON.stringify(new URL('../src/identity.ts', import.meta.url).href)};
withConfigLock(() => {
  writeFileSync(${JSON.stringify(locked)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  writeFileSync(
    identityPath(),
    JSON.stringify({
      version: 1,
      secret: ${JSON.stringify(repairedSecret)},
      projectLabels: 'folder',
      projects: { ${JSON.stringify(projectDir)}: { hidden: true } },
      recent: {},
      applied: {},
      appliedBy: {},
    }),
    { mode: 0o600 },
  );
});
`,
    );
    const writer = spawn(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', '--import', tsResolve, helper],
      {
        cwd: root,
        env: { ...process.env, HOME: root, XDG_CONFIG_HOME: configHome },
        stdio: 'inherit',
      },
    );
    const exited = new Promise((resolve) => writer.once('exit', resolve));
    for (let i = 0; i < 300 && !existsSync(locked); i++)
      await new Promise((done) => setTimeout(done, 10));
    assert.equal(existsSync(locked), true, 'helper must acquire config lock first');

    const loaded = loadSettings();
    assert.equal(await exited, 0);
    assert.equal(loaded.secret, repairedSecret);
    assert.deepEqual(loaded.projects, { [projectDir]: { hidden: true } });

    // 2) Unsalvageable corrupt JSON/schema with no other writer recovers cleanly under lock.
    for (const payload of ['{truncated', JSON.stringify({ version: 2, secret: 'bad' })]) {
      writeFileSync(file, payload, { mode: 0o600 });
      const recovered = loadSettings();
      assert.equal(recovered.version, 1);
      assert.match(recovered.secret, /^[A-Za-z0-9_-]{43}$/);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).secret, recovered.secret);
      assert.deepEqual(
        readdirSync(configDir()).filter(
          (name) => name.startsWith('.config-lock') || name.startsWith('alerts.json.'),
        ),
        [],
      );
    }
  }));

test('handOff unrefs child on stdin error (EPIPE) as well as stdin.end', async () => {
  // Case 1: stdin emits EPIPE error without invoking stdin.end callback.
  {
    let unrefCalls = 0;
    const child = new EventEmitter();
    const stdin = new EventEmitter();
    stdin.end = () => {
      queueMicrotask(() => {
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      });
      return stdin;
    };
    child.stdin = stdin;
    child.unref = () => {
      unrefCalls++;
    };
    await handOff('{"hook_event_name":"Stop"}\n', 'claude', () => child);
    assert.equal(unrefCalls, 1, 'child.unref() must be called on stdin EPIPE error');
  }

  // Case 2: stdin.end completes normally (and even if an error arrives afterwards, unref runs once).
  {
    let unrefCalls = 0;
    const child = new EventEmitter();
    const stdin = new EventEmitter();
    stdin.end = (_text, cb) => {
      queueMicrotask(() => {
        cb?.();
        stdin.emit('error', Object.assign(new Error('late EPIPE'), { code: 'EPIPE' }));
      });
      return stdin;
    };
    child.stdin = stdin;
    child.unref = () => {
      unrefCalls++;
    };
    await handOff('{"hook_event_name":"Stop"}\n', 'claude', () => child);
    assert.equal(unrefCalls, 1, 'child.unref() must be called once on stdin.end');
  }
});

test('antigravitySteps ignores prototype property tool names', () => {
  for (const name of ['toString', 'constructor', 'valueOf', '__proto__']) {
    for (const hook_event_name of ['PreToolUse', 'PostToolUse']) {
      const steps = antigravitySteps(
        {
          hook_event_name,
          conversationId: 'conv-proto',
          toolCall: { name, id: 'call-1' },
        },
        { finished: true },
      );
      assert.deepEqual(steps, [], `${hook_event_name} for ${name} must produce no steps`);
    }
  }
});

test('followManifest walks paginated manifest responses without truncating verification', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-manifest-pages-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner = join(root, 'check.mjs');
  writeFileSync(
    runner,
    `import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { addMember, createGenesis, generateKeys } from ${JSON.stringify(new URL('../../../packages/protocol/src/crypto/index.ts', import.meta.url).href)};
import { DEFAULT_API_URL, saveConfig } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
import { followManifest } from ${JSON.stringify(new URL('../src/keys.ts', import.meta.url).href)};

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const phone = generateKeys(random);
const mac = generateKeys(random);
const now = Date.now();
const v1 = createGenesis({ account: 'ac_p', device: 'dv_1', keys: phone.public, secret: phone.secret, createdAt: now - 10 });
const v2 = addMember(v1, { id: 'dv_1', secret: phone.secret }, { kind: 'computer', id: 'mc_1', ...mac.public }, now - 9);
const v3 = addMember(v2, { id: 'dv_1', secret: phone.secret }, { kind: 'computer', id: 'mc_2', ...generateKeys(random).public }, now - 8);
const v4 = addMember(v3, { id: 'dv_1', secret: phone.secret }, { kind: 'computer', id: 'mc_3', ...generateKeys(random).public }, now - 7);
const v5 = addMember(v4, { id: 'dv_1', secret: phone.secret }, { kind: 'computer', id: 'mc_4', ...generateKeys(random).public }, now - 6);
const chain = [v1, v2, v3, v4, v5];
const requests = [];

globalThis.fetch = async (url) => {
  const parsed = new URL(url);
  assert.equal(parsed.pathname, '/v1/manifests');
  const after = Number(parsed.searchParams.get('after') ?? 0);
  const limit = Number(parsed.searchParams.get('limit') ?? 100);
  assert.equal(limit, 100);
  requests.push(after);
  const rest = chain.filter((m) => m.version > after);
  return Response.json({ manifests: rest.slice(0, 2), hasMore: rest.length > 2 });
};

const config = {
  apiUrl: DEFAULT_API_URL,
  machineId: 'mc_1',
  machineToken: 'tok_1',
  manifest: v2,
  manifestEncoding: 2,
};
saveConfig(config);
const state = await followManifest(config);
assert.deepEqual(state, { status: 'current', version: 5 });
assert.deepEqual(requests, [2, 4]);

// Rejects an empty page claiming hasMore: true rather than looping forever.
globalThis.fetch = async () => Response.json({ manifests: [], hasMore: true });
const invalid = await followManifest({ ...config, manifest: v5 });
assert.equal(invalid.status, 'invalid');
`,
  );
  const res = spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--no-warnings', '--import', tsResolve, runner],
    {
      cwd: root,
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, '.config') },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
});
