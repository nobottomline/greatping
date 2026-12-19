import './fixtures/isolated-hosts.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { attribute } from '../src/integrations/attribution.ts';
import { coversHost } from '../src/integrations/coverage-check.ts';
import { findHostCommand } from '../src/integrations/detection.ts';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import { devin, devinSteps } from '../src/integrations/hosts/devin.ts';
import { jsonMcpPath, registerJsonMcp, unregisterJsonMcp } from '../src/integrations/mcp.ts';
import { ownedAssets } from '../src/integrations/ownership.ts';
import { stableNode } from './fixtures/stable-node.mjs';

const event = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/devin/${name}.json`, import.meta.url)));
const on = { finished: true };
const ended = { op: 'resolve-session' };

test('Devin uses its own shell and question names under Claude event names', () => {
  const before = event('x1-extracted-PreToolUse');
  const asking = event('x2-extracted-PermissionRequest');
  const result = event('04-user-shell-after-prompt-PostToolUse');
  const opened = devinSteps(asking, on);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].reason, 'permission');
  assert.deepEqual(devinSteps(before, on), []);
  assert.deepEqual(devinSteps(result, on), [
    { op: 'resolve', correlation: JSON.stringify(['call', result.tool_use_id]) },
    { op: 'resolve', correlation: opened[0].correlation },
  ]);

  const question = { tool_name: 'ask_user_question', tool_input: { questions: ['fixture'] } };
  const questionOpened = devinSteps({ ...before, ...question }, on);
  assert.equal(questionOpened.length, 1);
  assert.equal(questionOpened[0].reason, 'question');
  assert.deepEqual(devinSteps({ ...asking, ...question }, on), []);
  assert.deepEqual(devinSteps({ ...result, ...question }, on), [
    { op: 'resolve', correlation: JSON.stringify(['call', result.tool_use_id]) },
    { op: 'resolve', correlation: questionOpened[0].correlation },
  ]);
  const questionWithId = { ...question, tool_use_id: result.tool_use_id };
  assert.deepEqual(devinSteps({ ...before, ...questionWithId }, on), [
    {
      op: 'notify',
      correlation: JSON.stringify(['call', result.tool_use_id]),
      reason: 'question',
    },
  ]);
  assert.deepEqual(devinSteps({ ...before, tool_name: 'AskUserQuestion' }, on), []);
});

test('Devin cleans up at the next prompt, Stop, or session unload', () => {
  assert.deepEqual(devinSteps(event('03-turn-UserPromptSubmit'), on), [{ op: 'resolve-session' }]);
  const stop = event('x3-extracted-Stop');
  assert.deepEqual(devinSteps(stop, on), [
    ended,
    { op: 'notify', correlation: `finished:${stop.prompt_id}`, reason: 'finished' },
  ]);
  assert.deepEqual(devinSteps(stop, { finished: false }), [ended]);
  assert.deepEqual(devinSteps({ ...stop, stop_hook_active: true }, on), [ended]);
  assert.deepEqual(devinSteps(event('06-client-exit-SessionEnd'), on), [
    { ...ended, unattended: true },
  ]);
  for (const name of ['01-session-start-SessionStart', '05-compact-manual-PreCompact'])
    assert.deepEqual(devinSteps(event(name), on), []);
  for (const hook_event_name of ['StopFailure', 'Interrupt', 'Elicitation'])
    assert.deepEqual(devinSteps({ ...stop, hook_event_name }, on), []);
});

test('only the hook-local Devin marker reattributes an imported Claude event', () => {
  const asking = event('x2-extracted-PermissionRequest');
  const env = { DEVIN_PROJECT_DIR: '/fixture/project' };
  const base = { reads: (host, handler) => host === 'devin' && devin.reads.includes(handler) };
  assert.deepEqual(attribute('claude', asking, { ...base, covers: () => false }, env), {
    action: 'move',
    host: 'devin',
  });
  assert.deepEqual(attribute('claude', asking, { ...base, covers: () => true }, env), {
    action: 'drop',
    host: 'devin',
    rule: 'covered',
  });
  assert.deepEqual(
    attribute(
      'claude',
      asking,
      { ...base, covers: () => true },
      {
        AI_AGENT: 'devin_3000-16-11_agent',
        CLAUDE_PROJECT_DIR: '/fixture/project',
      },
    ),
    { action: 'keep' },
  );
});

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-two-hosts-'));
  const original = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    QODER_CONFIG_DIR: process.env.QODER_CONFIG_DIR,
    QODERCN_CONFIG_DIR: process.env.QODERCN_CONFIG_DIR,
  };
  const config = join(home, 'config');
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    QODER_CONFIG_DIR: join(home, '.qoder'),
  });
  try {
    await fn(home, config);
  } finally {
    for (const [key, value] of Object.entries(original))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  }
}

const launcherIn = (home) => ({
  command: stableNode(home),
  args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
});

test('Qoder and Devin setup is repeatable and removes only owned JSONC entries', async () => {
  await withHome((home) => {
    const launcher = launcherIn(home);
    for (const id of ['qoder', 'devin']) {
      const host = HOSTS[id];
      const path = host.settingsPath();
      mkdirSync(dirname(path), { recursive: true });
      const original = `{
  // The foreign hook and the user's setting stay.
  "hooks": {
    "SessionStart": [{"hooks":[{"type":"command","command":"true"}]} /* keep this hook */,],
    "PostToolUse": [ ]
  },
  "userSetting": true,
  "mcpServers": { }
}`;
      writeFileSync(path, original);
      installHooks(host, launcher, true);
      assert.notEqual(inspectHooks(host).status, 'broken');
      const setup = readFileSync(path, 'utf8');
      assert.ok(setup.includes('{"hooks":[{"type":"command","command":"true"}]}'));
      assert.match(setup, /\/\/ The foreign hook/);
      installHooks(host, launcher, true);
      assert.equal(readFileSync(path, 'utf8'), setup);
      assert.equal(registerJsonMcp(id, launcher), null);
      assert.equal(uninstallHooks(host), true);
      assert.equal(unregisterJsonMcp(id), true);
      assert.equal(readFileSync(path, 'utf8'), original);
      assert.equal(inspectHooks(host).status, 'off');

      const mcp = jsonMcpPath(id);
      const foreignMcp =
        '{"mcpServers":{"foreign":{"command":"true"} /* keep this MCP server */,}}';
      writeFileSync(mcp, foreignMcp);
      assert.equal(registerJsonMcp(id, launcher), null);
      assert.equal(unregisterJsonMcp(id), true);
      assert.equal(readFileSync(mcp, 'utf8'), foreignMcp);
    }
  });
});

test('these adapters do not replace unreadable files or an unsupported Devin event', async () => {
  await withHome((home) => {
    const launcher = launcherIn(home);
    for (const id of ['qoder', 'devin']) {
      const host = HOSTS[id];
      const path = host.settingsPath();
      mkdirSync(dirname(path), { recursive: true });
      const invalid = '{ "hooks": ';
      writeFileSync(path, invalid);
      assert.throws(() => installHooks(host, launcher, true), /not valid JSON/);
      assert.equal(readFileSync(path, 'utf8'), invalid);
    }
    const host = HOSTS.devin;
    const path = host.settingsPath();
    const unsupported = '{"hooks":{"PostToolUseFailure":[]}}\n';
    writeFileSync(path, unsupported);
    assert.throws(() => installHooks(host, launcher, true), /hook schema/);
    assert.equal(readFileSync(path, 'utf8'), unsupported);
    assert.equal(inspectHooks(host).status, 'broken');
    for (const handler of [
      { type: 'http', url: 'https://example.test' },
      { type: 'command', command: 7 },
      { type: 'prompt', prompt: 'fixture', timeout: '5' },
      { type: 'command', command: 'true', show_output: 'yes' },
    ]) {
      const invalidHandler = JSON.stringify({ hooks: { Stop: [{ hooks: [handler] }] } });
      writeFileSync(path, invalidHandler);
      assert.throws(() => installHooks(host, launcher, true), /hook schema/);
      assert.equal(readFileSync(path, 'utf8'), invalidHandler);
    }
    assert.equal(
      ownedAssets().some((asset) => asset.kind === 'hooks'),
      false,
    );
  });
});

test('a fresh Qoder China install outside PATH selects its own settings', async () => {
  await withHome((home) => {
    delete process.env.QODER_CONFIG_DIR;
    delete process.env.QODERCN_CONFIG_DIR;
    const executable = join(
      home,
      '.local',
      'bin',
      process.platform === 'win32' ? 'qoderclicn.exe' : 'qoderclicn',
    );
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, '', { mode: 0o755 });
    assert.equal(findHostCommand('qoder'), executable);
    assert.equal(HOSTS.qoder.settingsPath(), join(home, '.qoder-cn', 'settings.json'));
  });
});

test('Qoder reports the two host switches that disable its installed hooks', async () => {
  await withHome((home) => {
    const launcher = launcherIn(home);
    const host = HOSTS.qoder;
    const path = host.settingsPath();
    mkdirSync(dirname(path), { recursive: true });
    for (const [original, flag] of [
      ['{"disableAllHooks":true}', 'disableAllHooks'],
      ['{"hooksConfig":{"enabled":false}}', 'hooksConfig.enabled'],
    ]) {
      writeFileSync(path, original);
      installHooks(host, launcher, true);
      assert.ok(inspectHooks(host).disabled?.includes(flag));
      assert.equal(uninstallHooks(host), true);
      assert.equal(readFileSync(path, 'utf8'), original);
    }
  });
});

test('an uncovered imported hook runs with detached Devin delivery, then drops once covered', async () => {
  await withHome(async (home, config) => {
    const launcher = launcherIn(home);
    const record = join(home, 'requests.ndjson');
    const apiUrl = 'https://api.greatping.com';
    const fixture = fileURLToPath(new URL('./fixtures/hook-fetch.mjs', import.meta.url));
    const directory = join(config, 'greatping');
    mkdirSync(join(directory, 'hook-state'), { recursive: true });
    writeFileSync(
      join(directory, 'config.json'),
      JSON.stringify({
        apiUrl,
        machineId: 'test-machine',
        machineToken: 'test-token',
        hostReadiness: { headerSeen: true, ready: true },
      }),
    );
    const env = {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: config,
      PATH: process.env.PATH,
      DEVIN_PROJECT_DIR: home,
      GREATPING_TEST_SERVICE: apiUrl,
      GREATPING_TEST_RECORD: record,
      GREATPING_TEST_HOSTS_READY: '1',
      GREATPING_TEST_REPORT: '1',
      GREATPING_TEST_PRESENCE: 'present',
    };
    const calls = () =>
      existsSync(record)
        ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [];
    const asking = event('x2-extracted-PermissionRequest');
    const invoke = (payload) => {
      const result = spawnSync(
        launcher.command,
        ['--import', fixture, ...launcher.args, 'hook', 'claude', '--finished'],
        { input: JSON.stringify(payload), cwd: home, env, encoding: 'utf8', timeout: 10000 },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0);
      assert.equal(result.stdout + result.stderr, '');
    };
    invoke(asking);
    assert.ok(
      !calls().some((call) => call.path === '/v1/requests'),
      'A waiting host returns before the hold',
    );
    for (const end = Date.now() + 6000; Date.now() < end; ) {
      if (calls().some((call) => call.path === '/v1/requests')) break;
      await pause(60);
    }
    assert.deepEqual(
      calls()
        .filter((call) => call.path === '/v1/requests')
        .map((call) => [call.body.host, call.body.reason]),
      [['devin', 'permission']],
    );

    installHooks(HOSTS.devin, launcher, true);
    assert.equal(inspectHooks(HOSTS.devin).status, 'ok');
    invoke({ ...asking, session_id: 'second-fixture-session' });
    const drops = JSON.parse(
      readFileSync(join(directory, 'hook-state', 'attribution.seen'), 'utf8'),
    );
    assert.equal(
      drops.find((drop) => drop.handler === 'claude' && drop.host === 'devin')?.rule,
      'covered',
    );
    const settings = HOSTS.devin.settingsPath();
    const configured = JSON.parse(readFileSync(settings, 'utf8'));
    configured.hooks.PermissionRequest[0].matcher = '^exec$';
    writeFileSync(settings, JSON.stringify(configured));
    assert.ok(coversHost('devin', asking));
    assert.ok(!coversHost('devin', { ...asking, tool_name: 'write' }));
    // No Claude heartbeat was counted for this host.
    assert.ok(!existsSync(join(directory, 'hook-state', 'claude.seen')));
  });
});
