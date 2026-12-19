import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { droidSteps } from '../src/integrations/hosts/droid.ts';
import { junie as junieProfile, junieSteps } from '../src/integrations/hosts/junie.ts';

const event = (host, name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/${host}/${name}.json`, import.meta.url)));
const junie = (name) => event('junie', name);
const droid = (name) => event('factory-droid', name);
const on = { finished: true };
const off = { finished: false };
const ended = { op: 'resolve-session' };
const exited = { ...ended, unattended: true };
const prompts = { op: 'resolve-session', prompts: true };
const finished = [ended, { op: 'notify', correlation: 'finished', reason: 'finished' }];
const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

test('Junie: permission and completion match despite different input shapes and no shared call id', () => {
  const next = junie('12-permission-approved-PreToolUse-Bash');
  assert.deepEqual(junieSteps(next, on), [prompts]);
  const correlation = '["permission","Bash"]';
  assert.deepEqual(junieSteps(junie('13-permission-approved-PermissionRequest-Bash'), on), [
    { op: 'notify', reason: 'permission', correlation },
  ]);
  assert.deepEqual(junieSteps(junie('14-permission-approved-PostToolUse-Bash'), on), [
    { op: 'resolve', correlation },
  ]);
  assert.deepEqual(junieSteps(junie('17-permission-denied-PreToolUse-answer'), on), [prompts]);
  assert.deepEqual(junieSteps(junie('20-permission-auto-allowed-PreToolUse-Bash'), on), [prompts]);
});

test('Junie: questions open at AskUserQuestion and close on answer or the next prompt when cancelled', () => {
  for (const name of [
    '21-question-answered-PreToolUse-AskUserQuestion',
    '23-question-cancelled-PreToolUse-AskUserQuestion',
  ])
    assert.deepEqual(junieSteps(junie(name), on), [
      prompts,
      { op: 'notify', reason: 'question', correlation: 'question' },
    ]);
  assert.deepEqual(junieSteps(junie('22-question-answered-PostToolUse-AskUserQuestion'), on), [
    { op: 'resolve', correlation: 'question' },
  ]);
  assert.deepEqual(junieSteps(junie('02-batch-start-UserPromptSubmit'), on), [
    { op: 'resolve-session' },
  ]);
});

test('Junie: opted-in finish and failure, batch teardown vs explicit exit', () => {
  assert.deepEqual(junieSteps(junie('06-batch-finished-Stop'), on), finished);
  assert.deepEqual(junieSteps(junie('06-batch-finished-Stop'), off), [ended]);
  for (const name of ['08-api-error-400-StopFailure', '09-api-error-500-StopFailure']) {
    assert.deepEqual(junieSteps(junie(name), on), [
      ended,
      { op: 'notify', reason: 'error', correlation: 'stopped' },
    ]);
    assert.deepEqual(junieSteps(junie(name), off), [ended]);
  }
  assert.deepEqual(junieSteps(junie('07-batch-finished-SessionEnd'), on), [exited]);
  assert.deepEqual(junieSteps(junie('25-tui-exit-SessionEnd'), on), [ended]);
});

test('Droid: notification opens permission, tool end/denial closes it', () => {
  assert.deepEqual(droidSteps(droid('03-permission-approved-PreToolUse'), on), []);
  for (const name of ['04-permission-approved-Notification', '08-permission-denied-Notification'])
    assert.deepEqual(droidSteps(droid(name), on), [
      { op: 'notify', reason: 'permission', correlation: 'permission' },
    ]);
  assert.deepEqual(droidSteps(droid('05-permission-approved-PostToolUse'), on), [
    { op: 'resolve', correlation: 'permission' },
  ]);
  assert.deepEqual(droidSteps(droid('09-permission-denied-Stop'), off), [ended]);
});

test('Droid: AskUser notification is a question, and idle notification closes an interrupted dialog', () => {
  assert.deepEqual(droidSteps(droid('10-question-answered-PreToolUse'), on), []);
  assert.deepEqual(droidSteps(droid('11-question-answered-Notification'), on), [
    { op: 'notify', reason: 'question', correlation: 'question' },
  ]);
  assert.deepEqual(droidSteps(droid('12-question-answered-PostToolUse'), on), [
    { op: 'resolve', correlation: 'question' },
  ]);
  assert.deepEqual(droidSteps(droid('13-question-cancelled-Stop'), off), [ended]);
  for (const name of [
    '14-interrupt-streaming-Notification',
    '15-interrupt-with-permission-open-Notification',
  ])
    assert.deepEqual(droidSteps(droid(name), on), [prompts]);
  assert.deepEqual(
    droidSteps(
      { ...droid('11-question-answered-Notification'), notification_type: 'irrelevant' },
      on,
    ),
    [],
  );
});

test('Droid: API errors and successful runs have indistinguishable Stop events', () => {
  for (const name of ['16-api-error-400-Stop', '17-exec-finished-Stop']) {
    assert.deepEqual(droidSteps(droid(name), on), finished);
    assert.deepEqual(droidSteps(droid(name), off), [ended]);
  }
  assert.deepEqual(droidSteps(droid('07-permission-approved-SessionEnd'), on), [exited]);
});

const posix = process.platform !== 'win32';
const isolated = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'greatping junie droid '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  for (const host of ['junie', 'droid']) {
    writeFileSync(join(bin, host), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return {
    home,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      NODE_OPTIONS: `--import=${new URL('./fixtures/isolated-hosts.mjs', import.meta.url).href}`,
      PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      NO_COLOR: '1',
      CI: '1',
    },
  };
};
const run = (env, args, input = '', extra = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    env,
    encoding: 'utf8',
    input,
    timeout: 10000,
    ...extra,
  });

test('Junie attributes the folder to project_path rather than cwd', () => {
  assert.equal(junieProfile.cwd({ project_path: '/project', cwd: '/home/.junie' }), '/project');
  assert.equal(junieProfile.cwd({ cwd: '/home/.junie' }), undefined);
});

for (const [host, alias, folder, file, mcp] of [
  ['junie', 'junie', '.junie', 'config.json', 'mcp/mcp.json'],
  ['droid', 'factory-droid', '.factory', 'settings.json', 'mcp.json'],
]) {
  test(`${host}: setup is idempotent, removal restores user entries, and strict JSON is enforced`, {
    skip: !posix,
  }, (t) => {
    const { env, home } = isolated(t);
    const path = join(home, folder, file);
    mkdirSync(dirname(path), { recursive: true });
    const foreignHook = '{  "hooks": [{"command":"true", "type":"command"}] }';
    const original = `{ "hooks": { "Stop": [${foreignHook}] }, "other": "kept" }\n`;
    writeFileSync(path, original);
    const setup = ['setup', alias, '--yes'];
    const installed = run(env, setup);
    assert.equal(installed.status, 0, installed.stderr);
    const after = readFileSync(path, 'utf8');
    assert.ok(after.includes(foreignHook));
    const again = run(env, setup);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(path, 'utf8'), after);
    const removed = run(env, ['setup', alias, '--remove', '--yes']);
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(readFileSync(path, 'utf8'), original);

    for (const original of [
      '{"other": "kept"}',
      '{ "hooks" : {  \t }, "other": 0 }',
      '{\r\n  "hooks": {\r\n    "Stop": [ \t ]\r\n  }\r\n}\r\n',
      '{ \t }',
    ]) {
      writeFileSync(path, original);
      run(env, setup);
      const withHooks = readFileSync(path, 'utf8');
      assert.notEqual(withHooks, original);
      run(env, setup);
      assert.equal(readFileSync(path, 'utf8'), withHooks);
      run(env, ['setup', alias, '--remove', '--yes']);
      assert.equal(readFileSync(path, 'utf8'), original);
    }

    for (const invalid of [
      '{"hooks": { /* comments not allowed */ }}\n',
      '{"hooks":{"Stop":false}}\n',
    ]) {
      writeFileSync(path, invalid);
      run(env, setup);
      assert.equal(readFileSync(path, 'utf8'), invalid);
    }
    writeFileSync(path, original);
    chmodSync(path, 0);
    if (process.getuid?.() !== 0) {
      run(env, setup);
      chmodSync(path, 0o600);
      assert.equal(readFileSync(path, 'utf8'), original);
    }
  });

  test(`${host}: setup and removal preserve an empty MCP map and the exact user file`, {
    skip: !posix,
  }, (t) => {
    const { env, home } = isolated(t);
    const path = join(home, folder, mcp);
    mkdirSync(dirname(path), { recursive: true });
    for (const original of [
      '{ "mcpServers": { \t } }',
      '{ "other": "kept" }',
      '{ "mcpServers" : { "foreign": { "command": "true" } } }',
    ]) {
      writeFileSync(path, original);
      assert.equal(run(env, ['setup', alias, '--yes']).status, 0);
      const installed = readFileSync(path, 'utf8');
      assert.ok(JSON.parse(installed).mcpServers.greatping);
      assert.equal(run(env, ['setup', alias, '--yes']).status, 0);
      assert.equal(readFileSync(path, 'utf8'), installed);
      assert.equal(run(env, ['setup', alias, '--remove', '--yes']).status, 0);
      assert.equal(readFileSync(path, 'utf8'), original);
    }
  });
}

test('only Junie PermissionRequest exits 1, including a probe, malformed input or opted-out handler', {
  skip: !posix,
}, (t) => {
  const { env } = isolated(t);
  const prompt = JSON.stringify(junie('13-permission-approved-PermissionRequest-Bash'));
  for (const [host, flags, payload, code] of [
    ['junie', [], prompt, 1],
    ['junie', ['--event', 'PermissionRequest'], '{broken', 1],
    ['junie', ['--event', 'PermissionRequest'], '{"hook_event_name":"GreatPingProbe"}', 1],
    ['junie', [], '{"hook_event_name":"Stop"}', 0],
    ['droid', [], prompt, 0],
    ['claude', [], prompt, 0],
  ]) {
    const child = run({ ...env, GREATPING_DISABLE: '1' }, ['hook', host, ...flags], payload);
    assert.equal(child.status, code, `${host}: ${child.stderr}`);
    assert.equal(child.stdout + child.stderr, '');
  }
});

test('the installed Junie permission command fails open even when its CLI cannot start', {
  skip: !posix,
}, (t) => {
  const { env, home } = isolated(t);
  const installed = run(env, ['setup', 'junie', '--yes']);
  assert.equal(installed.status, 0, installed.stderr);
  const settings = JSON.parse(readFileSync(join(home, '.junie/config.json'), 'utf8'));
  const command = settings.hooks.PermissionRequest[0].hooks[0].command;
  const missing = command.replace(cli, join(home, 'missing.js'));
  assert.notEqual(missing, command);
  const child = spawnSync('/bin/sh', ['-c', missing], { env, encoding: 'utf8' });
  assert.equal(child.status, 1);
  assert.equal(child.stdout + child.stderr, '');
});

function pairedHookFixture(t) {
  const { env, home } = isolated(t);
  const config = join(home, '.config/greatping');
  mkdirSync(config, { recursive: true });
  const service = 'https://api.greatping.com';
  writeFileSync(
    join(config, 'config.json'),
    JSON.stringify({
      apiUrl: service,
      machineId: 'test-machine',
      machineToken: 'test-token',
      hostReadiness: { headerSeen: true, ready: true },
    }),
  );
  const record = join(home, 'requests.ndjson');
  const fixture = new URL('./fixtures/hook-fetch.mjs', import.meta.url).href;
  return {
    home,
    record,
    env: {
      ...env,
      NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${fixture}`,
      GREATPING_TEST_RECORD: record,
      GREATPING_TEST_SERVICE: service,
      GREATPING_TEST_HOSTS_READY: '1',
      GREATPING_TEST_REPORT: '1',
      GREATPING_TEST_PRESENCE: 'away',
    },
  };
}

test('a detached profile sends the original hook time, not its copy’s startup time', {
  skip: !posix,
}, (t) => {
  const { env, record } = pairedHookFixture(t);
  const timestamp = Date.now() - 2000;
  for (const host of ['junie', 'droid']) {
    const child = run(
      env,
      ['hook', host, '--detached', '--finished'],
      JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'fixture-session',
        timestamp,
        steps: [{ op: 'notify', reason: 'finished', correlation: 'fixture-digest' }],
      }),
    );
    assert.equal(child.status, 0, child.stderr);
    const requests = readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse);
    const sent = requests.find(({ path, body }) => path === '/v1/requests' && body.host === host);
    assert.equal(sent?.body.at, timestamp);
    assert.equal(sent?.unexpected, false);
  }
});

for (const [host, opening, closing, openingExit] of [
  [
    'junie',
    junie('13-permission-approved-PermissionRequest-Bash'),
    junie('14-permission-approved-PostToolUse-Bash'),
    1,
  ],
  [
    'droid',
    droid('04-permission-approved-Notification'),
    droid('05-permission-approved-PostToolUse'),
    0,
  ],
]) {
  test(`${host}: a tool closing processed first suppresses a delayed opening`, {
    skip: !posix,
  }, async (t) => {
    const { env, home, record } = pairedHookFixture(t);
    const gate = join(home, 'gate');
    const stage = join(home, 'stage-hook.mjs');
    writeFileSync(
      stage,
      `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { setTimeout } from 'node:timers/promises';
      if (process.argv.includes('--detached')) {
        const phase = process.env.GREATPING_TEST_PHASE;
        const mark = (suffix) => writeFileSync(join(${JSON.stringify(home)}, phase + suffix), '');
        process.once('exit', () => mark('-exited'));
        mark('-started');
        if (phase === 'open')
          for (let n = 0; n < 240 && !existsSync(${JSON.stringify(gate)}); n++) await setTimeout(25);
      }
    `,
    );
    const hook = (phase, input) =>
      run(
        {
          ...env,
          NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${pathToFileURL(stage).href}`,
          GREATPING_TEST_PHASE: phase,
        },
        ['hook', host],
        JSON.stringify(input),
      );
    const until = async (name) => {
      const path = join(home, name);
      for (const deadline = Date.now() + 4000; !existsSync(path) && Date.now() < deadline; )
        await pause(20);
      assert.ok(existsSync(path), name);
    };
    assert.equal(hook('open', opening).status, openingExit);
    try {
      await until('open-started');
      assert.equal(hook('close', closing).status, 0);
      await until('close-exited');
    } finally {
      writeFileSync(gate, '');
      await until('open-exited');
    }
    const calls = existsSync(record)
      ? readFileSync(record, 'utf8').trim().split('\n').map(JSON.parse)
      : [];
    assert.ok(!calls.some(({ path }) => path === '/v1/requests'), 'the old prompt never alerted');
  });
}

test('the detached Droid observer does not inherit the Factory key', {
  skip: !posix,
}, async (t) => {
  const { env, home } = isolated(t);
  const importFile = join(home, 'check-env.mjs');
  const result = join(home, 'handoff-env');
  writeFileSync(
    importFile,
    `import { renameSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--detached')) {
  const names = Object.keys(process.env);
  const report = JSON.stringify({
    factory: names.includes('FACTORY_API_KEY'),
    control: names.includes('GREATPING_TEST_CONTROL'),
  });
  // Publish after the observer's last writes so teardown never races its work.
  process.once('exit', () => {
    const result = ${JSON.stringify(result)};
    writeFileSync(result + '.tmp', report);
    renameSync(result + '.tmp', result);
  });
}`,
  );
  const hook = run(
    {
      ...env,
      NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${pathToFileURL(importFile).href}`,
      FACTORY_API_KEY: 'fake-fixture-not-a-credential',
      GREATPING_TEST_CONTROL: '1',
    },
    ['hook', 'droid', '--finished'],
    JSON.stringify(droid('17-exec-finished-Stop')),
  );
  assert.equal(hook.status, 0, hook.stderr);
  for (let attempt = 0; attempt < 100 && !existsSync(result); attempt++) await pause(30);
  assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), { factory: false, control: true });
});
