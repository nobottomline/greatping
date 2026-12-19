import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import { traeCliSteps } from '../src/integrations/hosts/trae-cli.ts';
import { zcode, zcodeSteps } from '../src/integrations/hosts/zcode.ts';
import {
  inspectMcp,
  managedMcpPath,
  registerManagedMcp,
  unregisterManagedMcp,
} from '../src/integrations/mcp.ts';
import { handedEvent } from '../src/integrations/runner.ts';
import { stableNode } from './fixtures/stable-node.mjs';

const event = (host, name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/${host}/${name}.json`, import.meta.url)));
const z = (name) => event('zcode', name);
const t = (name) => event('trae-cli', name);
const on = { finished: true };
const off = { finished: false };
const end = { op: 'resolve-session' };
const next = { op: 'resolve-session' };

test('ZCode uses the host timestamp and does not infer permission from a headless denial', () => {
  const stop = z('03-p-finished-Stop');
  assert.equal(zcode.time(stop), Date.parse(stop.timestamp));
  assert.equal(zcode.time({ timestamp: 'invalid' }), undefined);
  assert.deepEqual(zcodeSteps(z('06-permission-headless-denied-PreToolUse-Bash'), on), []);
  assert.deepEqual(zcodeSteps(z('02-p-finished-UserPromptSubmit'), on), [next]);
  assert.deepEqual(zcodeSteps(stop, off), [end]);
  assert.deepEqual(zcodeSteps(stop, on), [
    end,
    { op: 'notify', correlation: `finished:${stop.turnId}`, reason: 'finished' },
  ]);
});

test('ZCode correlates matching call ids, closes failures, and cleans up on Stop', () => {
  const ask = z('09-question-headless-PreToolUse-AskUserQuestion');
  const [question] = zcodeSteps(ask, on);
  assert.equal(question.reason, 'question');
  // The lab could observe an unanswerable question in -p, not a desktop answer.
  assert.deepEqual(zcodeSteps({ ...ask, hook_event_name: 'PostToolUse' }, on), [
    { op: 'resolve', correlation: question.correlation },
  ]);
  assert.deepEqual(zcodeSteps(z('10-question-headless-Stop'), off), [end]);
  // PermissionRequest is a shape extracted from ZCode's runtime, not a capture.
  const permission = z('11-permission-source-extract-PermissionRequest-Bash');
  assert.equal(zcodeSteps(permission, on)[0].reason, 'permission');
  const failure = z('08-tool-failure-PostToolUseFailure-Bash');
  assert.deepEqual(zcodeSteps(failure, on), [
    { op: 'resolve', correlation: JSON.stringify(['call', failure.turnId, failure.tool_use_id]) },
  ]);
  assert.deepEqual(zcodeSteps({ ...permission, tool_name: 'AskUserQuestion' }, on), []);
});

test('TRAE CLI closes approvals only on the result, and Esc closes denials and questions', () => {
  for (const [opening, closing, reason] of [
    [
      '10-permission-approved-PermissionRequest-Bash',
      '11-permission-approved-PostToolUse-Bash',
      'permission',
    ],
    [
      '14-question-answered-PreToolUse-AskUserQuestion',
      '15-question-answered-PostToolUse-AskUserQuestion',
      'question',
    ],
  ]) {
    const [step] = traeCliSteps(t(opening), on);
    assert.equal(step.reason, reason);
    assert.deepEqual(traeCliSteps(t(closing), on), [
      { op: 'resolve', correlation: step.correlation },
    ]);
  }
  for (const name of [
    '13-permission-denied-Interrupt',
    '16-question-cancelled-Interrupt',
    '17-interrupt-streaming-Interrupt',
    '18-interrupt-running-tool-Interrupt',
  ])
    assert.deepEqual(traeCliSteps(t(name), on), [end], name);
  assert.deepEqual(traeCliSteps(t('02-exec-shell-UserPromptSubmit'), on), [next]);
});

test('TRAE CLI ignores retryable failures and closes an exec without losing its finish', () => {
  for (const name of [
    '04-exec-shell-PostModelRequest',
    '08-exec-shell-Notification',
    '20-api-error-400-PostModelRequest',
    '21-api-error-500-PostModelRequest',
  ])
    assert.deepEqual(traeCliSteps(t(name), on), [], name);
  const stop = t('07-exec-shell-Stop');
  assert.deepEqual(traeCliSteps(stop, on), [
    end,
    { op: 'notify', correlation: `finished:${stop.turn_id}`, reason: 'finished' },
  ]);
  assert.deepEqual(traeCliSteps(stop, off), [end]);
  for (const name of ['09-exec-shell-SessionEnd', '19-tui-exit-SessionEnd'])
    assert.deepEqual(traeCliSteps(t(name), on), [{ ...end, unattended: true }]);
});

function sandbox(context) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-zcode-trae-test-'));
  const env = {
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, '.config'),
    TRAE_HOME: join(dir, '.trae'),
    TRAECLI_HOME: join(dir, '.trae', 'cli'),
  };
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  context.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('the TRAE detached handoff carries no prompt, tool input, or prompt-derived names', (context) => {
  sandbox(context);
  const promptBearing = 'prompt-fragment-never-forward';
  const event = t('10-permission-approved-PermissionRequest-Bash');
  const eventData = {
    ...event,
    thread_name: promptBearing,
    session_name: promptBearing,
    tool_input: { command: promptBearing },
    prompt: promptBearing,
  };
  const handed = handedEvent('trae-cli', eventData, on);
  assert.equal(handed.steps[0].reason, 'permission');
  assert.deepEqual(Object.keys(handed).sort(), [
    'cwd',
    'hook_event_name',
    'session_id',
    'steps',
    'timestamp',
  ]);
  assert.ok(Number.isFinite(handed.timestamp) && handed.timestamp <= Date.now());
  assert.ok(!JSON.stringify(handed).includes(promptBearing));
});

function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test('strict JSON setup is repeatable and removes only own entries, byte for byte', (context) => {
  const launcher = { command: stableNode(sandbox(context)), args: [] };
  const originals = {
    zcode: [
      '{"hooks": {\r\n  "enabled":true,"timeoutMs":300,"events": { "SessionStart": [], "PreToolUse": [ ], "Stop":[{"hooks":[{"type":"process","command":"true","args":[]}]}] }\r\n},"mcp": {"servers":{ }}, "unrelated": [1,2]}',
      '{  "hooks" :  { } }\n',
      '{   }',
    ],
    'trae-cli': [
      '{ "hooks" : {"Stop" : [ {"hooks":[ {"type":"command","command":"true"} ]} ], "PreToolUse":[]} }\r\n',
      '{ "hooks" : { } }',
    ],
  };
  for (const [id, examples] of Object.entries(originals)) {
    const host = HOSTS[id];
    const file = host.settingsPath();
    for (const original of examples) {
      put(file, original);
      installHooks(host, launcher, true);
      if (id === 'zcode') assert.equal(registerManagedMcp(id, launcher), null);
      const expected = readFileSync(file, 'utf8');
      assert.deepEqual(JSON.parse(expected).hooks?.enabled, id === 'zcode' ? true : undefined);
      assert.equal(inspectHooks(host).status, 'ok');
      installHooks(host, launcher, true);
      if (id === 'zcode') assert.equal(registerManagedMcp(id, launcher), null);
      assert.equal(readFileSync(file, 'utf8'), expected, id);
      assert.equal(uninstallHooks(host), true);
      if (id === 'zcode') assert.equal(unregisterManagedMcp(id), true);
      assert.equal(readFileSync(file, 'utf8'), original, id);
    }
  }
});

test('strict hook files are not edited when malformed, duplicate, or invalid for the host', (context) => {
  const launcher = { command: stableNode(sandbox(context)), args: [] };
  for (const id of ['zcode', 'trae-cli']) {
    const host = HOSTS[id];
    const file = host.settingsPath();
    const strict =
      id === 'zcode' ? '{"hooks":{"events":{"StopFailure":[]}}}' : '{"hooks":{"StopFailure":[]}}';
    const knownEvent = (group) =>
      JSON.stringify({
        hooks: id === 'zcode' ? { events: { Stop: [group] } } : { Stop: [group] },
      });
    for (const original of [
      '{',
      '{"hooks":{},"hooks":{}}',
      '{"hooks":null}',
      strict,
      knownEvent({ hooks: [{ type: 'not-a-hook' }] }),
      knownEvent({ hooks: [{ type: 'command' }] }),
      knownEvent({ matcher: 7, hooks: [{ type: 'command', command: 'true' }] }),
    ]) {
      put(file, original);
      assert.equal(inspectHooks(host).unreadable, true, id);
      assert.throws(() => installHooks(host, launcher, true));
      assert.throws(() => uninstallHooks(host));
      assert.equal(readFileSync(file, 'utf8'), original, id);
    }
  }
});

test('a different tool in a directory named greatping is not an owned hook', (context) => {
  const launcher = { command: stableNode(sandbox(context)), args: [] };
  const host = HOSTS.zcode;
  const audit = {
    type: 'process',
    command: '/usr/bin/env',
    args: ['node', '/workspace/greatping/audit-helper.mjs', 'hook', 'zcode'],
  };
  const file = host.settingsPath();
  const original = JSON.stringify({
    hooks: { enabled: true, events: { Stop: [{ hooks: [audit] }] } },
  });
  put(file, original);
  assert.equal(inspectHooks(host).status, 'off');
  installHooks(host, launcher, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).hooks.events.Stop[0].hooks, [audit]);
  assert.equal(uninstallHooks(host), true);
  assert.equal(readFileSync(file, 'utf8'), original);
});

test('ZCode setup respects existing disabled hooks and does not shadow compatibility MCP servers', (context) => {
  const home = sandbox(context);
  const launcher = { command: stableNode(home), args: [] };
  const host = HOSTS.zcode;
  const original = '{"hooks": {"enabled":false,"events":{"Stop":[]}}}';
  put(host.settingsPath(), original);
  installHooks(host, launcher, true);
  assert.match(inspectHooks(host).disabled, /hooks.enabled/);
  assert.equal(uninstallHooks(host), true);
  assert.equal(readFileSync(host.settingsPath(), 'utf8'), original);
  const fallback = join(home, '.agents', 'mcp.json');
  const servers = '{"mcpServers":{"foreign":{"command":"true"}}}';
  put(fallback, servers);
  assert.match(registerManagedMcp('zcode', launcher), /would hide/);
  assert.equal(readFileSync(fallback, 'utf8'), servers);
  assert.equal(readFileSync(host.settingsPath(), 'utf8'), original);
});

test('TRAE CLI MCP leaves foreign TOML byte for byte and refuses a foreign GreatPing entry', (context) => {
  const launcher = { command: stableNode(sandbox(context)), args: [] };
  const id = 'trae-cli';
  const file = managedMcpPath(id);
  const original = '# user\r\n[other]\r\nvalue=42\r\n[mcp_servers.foreign]\r\ncommand = "true"';
  put(file, original);
  assert.equal(registerManagedMcp(id, launcher), null);
  assert.equal(inspectMcp(id).registered, true);
  const installed = readFileSync(file, 'utf8');
  assert.ok(installed.startsWith(original));
  assert.equal(registerManagedMcp(id, launcher), null);
  assert.equal(readFileSync(file, 'utf8'), installed);
  assert.equal(unregisterManagedMcp(id), true);
  assert.equal(readFileSync(file, 'utf8'), original);
  const foreign = '[mcp_servers.greatping]\ncommand="some-other-tool"\n';
  put(file, foreign);
  assert.match(registerManagedMcp(id, launcher), /left as it is/);
  assert.equal(unregisterManagedMcp(id), false);
  assert.equal(readFileSync(file, 'utf8'), foreign);
});
