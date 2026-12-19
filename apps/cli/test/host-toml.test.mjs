import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { join } from 'node:path';
import test from 'node:test';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import { kimiSteps, observeKimi } from '../src/integrations/hosts/kimi-code.ts';
import { observeVibe, vibeSteps } from '../src/integrations/hosts/vibe.ts';
import {
  managedMcpOwned,
  registerManagedMcp,
  unregisterManagedMcp,
} from '../src/integrations/mcp.ts';
import { ownedAssets } from '../src/integrations/ownership.ts';
import { TomlTables } from '../src/integrations/toml-edit.ts';

const event = (host, name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/${host}/${name}.json`, import.meta.url)));
const kimi = (name) => event('kimi-code', name);
const vibe = (name) => event('mistral-vibe', name);
const on = { finished: true };
const ended = { op: 'resolve-session' };

function isolated(t) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-toml-test-'));
  const vars = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, 'cfg'),
    KIMI_CODE_HOME: join(home, 'kimi'),
    VIBE_HOME: join(home, 'vibe'),
  };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('Kimi permissions close at the click, including denial, plan review and Esc', () => {
  for (const [request, result] of [
    ['06-permission-approved-permission-request', '07-permission-approved-permission-result'],
    ['11-permission-denied-permission-request', '12-permission-denied-permission-result'],
    ['26-plan-review-permission-request', '27-plan-review-permission-result'],
  ]) {
    const [open] = kimiSteps(kimi(request), on);
    assert.equal(open.reason, 'permission');
    assert.deepEqual(kimiSteps(kimi(result), on), [
      { op: 'resolve', correlation: open.correlation },
    ]);
  }
  assert.equal(kimiSteps(kimi('15-permission-esc-permission-result'), on)[0].op, 'resolve');
  assert.deepEqual(kimiSteps(kimi('05-permission-approved-pre-tool-use'), on), []);
});

test('Kimi observes simple sessions but stops never close a live prompt', (t) => {
  isolated(t);
  const steps = (input) => kimiSteps(observeKimi(input), on);
  const startup = kimi('01-startup-session-start');
  const stop = kimi('09-permission-approved-stop');
  assert.deepEqual(steps(stop), [], 'no startup observed');
  steps({ ...startup, session_id: stop.session_id });
  assert.deepEqual(steps(stop), [{ op: 'notify', correlation: 'finished', reason: 'finished' }]);
  const failure = kimi('30-error-400-stop-failure');
  assert.deepEqual(steps({ ...failure, session_id: stop.session_id }), [
    { op: 'notify', correlation: 'stopped', reason: 'error' },
  ]);
  const interrupt = kimi('16-interrupt-esc-interrupt');
  assert.deepEqual(steps({ ...interrupt, session_id: stop.session_id }), [ended]);

  const background = kimi('21-question-background-pre-tool-use');
  steps({ ...startup, session_id: background.session_id });
  const [open] = steps(background);
  assert.equal(open.reason, 'question');
  assert.deepEqual(steps(kimi('23-question-background-stop')), []);
  assert.deepEqual(steps({ ...failure, session_id: background.session_id }), []);
  assert.deepEqual(steps({ ...interrupt, session_id: background.session_id }), []);
  assert.deepEqual(steps(kimi('24-question-background-post-tool-use')), [
    { op: 'resolve', correlation: open.correlation },
  ]);
  assert.deepEqual(steps({ ...kimi('38-exit-session-end'), session_id: background.session_id }), [
    ended,
  ]);

  const start = kimi('33-subagent-permission-subagent-start');
  steps({ ...startup, session_id: start.session_id });
  steps(start);
  assert.deepEqual(steps(kimi('36-subagent-permission-stop')), []);
  // The fire-and-forget SubagentStop can overtake the awaited Stop.
  steps(kimi('37-subagent-permission-subagent-stop'));
  assert.deepEqual(steps(kimi('36-subagent-permission-stop')), []);
});

test('Kimi answers and dismissals use only the AskUserQuestion call id', () => {
  const [open] = kimiSteps(kimi('18-question-answered-pre-tool-use'), on);
  assert.equal(open.reason, 'question');
  assert.deepEqual(kimiSteps(kimi('19-question-answered-post-tool-use'), on), [
    { op: 'resolve', correlation: open.correlation },
  ]);
  assert.equal(kimiSteps(kimi('20-question-dismissed-post-tool-use'), on)[0].op, 'resolve');
  assert.deepEqual(kimiSteps(kimi('29-mcp-elicitation-unsupported-post-tool-use'), on), []);
});

test('Vibe questions, approvals, turn completions and errors use only structured fields', (t) => {
  isolated(t);
  const steps = (input) => vibeSteps(observeVibe(input), on);
  for (const [pre, opening, closings] of [
    [
      '05-permission-approved-pre_tool',
      '06-permission-approved-notification',
      [
        '07-permission-approved-post_tool',
        '12-permission-denied-post_tool',
        '13-permission-esc-rejected-post_tool',
        '14-permission-ctrlc-post_tool',
      ],
    ],
    [
      '15-question-answered-pre_tool',
      '16-question-answered-notification',
      ['17-question-answered-post_tool', '18-question-cancelled-post_tool'],
    ],
  ]) {
    steps(vibe(pre));
    const [open] = steps(vibe(opening));
    for (const closing of closings) {
      assert.deepEqual(steps(vibe(closing)), [{ op: 'resolve', correlation: open.correlation }]);
    }
  }
  assert.deepEqual(steps(vibe('10-permission-approved-notification')), [
    ended,
    { op: 'notify', correlation: 'finished', reason: 'finished' },
  ]);
  assert.deepEqual(steps(vibe('19-api-error-400-notification')), [
    ended,
    { op: 'notify', correlation: 'stopped', reason: 'error' },
  ]);
  assert.deepEqual(vibeSteps(vibe('19-api-error-400-notification'), { finished: false }), [ended]);
  assert.deepEqual(
    steps({ ...vibe('16-question-answered-notification'), parent_session_id: 'parent' }),
    [],
  );
});

test('a concurrent Vibe tool end cannot close another waiting call of the same tool', (t) => {
  isolated(t);
  const pre = vibe('05-permission-approved-pre_tool');
  const post = vibe('07-permission-approved-post_tool');
  const ask = vibe('06-permission-approved-notification');
  const calls = (event) => vibeSteps(observeVibe(event), on);
  calls(pre);
  calls({ ...pre, tool_call_id: 'second' });
  const [open] = calls(ask);
  assert.equal(open.reason, 'permission');
  assert.deepEqual(calls(post), []);
  assert.deepEqual(calls({ ...post, tool_call_id: 'second' }), [
    { op: 'resolve', correlation: open.correlation },
  ]);
});

test('Vibe routes a subagent callback to its parent, but a fork remains a separate session', (t) => {
  isolated(t);
  const opening = vibe('06-permission-approved-notification');
  const pre = {
    ...vibe('05-permission-approved-pre_tool'),
    session_id: 'child',
    parent_session_id: opening.session_id,
  };
  const post = {
    ...vibe('07-permission-approved-post_tool'),
    session_id: 'child',
    parent_session_id: opening.session_id,
  };
  observeVibe(pre);
  const [alert] = vibeSteps(observeVibe(opening), on);
  assert.equal(alert.reason, 'permission');
  const closed = observeVibe(post);
  assert.equal(closed.session_id, opening.session_id);
  assert.deepEqual(vibeSteps(closed, on), [{ op: 'resolve', correlation: alert.correlation }]);
  assert.deepEqual(
    vibeSteps(observeVibe(opening), on),
    [],
    'a late notification must not reopen it',
  );

  observeVibe({ ...pre, hook_event_name: 'session_start', source: 'fork' });
  observeVibe(pre);
  const [fork] = vibeSteps(
    observeVibe({ ...opening, session_id: 'child', parent_session_id: opening.session_id }),
    on,
  );
  assert.equal(fork.reason, 'permission');
  const forkClosed = observeVibe(post);
  assert.equal(forkClosed.session_id, 'child');
  assert.deepEqual(vibeSteps(forkClosed, on), [{ op: 'resolve', correlation: fork.correlation }]);
});

test('Vibe routes subagent approval/question notifications to parent and ignores subagent turn ends', (t) => {
  isolated(t);
  const parent = 'vibe-parent-session';
  const child = 'vibe-subagent-session';
  // 1) Subagent approval notification matches parent active tool and rewrites session_id to parent.
  observeVibe({
    ...vibe('05-permission-approved-pre_tool'),
    session_id: child,
    parent_session_id: parent,
    tool_call_id: 'sub-call-1',
  });
  const childApproval = observeVibe({
    ...vibe('06-permission-approved-notification'),
    session_id: child,
    parent_session_id: parent,
  });
  assert.equal(childApproval.session_id, parent);
  assert.equal(childApproval.activeTool, true);
  const [approvalStep] = vibeSteps(childApproval, on);
  assert.equal(approvalStep.op, 'notify');
  assert.equal(approvalStep.reason, 'permission');

  // 2) Subagent question notification matches parent active question tool and rewrites session_id to parent.
  observeVibe({
    ...vibe('15-question-answered-pre_tool'),
    session_id: child,
    parent_session_id: parent,
    tool_call_id: 'sub-call-2',
  });
  const childQuestion = observeVibe({
    ...vibe('16-question-answered-notification'),
    session_id: child,
    parent_session_id: parent,
  });
  assert.equal(childQuestion.session_id, parent);
  assert.equal(childQuestion.activeTool, true);
  const [questionStep] = vibeSteps(childQuestion, on);
  assert.equal(questionStep.op, 'notify');
  assert.equal(questionStep.reason, 'question');

  // 3) Subagent turn_completed and turn_failed notifications are ignored.
  const childDone = observeVibe({
    ...vibe('10-permission-approved-notification'),
    session_id: child,
    parent_session_id: parent,
  });
  assert.equal(childDone.ignored, true);
  assert.deepEqual(vibeSteps(childDone, on), []);

  const childFail = observeVibe({
    ...vibe('19-api-error-400-notification'),
    session_id: child,
    parent_session_id: parent,
  });
  assert.equal(childFail.ignored, true);
  assert.deepEqual(vibeSteps(childFail, on), []);

  // 4) A forked session (which ran session_start) keeps its own turn_completed/turn_failed alerts.
  const forked = 'vibe-forked-session';
  observeVibe({ hook_event_name: 'session_start', session_id: forked, parent_session_id: parent });
  const forkDone = observeVibe({
    ...vibe('10-permission-approved-notification'),
    session_id: forked,
    parent_session_id: parent,
  });
  assert.equal(forkDone.ignored, undefined);
  assert.equal(forkDone.session_id, forked);
  assert.equal(vibeSteps(forkDone, on).length, 2);
});

test('TOML editing ignores fake headers, preserves line endings, comments and nested foreign tables', () => {
  const original = [
    'text = """',
    '[[hooks]]',
    '[elsewhere]',
    '"""',
    '',
    '[[ "hooks" ]] # foreign',
    "command = 'custom'",
    '[hooks.nested]',
    'item = true',
    '',
    '[providers.local]',
    '# no final newline',
    'mode = true',
  ].join('\r\n');
  const editor = new TomlTables(original, 'fixture.toml', 'hooks');
  editor.append([{ command: 'greatping hook vibe' }, { command: 'greatping hook kimi-code' }]);
  assert.equal(editor.entries().length, 3);
  assert.equal(
    editor.remove((entry) => entry.command === 'greatping hook kimi-code'),
    true,
  );
  assert.equal(
    editor.remove((entry) => entry.command === 'greatping hook vibe'),
    true,
  );
  assert.equal(editor.toString(), original);
});

test('TOML editing never drops comments from the foreign block after an owned entry', () => {
  const text =
    "[[hooks]]\ncommand = 'greatping hook vibe'\n\n# separate rule\n[[hooks]]\ncommand = 'other'\n";
  const editor = new TomlTables(text, 'fixture.toml', 'hooks');
  assert.equal(
    editor.remove((entry) => entry.command === 'greatping hook vibe'),
    true,
  );
  assert.equal(editor.toString(), "\n# separate rule\n[[hooks]]\ncommand = 'other'\n");
});

test('TOML editing preserves a UTF-8 BOM before a foreign table at the first byte', () => {
  const original = '\uFEFF[[hooks]]\ncommand = "custom"\n';
  const editor = new TomlTables(original, 'fixture.toml', 'hooks');
  editor.append([{ command: 'greatping hook vibe' }]);
  assert.equal(
    editor.remove((entry) => entry.command === 'greatping hook vibe'),
    true,
  );
  assert.equal(editor.toString(), original);
});

test('TOML editing restores explicitly empty arrays and their comments byte for byte', () => {
  for (const original of [
    '\uFEFFmcp_servers = [ ] # Vibe removed its last server',
    '\uFEFF"mcp_servers" = [ # no servers\r\n  # comment with a ] inside\r\n] # end',
    'mcp_servers = []\n# GreatPing preserves an empty array: a separate note\n',
  ]) {
    const editor = new TomlTables(original, 'fixture.toml', 'mcp_servers');
    editor.append([{ name: 'greatping' }]);
    assert.equal(editor.entries()[0].name, 'greatping');
    assert.equal(
      editor.remove((entry) => entry.name === 'greatping'),
      true,
    );
    assert.equal(editor.toString(), original);
  }
});

test('TOML removal of an entry also removes its later dotted tables, not intervening foreign tables', () => {
  const foreign = '[other]\nkey = "kept"\n';
  const editor = new TomlTables(
    `[[mcp_servers]]\nname = "greatping"\n${foreign}[mcp_servers.env]\nEXAMPLE = "fixture"\n`,
    'fixture.toml',
    'mcp_servers',
  );
  assert.equal(
    editor.remove((entry) => entry.name === 'greatping'),
    true,
  );
  assert.equal(editor.toString(), foreign);
});

for (const [id, userEntry, invalid] of [
  ['kimi-code', 'event = "Stop"', 'async = true'],
  ['vibe', 'type = "post_tool"\nname = "other"', 'name = "duplicate"'],
]) {
  const prof = HOSTS[id];
  test(`${id} install is idempotent, uses the journal and refuses strict or unreadable files`, (t) => {
    const home = isolated(t);
    const path = join(home, 'hooks.toml');
    const host = {
      ...prof,
      settingsPath: () => path,
      toml: { ...prof.toml, versionProblem: undefined, validateEdit: undefined },
    };
    const launcher = { command: process.execPath, args: [] };
    const original = `# user hook\n[[hooks]]\n${userEntry}\ncommand = "greatping hook ${id}"`;
    writeFileSync(path, original);
    installHooks(host, launcher, true);
    const once = readFileSync(path, 'utf8');
    assert.ok(once.startsWith(original));
    assert.equal(inspectHooks(host).finished, true);
    assert.equal(ownedAssets().find((asset) => asset.path === path)?.host, id);
    installHooks(host, launcher, true);
    assert.equal(readFileSync(path, 'utf8'), once);
    const changedOnDisk = {
      ...host,
      toml: { ...host.toml, validateEdit: () => writeFileSync(path, `${once}# concurrent\n`) },
    };
    assert.throws(
      () => installHooks(changedOnDisk, { ...launcher, args: ['--no-warnings'] }, true),
      /changed while GreatPing was updating it/,
    );
    assert.deepEqual(ownedAssets().find((asset) => asset.path === path)?.launcher, launcher);
    assert.equal(readFileSync(path, 'utf8'), `${once}# concurrent\n`);
    writeFileSync(path, once);
    assert.equal(uninstallHooks(host), true);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.equal(uninstallHooks(host), false);
    assert.equal(
      ownedAssets().some((asset) => asset.path === path),
      false,
    );

    for (const bad of [`${original}\n${invalid}\n`, '[[hooks]]\ncommand = "unfinished']) {
      writeFileSync(path, bad);
      assert.equal(inspectHooks(host).unreadable, true);
      assert.throws(() => installHooks(host, launcher, true));
      assert.equal(readFileSync(path, 'utf8'), bad);
    }
    const unqualified = { ...host, toml: { ...host.toml, versionProblem: () => 'wrong version' } };
    writeFileSync(path, original);
    assert.throws(() => installHooks(unqualified, launcher, true), /wrong version/);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(path, 0);
      assert.equal(inspectHooks(host).unreadable, true);
      assert.throws(() => installHooks(host, launcher, true));
      chmodSync(path, 0o600);
    }
    assert.equal(readFileSync(path, 'utf8'), original);
  });
}

test('a Vibe user rule with a copied launcher is not a GreatPing table', (t) => {
  const home = isolated(t);
  const path = join(home, 'hooks.toml');
  const profile = HOSTS.vibe;
  const host = {
    ...profile,
    settingsPath: () => path,
    toml: { ...profile.toml, versionProblem: undefined },
  };
  installHooks(host, { command: process.execPath, args: [] }, true);
  const doc = new TomlTables(readFileSync(path, 'utf8'), path, 'hooks');
  const owned = doc.entries().find((entry) => entry.type === 'post_tool');
  doc.append([{ ...owned, name: 'user-post-tool', match: 'file_system.bash' }]);
  writeFileSync(path, doc.toString());
  assert.equal(uninstallHooks(host), true);
  const kept = new TomlTables(readFileSync(path, 'utf8'), path, 'hooks').entries();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].name, 'user-post-tool');
  assert.equal(kept[0].match, 'file_system.bash');
});

test('Vibe MCP keeps user tables and only removes the recorded invocation', (t) => {
  const home = isolated(t);
  const config = join(home, 'vibe', 'config.toml');
  mkdirSync(join(home, 'vibe'));
  const original =
    '[[mcp_servers]]\nname = "other"\ntransport = "http"\nurl = "https://fixture.invalid"\n[mcp_servers.auth]\ntype = "oauth"';
  writeFileSync(config, original);
  const launcher = { command: process.execPath, args: [] };
  assert.equal(registerManagedMcp('vibe', launcher), null);
  assert.ok(managedMcpOwned('vibe'));
  const installed = new TomlTables(readFileSync(config, 'utf8'), config, 'mcp_servers')
    .entries()
    .at(-1);
  assert.deepEqual(installed.command, [launcher.command]);
  assert.equal(installed.env.GREATPING_MCP_HOST, 'vibe');
  writeFileSync(config, `${readFileSync(config, 'utf8')}EXAMPLE = "fixture"\n`);
  const repaired = { ...launcher, args: ['--no-warnings'] };
  assert.equal(registerManagedMcp('vibe', repaired), null);
  assert.match(readFileSync(config, 'utf8'), /EXAMPLE = "fixture"/);
  assert.equal(unregisterManagedMcp('vibe'), true);
  assert.equal(readFileSync(config, 'utf8').trimEnd(), original);
  assert.ok(existsSync(`${config}.greatping-backup`));

  writeFileSync(config, original.replace('"other"', '"-greatping-"'));
  assert.match(registerManagedMcp('vibe', launcher), /left as it is/);
  assert.equal(unregisterManagedMcp('vibe'), false);
});

test('a qualified host release or a later one of its major version is accepted', async () => {
  const { atLeast } = await import('../src/integrations/hosts/qualified.ts');
  for (const found of ['2.8.1', '2.8.2', '2.9.0', '2.10.0', '2.8.1+build'])
    assert.equal(atLeast(found, '2.8.1'), true, found);
  for (const found of ['2.8.0', '2.7.9', '3.0.0', '1.99.0', '2.8.1-rc.1', 'nightly'])
    assert.equal(atLeast(found, '2.8.1'), false, found);
  assert.equal(atLeast('0.105.0', '0.104.0'), true);
  assert.equal(atLeast('0.103.9', '0.104.0'), false);
});

test('build metadata never reads as a prerelease', async () => {
  const { atLeast } = await import('../src/integrations/hosts/qualified.ts');
  assert.equal(atLeast('2.8.1+build-1', '2.8.1'), true);
  assert.equal(atLeast('2.8.1-rc.1+build', '2.8.1'), false);
  // Releases only: a later prerelease is refused too, as Crush's guard does.
  assert.equal(atLeast('2.9.0-rc.1', '2.8.1'), false);
  assert.equal(atLeast('0.104.1-rc.1', '0.104.0'), false);
});

test('doctor names configured newer agents only while devices cannot open them', async () => {
  const { newerAgentsLine } = await import('../src/commands/doctor.ts');
  assert.equal(newerAgentsLine([], false, true), null);
  assert.equal(newerAgentsLine(['Kimi Code CLI'], true, true), null);
  assert.match(
    newerAgentsLine(['Kimi Code CLI', 'Qoder'], false, true),
    /^Kimi Code CLI, Qoder: .*Settings › Devices.*switched off$/,
  );
  assert.match(newerAgentsLine(['Qoder'], false, false), /service supports them/);
});

test('Kimi closes an approval it never answered when the user interrupts or writes again', (t) => {
  isolated(t);
  const steps = (input) => kimiSteps(observeKimi(input), on);
  const request = kimi('06-permission-approved-permission-request');
  const session = `${request.session_id}-ambiguous`;
  // A subagent made the session's stops ambiguous: an interrupt alone closes nothing else.
  steps({ ...kimi('01-startup-session-start'), session_id: session });
  steps({ ...kimi('33-subagent-permission-subagent-start'), session_id: session });
  const [open] = steps({ ...request, session_id: session });
  assert.equal(open.reason, 'permission');
  // Kimi aborted the turn without a PermissionResult.
  const interrupt = { ...kimi('16-interrupt-esc-interrupt'), session_id: session };
  assert.deepEqual(steps(interrupt), [{ op: 'resolve', correlation: open.correlation }]);
  // Closed once: a later message has nothing left to close.
  const submit = { ...kimi('03-permission-approved-user-prompt-submit'), session_id: session };
  assert.deepEqual(
    steps(submit).filter((step) => step.correlation === open.correlation),
    [],
  );
  // Hooks of the next turn start after the interrupt (each is its own process).
  t.mock.method(process, 'uptime', () => 0);
  // An answered approval is not closed again by the next message.
  const [second] = steps({ ...request, session_id: session, id: 'second-dialog' });
  steps({
    ...kimi('07-permission-approved-permission-result'),
    session_id: session,
    id: 'second-dialog',
  });
  assert.deepEqual(
    steps(submit).filter((step) => step.correlation === second.correlation),
    [],
  );
  // One left open closes with the next message.
  const [third] = steps({ ...request, session_id: session, id: 'third-dialog' });
  assert.ok(steps(submit).some((step) => step.correlation === third.correlation));
});

test('doctor explains recent hook runs it skipped, by host and reason', async () => {
  const { skippedRunsLine } = await import('../src/commands/doctor.ts');
  const now = Date.now();
  assert.equal(skippedRunsLine([], now), null);
  assert.equal(
    skippedRunsLine(
      [
        {
          handler: 'claude',
          host: 'openclaw',
          rule: 'driver',
          at: now - 40 * 86_400_000,
          count: 1,
        },
      ],
      now,
    ),
    null,
  );
  assert.match(
    skippedRunsLine(
      [
        { handler: 'claude', host: 'openclaw', rule: 'driver', at: now - 60_000, count: 3 },
        { handler: 'claude', host: 'devin', rule: 'covered', at: now - 60_000, count: 1 },
      ],
      now,
    ),
    /^Claude Code hooks run by OpenClaw \(3, .*answers their prompts itself; Claude Code hooks run by Devin \(1, .*own hooks alert$/,
  );
});

test('a Kimi approval whose hook ran after the interrupt that cancelled it opens nothing', (t) => {
  isolated(t);
  const steps = (input) => kimiSteps(observeKimi(input), on);
  const request = kimi('06-permission-approved-permission-request');
  const session = `${request.session_id}-raced`;
  steps({ ...kimi('16-interrupt-esc-interrupt'), session_id: session });
  // This hook process started before the interrupt was recorded.
  const uptime = t.mock.method(process, 'uptime', () => 3600);
  assert.deepEqual(steps({ ...request, session_id: session, id: 'cancelled-dialog' }), []);
  // A dialog of the next turn, whose hook starts after the interrupt, opens as usual.
  uptime.mock.mockImplementation(() => 0);
  const [next] = steps({ ...request, session_id: session, id: 'next-dialog' });
  assert.equal(next.reason, 'permission');
});

test('a TOML hooks file another run changed meanwhile keeps its journal record as it was', (t) => {
  const home = isolated(t);
  const path = join(home, 'hooks.toml');
  const prof = HOSTS['kimi-code'];
  const launcher = { command: process.execPath, args: [] };
  const host = (concurrent) => ({
    ...prof,
    settingsPath: () => path,
    toml: {
      ...prof.toml,
      versionProblem: undefined,
      // Another run saves the file once this one has read and edited it.
      validateEdit: concurrent
        ? () => writeFileSync(path, `${readFileSync(path, 'utf8')}# another run\n`)
        : undefined,
    },
  });
  const record = () => ownedAssets().find((asset) => asset.kind === 'hooks' && asset.path === path);
  writeFileSync(path, '# Kimi Code hooks\n');
  // A first install that is refused records nothing for hooks never written.
  assert.throws(() => installHooks(host(true), launcher, true), /changed while GreatPing/);
  assert.equal(record(), undefined);
  installHooks(host(false), launcher, true);
  assert.deepEqual(record()?.launcher, launcher);
  // Nothing to change, yet the file changed since it was read: refused too,
  // so a stale run never names its launcher over the newer run's.
  assert.throws(() => installHooks(host(true), launcher, true), /changed while GreatPing/);
  assert.deepEqual(record()?.launcher, launcher);
});

test('a Kimi session’s approvals folder goes with the session, its interrupt stamp too', (t) => {
  isolated(t);
  const steps = (input) => kimiSteps(observeKimi(input), on);
  const request = kimi('06-permission-approved-permission-request');
  const session = `${request.session_id}-ended`;
  const folder = join(
    process.env.XDG_CONFIG_HOME,
    'greatping',
    'hook-state',
    'kimi-code',
    'approvals',
    createHash('sha256').update(session).digest('hex'),
  );
  steps({ ...kimi('01-startup-session-start'), session_id: session });
  steps({ ...kimi('33-subagent-permission-subagent-start'), session_id: session });
  steps({ ...request, session_id: session, id: 'left-open' });
  steps({ ...kimi('16-interrupt-esc-interrupt'), session_id: session });
  assert.ok(existsSync(folder), 'the interrupt stamp is kept while the session lives');
  const ended = steps({ ...kimi('38-exit-session-end'), session_id: session });
  assert.ok(ended.some((step) => step.op === 'resolve-session'));
  assert.equal(existsSync(folder), false);
});
