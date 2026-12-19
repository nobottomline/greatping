import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_API_URL } from '../src/config.ts';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}.mjs`, import.meta.url));
const version = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

/** A disposable home, its config folder, and a paired computer in it when asked. */
function home(t, { paired = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-hook-startup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configHome = join(root, '.config');
  const directory = join(configHome, 'greatping');
  mkdirSync(join(directory, 'hook-state'), { recursive: true });
  if (paired)
    writeFileSync(
      join(directory, 'config.json'),
      JSON.stringify({
        apiUrl: DEFAULT_API_URL,
        machineId: 'test-machine',
        machineToken: 'test-token',
        hostReadiness: { headerSeen: true, ready: true },
      }),
      { mode: 0o600 },
    );
  // Alert settings exist already, as on a computer that has alerted before:
  // creating them (a write) is what repairs a folder's access on Windows.
  writeFileSync(
    join(directory, 'alerts.json'),
    JSON.stringify({
      version: 1,
      secret: 'a'.repeat(43),
      projectLabels: 'hidden',
      projects: {},
      recent: {},
      applied: {},
      appliedBy: {},
    }),
    { mode: 0o600 },
  );
  // The hourly report and every first run are settled: only the event counts.
  writeFileSync(join(directory, 'hook-state', 'report.seen'), '');
  writeFileSync(join(directory, 'hook-state', 'claude.seen'), '');
  const records = join(root, 'requests.ndjson');
  const trace = join(root, 'trace.txt');
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    NO_UPDATE_NOTIFIER: '1',
    GREATPING_TEST_SERVICE: DEFAULT_API_URL,
    GREATPING_TEST_RECORD: records,
    GREATPING_TEST_TRACE: trace,
    GREATPING_TEST_HOSTS_READY: '1',
  };
  const run = (args, { input = '', preload = [], extra = {} } = {}) =>
    spawnSync(process.execPath, [...preload.flatMap((file) => ['--import', file]), cli, ...args], {
      cwd: root,
      env: { ...env, ...extra },
      input,
      encoding: 'utf8',
      timeout: 20_000,
    });
  const loaded = () =>
    existsSync(trace) ? [...new Set(readFileSync(trace, 'utf8').split('\n').filter(Boolean))] : [];
  const requests = () =>
    existsSync(records)
      ? readFileSync(records, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  return { root, directory, run, loaded, requests };
}

const FORBIDDEN = [
  '@modelcontextprotocol/server',
  '@modelcontextprotocol/server/stdio',
  '@clack/prompts',
  'ws',
  'jsonc-parser',
  'smol-toml',
  'toqr',
  'cross-spawn',
];
// The wire schemas and the cryptography are what a hook that sends nothing
// must not load; hooks read the protocol's constants from its own subpath.
const HEAVY = ['zod', '@noble/ciphers', '@noble/curves', '@noble/hashes'];
// The CLI's own cryptography (sealing, manifests, pairing) is a chunk of the
// build.
const CRYPTOGRAPHY = /^\.\/crypto-/;
const named = (specifiers, names) =>
  specifiers.filter((item) => names.some((name) => item === name || item.startsWith(`${name}/`)));

test('a hook that sends nothing loads none of the setup, MCP, socket or cryptography packages', (t) => {
  const h = home(t);
  const trace = [fileURLToPath(new URL('./fixtures/module-trace.mjs', import.meta.url))];
  const send = (input) => {
    const result = h.run(['hook', 'claude', '--finished'], {
      input,
      preload: [...trace, fixture('hook-fetch')],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, '');
  };
  // Empty input, an event with nothing to say, and a tool call: nothing to send.
  for (const input of [
    '',
    JSON.stringify({ hook_event_name: 'Notification', session_id: 'startup-trace' }),
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'startup-trace',
      tool_name: 'Bash',
    }),
  ])
    send(input);
  assert.equal(h.requests().length, 0, 'no alert was sent');
  const idle = h.loaded();
  assert.ok(idle.length > 0, 'the trace sees the process');
  assert.deepEqual(named(idle, FORBIDDEN), []);
  // Neither the schemas nor the cryptography a no-op hook never needs: both
  // are a large part of what the process would otherwise load.
  assert.deepEqual(named(idle, HEAVY), []);
  assert.deepEqual(
    idle.filter((item) => CRYPTOGRAPHY.test(item)),
    [],
  );

  // One that sends an alert, with its alert settings checked in full.
  send(JSON.stringify({ hook_event_name: 'Stop', session_id: 'startup-trace' }));
  assert.equal(h.requests().length, 1, 'the Stop alert was sent');
  const sent = h.loaded();
  assert.deepEqual(named(sent, FORBIDDEN), []);
  assert.ok(named(sent, ['zod']).length > 0, 'alert settings are still validated by their schema');
  // An alert without a project label carries no sealed content.
  assert.deepEqual(
    sent.filter((item) => CRYPTOGRAPHY.test(item)),
    [],
  );
});

test('a closing PostToolUse with zero open marks does not load zod or heavy packages', (t) => {
  const h = home(t);
  const trace = [fileURLToPath(new URL('./fixtures/module-trace.mjs', import.meta.url))];
  const result = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'startup-post-tool',
      tool_name: 'Bash',
      tool_use_id: 'call_1',
    }),
    preload: [...trace, fixture('hook-fetch')],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, '');
  assert.equal(h.requests().length, 0);
  const loaded = h.loaded();
  assert.ok(loaded.length > 0, 'the trace sees the process');
  assert.deepEqual(named(loaded, FORBIDDEN), []);
  assert.deepEqual(named(loaded, HEAVY), []);
  assert.deepEqual(
    loaded.filter((item) => CRYPTOGRAPHY.test(item)),
    [],
  );
});

test('a no-op PreToolUse under DEVIN_PROJECT_DIR skips coverage-check, zod, jsonc-parser and smol-toml', (t) => {
  const h = home(t);
  const trace = [fileURLToPath(new URL('./fixtures/module-trace.mjs', import.meta.url))];
  const result = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'startup-devin-noop',
      tool_name: 'Bash',
    }),
    preload: [...trace, fixture('hook-fetch')],
    extra: { DEVIN_PROJECT_DIR: h.root },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, '');
  assert.equal(h.requests().length, 0);
  const loaded = h.loaded();
  assert.ok(loaded.length > 0, 'the trace sees the process');
  assert.deepEqual(named(loaded, FORBIDDEN), []);
  assert.deepEqual(named(loaded, HEAVY), []);
  assert.deepEqual(
    loaded.filter((item) => /coverage-check/.test(item)),
    [],
  );
  assert.deepEqual(
    loaded.filter((item) => CRYPTOGRAPHY.test(item)),
    [],
  );
});

test('the version and the internal probes load no package at all', (t) => {
  const h = home(t);
  const trace = [fileURLToPath(new URL('./fixtures/module-trace.mjs', import.meta.url))];
  const asked = h.run(['--version'], { preload: trace });
  assert.equal(asked.status, 0);
  assert.equal(asked.stdout, `${version}\n`);
  assert.equal(asked.stderr, '');
  assert.deepEqual(named(h.loaded(), [...FORBIDDEN, 'zod']), []);
  const short = h.run(['-v']);
  assert.equal(short.stdout, `${version}\n`);

  const health = home(t, { paired: false }).run(['runtime-health']);
  assert.equal(health.status, 0, health.stderr);
  assert.deepEqual(JSON.parse(health.stdout), { problem: 'unpaired' });
  assert.deepEqual(JSON.parse(h.run(['runtime-health']).stdout), { problem: null });

  const capabilities = h.run(['adapter-capabilities']);
  assert.equal(capabilities.status, 0, capabilities.stderr);
  const names = capabilities.stdout.trim().split(',');
  for (const name of ['opencode', 'pi', 'cursor', 'kilo', 'hook-batch'])
    assert.ok(names.includes(name), name);
  // The same commands are still in the full command table.
  assert.match(h.run(['hook', '--help']).stderr, /Internal: handle an agent hook event/);
  assert.match(h.run(['mcp', '--help']).stderr, /Serve GreatPing/);
});

test('the MCP server starts and ends with its client, without a word on stderr', (t) => {
  const h = home(t);
  const asked = h.run(['mcp'], {
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'startup-test', version: '1' },
      },
    })}\n`,
  });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(asked.stderr, '');
  assert.match(asked.stdout, /"serverInfo"/);
  // Nothing sent at all: the end of input is the end of the server.
  const idle = h.run(['mcp'], { input: '' });
  assert.equal(idle.status, 0, idle.stderr);
  assert.equal(idle.stderr, '');
});

test('a hook never fails or speaks over what it was given', (t) => {
  const h = home(t);
  for (const args of [
    ['hook'],
    ['hook', 'claude', '--no-such-option'],
    ['hook', 'claude', '--after'],
    ['hook', 'claude', '--event', 'not an event!', '--finished', 'extra'],
    ['hook', 'not-an-agent', '--finished'],
  ]) {
    const result = h.run(args, { input: '{"hook_event_name":"Stop","session_id":"fail-open"}' });
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stderr, '', args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
  }
  // An agent whose no-decision code is 1 keeps it, whatever else was wrong.
  const junie = h.run(['hook', 'junie', '--event', 'PermissionRequest', '--no-such-option']);
  assert.equal(junie.status, 1);
  assert.equal(junie.stderr, '');
  // Other commands still reject what they do not know.
  const rejected = h.run(['status', '--no-such-option']);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Unknown option|unknown option/i);
});

test('a hook under a Node.js this CLI does not support says nothing and keeps the host’s code', (t) => {
  const h = home(t);
  const old = `data:text/javascript,${encodeURIComponent(
    "Object.defineProperty(process.versions, 'node', { value: '22.19.9' });",
  )}`;
  const run = (args) =>
    spawnSync(process.execPath, ['--import', old, cli, ...args], {
      cwd: h.root,
      env: { PATH: process.env.PATH, HOME: h.root, XDG_CONFIG_HOME: join(h.root, '.config') },
      input: '',
      encoding: 'utf8',
      timeout: 20_000,
    });
  const claude = run(['hook', 'claude', '--finished']);
  assert.equal(claude.status, 0);
  assert.equal(claude.stderr, '');
  const junie = run(['hook', 'junie', '--event', 'PermissionRequest']);
  assert.equal(junie.status, 1, 'the no-decision code of Junie CLI');
  assert.equal(junie.stderr, '');
  // Anything else still tells the person what to install.
  const status = run(['status']);
  assert.equal(status.status, 1);
  assert.match(status.stderr, /requires Node\.js/);
});

test('a no-op hook on Windows skips PowerShell, while a sending hook enforces the private-state ACL', {
  skip: process.platform === 'win32',
}, (t) => {
  const h = home(t);
  // The tool that enforces the folder's access rules: it leaves a trace.
  const system = join(h.root, 'Windows');
  const tool = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ran = join(h.root, 'powershell-ran');
  mkdirSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0'), { recursive: true });
  writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(tool, 0o755);
  const preload = [fixture('windows-platform'), fixture('hook-fetch')];
  const extra = { SystemRoot: system };
  // A no-op tool call never touches private state or PowerShell.
  const noop = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'windows-read',
      tool_name: 'Bash',
    }),
    preload,
    extra,
  });
  assert.equal(noop.status, 0, noop.stderr);
  assert.equal(noop.stderr, '');
  assert.equal(existsSync(ran), false, 'a no-op hook never starts PowerShell');
  assert.equal(h.requests().length, 0);
  // A failing ACL check blocks a sending hook from using credentials or calling the network.
  writeFileSync(tool, '#!/bin/sh\nexit 1\n');
  chmodSync(tool, 0o755);
  const blocked = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'windows-blocked' }),
    preload,
    extra,
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.stderr, '');
  assert.equal(h.requests().length, 0, 'failed ACL check prevents network requests');
  // Once PowerShell succeeds, a sending hook secures private state and delivers the alert.
  writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(tool, 0o755);
  const sent = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'windows-read' }),
    preload,
    extra,
  });
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(sent.stderr, '');
  assert.equal(existsSync(ran), true, 'a sending hook secures private state on Windows');
  assert.equal(h.requests().filter((call) => call.path === '/v1/requests').length, 1);
});

test('a closing-only hook on Windows enforces ACL before reading alerts.json and skips PowerShell when unpaired', {
  skip: process.platform === 'win32',
}, (t) => {
  const unpaired = home(t, { paired: false });
  const system = join(unpaired.root, 'Windows');
  const tool = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ran = join(unpaired.root, 'powershell-ran');
  mkdirSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0'), { recursive: true });
  writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(tool, 0o755);
  const preload = [fixture('windows-platform'), fixture('hook-fetch')];
  const extra = { SystemRoot: system };

  // 1) Unpaired closing-only PostToolUse (no alerts.json / no config.json) never spawns PowerShell.
  rmSync(join(unpaired.root, '.config', 'greatping', 'alerts.json'), { force: true });
  const closeUnpaired = unpaired.run(['hook', 'claude'], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'windows-close-unpaired',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
    }),
    preload,
    extra,
  });
  assert.equal(closeUnpaired.status, 0, closeUnpaired.stderr);
  assert.equal(closeUnpaired.stderr, '');
  assert.equal(existsSync(ran), false, 'unpaired closing-only hook must not spawn PowerShell');
  assert.equal(unpaired.requests().length, 0);

  // 2) Paired machine: failing ACL check blocks reading alerts.json and blocks resolving an open mark.
  const h = home(t);
  const opened = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'windows-close-open' }),
    preload,
    extra,
  });
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(h.requests().filter((call) => call.path === '/v1/requests').length, 1);
  rmSync(ran, { force: true });

  writeFileSync(tool, '#!/bin/sh\nexit 1\n');
  chmodSync(tool, 0o755);
  const blockedClose = h.run(['hook', 'claude'], {
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'windows-close-open',
    }),
    preload,
    extra,
  });
  assert.equal(blockedClose.status, 0, blockedClose.stderr);
  assert.equal(blockedClose.stderr, '');
  assert.equal(
    h.requests().filter((call) => call.path === '/v1/requests/resolve').length,
    0,
    'failed ACL check must block reading alerts.json and sending resolve',
  );

  // 3) Once PowerShell succeeds, the closing hook enforces ACL once and sends /v1/requests/resolve.
  writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(tool, 0o755);
  const resolved = h.run(['hook', 'claude'], {
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'windows-close-open',
    }),
    preload,
    extra,
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(resolved.stderr, '');
  assert.equal(
    existsSync(ran),
    true,
    'closing hook must enforce Windows ACL before reading credentials to resolve an open alert',
  );
  assert.equal(h.requests().filter((call) => call.path === '/v1/requests/resolve').length, 1);
});

test('paired closing-only hook with no open sent mark and readSecret skip PowerShell on Windows', {
  skip: process.platform === 'win32',
}, (t) => {
  const h = home(t);
  const system = join(h.root, 'Windows');
  const tool = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const ran = join(h.root, 'powershell-ran');
  mkdirSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0'), { recursive: true });
  writeFileSync(tool, `#!/bin/sh\necho "$@" >> '${ran}'\n`);
  chmodSync(tool, 0o755);
  const preload = [fixture('windows-platform'), fixture('hook-fetch')];
  const extra = { SystemRoot: system };

  // Pre-existing alerts.json on a paired Windows machine: closing-only PostToolUse with no
  // open sent mark must read the secret and return without spawning PowerShell.
  const closeNoMark = h.run(['hook', 'claude'], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'windows-close-noop',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
    }),
    preload,
    extra,
  });
  assert.equal(closeNoMark.status, 0, closeNoMark.stderr);
  assert.equal(closeNoMark.stderr, '');
  assert.equal(
    existsSync(ran),
    false,
    'paired closing-only PostToolUse without an open sent mark must not spawn PowerShell',
  );
  assert.equal(h.requests().length, 0);

  // readSecret() directly on Windows must also skip directory ACL repair.
  const tsResolve = fileURLToPath(new URL('./ts-resolve.mjs', import.meta.url));
  const identityUrl = new URL('../src/identity.ts', import.meta.url).href;
  const direct = spawnSync(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      tsResolve,
      '--import',
      fixture('windows-platform'),
      '--input-type=module',
      '-e',
      `import { readSecret } from ${JSON.stringify(identityUrl)}; console.log(readSecret() ?? '');`,
    ],
    {
      cwd: h.root,
      env: {
        PATH: process.env.PATH,
        HOME: h.root,
        USERPROFILE: h.root,
        XDG_CONFIG_HOME: join(h.root, '.config'),
        APPDATA: join(h.root, '.config'),
        ...extra,
      },
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout.trim(), 'a'.repeat(43));
  assert.equal(existsSync(ran), false, 'readSecret() must not trigger PowerShell ACL repair');
});

test('GREATPING_DISABLE skips loading hosts and runner, and observer-exit table stays in sync with profiles', async (t) => {
  const { OBSERVER_EXITS } = await import('../src/integrations/observer-exit.ts');
  const { fromProfiles } = await import('../src/integrations/hosts/index.ts');
  assert.deepEqual(
    OBSERVER_EXITS,
    fromProfiles((profile) => profile.observerExit),
  );

  const h = home(t);
  const trace = [fileURLToPath(new URL('./fixtures/module-trace.mjs', import.meta.url))];
  const disabled = h.run(['hook', 'claude', '--finished'], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'disabled-startup' }),
    preload: [...trace, fixture('hook-fetch')],
    extra: { GREATPING_DISABLE: '1' },
  });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stderr, '');
  assert.equal(h.requests().length, 0);
  const loaded = h.loaded();
  assert.deepEqual(
    loaded.filter((item) => /^\.\/(?:hosts|runner|ui|update-instructions)-/.test(item)),
    [],
    `GREATPING_DISABLE=1 should skip hosts/runner/ui/update-instructions, loaded: ${loaded.join(', ')}`,
  );
});

test('a hook whose installation does not load fails open too, with its host’s code', {
  skip: process.platform === 'win32',
}, (t) => {
  const h = home(t);
  const installed = join(h.root, 'broken-install');
  mkdirSync(installed);
  cpSync(fileURLToPath(new URL('../dist', import.meta.url)), join(installed, 'dist'), {
    recursive: true,
  });
  cpSync(
    fileURLToPath(new URL('../package.json', import.meta.url)),
    join(installed, 'package.json'),
  );
  symlinkSync(
    fileURLToPath(new URL('../node_modules', import.meta.url)),
    join(installed, 'node_modules'),
  );
  // The part that handles events (and capabilities) is gone; the table of hosts is not.
  for (const name of readdirSync(join(installed, 'dist')))
    if (/^(?:runner|capabilities)-/.test(name)) rmSync(join(installed, 'dist', name));
  const run = (args) =>
    spawnSync(process.execPath, [join(installed, 'dist', 'index.js'), ...args], {
      cwd: h.root,
      env: { PATH: process.env.PATH, HOME: h.root, XDG_CONFIG_HOME: join(h.root, '.config') },
      input: '{"hook_event_name":"Stop","session_id":"broken"}',
      encoding: 'utf8',
      timeout: 20_000,
    });
  const claude = run(['hook', 'claude', '--finished']);
  assert.equal(claude.status, 0);
  assert.equal(claude.stderr, '');
  const junie = run(['hook', 'junie', '--event', 'PermissionRequest']);
  assert.equal(junie.status, 1);
  assert.equal(junie.stderr, '');
  // A command that is not a hook still says what is wrong.
  assert.equal(run(['adapter-capabilities']).status, 1);
});
