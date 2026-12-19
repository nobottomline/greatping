import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  scriptProblem,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import { crush, crushSteps } from '../src/integrations/hosts/crush.ts';
import { registerJsonMcp, unregisterJsonMcp } from '../src/integrations/mcp.ts';
import { stableNode } from './fixtures/stable-node.mjs';

const event = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/crush/${name}.json`, import.meta.url)));
const on = { finished: true };
const off = { finished: false };
const resolved = (id) => [{ op: 'resolve', correlation: JSON.stringify(['call', id]) }];
const ended = { op: 'resolve-session' };

test('Crush asks a permission only for PermissionRequest and closes it at the decision', () => {
  assert.deepEqual(crushSteps(event('03-permission-approved-PreToolUse'), on), []);
  assert.deepEqual(crushSteps(event('04-permission-approved-PermissionRequest'), on), [
    { op: 'notify', reason: 'permission', correlation: '["call","call_fixture2"]' },
  ]);
  assert.deepEqual(
    crushSteps(event('05-permission-approved-PermissionResult'), on),
    resolved('call_fixture2'),
  );
  assert.deepEqual(crushSteps(event('06-permission-approved-PostToolUse'), on), []);
  assert.deepEqual(crushSteps(event('09-permission-denied-PostToolUseFailure'), on), []);
  assert.deepEqual(
    crushSteps(event('10-permission-denied-PermissionResult'), on),
    resolved('call_fixture4'),
  );
  assert.deepEqual(
    crushSteps(event('12-permission-esc-PermissionResult'), on),
    resolved('call_fixture6'),
  );
  assert.deepEqual(
    crushSteps(event('18-quit-with-permission-open-PermissionResult'), on),
    resolved('call_fixture11'),
  );
  assert.deepEqual(
    crushSteps({ ...event('05-permission-approved-PermissionResult'), decision: 'pending' }, on),
    [],
  );
});

test('Crush correlates LSP approvals that have no tool call ID', () => {
  for (const tool of ['lsp_rename', 'lsp_replace_symbol']) {
    const payload = { session_id: 'fixture', tool_name: tool, tool_input: null };
    const [opening] = crushSteps({ ...payload, hook_event_name: 'PermissionRequest' }, on);
    assert.equal(opening.reason, 'permission');
    assert.deepEqual(
      crushSteps({ ...payload, hook_event_name: 'PermissionResult', decision: 'granted' }, on),
      [{ op: 'resolve', correlation: opening.correlation }],
    );
  }
});

test('Crush questions come from the question tool and close on answer or failure', () => {
  const asked = event('13-question-answered-PreToolUse');
  assert.deepEqual(crushSteps(asked, on), [
    { op: 'notify', reason: 'question', correlation: '["call","call_fixture9"]' },
  ]);
  assert.deepEqual(
    crushSteps(event('14-question-answered-PostToolUse'), on),
    resolved('call_fixture9'),
  );
  assert.deepEqual(
    crushSteps(event('15-question-cancelled-PostToolUseFailure'), on),
    resolved('call_fixture10'),
  );
  assert.deepEqual(crushSteps({ ...asked, tool_use_id: undefined }, on), []);
});

test('Crush finishes, fails, closes on a new turn, interrupts and exits', () => {
  assert.deepEqual(crushSteps(event('22-headless-finished-TurnEnd'), on), [
    ended,
    { op: 'notify', reason: 'finished', correlation: 'finished' },
  ]);
  assert.deepEqual(crushSteps(event('22-headless-finished-TurnEnd'), off), [ended]);
  for (const name of ['20-api-error-400-StopFailure', '21-api-error-500-StopFailure']) {
    assert.deepEqual(crushSteps(event(name), on), [
      ended,
      { op: 'notify', reason: 'error', correlation: 'stopped' },
    ]);
    assert.deepEqual(crushSteps(event(name), off), [ended]);
  }
  assert.deepEqual(crushSteps(event('01-tui-startup-SessionStart'), on), []);
  assert.deepEqual(crushSteps(event('02-permission-approved-TurnStart'), on), [
    { op: 'resolve-session' },
  ]);
  assert.deepEqual(crushSteps(event('16-stream-esc-Interrupt'), on), [ended]);
  assert.deepEqual(crushSteps(event('23-headless-finished-SessionEnd'), on), [
    { ...ended, unattended: true },
  ]);
  assert.deepEqual(crushSteps({ hook_event_name: 'TurnEnd' }, on), []);
});

function sandbox(t, run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping crush '));
  const dir = join(root, 'global config');
  mkdirSync(dir);
  const saved = Object.fromEntries(
    ['HOME', 'XDG_CONFIG_HOME', 'CRUSH_GLOBAL_CONFIG', 'CRUSH_SKILLS_DIR', 'PATH'].map((name) => [
      name,
      process.env[name],
    ]),
  );
  Object.assign(process.env, {
    HOME: root,
    XDG_CONFIG_HOME: root,
    CRUSH_GLOBAL_CONFIG: dir,
    CRUSH_SKILLS_DIR: join(root, 'chosen skills'),
    PATH: [root, process.env.PATH].join(delimiter),
  });
  const binary = join(root, 'crush');
  writeFileSync(binary, '#!/bin/sh\nprintf "crush version v0.104.0\\n"\n', { mode: 0o755 });
  const launcher = { command: stableNode(root), args: [] };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  run({ path: join(dir, 'crushrc'), launcher, root, binary });
}

const posix = { skip: process.platform === 'win32' };

test(
  'Crush hook setup is repeatable and removal restores the surrounding script exactly',
  posix,
  (t) => {
    sandbox(t, ({ path, launcher, root }) => {
      // Keep a user's hook, a command that must never run during setup and a
      // final line with no newline. Edits they make after our block also stay.
      const before =
        '# my config\nhook add TurnEnd --name mine --command true\n' +
        `touch "${join(root, 'must-not-execute')}"`;
      writeFileSync(path, before, { mode: 0o640 });
      installHooks(HOSTS.crush, launcher, true);
      const configured = readFileSync(path, 'utf8');
      assert.ok(configured.endsWith(before));
      assert.ok(configured.indexOf('# BEGIN GreatPing hooks') < configured.indexOf('# my config'));
      assert.match(configured, /--matcher '\^question\$'/);
      assert.equal(inspectHooks(HOSTS.crush).status, 'ok');
      assert.equal(inspectHooks(HOSTS.crush).signals.TurnEnd.finished, true);
      assert.equal(statSync(path).mode & 0o777, 0o640);
      assert.equal(existsSync(join(root, 'must-not-execute')), false);
      installHooks(HOSTS.crush, launcher, true);
      assert.equal(readFileSync(path, 'utf8'), configured);
      assert.equal(readFileSync(`${path}.greatping-backup`, 'utf8'), before);
      const after = '\n# appended by the user\n';
      writeFileSync(path, configured + after);
      // Repair changes GreatPing's flags in place, without changing hook order.
      installHooks(HOSTS.crush, launcher, false);
      assert.equal(inspectHooks(HOSTS.crush).finished, false);
      assert.ok(readFileSync(path, 'utf8').endsWith(after));
      assert.equal(uninstallHooks(HOSTS.crush), true);
      assert.equal(readFileSync(path, 'utf8'), before + after);
      assert.equal(uninstallHooks(HOSTS.crush), false);
    });
  },
);

test(
  'Crush keeps a shebang first and does not join a later command onto it on removal',
  posix,
  (t) => {
    sandbox(t, ({ path, launcher }) => {
      const shebang = '#!/bin/bash';
      const command = 'echo user-command\n';
      writeFileSync(path, shebang);
      installHooks(HOSTS.crush, launcher, true);
      const installed = readFileSync(path, 'utf8');
      assert.ok(installed.startsWith(`${shebang}\n`));
      writeFileSync(path, installed + command);
      assert.equal(uninstallHooks(HOSTS.crush), true);
      assert.equal(readFileSync(path, 'utf8'), `${shebang}\n${command}`);

      const original = `${shebang} # user comment \\\n${command}`;
      writeFileSync(path, original);
      installHooks(HOSTS.crush, launcher, true);
      assert.equal(uninstallHooks(HOSTS.crush), true);
      assert.equal(readFileSync(path, 'utf8'), original);
    });
  },
);

test('Crush removes a script it created, but not a pre-existing empty script', posix, (t) => {
  sandbox(t, ({ path, launcher }) => {
    installHooks(HOSTS.crush, launcher, true);
    assert.ok(existsSync(path));
    assert.equal(uninstallHooks(HOSTS.crush), true);
    assert.equal(existsSync(path), false);
    writeFileSync(path, '');
    installHooks(HOSTS.crush, launcher, true);
    assert.equal(uninstallHooks(HOSTS.crush), true);
    assert.equal(readFileSync(path, 'utf8'), '');
  });
});

test('Crush reports a saved version-specific Node launcher as outdated', posix, (t) => {
  sandbox(t, ({ root }) => {
    const versioned = join(root, 'v24.22.3');
    mkdirSync(versioned);
    installHooks(HOSTS.crush, { command: stableNode(versioned), args: [] }, true);
    const hooks = inspectHooks(HOSTS.crush);
    assert.equal(hooks.status, 'outdated');
    assert.match(hooks.problem, /tied to one Node version/);
  });
});

test(
  'Crush refuses malformed scripts, edited blocks, unsupported releases and unreadable config',
  posix,
  (t) => {
    sandbox(t, ({ path, launcher, binary }) => {
      const bad = 'if true; then\n';
      writeFileSync(path, bad);
      // Looking starts no shell; `greatping doctor` and install check the syntax.
      assert.equal(inspectHooks(HOSTS.crush).status, 'off');
      assert.match(scriptProblem(HOSTS.crush, binary), /Bash syntax check/);
      assert.throws(() => installHooks(HOSTS.crush, launcher, true), /Bash syntax check/);
      assert.equal(readFileSync(path, 'utf8'), bad);
      writeFileSync(path, '# fixture');
      writeFileSync(binary, '#!/bin/sh\nprintf "crush version v0.103.0\\n"\n');
      assert.match(scriptProblem(HOSTS.crush, binary), /require v0.104.0/);
      assert.throws(() => installHooks(HOSTS.crush, launcher, true), /require v0.104.0/);
      assert.equal(readFileSync(path, 'utf8'), '# fixture');
      writeFileSync(binary, '#!/bin/sh\nprintf "crush version v0.104.0\\n"\n');
      installHooks(HOSTS.crush, launcher, true);
      const installed = readFileSync(path, 'utf8');
      const incomplete = installed.replace('# END GreatPing hooks\n', '');
      writeFileSync(path, incomplete);
      assert.equal(inspectHooks(HOSTS.crush).unreadable, true);
      assert.throws(() => installHooks(HOSTS.crush, launcher, true), /markers.*incomplete/);
      assert.throws(() => uninstallHooks(HOSTS.crush), /markers.*incomplete/);
      assert.equal(readFileSync(path, 'utf8'), incomplete);
      const changed = installed.replace('--name greatping', '--name changed');
      writeFileSync(path, changed);
      assert.equal(inspectHooks(HOSTS.crush).modified, true);
      assert.throws(() => installHooks(HOSTS.crush, launcher, true), /was changed/);
      assert.throws(() => uninstallHooks(HOSTS.crush), /was changed/);
      assert.equal(readFileSync(path, 'utf8'), changed);
      if (process.getuid?.() !== 0) {
        chmodSync(path, 0);
        assert.equal(inspectHooks(HOSTS.crush).unreadable, true);
        assert.throws(() => installHooks(HOSTS.crush, launcher, true), /EACCES/);
      }
    });
  },
);

test('inspecting Crush hooks starts no program: not Crush, not the shell', posix, (t) => {
  sandbox(t, ({ path, launcher, binary, root }) => {
    installHooks(HOSTS.crush, launcher, true);
    // From now on Crush would leave a trace if it were started.
    const trace = join(root, 'crush-ran');
    writeFileSync(
      binary,
      `#!/bin/sh\necho ran >> '${trace}'\nprintf "crush version v0.104.0\\n"\n`,
      {
        mode: 0o755,
      },
    );
    for (let n = 0; n < 3; n++) assert.equal(inspectHooks(HOSTS.crush).status, 'ok');
    assert.equal(existsSync(trace), false);
    // The explicit check does start it, and finds nothing wrong.
    assert.equal(scriptProblem(HOSTS.crush, binary), null);
    assert.equal(existsSync(trace), true);
    assert.equal(existsSync(path), true);
  });
});

test('the shell syntax check uses the Bash on PATH', posix, (t) => {
  sandbox(t, ({ path, root, binary }) => {
    const trace = join(root, 'bash-ran');
    writeFileSync(join(root, 'bash'), `#!/bin/sh\necho "$@" >> '${trace}'\nexec /bin/bash "$@"\n`, {
      mode: 0o755,
    });
    writeFileSync(path, '# fixture\n');
    assert.equal(scriptProblem(HOSTS.crush, binary), null);
    assert.match(readFileSync(trace, 'utf8'), /--noprofile --norc -n/);
  });
});

test('Crush MCP uses the user mcp table and the skill path honours its override', posix, (t) => {
  sandbox(t, ({ root, launcher }) => {
    const path = crush.mcp.path();
    const before = { mcp: { mine: { type: 'stdio', command: 'mine' } } };
    writeFileSync(path, JSON.stringify(before));
    assert.equal(registerJsonMcp('crush', launcher), null);
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(after.mcp, {
      ...before.mcp,
      greatping: { type: 'stdio', command: launcher.command, args: ['mcp'] },
    });
    assert.equal(unregisterJsonMcp('crush'), true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), before);
    assert.equal(crush.skillDir(), join(root, 'chosen skills', 'greatping'));
  });
});

test('Crush refuses JSON with comments or trailing commas without writing it', posix, (t) => {
  sandbox(t, ({ launcher }) => {
    const path = crush.mcp.path();
    for (const invalid of ['{ // comment\n"mcp": {} }', '{ "mcp": {}, }']) {
      writeFileSync(path, invalid);
      assert.throws(() => registerJsonMcp('crush', launcher), /not valid JSON/);
      assert.equal(readFileSync(path, 'utf8'), invalid);
    }
  });
});
