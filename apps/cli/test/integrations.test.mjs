import './fixtures/isolated-hosts.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { removeMember } from '@greatping/protocol/crypto';
import { parse as parseJsonc } from 'jsonc-parser';
import { isRunnerCachePath as pluginRunnerCache } from '../../../plugins/shared/bridge.mjs';
import { windowsShellCommand } from '../../../plugins/shared/windows-command.mjs';
import { ApiError, api, hostsReady, takeCommandsWaiting } from '../src/api.ts';
import { detectAgents, skillOff, steps } from '../src/commands/setup-flow.ts';
import { DEFAULT_API_URL, saveConfig } from '../src/config.ts';
import { applyWaitingCommands, syncProjectCommands } from '../src/content.ts';
import {
  applyProjectCommand,
  cachedProjectLabels,
  correlationId,
  projectFields,
  projectOverrides,
  projectPlace,
  rememberProjectLabels,
  setProjectOverride,
} from '../src/identity.ts';
import {
  antigravitySteps,
  claudeSteps,
  codexSteps,
  copilotSteps,
  geminiSteps,
  qwenSteps,
} from '../src/integrations/events.ts';
import { findAllOnPath, windowsSystemProgram } from '../src/integrations/executables.ts';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  selectedAlerts,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import {
  currentLauncher,
  guiLaunchProblem,
  isRunnerCachePath,
  isVersionedPath,
  launcherFor,
  legacyWindowsCommand,
  parseShellCommand,
  runningFromPackageCache,
  shellCommand,
  windowsFailOpen,
} from '../src/integrations/launcher.ts';
import {
  codexConfig,
  codexLauncher,
  codexMcpServer,
  inspectMcp,
  jsonMcpOwned,
  jsonMcpPath,
  registerCodexMcp,
  registerJsonMcp,
  unregisterJsonMcp,
} from '../src/integrations/mcp.ts';
import { fingerprint, recordAsset } from '../src/integrations/ownership.ts';
import {
  executeRemoval,
  integrationRemoval,
  removeEmptyDirectory,
} from '../src/integrations/removal.ts';
import { handedEvent, runSteps, serviceOrdersAlerts } from '../src/integrations/runner.ts';
import {
  bundledSkill,
  installSkill,
  skillDir,
  skillInstalled,
  skillState,
  uninstallSkill,
} from '../src/integrations/skill.ts';
import { rememberSkillChoices } from '../src/integrations/skills-cli.ts';
import {
  claimReport,
  forget,
  forgetMark,
  lastHookAt,
  markOpen,
  marksOf,
  openedAgo,
  pruneAlerts,
  recordClosing,
  requestAlertReport,
  touchHeartbeat,
  withMarkLock,
  withThreadLock,
} from '../src/integrations/state.ts';
import { reportMachine } from '../src/report.ts';
import {
  manifestWithTablet,
  openAsPhone,
  pairedConfig,
  phone,
  projectCommand,
  stranger,
  tablet,
} from './fixtures/account.mjs';

const defaultOptions = { finished: false };

test('hook launchers skip temporary Bun shims and unsupported Node binaries', async () => {
  await withHome(async (root) => {
    const candidates = ['26.3.0', '20.20.0', '22.19.0', '22.20.0'].map((version, index) => {
      const directory = join(root, index === 0 ? 'bun-node-501-a7733435c' : `runtime-${index}`);
      mkdirSync(directory);
      const executable = join(directory, 'node');
      writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`);
      chmodSync(executable, 0o755);
      return executable;
    });
    const previousPath = process.env.PATH;
    const previousScript = process.argv[1];
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    process.env.PATH = candidates.map((candidate) => join(candidate, '..')).join(':');
    process.argv[1] = script;
    try {
      assert.deepEqual(currentLauncher(), { command: candidates[3], args: [realpathSync(script)] });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      process.argv[1] = previousScript;
    }
  });
});

/** A stand-in for a Node binary at a version-independent path. */
function fakeNode(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const node = join(bin, 'node');
  writeFileSync(node, '#!/bin/sh\nexit 0\n');
  chmodSync(node, 0o755);
  return node;
}

/**
 * Node itself at a version-independent path (a link to the running binary):
 * what an app started from the Dock can run, unlike a script or a shim.
 */
function realNode(root) {
  const bin = join(root, 'node-bin');
  mkdirSync(bin, { recursive: true });
  const node = join(bin, 'node');
  if (!existsSync(node)) symlinkSync(process.execPath, node);
  return node;
}

/**
 * Lets go of a lock directory as its owner does, in one step: renamed aside
 * first, so a process contending for it never sees it half removed.
 */
function release(lock) {
  const aside = `${lock}.released`;
  renameSync(lock, aside);
  rmSync(aside, { recursive: true, force: true });
}

async function withHome(run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-int-'));
  const previous = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    QWEN_HOME: process.env.QWEN_HOME,
    COPILOT_HOME: process.env.COPILOT_HOME,
    GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
  };
  delete process.env.GEMINI_CLI_HOME;
  delete process.env.QWEN_HOME;
  delete process.env.COPILOT_HOME;
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  process.env.CODEX_HOME = join(root, '.codex');
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude');
  try {
    await run(root);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('Claude question and permission alerts are generic and close with their prompt', () => {
  const question = {
    hook_event_name: 'PreToolUse',
    session_id: 's1',
    tool_name: 'AskUserQuestion',
    tool_use_id: 't1',
    tool_input: { questions: [{ question: 'Which secret stack?' }] },
  };
  const [open] = claudeSteps(question, defaultOptions);
  // A step says why the host waits, never what about; the correlation is hashed before sending.
  assert.deepEqual(Object.keys(open).sort(), ['correlation', 'op', 'reason']);
  assert.equal(open.reason, 'question');
  const [close] = claudeSteps({ ...question, hook_event_name: 'PostToolUse' }, defaultOptions);
  assert.deepEqual(close, { op: 'resolve', correlation: open.correlation });

  const permission = {
    hook_event_name: 'PermissionRequest',
    session_id: 's1',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf build' },
  };
  const [ask] = claudeSteps(permission, defaultOptions);
  assert.equal(ask.op, 'notify');
  assert.equal(ask.reason, 'permission');
  // The tool result gains an ID the permission request may not have had.
  const [done] = claudeSteps(
    { ...permission, hook_event_name: 'PostToolUseFailure', tool_use_id: 'x' },
    defaultOptions,
  );
  assert.equal(done.correlation, ask.correlation);
  const [denied] = claudeSteps(
    { ...permission, hook_event_name: 'PermissionDenied' },
    defaultOptions,
  );
  assert.equal(denied.correlation, ask.correlation);
});

test('unrelated tools do not alert', () => {
  assert.deepEqual(
    claudeSteps(
      { hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash' },
      defaultOptions,
    ),
    [],
  );
  assert.deepEqual(claudeSteps({ hook_event_name: 'Stop' }, defaultOptions), []);
});

test('MCP input dialogs alert and clear', () => {
  const [open] = claudeSteps(
    { hook_event_name: 'Notification', session_id: 's', notification_type: 'elicitation_dialog' },
    defaultOptions,
  );
  const [close] = claudeSteps(
    { hook_event_name: 'Notification', session_id: 's', notification_type: 'elicitation_response' },
    defaultOptions,
  );
  assert.equal(open.op, 'notify');
  assert.deepEqual(close, { op: 'resolve', correlation: open.correlation });
  assert.deepEqual(
    claudeSteps(
      { hook_event_name: 'Notification', session_id: 's', notification_type: 'idle_prompt' },
      defaultOptions,
    ),
    [],
  );
});

test('a finished turn clears the session and alerts only with explicit opt-in', () => {
  const stop = { hook_event_name: 'Stop', session_id: 's' };
  // The turn or the session is over: its closer also resolves the whole thread.
  const ended = { op: 'resolve-session' };
  assert.deepEqual(claudeSteps(stop, defaultOptions), [ended]);
  const finished = claudeSteps(stop, { finished: true });
  assert.deepEqual(finished[0], ended);
  assert.deepEqual(
    finished.map((step) => step.op),
    ['resolve-session', 'notify'],
  );
  assert.deepEqual(claudeSteps({ ...stop, stop_hook_active: true }, { finished: true }), [ended]);
  // The user ending the session closes everything; a run ending by itself
  // (`-p`, reason `other`) is an unattended exit.
  assert.deepEqual(
    claudeSteps(
      { hook_event_name: 'SessionEnd', session_id: 's', reason: 'prompt_input_exit' },
      defaultOptions,
    ),
    [ended],
  );
  assert.deepEqual(
    claudeSteps(
      { hook_event_name: 'SessionEnd', session_id: 's', reason: 'other' },
      defaultOptions,
    ),
    [{ ...ended, unattended: true }],
  );
  // A new prompt may already be opening alerts of its own: prompt by prompt only.
  assert.deepEqual(
    claudeSteps({ hook_event_name: 'UserPromptSubmit', session_id: 's' }, defaultOptions),
    [{ op: 'resolve-session' }],
  );
});

test('Codex alerts at the end of a turn and clears when the user is back', () => {
  const on = { finished: true };
  const steps = codexSteps({ hook_event_name: 'Stop', session_id: 'c' }, on);
  assert.deepEqual(
    steps.map((step) => step.op),
    ['resolve-session', 'notify'],
  );
  assert.equal(steps[1].reason, 'finished');
  for (const event of ['UserPromptSubmit', 'SessionStart']) {
    assert.deepEqual(codexSteps({ hook_event_name: event, session_id: 'c' }, on), [
      { op: 'resolve-session' },
    ]);
  }
  // Codex reports every end as `other`, an exec run's included.
  assert.deepEqual(codexSteps({ hook_event_name: 'SessionEnd', session_id: 'c' }, on), [
    { op: 'resolve-session', unattended: true },
  ]);
  assert.deepEqual(codexSteps({ hook_event_name: 'PreToolUse', session_id: 'c' }, on), []);
});

test('Claude closes denied and batched calls, reports API errors and waits for background work', () => {
  const on = { finished: true };
  const call = { tool_name: 'Bash', tool_input: { command: 'private' } };
  const asked = claudeSteps({ hook_event_name: 'PermissionRequest', session_id: 's', ...call }, on);
  // A `-p` denial (and a dialog denial with feedback) reaches only PostToolBatch.
  const batch = claudeSteps(
    {
      hook_event_name: 'PostToolBatch',
      session_id: 's',
      tool_calls: [
        { ...call, tool_use_id: 'toolu_1', tool_response: 'denied' },
        { tool_name: 'AskUserQuestion', tool_use_id: 'toolu_2', tool_input: {} },
        { tool_input: {} },
      ],
    },
    on,
  );
  assert.deepEqual(
    batch.map((step) => step.op),
    ['resolve', 'resolve'],
  );
  assert.equal(batch[0].correlation, asked[0].correlation);
  assert.deepEqual(claudeSteps({ hook_event_name: 'PostToolBatch', session_id: 's' }, on), []);
  const failed = claudeSteps(
    { hook_event_name: 'StopFailure', session_id: 's', error: 'rate_limit' },
    on,
  );
  assert.deepEqual(
    failed.map((step) => [step.op, step.reason].filter(Boolean)),
    [['resolve-session'], ['notify', 'error']],
  );
  assert.deepEqual(
    claudeSteps({ hook_event_name: 'StopFailure', session_id: 's' }, { finished: false }),
    [{ op: 'resolve-session' }],
  );
  const stop = (extra) => claudeSteps({ hook_event_name: 'Stop', session_id: 's', ...extra }, on);
  // A subagent or a scheduled wakeup resumes the session: not finished yet.
  for (const extra of [
    { background_tasks: [{ type: 'subagent' }] },
    { session_crons: [{ id: 'cron' }] },
  ])
    assert.deepEqual(stop(extra), [{ op: 'resolve-session' }]);
  // A dev server left running in the background does not hold it.
  for (const extra of [
    { background_tasks: [{ type: 'shell' }, { type: 'monitor' }], session_crons: [] },
    {},
  ])
    assert.equal(stop(extra)[1]?.reason, 'finished');
});

test('Claude Code hooks that Cursor runs for its own agent alert nothing', () => {
  for (const hook_event_name of ['Stop', 'PermissionRequest', 'UserPromptSubmit'])
    assert.deepEqual(
      claudeSteps(
        {
          hook_event_name,
          session_id: 's',
          tool_name: 'Bash',
          tool_input: {},
          cursor_version: '3.20.1',
        },
        { finished: true },
      ),
      [],
    );
});

test('Codex alerts for its question tool and closes on interrupt', () => {
  const on = { finished: true };
  const question = { tool_name: 'request_user_input', tool_input: { questions: ['private'] } };
  const opened = codexSteps({ hook_event_name: 'PreToolUse', session_id: 'c', ...question }, on);
  assert.deepEqual(
    opened.map((step) => [step.op, step.reason]),
    [['notify', 'question']],
  );
  // Codex's alerts come with its finished turns.
  assert.deepEqual(
    codexSteps(
      { hook_event_name: 'PreToolUse', session_id: 'c', ...question },
      { finished: false },
    ),
    [],
  );
  const answered = codexSteps({ hook_event_name: 'PostToolUse', session_id: 'c', ...question }, on);
  assert.equal(answered[0].correlation, opened[0].correlation);
  assert.deepEqual(
    codexSteps({ hook_event_name: 'PreToolUse', session_id: 'c', tool_name: 'shell' }, on),
    [],
  );
  assert.deepEqual(
    codexSteps({ hook_event_name: 'PostToolUse', session_id: 'c', tool_name: 'shell' }, on),
    [],
  );
  assert.deepEqual(codexSteps({ hook_event_name: 'Interrupt', session_id: 'c' }, on), [
    { op: 'resolve-session' },
  ]);
});

test('Qwen Code dialogs alert as approvals or questions and close with their call', () => {
  const on = { finished: true };
  const call = { tool_name: 'run_shell_command', tool_input: { command: 'private' } };
  const timestamp = '2026-11-24T10:00:00.000Z';
  const [asked] = qwenSteps(
    { hook_event_name: 'PermissionRequest', session_id: 'q', timestamp, ...call },
    on,
  );
  assert.deepEqual(Object.keys(asked).sort(), ['correlation', 'op', 'reason']);
  assert.equal(asked.reason, 'permission');
  // Prompts and closers name the call: identical calls are one prompt.
  const [again] = qwenSteps(
    { hook_event_name: 'PermissionRequest', session_id: 'q', timestamp: 'later', ...call },
    on,
  );
  assert.equal(again.correlation, asked.correlation);
  // PostToolUse adds ids the request did not have; tool and input still match.
  for (const hook_event_name of ['PostToolUse', 'PostToolUseFailure'])
    assert.deepEqual(
      qwenSteps({ hook_event_name, session_id: 'q', tool_use_id: 'toolu_1', ...call }, on),
      [{ op: 'resolve', correlation: asked.correlation }],
    );
  // A call denied in the dialog reaches only the batch; identical calls of a
  // batch close their prompt once.
  const batch = qwenSteps(
    {
      hook_event_name: 'PostToolBatch',
      session_id: 'q',
      tool_calls: [{ ...call, status: 'cancelled' }, { tool_input: {} }, call],
    },
    on,
  );
  assert.deepEqual(batch, [{ op: 'resolve', correlation: asked.correlation }]);
  const [question] = qwenSteps(
    {
      hook_event_name: 'PermissionRequest',
      session_id: 'q',
      tool_name: 'ask_user_question',
      tool_input: { questions: [{ question: 'private' }] },
    },
    on,
  );
  assert.equal(question.reason, 'question');
  // Inside a subagent: left to the session.
  assert.deepEqual(
    qwenSteps(
      { hook_event_name: 'PermissionRequest', session_id: 'q', agent_id: 'a', ...call },
      on,
    ),
    [],
  );
  assert.deepEqual(qwenSteps({ hook_event_name: 'PermissionRequest', ...call }, on), []);
});

test('Qwen Code finished turns wait for background agents and scheduled prompts', () => {
  const on = { finished: true };
  const ended = { op: 'resolve-session' };
  const stop = (extra) => qwenSteps({ hook_event_name: 'Stop', session_id: 'q', ...extra }, on);
  assert.deepEqual(
    stop({}).map((step) => step.reason ?? step.op),
    ['resolve-session', 'finished'],
  );
  assert.deepEqual(qwenSteps({ hook_event_name: 'Stop', session_id: 'q' }, defaultOptions), [
    ended,
  ]);
  for (const extra of [
    { stop_hook_active: true },
    { background_tasks: [{ status: 'running', agent_type: 'explore' }] },
    { crons: [{ enabled: true }] },
  ])
    assert.deepEqual(stop(extra), [ended]);
  assert.notEqual(
    stop({ timestamp: '2026-11-24T10:00:00.000Z' })[1].correlation,
    stop({ timestamp: '2026-11-24T10:00:01.000Z' })[1].correlation,
  );
  // Finished or paused work wakes nothing.
  assert.equal(
    stop({ background_tasks: [{ status: 'completed' }, { status: 'paused' }], crons: [] })[1]
      ?.reason,
    'finished',
  );
  assert.deepEqual(
    qwenSteps({ hook_event_name: 'StopFailure', session_id: 'q', error: 'rate_limit' }, on).map(
      (step) => step.reason ?? step.op,
    ),
    ['resolve-session', 'error'],
  );
  assert.deepEqual(qwenSteps({ hook_event_name: 'UserPromptSubmit', session_id: 'q' }, on), [
    { op: 'resolve-session' },
  ]);
  assert.deepEqual(qwenSteps({ hook_event_name: 'SessionEnd', session_id: 'q' }, on), [ended]);
  assert.deepEqual(
    qwenSteps(
      { hook_event_name: 'Notification', session_id: 'q', notification_type: 'idle_prompt' },
      on,
    ),
    [],
  );
});

test('Copilot CLI prompts alert one by one and close on the next tool result or the turn', () => {
  const on = { finished: true };
  const steps = (hook_event_name, extra = {}) =>
    copilotSteps({ hook_event_name, sessionId: 'c', ...extra }, on);
  const at = 1795568917213;
  const [permission] = steps('notification', {
    notification_type: 'permission_prompt',
    timestamp: at,
  });
  assert.deepEqual(Object.keys(permission).sort(), ['correlation', 'op', 'reason']);
  assert.equal(permission.reason, 'permission');
  // Each prompt is its own: a late close of one never reaches the next.
  const [next] = steps('notification', {
    notification_type: 'permission_prompt',
    timestamp: at + 1,
  });
  assert.notEqual(next.correlation, permission.correlation);
  const [form] = steps('notification', { notification_type: 'elicitation_dialog', timestamp: at });
  assert.equal(form.reason, 'input');
  assert.notEqual(form.correlation, permission.correlation);
  for (const type of ['agent_idle', 'shell_completed', 'agent_completed'])
    assert.deepEqual(steps('notification', { notification_type: type }), []);
  // The notification names no tool call: a tool result closes the session's
  // prompts, never its finished turn.
  const prompts = [{ op: 'resolve-session', prompts: true }];
  for (const event of ['postToolUse', 'postToolUseFailure'])
    assert.deepEqual(steps(event, { toolName: 'bash' }), prompts);
  assert.deepEqual(
    steps('agentStop').map((step) => step.reason ?? step.op),
    ['resolve-session', 'finished'],
  );
  // Each turn's finished alert is its own as well.
  assert.notEqual(
    steps('agentStop', { timestamp: at })[1].correlation,
    steps('agentStop', { timestamp: at + 1 })[1].correlation,
  );
  assert.deepEqual(steps('agentStop', { stop_hook_active: true }), [{ op: 'resolve-session' }]);
  assert.deepEqual(steps('userPromptSubmitted'), [{ op: 'resolve-session' }]);
  // `complete` ends a `-p` run after every turn and an interactive session
  // the user quits: the turn's alert stays only when it ended moments before
  // and nobody is at the computer; a prompt a rejection left closes.
  assert.deepEqual(steps('sessionEnd', { reason: 'complete' }), [
    { op: 'resolve-session', unattended: true },
  ]);
  assert.deepEqual(steps('sessionEnd', { reason: 'user_exit' }), [{ op: 'resolve-session' }]);
  // The field's spelling in the session log.
  assert.deepEqual(
    steps('notification', { notificationType: 'permission_prompt', timestamp: at }),
    [permission],
  );
  // Subagents, the never-registered preToolUse and Claude-named payloads without an id.
  assert.deepEqual(
    steps('notification', { notification_type: 'permission_prompt', agentId: 'sub' }),
    [],
  );
  assert.deepEqual(steps('postToolUse', { agent_id: 'sub' }), []);
  assert.deepEqual(steps('preToolUse'), []);
  assert.deepEqual(copilotSteps({ hook_event_name: 'agentStop' }, on), []);
});

test('alert marks are per prompt and thread, kept until closed, and pruned when stale', async () => {
  await withHome(async (root) => {
    await markOpen('claude', 'thread-a', 'prompt-1');
    assert.ok(openedAgo('claude', 'thread-a', 'prompt-1') < 1000);
    // A newer prompt of the thread keeps the older mark, so the older
    // prompt's own closer can still close its alert.
    await markOpen('claude', 'thread-a', 'prompt-2');
    assert.notEqual(openedAgo('claude', 'thread-a', 'prompt-1'), null);
    assert.notEqual(openedAgo('claude', 'thread-a', 'prompt-2'), null);
    await markOpen('claude', 'thread-b', 'prompt-1');
    assert.equal(openedAgo('codex', 'thread-a'), null);
    forget('claude', 'thread-a');
    assert.equal(openedAgo('claude', 'thread-a'), null);
    assert.notEqual(openedAgo('claude', 'thread-b', 'prompt-1'), null);

    const legacy = join(root, '.config', 'greatping', 'hook-state', 'abc123');
    writeFileSync(legacy, 'claude:old');
    const mark = join(root, '.config', 'greatping', 'hook-state', 'claude', 'thread-b', 'prompt-1');
    const old = Date.now() / 1000 - 8 * 24 * 3600;
    utimesSync(mark, old, old);
    pruneAlerts();
    assert.equal(existsSync(legacy), false);
    assert.equal(openedAgo('claude', 'thread-b'), null);

    assert.equal(lastHookAt('codex'), null);
    assert.equal(touchHeartbeat('codex'), null);
    assert.ok(lastHookAt('codex') <= Date.now());
  });
});

test('project labels follow the computer mode and per-project overrides', async () => {
  await withHome((root) => {
    const repo = join(root, 'acme-acquisition-2026');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'packages', 'api'), { recursive: true });
    const inside = join(repo, 'packages', 'api');
    // Hidden until the user turns labels on.
    assert.deepEqual(projectFields(inside), {});
    rememberProjectLabels('folder');
    const shown = projectFields(inside);
    assert.equal(shown.projectLabel, 'acme-acquisition-2026');
    assert.match(shown.projectKey, /^[A-Za-z0-9_-]{22}$/);
    assert.doesNotMatch(JSON.stringify(shown), /packages|Users|\//);
    // The same project from another directory has the same key.
    assert.equal(projectFields(repo).projectKey, shown.projectKey);

    setProjectOverride(repo, { name: 'Client A' });
    assert.equal(projectFields(inside).projectLabel, 'Client A');
    setProjectOverride(repo, { hidden: true });
    assert.deepEqual(projectFields(inside), {});
    setProjectOverride(repo, null);
    rememberProjectLabels('hidden');
    assert.deepEqual(projectFields(inside), {});
    assert.deepEqual(projectFields(join(root, 'missing')), {});
  });
});

test('git worktrees share their repository’s project; submodules and loose bare repos do not', async () => {
  await withHome((root) => {
    const git = (cwd, ...args) => {
      const result = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@example.com',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@example.com',
        },
      });
      assert.equal(result.status, 0, result.stderr);
    };
    const repo = join(root, 'acme');
    mkdirSync(join(repo, 'src'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'src', 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
    // A worktree elsewhere, under a task name, and one with relative paths.
    const task = join(root, 'worktrees', 'acme', 'fix-login');
    git(repo, 'worktree', 'add', '-q', task);
    const relative = join(root, 'worktrees', 'acme', 'relative');
    git(repo, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', relative);

    rememberProjectLabels('folder');
    const main = projectFields(join(repo, 'src'));
    assert.equal(main.projectLabel, 'acme');
    assert.deepEqual(projectFields(join(task, 'src')), main);
    assert.deepEqual(projectFields(relative), main);
    // Reached through a symbolic link elsewhere, relative paths still resolve.
    const linked = join(root, 'shortcut');
    symlinkSync(relative, linked);
    assert.deepEqual(projectFields(linked), main);
    // So does a link to a folder inside a worktree.
    mkdirSync(join(task, 'deep', 'er'), { recursive: true });
    const deep = join(root, 'deep-link');
    symlinkSync(join(task, 'deep', 'er'), deep);
    assert.deepEqual(projectFields(deep), main);
    // A link from inside another repository is not that repository: its Hide
    // neither hides this project nor is cleared by this project's Reset.
    const other = join(root, 'other');
    mkdirSync(join(other, '.git'), { recursive: true });
    const across = join(other, 'to-acme');
    symlinkSync(join(task, 'deep'), across);
    setProjectOverride(other, { hidden: true });
    assert.deepEqual(projectPlace(across).former.includes(other), false);
    assert.deepEqual(projectFields(across), main);
    setProjectOverride(realpathSync(repo), null, projectPlace(across).former);
    assert.deepEqual(projectOverrides()[other], { hidden: true });
    setProjectOverride(other, null);
    // On a case-insensitive volume another case is the same folder, and a
    // Hide saved under it still applies.
    const shouted = task.replace(/fix-login$/, 'FIX-LOGIN');
    if (existsSync(shouted)) {
      assert.deepEqual(projectFields(shouted), main);
      setProjectOverride(shouted, { hidden: true });
      assert.deepEqual(projectFields(shouted), {});
      // A hook gets the real path while the shell's PWD keeps that spelling.
      const pwd = process.env.PWD;
      process.env.PWD = shouted;
      try {
        assert.deepEqual(projectFields(task), {});
      } finally {
        process.env.PWD = pwd;
      }
      setProjectOverride(shouted, null);
    }

    // An override from before, set on the worktree itself: a Hide still wins…
    setProjectOverride(task, { hidden: true });
    assert.deepEqual(projectFields(task), {});
    assert.deepEqual(projectFields(repo), main);
    // …and a name applies to it unless the repository has its own.
    setProjectOverride(task, { name: 'Login fix' });
    assert.equal(projectFields(task).projectLabel, 'Login fix');
    // The project is the repository's real path (the temporary folder is a
    // symbolic link on macOS), which `greatping project` names from any of them.
    const real = realpathSync(repo);
    setProjectOverride(real, { name: 'Acme' });
    assert.equal(projectFields(task).projectLabel, 'Acme');
    setProjectOverride(real, { hidden: true });
    assert.deepEqual(projectFields(task), {});
    setProjectOverride(real, null);
    setProjectOverride(task, null);
    // An override saved under the linked path before still applies there.
    setProjectOverride(repo, { hidden: true });
    assert.deepEqual(projectFields(repo), {});
    setProjectOverride(repo, null);

    // A submodule is its own project, not its superproject.
    const sub = join(root, 'lib');
    mkdirSync(sub);
    git(sub, 'init', '-q', '-b', 'main');
    writeFileSync(join(sub, 'b.txt'), 'b');
    git(sub, 'add', '.');
    git(sub, 'commit', '-q', '-m', 'init');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/lib');
    const vendored = projectFields(join(repo, 'vendor', 'lib'));
    assert.equal(vendored.projectLabel, 'lib');
    assert.notEqual(vendored.projectKey, main.projectKey);

    // A bare repository in `.bare` with a `.git` file beside it groups its worktrees.
    const bareHome = join(root, 'shop');
    mkdirSync(bareHome);
    git(root, 'clone', '-q', '--bare', repo, join(bareHome, '.bare'));
    writeFileSync(join(bareHome, '.git'), 'gitdir: ./.bare\n');
    git(bareHome, 'worktree', 'add', '-q', 'main');
    git(bareHome, 'worktree', 'add', '-q', '-b', 'next', 'next');
    const shop = projectFields(join(bareHome, 'main', 'src'));
    assert.equal(shop.projectLabel, 'shop');
    assert.deepEqual(projectFields(join(bareHome, 'next')), shop);

    // A bare repository nothing points at keeps each worktree separate.
    const loose = join(root, 'loose.git');
    git(root, 'clone', '-q', '--bare', repo, loose);
    const one = join(root, 'loose-one');
    git(loose, 'worktree', 'add', '-q', one);
    assert.equal(projectFields(one).projectLabel, 'loose-one');
  });
});

test('Claude hooks install idempotently, keep other hooks and report their state', async () => {
  await withHome((root) => {
    const host = HOSTS.claude;
    mkdirSync(join(root, '.claude'));
    const path = host.settingsPath();
    const own = { matcher: '.*', hooks: [{ type: 'command', command: 'lint-on-save' }] };
    writeFileSync(path, JSON.stringify({ model: 'opus', hooks: { PostToolUse: [own] } }));
    assert.equal(inspectHooks(host).status, 'off');

    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const node = fakeNode(root);
    const launcher = { command: node, args: [script] };
    installHooks(host, launcher, false);
    installHooks(host, launcher, true);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(settings.model, 'opus');
    assert.equal(settings.hooks.PostToolUse.length, 2);
    assert.deepEqual(settings.hooks.PostToolUse[0], own);
    const handler = settings.hooks.PermissionRequest[0].hooks[0];
    assert.deepEqual(handler.args, [script, 'hook', 'claude', '--finished']);
    assert.equal(handler.async, true);
    assert.equal(settings.hooks.Stop[0].hooks[0].async, undefined);
    assert.equal(settings.hooks.SessionEnd[0].hooks[0].async, undefined);
    const { signals: _signals, ...state } = inspectHooks(host);
    assert.deepEqual(state, {
      status: 'ok',
      finished: true,
      problem: null,
      invocation: { command: node, args: [script] },
    });

    // An async Stop can be killed when a single-turn SDK process exits.
    settings.hooks.Stop[0].hooks[0].async = true;
    writeFileSync(path, JSON.stringify(settings));
    assert.equal(inspectHooks(host).status, 'outdated');
    installHooks(host, launcher, true);
    assert.equal(inspectHooks(host).status, 'ok');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).hooks.Stop[0].hooks[0].async, undefined);

    // A hook set from an older GreatPing is missing newer events.
    delete settings.hooks.Stop;
    writeFileSync(path, JSON.stringify(settings));
    assert.equal(inspectHooks(host).status, 'outdated');

    rmSync(script);
    assert.equal(inspectHooks(host).status, 'broken');

    assert.equal(uninstallHooks(host), true);
    assert.equal(uninstallHooks(host), false);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      model: 'opus',
      hooks: { PostToolUse: [own] },
    });
  });
});

test('settings kept as a dotfiles symlink are written at the link target', async () => {
  await withHome((root) => {
    const host = HOSTS.claude;
    mkdirSync(join(root, '.claude'));
    const dotfiles = join(root, 'dotfiles', 'claude-settings.json');
    mkdirSync(join(root, 'dotfiles'));
    writeFileSync(dotfiles, JSON.stringify({ model: 'opus' }));
    symlinkSync(dotfiles, host.settingsPath());
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    installHooks(host, { command: fakeNode(root), args: [script] }, false);
    assert.ok(lstatSync(host.settingsPath()).isSymbolicLink(), 'the link is kept');
    const saved = JSON.parse(readFileSync(dotfiles, 'utf8'));
    assert.equal(saved.model, 'opus');
    assert.ok(saved.hooks.PermissionRequest);
    assert.equal(uninstallHooks(host), true);
    assert.ok(lstatSync(host.settingsPath()).isSymbolicLink());
    assert.deepEqual(JSON.parse(readFileSync(dotfiles, 'utf8')), { model: 'opus' });
    assert.deepEqual(
      readdirSync(join(root, 'dotfiles')).filter((name) => name.endsWith('.tmp')),
      [],
    );
    // A link to a missing file is refused rather than replaced by a plain file.
    rmSync(dotfiles);
    assert.throws(
      () => installHooks(host, { command: fakeNode(root), args: [script] }, false),
      /link to a missing file/,
    );
    assert.ok(lstatSync(host.settingsPath()).isSymbolicLink());
  });
});

test('hooks installed by the previous CLI are recognised and replaced', async () => {
  await withHome((root) => {
    mkdirSync(join(root, '.claude'));
    const path = HOSTS.claude.settingsPath();
    const legacy = {
      type: 'command',
      command: process.execPath,
      args: ['/old/greatping/dist/index.js', 'hook', 'claude'],
      timeout: 5,
    };
    writeFileSync(
      path,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [legacy] }] } }),
    );
    assert.equal(inspectHooks(HOSTS.claude).status, 'broken');
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    installHooks(HOSTS.claude, { command: process.execPath, args: [script] }, false);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(settings.hooks.PreToolUse.length, 1);
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].args[0], script);
  });
});

test('Codex hooks are written as a shell command and read back', async () => {
  await withHome((root) => {
    const host = HOSTS.codex;
    const script = join(root, 'dir with space', "it's.js");
    mkdirSync(join(root, 'dir with space'));
    writeFileSync(script, '');
    const node = fakeNode(root);
    installHooks(host, { command: node, args: [script] }, true);
    const settings = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.deepEqual(Object.keys(settings.hooks).sort(), [
      'Interrupt',
      'PostToolUse',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'UserPromptSubmit',
    ]);
    // Only Codex's question tool: other tools never reach the hook.
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'request_user_input');
    assert.equal(settings.hooks.PostToolUse[0].matcher, 'request_user_input');
    const handler = settings.hooks.Stop[0].hooks[0];
    assert.equal(handler.args, undefined);
    // `codex exec` exits right after Stop and would drop a background hook.
    assert.equal(handler.async, undefined);
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].async, true);
    assert.deepEqual(parseShellCommand(handler.command), [
      node,
      script,
      'hook',
      'codex',
      '--finished',
    ]);
    assert.equal(inspectHooks(host).status, 'ok');
    assert.equal(uninstallHooks(host), true);
    assert.deepEqual(JSON.parse(readFileSync(host.settingsPath(), 'utf8')), {});
  });
});

test('hooks that the project directory could hijack are outdated and rewritten', async () => {
  await withHome((root) => {
    const host = HOSTS.codex;
    const script = join(root, 'greatping', 'index.js');
    mkdirSync(join(root, 'greatping'));
    writeFileSync(script, '');
    const node = fakeNode(root);
    mkdirSync(host.settingsPath().replace(/hooks\.json$/, ''), { recursive: true });
    const write = (command) =>
      writeFileSync(
        host.settingsPath(),
        JSON.stringify({
          hooks: Object.fromEntries(
            [
              ['PreToolUse', 'request_user_input'],
              ['PostToolUse', 'request_user_input'],
              ['Interrupt'],
              ['Stop'],
              ['UserPromptSubmit'],
              ['SessionStart'],
              ['SessionEnd'],
            ].map(([event, matcher]) => [
              event,
              [
                {
                  ...(matcher ? { matcher } : {}),
                  hooks: [{ type: 'command', command, timeout: 10 }],
                },
              ],
            ]),
          ),
        }),
      );
    // An older release started PowerShell by its bare name, which cmd.exe
    // looks up in the session's project first.
    const current = windowsShellCommand([node, script, 'hook', 'codex', '--finished']);
    write(`powershell.exe${current.slice(current.indexOf(' -NoLogo '))}`);
    const { signals: _signals, ...state } = inspectHooks(host);
    assert.deepEqual(state, {
      status: 'outdated',
      finished: true,
      problem: 'starts PowerShell without its full path',
      invocation: { command: node, args: [script] },
    });
    write(current);
    assert.equal(inspectHooks(host).status, 'ok');
    // A launcher found through a relative PATH entry resolves in each project.
    write(`node_modules/.bin/node ${script} hook codex --finished`);
    assert.equal(inspectHooks(host).status, 'outdated');
    assert.match(inspectHooks(host).problem, /relative to the project/);
    installHooks(host, { command: node, args: [script] }, true);
    assert.equal(inspectHooks(host).status, 'ok');
  });
});

test('PATH lookups ignore relative entries', async () => {
  await withHome((root) => {
    const bin = join(root, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), '#!/bin/sh\n');
    chmodSync(join(bin, 'node'), 0o755);
    const cwd = process.cwd();
    process.chdir(root);
    try {
      assert.deepEqual(findAllOnPath('node', ['node_modules/.bin', '.', ''].join(':')), []);
      assert.deepEqual(findAllOnPath('node', bin), [join(bin, 'node')]);
    } finally {
      process.chdir(cwd);
    }
  });
});

test('Windows system programs are started by their full path', (t) => {
  const previous = process.env.SystemRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
  });
  process.env.SystemRoot = 'D:\\Win';
  assert.equal(windowsSystemProgram('taskkill.exe'), 'D:\\Win\\System32\\taskkill.exe');
  for (const root of ['', '.', '%TEMP%', 'C:\\a&b']) {
    process.env.SystemRoot = root;
    assert.equal(windowsSystemProgram('taskkill.exe'), 'C:\\Windows\\System32\\taskkill.exe');
  }
});

test("npm's Windows Codex shim runs its verified entrypoint with Node, outside cmd.exe", async () => {
  await withHome((root) => {
    const bin = join(root, 'npm');
    const pkg = join(bin, 'node_modules', '@openai', 'codex');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    writeFileSync(join(pkg, 'bin', 'codex.js'), '');
    const shim = join(bin, 'codex.cmd');
    writeFileSync(shim, '@echo off\r\n');
    const manifest = (value) => writeFileSync(join(pkg, 'package.json'), JSON.stringify(value));
    manifest({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } });
    assert.deepEqual(codexLauncher(shim), {
      command: process.execPath,
      args: [join(pkg, 'bin', 'codex.js')],
    });
    assert.deepEqual(codexLauncher('/usr/local/bin/codex'), {
      command: '/usr/local/bin/codex',
      args: [],
    });
    assert.equal(codexLauncher(null), null);
    // Anything else behind a batch file is refused rather than run through a shell.
    for (const value of [
      { name: 'not-codex', bin: { codex: 'bin/codex.js' } },
      { name: '@openai/codex', bin: { codex: '../../../evil.js' } },
      { name: '@openai/codex', bin: { codex: 'bin/missing.js' } },
    ]) {
      manifest(value);
      assert.throws(() => codexLauncher(shim), /Unknown Codex launcher/);
    }
  });
});

test('paths tied to one Node version are recognised', async () => {
  assert.equal(isVersionedPath('/Users/me/.nvm/versions/node/v22.1.0/bin/node'), true);
  assert.equal(
    isVersionedPath('/Users/me/.local/share/vite-plus/js_runtime/node/24.21.0/bin/node'),
    true,
  );
  assert.equal(isVersionedPath('/Users/me/.local/state/fnm_multishells/1234_567/bin/node'), true);
  assert.equal(isVersionedPath('/opt/homebrew/bin/node'), false);
  assert.equal(isVersionedPath('/Users/me/.volta/bin/node'), false);
  // Prerelease and build-labeled runtimes or CLI builds are just as transient.
  assert.equal(isVersionedPath('/Users/me/.nvm/versions/node/v24.0.0-rc.1/bin/node'), true);
  assert.equal(isVersionedPath('/opt/greatping/0.5.4-main.g084f975/bin/greatping'), true);
  assert.equal(
    isVersionedPath('/Users/me/.nvm/versions/node/v25.0.0-nightly20261101a1b2c3d4e5/bin/node'),
    true,
  );
  assert.equal(isVersionedPath('/opt/node/v25.0.0-v8-canary20261101abcdef12/bin/node'), true);
  // Ordinary folders that merely start with a version stay usable.
  assert.equal(isVersionedPath('/Users/me/1.2.3-notes/bin/greatping'), false);
  assert.equal(isVersionedPath('/opt/node/24.1.0+build.1/bin/node'), false);
  assert.equal(isVersionedPath('/opt/greatping-0.5.4/bin/greatping'), false);
  const { isGreatPingBuildPath, launcherTie } = await import('../src/integrations/launcher.ts');
  // By the command or by the CLI script it runs; caches of package runners too.
  const nvmScript = '/Users/me/.nvm/versions/node/v22.1.0/lib/node_modules/greatping/dist/index.js';
  assert.deepEqual(launcherTie('/opt/homebrew/bin/node', [nvmScript, 'hook', 'claude']), {
    kind: 'node',
    path: nvmScript,
    command: false,
    version: '22.1.0',
  });
  assert.deepEqual(launcherTie('/Users/me/.nvm/versions/node/v24.11.0/bin/node', [nvmScript]), {
    kind: 'node',
    path: '/Users/me/.nvm/versions/node/v24.11.0/bin/node',
    command: true,
    version: '24.11.0',
  });
  assert.equal(
    launcherTie('/opt/greatping/0.5.4-main.g084f975/bin/greatping', [])?.version,
    '0.5.4-main.g084f975',
  );
  for (const cache of [
    '/Users/me/.npm/_npx/0a1b2c/node_modules/greatping/dist/index.js',
    'C:\\Users\\me\\AppData\\Local\\npm-cache\\_npx\\a1b2c3d4e5f6a7b8\\node_modules\\greatping\\dist\\index.js',
    'C:/Users/me/AppData/Local/npm-cache/_npx/a1b2c3d4e5f6a7b8/node_modules/.bin/greatping.cmd',
    // pnpm 10: dlx/<hash>/<prepared>/node_modules, through its pkg link and resolved.
    '/Users/me/Library/Caches/pnpm/dlx/5cc06a1b2c3d4e5f60718293a4b5c6d7/pkg/node_modules/greatping/dist/index.js',
    '/Users/me/Library/Caches/pnpm/dlx/5cc06a1b2c3d4e5f60718293a4b5c6d7/mwwexevs-ohc/node_modules/.pnpm/greatping@0.5.4/node_modules/greatping/dist/index.js',
    // pnpm 9: a base32 key.
    '/Users/me/Library/Caches/pnpm/dlx/xh3vkcmzxlf6kjnj4ag4xptbxa/pkg/node_modules/greatping/dist/index.js',
    '/tmp/custom-cache/dlx/xh3vkcmzxlf6kjnj4ag4xptbxa/node_modules/greatping/dist/index.js',
    '/private/tmp/bunx-501-greatping@latest/node_modules/greatping/dist/index.js',
    '/home/me/.bun/install/cache/.bunx-1000/greatping@latest/node_modules/greatping/dist/index.js',
    '/private/tmp/bun-node-501-a7733435c/node',
    'C:\\Users\\me\\AppData\\Local\\Temp\\bunx-123456-greatping@0.6.0\\node_modules\\.bin\\greatping.exe',
    '/tmp/xfs-8fab60ce/dlx-74116/.yarn/cache/greatping.zip/node_modules/greatping/dist/index.js',
    '/tmp/xfs-7462eabad/dlx-63022/node_modules/greatping/dist/index.js',
  ]) {
    const tie = cache.endsWith('.js')
      ? launcherTie('/opt/homebrew/bin/node', [cache])
      : launcherTie(cache, []);
    assert.equal(tie?.kind, 'cache', cache);
    assert.equal(runningFromPackageCache(cache, {}), true, cache);
    assert.equal(pluginRunnerCache(cache), isRunnerCachePath(cache), cache);
  }
  assert.equal(
    launcherTie('/opt/homebrew/bin/node', [
      '/opt/homebrew/lib/node_modules/greatping/dist/index.js',
    ]),
    null,
  );
  assert.equal(launcherTie('/opt/homebrew/bin/greatping', []), null);
  // Both tied: the cache, which breaks first, decides the advice.
  assert.equal(
    launcherTie('/Users/me/.nvm/versions/node/v24.11.0/bin/node', [
      '/Users/me/.npm/_npx/0a1b2c/node_modules/greatping/dist/index.js',
    ])?.kind,
    'cache',
  );
  // A folder that is merely called dlx is not pnpm's cache.
  for (const ordinary of [
    '/Users/me/src/dlx/greatping/dist/index.js',
    '/Users/me/src/dlx/app/node_modules/greatping/dist/index.js',
    '/Users/me/src/_npx/playground/node_modules/greatping/dist/index.js',
    '/home/me/.bun/install/global/node_modules/greatping/dist/index.js',
    '/opt/homebrew/lib/node_modules/greatping/dist/index.js',
  ]) {
    assert.equal(launcherTie('/opt/homebrew/bin/node', [ordinary]), null, ordinary);
    assert.equal(pluginRunnerCache(ordinary), false, ordinary);
    assert.equal(runningFromPackageCache(ordinary, { npm_config_user_agent: 'npm/11' }), false);
  }
  const zip = '/home/me/.yarn/berry/cache/greatping.zip/node_modules/greatping/dist/index.js';
  assert.equal(runningFromPackageCache(zip, { PROJECT_CWD: '/tmp/xfs-8fab60ce/dlx-4031' }), true);
  assert.equal(runningFromPackageCache(zip, { PROJECT_CWD: '/home/me/greatping' }), false);
  assert.equal(isGreatPingBuildPath('/opt/greatping/0.5.4-main.g084f975/bin/greatping'), true);
  assert.equal(isGreatPingBuildPath('/Users/me/.nvm/versions/node/v24.0.0-rc.1/bin/node'), false);
});

test('only bridges before 0.3.1 refuse a labeled or 1.x CLI', async () => {
  const { bridgeRefusesCli, oldBridgeRefusal, olderVersion, onlyNewBridgesAccept } = await import(
    '../src/integrations/plugins.ts'
  );
  // What bridges from 0.3.1 accept and older ones (0.x releases from 0.4.0 only) refuse.
  for (const version of [
    '0.5.4-main.g084f975',
    '0.4.1-rc.1',
    '0.5.3-main.084f975+b.1',
    '0.5.4+g084f975',
    '0.4.0+fleet.1',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.0+b.1',
  ])
    assert.equal(onlyNewBridgesAccept(version), true, version);
  // Releases old bridges accept, and versions every bridge refuses.
  for (const version of [
    '0.5.2',
    '0.4.0',
    '0.4.0-rc.1',
    '0.3.9-rc.1',
    '0.3.9+b.1',
    '2.0.0',
    '2.0.0-rc.1',
    '0.5.3-main.0841975',
    'v0.5.4-main.g1',
    '',
  ])
    assert.equal(onlyNewBridgesAccept(version), false, version);
  assert.equal(bridgeRefusesCli('0.3.0', '0.5.4-main.g084f975'), true);
  assert.equal(bridgeRefusesCli('0.2.2', '0.5.4-main.g084f975'), true);
  assert.equal(bridgeRefusesCli('0.3.0', '1.0.0'), true);
  assert.equal(bridgeRefusesCli('0.3.1', '0.5.4-main.g084f975'), false);
  assert.equal(bridgeRefusesCli('0.3.0', '0.5.2'), false);
  assert.equal(bridgeRefusesCli(null, '0.5.4-main.g084f975'), false);
  assert.equal(bridgeRefusesCli('0.3.0', null), false);
  const refusal = 'GreatPing plugin: A compatible GreatPing CLI is required (>=0.4.0, <1.0.0).';
  assert.equal(oldBridgeRefusal('0.3.0', refusal, '0.5.4-main.g084f975'), true);
  assert.equal(oldBridgeRefusal('0.3.1', refusal, '0.5.4-main.g084f975'), false);
  // The same message for a CLI out of range or a failed version probe.
  for (const version of ['0.3.9', '2.0.0', '0.5.2', null])
    assert.equal(oldBridgeRefusal('0.3.0', refusal, version), false, String(version));
  assert.equal(
    oldBridgeRefusal('0.3.0', 'The saved CLI launcher is missing.', '0.5.4-main.g084f975'),
    false,
  );
  assert.equal(oldBridgeRefusal(null, refusal, '0.5.4-main.g084f975'), false);
  // Plugin versions order by SemVer; one that cannot be read is replaced.
  assert.equal(olderVersion('0.3.0', '0.3.1'), true);
  assert.equal(olderVersion('0.3.1', '0.3.1'), false);
  assert.equal(olderVersion('0.3.1-rc.1', '0.3.1'), true);
  assert.equal(olderVersion('0.10.0', '0.9.0'), false);
  assert.equal(olderVersion('unreadable', '0.3.1'), true);
  assert.equal(olderVersion('0.3.0', 'unreadable'), false);
});

test('a launcher is asked for its version the way the plugin bridge asks it', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { launcherVersion } = await import('../src/integrations/plugins.ts');
  const root = mkdtempSync(join(tmpdir(), 'greatping launcher version '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The launcher finds a helper beside it only because its folder comes first
  // on PATH, as in the bridge's child environment.
  const launcher = join(root, 'greatping');
  writeFileSync(launcher, '#!/bin/sh\nexec greatping-helper\n', { mode: 0o755 });
  writeFileSync(join(root, 'greatping-helper'), '#!/bin/sh\necho v0.5.4-main.g084f975\n', {
    mode: 0o755,
  });
  assert.equal(
    launcherVersion({ command: launcher, args: [] }, process.execPath),
    '0.5.4-main.g084f975',
  );
  // The bridge's Node folder is that of its own process.execPath, not of the
  // `node` it was started through: a link, or a version manager's shim.
  const links = join(root, 'links');
  mkdirSync(links);
  symlinkSync(process.execPath, join(links, 'node'));
  const shims = join(root, 'shims');
  mkdirSync(shims);
  // A shim may print its own line before it starts Node.
  writeFileSync(
    join(shims, 'node'),
    `#!/bin/sh\necho 'shim: using node 0.0.1'\nGREATPING_VIA=shim exec '${process.execPath}' "$@"\n`,
    { mode: 0o755 },
  );
  const showsPath = join(root, 'launcher', 'greatping');
  mkdirSync(dirname(showsPath));
  writeFileSync(showsPath, '#!/bin/sh\nprintf %s "$GREATPING_VIA|$PATH"\n', {
    mode: 0o755,
  });
  for (const [node, via] of [
    [join(links, 'node'), ''],
    [join(shims, 'node'), 'shim'],
  ]) {
    // The probe ran in the Node it was given (the shim's mark reaches the launcher).
    const [seenVia, path] =
      launcherVersion({ command: showsPath, args: [] }, node)?.split('|') ?? [];
    assert.equal(seenVia, via, node);
    assert.deepEqual(
      path?.split(delimiter).slice(0, 2),
      [dirname(showsPath), dirname(realpathSync(process.execPath))],
      node,
    );
  }
  for (const node of [join(links, 'node'), join(shims, 'node')])
    assert.equal(
      launcherVersion({ command: launcher, args: [] }, node),
      '0.5.4-main.g084f975',
      node,
    );
  // A wrapper that runs Node and then prints its own line.
  const wrappers = join(root, 'wrappers');
  mkdirSync(wrappers);
  writeFileSync(
    join(wrappers, 'node'),
    `#!/bin/sh\n'${process.execPath}' "$@"\necho 'wrapper: done'\n`,
    { mode: 0o755 },
  );
  assert.equal(
    launcherVersion({ command: launcher, args: [] }, join(wrappers, 'node')),
    '0.5.4-main.g084f975',
  );
  // NODE_OPTIONS that make -e a module do not break the probe.
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = '--input-type=module';
  try {
    assert.equal(
      launcherVersion({ command: launcher, args: [] }, process.execPath),
      '0.5.4-main.g084f975',
    );
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
  // A launcher that cannot start or fails reads as unknown, never throws.
  assert.equal(launcherVersion({ command: launcher, args: ['a\u0000b'] }, process.execPath), null);
  assert.equal(
    launcherVersion({ command: join(root, 'missing'), args: [] }, process.execPath),
    null,
  );
  assert.equal(launcherVersion(null, process.execPath), null);
  assert.equal(launcherVersion({ command: launcher, args: [] }, null), null);
});

test('the launcher probe builds the child environment as the plugin bridge does', async () => {
  // The probe restates the bridge's childEnvironment() and cliVersion();
  // compare the blocks themselves, not text anywhere in the files.
  const block = (text, from, to) => {
    const start = text.indexOf(from);
    assert.notEqual(start, -1, from);
    const end = text.indexOf(to, start);
    assert.notEqual(end, -1, to);
    return text.slice(start, end);
  };
  const plugins = readFileSync(new URL('../src/integrations/plugins.ts', import.meta.url), 'utf8');
  const bridge = readFileSync(
    new URL('../../../plugins/shared/bridge.mjs', import.meta.url),
    'utf8',
  );
  const probe = block(plugins, 'const PROBE = `', '`;');
  const environment = block(bridge, 'export function childEnvironment(', '\n}\n');
  const version = block(bridge, 'function cliVersion(', 'const version =');
  const spawn = /timeout: 3000,\s*maxBuffer: 64 \* 1024,\s*env\b/;
  assert.match(probe, spawn);
  assert.match(version, spawn);
  assert.match(version, /env: childEnvironment\(launcher\)/);
  // The joined PATH, separator included: a fixed ':' breaks it on Windows, and
  // case-insensitive normalization prevents duplicate Path/PATH keys.
  const path = (launcher) =>
    new RegExp(
      `env\\.PATH = \\[\\s*dirname\\(${launcher.replace('.', '\\.')}\\),\\s*dirname\\(process\\.execPath\\),\\s*\\.\\.\\.\\(existingPath \\? \\[existingPath\\] : \\[\\]\\),?\\s*\\]\\.join\\(\\s*delimiter,?\\s*\\)`,
    );
  assert.match(probe, path('command'));
  assert.match(environment, path('launcher.command'));
  for (const text of [probe, environment]) {
    assert.ok(text.includes("upper === 'PATH'"));
    assert.ok(text.includes("upper === 'NODE_OPTIONS'"));
    assert.ok(text.includes("env.NO_UPDATE_NOTIFIER = '1'"));
  }
});

test('shell quoting round-trips awkward paths', () => {
  const parts = ['/usr/bin/node', '/a b/it\'s "here".js', 'hook', 'codex'];
  assert.deepEqual(parseShellCommand(shellCommand(parts)), parts);
});

test('a PowerShell call operator around a command that is not encoded is never a part', () => {
  const parts = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\g\\cli.js', 'hook', 'gemini'];
  const legacy = legacyWindowsCommand(parts);
  assert.deepEqual(parseShellCommand(`& ${legacy}`), parts);
  assert.deepEqual(parseShellCommand(windowsFailOpen(legacy)), parts);
});

test('an empty CODEX_HOME means the default Codex home, never the current folder', async () => {
  await withHome((root) => {
    process.env.CODEX_HOME = '';
    const home = join(root, '.codex');
    assert.equal(codexConfig(), join(home, 'config.toml'));
    assert.equal(HOSTS.codex.settingsPath(), join(home, 'hooks.json'));
  });
});

test('a Codex MCP registration that cannot be replaced is put back as it was', async (t) => {
  if (process.platform === 'win32') return t.skip('the fake codex is a POSIX script');
  await withHome((root) => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // A codex that writes its table, and refuses to add the new launcher.
    writeFileSync(
      join(bin, 'codex'),
      `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const file = path.join(process.env.CODEX_HOME, 'config.toml');
const [, , , action, name, , command, ...args] = process.argv;
const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
// Its own tables go, sub-tables included; every other table stays.
const kept = text.split(/(?=^\\[)/m).filter((table) => !table.startsWith('[mcp_servers.greatping')).join('');
// USER_EDIT: the user saved a setting of their own just before the removal.
if (action === 'remove') { fs.writeFileSync(file, (process.env.USER_EDIT ?? '') + kept); process.exit(0); }
if (command.includes('new')) { process.stderr.write('add refused'); process.exit(1); }
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, kept + '[mcp_servers.' + name + ']\\ncommand = ' + JSON.stringify(command) + '\\nargs = ' + JSON.stringify(args) + '\\n');
`,
    );
    chmodSync(join(bin, 'codex'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${previousPath}`;
    try {
      const old = { command: join(root, 'old', 'greatping'), args: [] };
      assert.equal(registerCodexMcp(old), null);
      // The user's own settings of the entry, which Codex's add never writes.
      writeFileSync(
        codexConfig(),
        `${readFileSync(codexConfig(), 'utf8')}enabled = false # paused by hand\nstartup_timeout_sec = 30\n\n[mcp_servers.greatping.env]\nEXAMPLE = "kept"\n`,
      );
      const before = readFileSync(codexConfig(), 'utf8');
      const problem = registerCodexMcp({ command: join(root, 'new', 'greatping'), args: [] });
      assert.match(
        problem ?? '',
        /add refused.*previous GreatPing MCP registration was kept as it was/,
      );
      assert.equal(readFileSync(codexConfig(), 'utf8'), before);
      assert.equal(inspectMcp('codex').registered, true);
      const journal = JSON.parse(
        readFileSync(join(root, '.config', 'greatping', 'installation.json'), 'utf8'),
      );
      assert.deepEqual(
        journal.assets.find((asset) => asset.kind === 'mcp' && asset.path === codexConfig())
          ?.launcher,
        { command: old.command, args: ['mcp'] },
      );
      // An edit of the user's landed between the read and the removal: it is
      // never undone, so only the command comes back, and the message says so.
      process.env.USER_EDIT = 'model = "newer"\n';
      const edited = registerCodexMcp({ command: join(root, 'new', 'greatping'), args: [] });
      assert.match(edited ?? '', /command was registered again; other settings.*were not restored/);
      const after = readFileSync(codexConfig(), 'utf8');
      assert.match(after, /^model = "newer"$/m);
      assert.deepEqual(codexMcpServer(after), { command: old.command, args: ['mcp'] });
      // A development launcher only the journal names as GreatPing's comes
      // back whole too: it is judged before the removal forgets it.
      delete process.env.USER_EDIT;
      const dev = { command: process.execPath, args: [join(root, 'dev', 'cli.js')] };
      assert.equal(registerCodexMcp(dev), null);
      writeFileSync(codexConfig(), `${readFileSync(codexConfig(), 'utf8')}enabled = false\n`);
      const recorded = readFileSync(codexConfig(), 'utf8');
      assert.match(
        registerCodexMcp({ command: join(root, 'new', 'greatping'), args: [] }) ?? '',
        /registration was kept as it was/,
      );
      assert.equal(readFileSync(codexConfig(), 'utf8'), recorded);
    } finally {
      delete process.env.USER_EDIT;
      process.env.PATH = previousPath;
    }
  });
});

test('reads the GreatPing server from Codex config', () => {
  const toml = [
    '[mcp_servers.playwright]',
    'command = "npx"',
    '',
    '[mcp_servers.greatping]',
    'command = "/usr/local/bin/node"',
    'args = ["/path/to/cli.js", "mcp"]',
    '',
    '[plugins."x"]',
    'enabled = true',
  ].join('\n');
  assert.deepEqual(codexMcpServer(toml), {
    command: '/usr/local/bin/node',
    args: ['/path/to/cli.js', 'mcp'],
  });
  assert.equal(codexMcpServer('[mcp_servers.other]\ncommand = "x"\n'), null);
});

test('the skill installs for each host and removes only itself', async () => {
  await withHome((root) => {
    installSkill('claude', '---\nname: greatping\ndescription: test\n---\n');
    installSkill('codex', '---\nname: greatping\ndescription: test\n---\n');
    assert.equal(skillInstalled('claude'), true);
    assert.ok(existsSync(join(root, '.agents', 'skills', 'greatping', 'SKILL.md')));
    assert.equal(uninstallSkill('claude'), true);
    assert.equal(skillInstalled('claude'), false);

    const foreign = join(root, '.claude', 'skills', 'greatping');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'SKILL.md'), '---\nname: something-else\n---\n');
    assert.equal(uninstallSkill('claude'), false);
    assert.ok(existsSync(foreign));
  });
});

test('setup updates its own unedited skill and leaves every other copy alone', async () => {
  await withHome((root) => {
    const older = '---\nname: greatping\ndescription: older\n---\n';
    const newer = '---\nname: greatping\ndescription: newer\n---\n';
    const file = join(root, '.claude', 'skills', 'greatping', 'SKILL.md');
    assert.equal(skillState('claude', newer), 'absent');
    installSkill('claude', older);
    assert.equal(skillState('claude', older), 'current');
    assert.equal(skillState('claude', newer), 'outdated');
    installSkill('claude', newer);
    assert.equal(readFileSync(file, 'utf8'), newer);
    assert.equal(skillState('claude', newer), 'current');

    // An edit is the user's: it is reported and never overwritten or removed.
    writeFileSync(file, `${newer}\nMy own rule.\n`);
    assert.equal(skillState('claude', newer), 'modified');
    assert.throws(() => installSkill('claude', newer), /was changed/);
    assert.throws(() => uninstallSkill('claude'), /files changed/);
    assert.match(readFileSync(file, 'utf8'), /My own rule/);

    // Matching content alone does not authorize adopting a copy installed by hand.
    const shared = join(root, '.agents', 'skills', 'greatping');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'SKILL.md'), `${older}\nCopied by hand.\n`);
    assert.equal(skillState('codex', newer), 'external');
    installSkill('codex', newer);
    assert.match(readFileSync(join(shared, 'SKILL.md'), 'utf8'), /Copied by hand/);
    writeFileSync(join(shared, 'SKILL.md'), newer);
    assert.equal(skillState('codex', newer), 'external');
    installSkill('codex', newer);
    assert.throws(() => uninstallSkill('codex'), /ownership is unknown/);
    assert.equal(readFileSync(join(shared, 'SKILL.md'), 'utf8'), newer);

    // npx skills owns its canonical copy and the links to it.
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'SKILL.md'), older);
    writeFileSync(
      join(root, '.agents', '.skill-lock.json'),
      JSON.stringify({ version: 3, skills: { greatping: { source: 'nobottomline/greatping' } } }),
    );
    assert.equal(skillState('codex', newer), 'managed');
    installSkill('codex', newer);
    assert.equal(readFileSync(join(shared, 'SKILL.md'), 'utf8'), older);
  });
});

test('skill setup reports malformed manager state and preserves installed files', async () => {
  await withHome(async (root) => {
    installSkill('claude');
    const file = join(root, '.claude', 'skills', 'greatping', 'SKILL.md');
    const original = readFileSync(file, 'utf8');
    const lock = join(root, '.agents', '.skill-lock.json');
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(lock, '{broken');
    const { agents, content } = detectAgents(['claude'], { skill: true });
    const [agent] = agents;
    assert.match(agent.warning, /cannot be read; the skill is left as it is/);
    assert.doesNotMatch(agent.warning, /JSON|token/);
    assert.equal(agent.skillState, null);
    assert.equal(
      steps(agent, content).some((step) => /skill/.test(step.label)),
      false,
    );
    for (const step of steps(agent, content)) assert.equal(step.run(), null);
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.equal(readFileSync(lock, 'utf8'), '{broken');
  });
});

test('skill updates do not follow an unrecorded SKILL.md symlink', async () => {
  await withHome((root) => {
    const content = '---\nname: greatping\ndescription: current\n---\n';
    const target = join(root, 'user-owned-skill.md');
    const directory = join(root, '.claude', 'skills', 'greatping');
    mkdirSync(directory, { recursive: true });
    writeFileSync(target, content);
    symlinkSync(target, join(directory, 'SKILL.md'));
    assert.equal(skillState('claude', content), 'external');
    installSkill('claude', `${content}Updated.\n`);
    assert.equal(readFileSync(target, 'utf8'), content);
  });
});

test('a skill journal without a fingerprint does not authorize overwriting edits', async () => {
  await withHome((root) => {
    const content = '---\nname: greatping\ndescription: older\n---\n';
    installSkill('claude', content);
    const journal = join(root, '.config', 'greatping', 'installation.json');
    const saved = JSON.parse(readFileSync(journal, 'utf8'));
    for (const asset of saved.assets) delete asset.fingerprint;
    writeFileSync(journal, JSON.stringify(saved));
    const file = join(root, '.claude', 'skills', 'greatping', 'SKILL.md');
    writeFileSync(file, `${content}My own rule.\n`);
    assert.equal(skillState('claude', content), 'external');
    installSkill('claude', `${content}Updated.\n`);
    assert.match(readFileSync(file, 'utf8'), /My own rule/);
  });
});

test('the bundled skill is valid for skill installers', async () => {
  const skill = bundledSkill();
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  assert.match(frontmatter, /^name: greatping$/m);
  const description = frontmatter.match(/^description: (.+)$/m)?.[1] ?? '';
  assert.ok(description.length > 50 && description.length <= 1024);
});

/** `manifests(n)`: the newer manifests the n-th manifest check finds (none by default). */
async function fakeServer(handler, manifests = () => []) {
  const calls = [];
  let manifestReads = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const call = { method: req.method, path: req.url, body: body ? JSON.parse(body) : null };
      // The computer follows the account manifest before sealing.
      if (call.path.startsWith('/v1/manifests')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ manifests: manifests(++manifestReads) }));
        return;
      }
      calls.push(call);
      const reply = handler(call, calls);
      res.writeHead(reply?.httpStatus ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply?.httpStatus ? reply.body : reply));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    calls,
    get manifestReads() {
      return manifestReads;
    },
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('a Worker that does not order alerts gets requests without times, asked once per process', async () => {
  await withHome(async () => {
    // Its strict schemas refuse unknown fields with a fixed 400.
    const server = await fakeServer((call) => {
      if (call.body && ('at' in call.body || 'before' in call.body))
        return {
          httpStatus: 400,
          body: { error: { code: 'invalid_request', message: 'the request is not valid' } },
        };
      return call.path === '/v1/requests/resolve'
        ? { resolved: 1 }
        : { id: `req_${call.body.correlation}`, status: 'pending' };
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await runSteps('claude', 'sess-old', permissionSteps('sess-old', 'make a'), config);
      await runSteps('claude', 'sess-old', permissionSteps('sess-old', 'make b'), config);
      const creates = server.calls.filter((call) => call.path === '/v1/requests');
      // The first create is refused and sent again without its time; the
      // next one is sent without it at once.
      assert.deepEqual(
        creates.map((call) => 'at' in call.body),
        [true, false, false],
      );
      // Closing the thread on such a Worker names each prompt: a request for
      // the whole thread would end newer prompts' alerts too.
      await runSteps('claude', 'sess-old', [{ op: 'resolve-session' }], config);
      const resolves = server.calls.filter((call) => call.path === '/v1/requests/resolve');
      assert.equal(resolves.length, 2);
      assert.ok(resolves.every((call) => call.body.correlation && !('before' in call.body)));
      // Another hook process within the hour does not ask again: the refusal
      // is remembered for this Worker.
      await runSteps('claude', 'sess-old', permissionSteps('sess-old', 'make c'), config);
      serviceOrdersAlerts(true);
      let before = server.calls.length;
      await runSteps('claude', 'sess-old', [{ op: 'resolve-session' }], config);
      assert.deepEqual(
        server.calls.slice(before).map((call) => [!!call.body.correlation, 'before' in call.body]),
        [[true, false]],
      );
      // An hour later, a process whose first request is the thread's close
      // asks again: refused, then sent prompt by prompt.
      const refusal = join(
        process.env.XDG_CONFIG_HOME,
        'greatping',
        'hook-state',
        'dated-times-refused.seen',
      );
      const remembered = JSON.parse(readFileSync(refusal, 'utf8'));
      assert.equal(remembered.apiUrl, DEFAULT_API_URL);
      writeFileSync(refusal, JSON.stringify({ ...remembered, at: Date.now() - 3600_000 }));
      await runSteps('claude', 'sess-old', permissionSteps('sess-old', 'make d'), config);
      serviceOrdersAlerts(true);
      writeFileSync(refusal, JSON.stringify({ ...remembered, at: Date.now() - 3600_000 }));
      before = server.calls.length;
      await runSteps('claude', 'sess-old', [{ op: 'resolve-session' }], config);
      assert.deepEqual(
        server.calls.slice(before).map((call) => [!!call.body.correlation, 'before' in call.body]),
        [
          [false, true],
          [true, false],
        ],
      );
    } finally {
      serviceOrdersAlerts(true);
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('hook steps open and resolve alerts on the server', async () => {
  await withHome(async (root) => {
    const server = await fakeServer((call) => {
      if (call.path.startsWith('/v1/manifests')) return { manifests: [] };
      // Already closed on a device: the server finds nothing open.
      if (call.path === '/v1/requests/resolve') return { resolved: 0 };
      return { id: 'req_1', status: 'pending' };
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      assert.ok(url.startsWith(`${DEFAULT_API_URL}/v1/`));
      return originalFetch(url.replace(DEFAULT_API_URL, server.url), options);
    };
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const project = join(root, 'billing-api');
      mkdirSync(join(project, '.git'), { recursive: true });
      rememberProjectLabels('folder');
      const question = claudeSteps(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'sess-uuid',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'toolu_secret',
        },
        defaultOptions,
      );
      await runSteps('claude', 'sess-uuid', question, config, project);
      const created = server.calls.find((c) => c.path === '/v1/requests');
      assert.equal(created.body.kind, 'attention');
      assert.equal(created.body.host, 'claude-code');
      assert.equal(created.body.reason, 'question');
      assert.match(created.body.thread, /^[A-Za-z0-9_-]{22}$/);
      assert.match(created.body.correlation, /^[A-Za-z0-9_-]{22}$/);
      // The label is the alert's only content, and only the account's devices read it.
      assert.deepEqual(openAsPhone(created.body.envelope), { projectLabel: 'billing-api' });
      assert.doesNotMatch(JSON.stringify(created.body), /billing-api/);
      assert.equal(typeof created.body.away, 'boolean');
      // Raw session and tool ids and paths stay on the computer.
      assert.doesNotMatch(JSON.stringify(created.body), /sess-uuid|toolu_secret|\//);

      await runSteps('claude', 'sess-uuid', [{ op: 'resolve-session' }], config, project);
      const resolves = server.calls.filter((c) => c.path === '/v1/requests/resolve');
      // One request for the thread, dated by the host: the service ends the
      // alerts reported before it, and keeps any reported later.
      assert.equal(resolves.length, 1);
      assert.equal(typeof created.body.at, 'number');
      assert.deepEqual(resolves[0].body, {
        host: 'claude-code',
        thread: created.body.thread,
        before: resolves[0].body.before,
      });
      assert.ok(resolves[0].body.before > created.body.at);
      assert.equal(openedAgo('claude', created.body.thread), null);

      // Nothing open here: closing events cost no request.
      await runSteps('claude', 'sess-uuid', [{ op: 'resolve-session' }], config, project);
      await runSteps('claude', 'sess-uuid', [{ op: 'resolve', correlation: 'x' }], config);
      assert.equal(server.calls.filter((c) => c.path === '/v1/requests/resolve').length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

/**
 * A server that keeps alerts like the real one: one open alert per thread (a
 * new alert resolves the thread's older ones), the same prompt returns its
 * open alert, and a resolve closes one prompt or the whole thread. `sent` is
 * called as the request leaves and `hold` holds it on its way. `status`
 * answers with an error without reaching the server. With `fail` the client
 * sees an error but can still deliver the request later with `deliver`. `bodyLost`
 * creates the alert but breaks the connection while its 201 body arrives.
 */
/**
 * The service's alert rules (apps/api/src/lib/closings.ts, lib/threads.ts):
 * one open alert per thread, the newest by the host's time (`at`) when both
 * carry one, else by arrival; the same prompt returns its open alert
 * unchanged; a closing dated `before` ends the alerts reported strictly
 * before it (with `prompts`, only prompts) and is kept, so a create of an
 * earlier prompt that arrives later ends at once.
 */
async function alertServer() {
  const alerts = [];
  const closings = new Map();
  let arrival = 0;
  const PROMPTS = ['permission', 'question', 'input'];
  const newer = (a, b) =>
    a.at !== undefined && b.at !== undefined && a.at !== b.at ? a.at > b.at : a.arrival > b.arrival;
  const server = await fakeServer((call) => {
    if (call.path === '/v1/requests') {
      const { thread, correlation, at, reason } = call.body;
      const same = alerts.find(
        (a) => a.open && a.thread === thread && a.correlation === correlation,
      );
      if (same) return { id: same.id, status: 'pending' };
      const alert = {
        id: `req_${alerts.length + 1}`,
        thread,
        correlation,
        reason,
        at,
        arrival: ++arrival,
        open: true,
      };
      alerts.push(alert);
      const closed = Math.max(
        closings.get(`${thread}:${correlation}`) ?? -Infinity,
        closings.get(thread) ?? -Infinity,
        PROMPTS.includes(reason) ? (closings.get(`${thread}|prompts`) ?? -Infinity) : -Infinity,
      );
      if (at !== undefined && at < closed) alert.open = false;
      else {
        const others = alerts.filter((a) => a !== alert && a.open && a.thread === thread);
        if (others.some((a) => newer(a, alert))) alert.open = false;
        else for (const other of others) other.open = false;
      }
      return { id: alert.id, status: alert.open ? 'pending' : 'resolved' };
    }
    if (call.path === '/v1/requests/resolve') {
      const { thread, correlation, before, prompts } = call.body;
      if (before !== undefined) {
        const key = correlation
          ? `${thread}:${correlation}`
          : prompts
            ? `${thread}|prompts`
            : thread;
        closings.set(key, Math.max(closings.get(key) ?? -Infinity, before));
      }
      const rows = alerts.filter(
        (a) =>
          a.open &&
          a.thread === thread &&
          (!correlation || a.correlation === correlation) &&
          (correlation || !prompts || PROMPTS.includes(a.reason)) &&
          (before === undefined || a.at === undefined || a.at < before),
      );
      for (const alert of rows) alert.open = false;
      return { resolved: rows.length };
    }
    return {};
  });
  const originalFetch = globalThis.fetch;
  const plans = [];
  const resolvePlans = [];
  globalThis.fetch = async (url, options) => {
    const target = String(url).replace(DEFAULT_API_URL, server.url);
    const plan = target.endsWith('/v1/requests')
      ? plans.shift()
      : target.endsWith('/v1/requests/resolve')
        ? resolvePlans.shift()
        : undefined;
    plan?.sent?.();
    if (plan?.hold) await plan.hold;
    if (plan?.bodyLost) {
      const response = await originalFetch(target, options);
      await response.arrayBuffer();
      const body = new ReadableStream({
        start: (controller) => controller.error(new TypeError('terminated')),
      });
      return new Response(body, { status: response.status, headers: response.headers });
    }
    if (plan?.fail) {
      // The client gives up; the request may still reach the server later.
      plan.deliver = () => originalFetch(target, options);
      throw plan.fail;
    }
    if (plan?.status)
      return Response.json({ error: { code: 'rate_limited' } }, { status: plan.status });
    return originalFetch(target, options);
  };
  return {
    alerts,
    /** How the next create requests travel, in order. */
    plan: (...next) => plans.push(...next),
    /** How the next resolve requests travel, in order. */
    planResolve: (...next) => resolvePlans.push(...next),
    calls: server.calls,
    close: async () => {
      globalThis.fetch = originalFetch;
      await server.close();
    },
  };
}

const permissionSteps = (session, command) =>
  claudeSteps(
    {
      hook_event_name: 'PermissionRequest',
      session_id: session,
      tool_name: 'Bash',
      tool_input: { command },
    },
    defaultOptions,
  );

// Let another hook finish while a request is in flight. Fail if the hook
// exits without sending, and always release the held request on assertion errors.
async function whileInFlight(plan, start, during) {
  const sent = Promise.withResolvers();
  const hold = Promise.withResolvers();
  plan({ sent: sent.resolve, hold: hold.promise });
  const running = start();
  try {
    await Promise.race([sent.promise, running.then(() => assert.fail('No request sent'))]);
    await during();
  } finally {
    hold.resolve();
    await running;
  }
}

// Each opener has left the computer before the next starts. Finish the
// innermost request first, even if the network stalls between two arrivals.
async function openInReverse(server, config, session, commands) {
  const at = markClocks();
  const open = (i) =>
    runSteps('claude', session, permissionSteps(session, commands[i]), config, undefined, at(i));
  const next = (i) =>
    i === commands.length - 1
      ? open(i)
      : whileInFlight(
          server.plan,
          () => open(i),
          () => next(i + 1),
        );
  await next(0);
}

test('an alert created after its prompt closed and the closing hook gave up is closed by its opener', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      // The create request is slow; the closing hook runs once it has left.
      await whileInFlight(
        server.plan,
        () => runSteps('claude', 'sess-late', permissionSteps('sess-late', 'ls'), config),
        () => runSteps('claude', 'sess-late', [{ op: 'resolve-session' }], config),
      );
      assert.equal(server.alerts.length, 1);
      assert.equal(server.alerts[0].open, false, 'the late alert was closed');
      const { thread } = server.alerts[0];
      assert.equal(openedAgo('claude', thread), null);

      // A prompt still open when its alert is created is left alone.
      await runSteps('claude', 'sess-open', permissionSteps('sess-open', 'ls'), config);
      assert.equal(server.alerts[1].open, true);
      assert.notEqual(openedAgo('claude', server.alerts[1].thread), null);
    } finally {
      await server.close();
    }
  });
});

const doneSteps = (session, command) =>
  claudeSteps(
    {
      hook_event_name: 'PostToolUse',
      session_id: session,
      tool_name: 'Bash',
      tool_input: { command },
    },
    defaultOptions,
  );

/** The opaque id a permission prompt's alert is sent with. */
const promptId = (session, command) =>
  correlationId('claude-code', session, permissionSteps(session, command)[0].correlation);
const alertOf = (server, session, command) =>
  server.alerts.find((alert) => alert.correlation === promptId(session, command));
const resolvesOf = (server) =>
  server.calls.filter((call) => call.path === '/v1/requests/resolve').map((call) => call.body);

/**
 * Mark clocks for openings that run at once: the n-th opening is marked n ms
 * after the first, a second in the past, whatever the real clock reads.
 * Openings meant to share a millisecond pass the same index.
 */
function markClocks() {
  const base = Date.now() - 1000;
  return (index) => () => base + index;
}

test('two prompts of one session opening at once leave the newer alert open, and each closer closes its own', async () => {
  for (const order of [
    ['make a', 'make b'],
    ['make b', 'make a'],
  ]) {
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        // A marks first but its request is slow, so B's create arrives first:
        // the service orders them by the host's time and keeps B's alert.
        await openInReverse(server, config, 'sess-two', ['make a', 'make b']);
        assert.deepEqual(
          server.alerts.map((alert) => alert.correlation),
          [promptId('sess-two', 'make b'), promptId('sess-two', 'make a')],
          'B arrived first',
        );
        assert.equal(alertOf(server, 'sess-two', 'make a').open, false);
        assert.equal(alertOf(server, 'sess-two', 'make b').open, true);

        // Both are answered at the computer, in either order.
        const [first, second] = order;
        await runSteps('claude', 'sess-two', doneSteps('sess-two', first), config);
        assert.equal(
          alertOf(server, 'sess-two', 'make b').open,
          first === 'make a',
          "an older prompt's closer leaves the newer alert open",
        );
        await runSteps('claude', 'sess-two', doneSteps('sess-two', second), config);
        assert.ok(server.alerts.every((alert) => !alert.open));
        // Each closer named its own prompt, even the one a newer prompt followed.
        assert.deepEqual(
          resolvesOf(server).map((body) => body.correlation),
          order.map((command) => promptId('sess-two', command)),
        );
        assert.equal(openedAgo('claude', alertOf(server, 'sess-two', 'make a').thread), null);
      } finally {
        await server.close();
      }
    });
  }
});

test('three prompts whose creates arrive in reverse order leave the newest alert open', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const commands = ['make a', 'make b', 'make c'];
      await openInReverse(server, config, 'sess-three', commands);
      const order = commands.map((command) => promptId('sess-three', command));
      // They arrive C, B, A; only the newest prompt's alert stays open.
      assert.deepEqual(
        server.alerts.map((alert) => order.indexOf(alert.correlation)),
        [2, 1, 0],
      );
      assert.deepEqual(
        server.alerts.map((alert) => alert.open),
        [true, false, false],
      );
      await runSteps('claude', 'sess-three', [{ op: 'resolve-session' }], config);
      assert.ok(server.alerts.every((alert) => !alert.open));
      assert.equal(openedAgo('claude', server.alerts[0].thread), null);
    } finally {
      await server.close();
    }
  });
});

test('an older prompt whose create arrives after a newer one alerts only if the newer alert was not stored', async () => {
  for (const [outcome, plan] of [
    ['refused', { status: 429 }],
    ['unknown', { status: 503 }],
    ['open', {}],
  ]) {
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        server.plan(plan);
        const at = markClocks();
        // B was marked after A but takes its turn first: A was still being
        // prepared (sealing its label can follow the manifest for seconds).
        const openingB = runSteps(
          'claude',
          'sess-over',
          permissionSteps('sess-over', 'make b'),
          config,
          undefined,
          at(1),
        );
        if (outcome === 'open') await openingB;
        else await assert.rejects(openingB, (error) => error.status === plan.status);
        await runSteps(
          'claude',
          'sess-over',
          permissionSteps('sess-over', 'make a'),
          config,
          undefined,
          at(0),
        );
        const idA = promptId('sess-over', 'make a');
        const idB = promptId('sess-over', 'make b');
        const open = server.alerts.filter((alert) => alert.open);
        assert.equal(open.length, 1);
        // B's alert, once stored, stays the thread's even though A arrived
        // later; with B's create lost, A's prompt still alerts.
        assert.equal(open[0].correlation, outcome === 'open' ? idB : idA);
        // Both marks stay for their closers.
        assert.notEqual(openedAgo('claude', open[0].thread, idA), null);
        assert.notEqual(openedAgo('claude', open[0].thread, idB), null);
      } finally {
        await server.close();
      }
    });
  }
});

test('an alert the service stores after its closer forgot the mark ends on arrival', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const timeout = { fail: new DOMException('timed out', 'TimeoutError') };
      await whileInFlight(
        (gate) => server.plan(Object.assign(timeout, gate)),
        () =>
          assert.rejects(
            runSteps('claude', 'sess-gone', permissionSteps('sess-gone', 'ls'), config),
            { name: 'TimeoutError' },
          ),
        async () => {
          // The prompt is answered while its create is on the way.
          await runSteps('claude', 'sess-gone', doneSteps('sess-gone', 'ls'), config);
          assert.equal(openedAgo('claude', resolvesOf(server)[0].thread), null);
        },
      );
      // The service stores the create only after the client sees the timeout.
      await timeout.deliver();
      const [alert] = server.alerts;
      assert.equal(alert.open, false, 'the service kept the closing');
      // A turn that opened nothing here costs no request at its end.
      const before = resolvesOf(server).length;
      const other = { hook_event_name: 'Stop', session_id: 'sess-quiet' };
      await runSteps('claude', 'sess-quiet', claudeSteps(other, defaultOptions), config);
      assert.equal(resolvesOf(server).length, before);
    } finally {
      await server.close();
    }
  });
});

test("an answered prompt's alert is closed by its own closer after a newer prompt of the thread opened", async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await runSteps('claude', 'sess-kept', permissionSteps('sess-kept', 'make a'), config);
      // The newer prompt's create is refused, so A's alert stays the open one.
      server.plan({ status: 429 });
      await assert.rejects(
        runSteps('claude', 'sess-kept', permissionSteps('sess-kept', 'make b'), config),
      );
      assert.equal(alertOf(server, 'sess-kept', 'make a').open, true);
      await runSteps('claude', 'sess-kept', doneSteps('sess-kept', 'make a'), config);
      assert.equal(alertOf(server, 'sess-kept', 'make a').open, false);
      // B's refused create keeps its mark (an earlier report may have created
      // its alert): its closer asks once, and A's alert is not touched again.
      const before = resolvesOf(server).length;
      await runSteps('claude', 'sess-kept', doneSteps('sess-kept', 'make b'), config);
      assert.deepEqual(
        resolvesOf(server)
          .slice(before)
          .map((body) => body.correlation),
        [promptId('sess-kept', 'make b')],
      );
    } finally {
      await server.close();
    }
  });
});

test('a thread-wide closer whose request arrives late never closes a prompt opened after it started', async () => {
  for (const closer of ['session', 'prompt']) {
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        await runSteps('claude', 'sess-slow', permissionSteps('sess-slow', 'make a'), config);
        const steps =
          closer === 'session' ? [{ op: 'resolve-session' }] : doneSteps('sess-slow', 'make a');
        // The next prompt opens and its alert is created before the resolve lands.
        await whileInFlight(
          server.planResolve,
          () => runSteps('claude', 'sess-slow', steps, config),
          () => runSteps('claude', 'sess-slow', permissionSteps('sess-slow', 'make b'), config),
        );
        assert.equal(alertOf(server, 'sess-slow', 'make a').open, false);
        assert.equal(alertOf(server, 'sess-slow', 'make b').open, true, 'the newer prompt alerts');
        // Its request names A's prompt, or is the thread's, dated before B.
        const b = alertOf(server, 'sess-slow', 'make b');
        assert.ok(
          resolvesOf(server).every(
            (body) =>
              body.correlation === promptId('sess-slow', 'make a') ||
              (body.correlation === undefined && body.before <= b.at),
          ),
        );
        assert.notEqual(
          openedAgo(
            'claude',
            alertOf(server, 'sess-slow', 'make b').thread,
            promptId('sess-slow', 'make b'),
          ),
          null,
        );
      } finally {
        await server.close();
      }
    });
  }
});

test("a late create of a closed prompt never supersedes a newer prompt's alert", async () => {
  for (const closer of ['session', 'prompt']) {
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        // A's create is on its way while A is answered and B opens.
        const at = markClocks();
        const steps =
          closer === 'session' ? [{ op: 'resolve-session' }] : doneSteps('sess-race', 'make a');
        const open = (command, index) =>
          runSteps(
            'claude',
            'sess-race',
            permissionSteps('sess-race', command),
            config,
            undefined,
            at(index),
          );
        // Each hook dated by the host: A, then its close, then B.
        await whileInFlight(
          server.plan,
          () => open('make a', 0),
          async () => {
            await runSteps(
              'claude',
              'sess-race',
              steps,
              config,
              undefined,
              Date.now,
              undefined,
              0,
              () => false,
              at(1)(),
            );
            await open('make b', 2);
          },
        );
        assert.equal(alertOf(server, 'sess-race', 'make a').open, false, 'A closed itself');
        assert.equal(alertOf(server, 'sess-race', 'make b').open, true, 'B still alerts');
      } finally {
        await server.close();
      }
    });
  }
});

test('an opening closed before its create leaves sends nothing', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const at = markClocks();
      // Held as `claude -p` prompts are, A is closed by the turn's end meanwhile.
      const opening = runSteps(
        'claude',
        'sess-end',
        permissionSteps('sess-end', 'make a'),
        config,
        undefined,
        at(0),
        undefined,
        300,
      );
      await sleep(50);
      await runSteps(
        'claude',
        'sess-end',
        [{ op: 'resolve-session' }],
        config,
        undefined,
        Date.now,
        undefined,
        0,
        () => false,
        at(1)(),
      );
      await opening;
      // Not even a close: the opening had sent nothing, and found the closing.
      assert.deepEqual(server.calls, []);
      const state = join(process.env.XDG_CONFIG_HOME, 'greatping', 'hook-state', 'claude');
      const [thread] = readdirSync(state).filter((name) => !name.includes('.'));
      assert.equal(openedAgo('claude', thread), null);
    } finally {
      await server.close();
    }
  });
});

test('an opener waits for an older create of its thread only while it can still be on its way', async () => {
  await withHome(async (root) => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await runSteps('claude', 'sess-stuck', permissionSteps('sess-stuck', 'make b'), config);
      // An opener that died while sending left its mark behind.
      const { thread } = server.alerts[0];
      const dir = join(root, '.config', 'greatping', 'hook-state', 'claude', thread);
      const long = Date.now() - 60_000;
      writeFileSync(
        join(dir, promptId('sess-stuck', 'make a')),
        JSON.stringify({ at: long, state: 'sending', sentAt: long }),
      );
      const started = Date.now();
      await runSteps('claude', 'sess-stuck', permissionSteps('sess-stuck', 'make c'), config);
      assert.ok(Date.now() - started < 1000, 'no wait for a create that cannot still arrive');
      assert.equal(alertOf(server, 'sess-stuck', 'make c').open, true);
      // The thread's end closes every prompt opened here, the stale one too.
      await runSteps('claude', 'sess-stuck', [{ op: 'resolve-session' }], config);
      assert.ok(server.alerts.every((alert) => !alert.open));
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      await server.close();
    }
  });
});

test('two integrations reporting the same prompt open one alert that its closer closes', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const report = () =>
        runSteps('claude', 'sess-dup', permissionSteps('sess-dup', 'ls'), config);
      await whileInFlight(server.plan, report, report);
      assert.equal(server.alerts.length, 1);
      assert.equal(server.alerts[0].open, true);
      await runSteps('claude', 'sess-dup', doneSteps('sess-dup', 'ls'), config);
      assert.equal(server.alerts[0].open, false);
      assert.equal(openedAgo('claude', server.alerts[0].thread), null);
    } finally {
      await server.close();
    }
  });
});

test('an alert whose 201 body was lost stays closable', async () => {
  await withHome(async (root) => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      server.plan({ bodyLost: true });
      await assert.rejects(
        runSteps('claude', 'sess-lost', permissionSteps('sess-lost', 'ls'), config),
      );
      const [alert] = server.alerts;
      assert.equal(alert.open, true);
      const mark = JSON.parse(
        readFileSync(
          join(
            root,
            '.config',
            'greatping',
            'hook-state',
            'claude',
            alert.thread,
            alert.correlation,
          ),
          'utf8',
        ),
      );
      assert.equal(typeof mark.at, 'number');
      await runSteps('claude', 'sess-lost', doneSteps('sess-lost', 'ls'), config);
      assert.equal(alert.open, false);
    } finally {
      await server.close();
    }
  });
});

test('a closing hook retries only its own prompts and leaves a newer prompt open', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      // The finished turn's alert may or may not have been created.
      server.plan({ fail: new TypeError('fetch failed') });
      await assert.rejects(
        runSteps('claude', 'sess-next', permissionSteps('sess-next', 'old'), config),
      );
      // The next prompt opens while the closing hook retries the uncertain alert.
      await whileInFlight(
        server.planResolve,
        () => runSteps('claude', 'sess-next', [{ op: 'resolve-session' }], config),
        () => runSteps('claude', 'sess-next', permissionSteps('sess-next', 'new'), config),
      );
      const [newer] = server.alerts;
      assert.equal(newer.open, true, 'the newer prompt still alerts');
      assert.notEqual(openedAgo('claude', newer.thread, newer.correlation), null);
      assert.ok(
        server.calls
          .filter((call) => call.path === '/v1/requests/resolve')
          .every((call) => call.body.correlation !== newer.correlation),
      );
    } finally {
      await server.close();
    }
  });
});

test('an alert stored after its closing, its create having timed out, ends at once', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      // The create times out here, and reaches the service only after the close.
      const timeout = { fail: new DOMException('timed out', 'TimeoutError') };
      server.plan(timeout);
      await assert.rejects(
        runSteps('claude', 'sess-timeout', permissionSteps('sess-timeout', 'ls'), config),
      );
      await runSteps('claude', 'sess-timeout', [{ op: 'resolve-session' }], config);
      await timeout.deliver();
      assert.equal(server.alerts.length, 1);
      assert.equal(server.alerts[0].open, false, 'the service kept the closing');
    } finally {
      await server.close();
    }
  });
});

test('a refused or failed create keeps its mark, and its closer asks once without waiting', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      // Refused now, but an earlier report of the prompt may have created its alert.
      server.plan({ status: 429 });
      await assert.rejects(
        runSteps('claude', 'sess-refused', permissionSteps('sess-refused', 'ls'), config),
      );
      const state = join(process.env.XDG_CONFIG_HOME, 'greatping', 'hook-state', 'claude');
      const [thread] = readdirSync(state).filter((name) => !name.includes('.'));
      assert.notEqual(openedAgo('claude', thread), null, 'the mark stays');
      const started = Date.now();
      await runSteps('claude', 'sess-refused', [{ op: 'resolve-session' }], config);
      assert.ok(Date.now() - started < 1000, 'no retries');
      assert.equal(server.calls.filter((call) => call.path === '/v1/requests/resolve').length, 1);
      assert.equal(openedAgo('claude', thread), null);
    } finally {
      await server.close();
    }
  });
});

test('an unpaired computer only forgets local alerts', async () => {
  await withHome(async () => {
    const steps = codexSteps({ hook_event_name: 'Stop', session_id: 'x' }, { finished: true });
    const offline = { apiUrl: 'http://127.0.0.1:9' };
    await runSteps('codex', 'x', steps, offline);
    await runSteps('codex', 'x', [{ op: 'resolve-session' }], offline);
  });
});

test('disabled Claude alert types still close previously opened prompts and finished turns', () => {
  const off = { ...defaultOptions, finished: true, alerts: [] };
  for (const input of [
    { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' },
    { hook_event_name: 'PermissionRequest', tool_name: 'Bash' },
    { hook_event_name: 'Notification', notification_type: 'elicitation_dialog' },
  ])
    assert.deepEqual(claudeSteps({ session_id: 's', ...input }, off), []);
  assert.equal(
    claudeSteps(
      {
        session_id: 's',
        hook_event_name: 'Notification',
        notification_type: 'elicitation_response',
      },
      off,
    )[0].op,
    'resolve',
  );
  assert.equal(
    claudeSteps({ session_id: 's', hook_event_name: 'PostToolUse', tool_name: 'Bash' }, off)[0].op,
    'resolve',
  );
  assert.deepEqual(
    claudeSteps({ session_id: 's', hook_event_name: 'Stop' }, off).map((step) => step.op),
    ['resolve-session', 'notify'],
  );
});

test('repair preserves a subset of Claude alerts and all cleanup hooks', async () => {
  await withHome((root) => {
    const host = HOSTS.claude;
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    installHooks(host, launcher, true, ['permissions']);
    let settings = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.equal(settings.hooks.PreToolUse, undefined);
    assert.ok(settings.hooks.PermissionRequest);
    assert.ok(settings.hooks.Notification, 'Keep notification responses for cleanup');
    assert.deepEqual(selectedAlerts(host), ['permissions']);
    assert.equal(inspectHooks(host).status, 'ok');
    delete settings.hooks.UserPromptSubmit;
    writeFileSync(host.settingsPath(), JSON.stringify(settings));
    assert.equal(inspectHooks(host).status, 'outdated');
    installHooks(host, launcher, true);
    assert.deepEqual(selectedAlerts(host), ['permissions']);
    assert.equal(inspectHooks(host).status, 'ok');
    settings = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.equal(settings.hooks.PreToolUse, undefined);
    installHooks(host, launcher, true, []);
    assert.deepEqual(selectedAlerts(host), []);
    assert.equal(inspectHooks(host).status, 'ok');
    assert.ok(JSON.parse(readFileSync(host.settingsPath(), 'utf8')).hooks.Stop);
  });
});

test('Qwen Code hooks are shell commands; turn ends wait, the rest run in the background', async () => {
  await withHome((root) => {
    const host = HOSTS.qwen;
    mkdirSync(join(root, '.qwen'));
    const own = { hooks: [{ type: 'command', command: 'notify-send done' }] };
    const settings = {
      $version: 4,
      model: { name: 'qwen3-coder' },
      hooks: { Stop: [own] },
      mcpServers: { docs: { command: 'docs-server' } },
    };
    writeFileSync(host.settingsPath(), JSON.stringify(settings));
    const script = join(root, 'dir with space', 'cli.js');
    mkdirSync(join(root, 'dir with space'));
    writeFileSync(script, '');
    const node = fakeNode(root);
    installHooks(host, { command: node, args: [script] }, true);
    installHooks(host, { command: node, args: [script] }, true);
    const written = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.deepEqual(Object.keys(written.hooks).sort(), [
      'PermissionRequest',
      'PostToolBatch',
      'PostToolUse',
      'PostToolUseFailure',
      'SessionEnd',
      'Stop',
      'StopFailure',
      'UserPromptSubmit',
    ]);
    assert.deepEqual(written.hooks.Stop[0], own);
    const handler = written.hooks.Stop[1].hooks[0];
    // Qwen Code has no exec form; Qwen exits after a `-p` turn's Stop.
    assert.equal(handler.args, undefined);
    assert.equal(handler.async, undefined);
    assert.equal(handler.timeout, 10);
    assert.deepEqual(parseShellCommand(handler.command), [
      node,
      script,
      'hook',
      'qwen',
      '--finished',
    ]);
    assert.equal(written.hooks.PermissionRequest[0].hooks[0].async, true);
    assert.equal(written.hooks.SessionEnd[0].hooks[0].async, undefined);
    assert.equal(inspectHooks(host).status, 'ok');
    assert.equal(inspectHooks(host).finished, true);
    assert.equal(uninstallHooks(host), true);
    assert.deepEqual(JSON.parse(readFileSync(host.settingsPath(), 'utf8')), settings);
  });
});

test("Copilot CLI's hook file is GreatPing's own and never overwrites or deletes edits", async () => {
  await withHome((root) => {
    const host = HOSTS.copilot;
    const path = host.settingsPath();
    assert.equal(path, join(root, '.copilot', 'hooks', 'greatping.json'));
    // Another tool's hook file next to it is never read or touched.
    mkdirSync(join(root, '.copilot', 'hooks'), { recursive: true });
    const other = join(root, '.copilot', 'hooks', 'audit.json');
    writeFileSync(other, '{"version":1,"hooks":{"preToolUse":[]}}');
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const node = fakeNode(root);
    installHooks(host, { command: node, args: [script] }, false);
    installHooks(host, { command: node, args: [script] }, true);
    const file = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(file.version, 1);
    assert.deepEqual(Object.keys(file.hooks).sort(), [
      'agentStop',
      'notification',
      'postToolUse',
      'postToolUseFailure',
      'sessionEnd',
      'userPromptSubmitted',
    ]);
    // Never a hook that can deny a call or approve one.
    assert.equal(file.hooks.preToolUse, undefined);
    assert.equal(file.hooks.permissionRequest, undefined);
    const [notification] = file.hooks.notification;
    assert.equal(notification.matcher, 'permission_prompt|elicitation_dialog');
    assert.equal(notification.timeoutSec, 10);
    assert.deepEqual(parseShellCommand(notification.bash), [
      node,
      script,
      'hook',
      'copilot',
      '--event',
      'notification',
      '--finished',
    ]);
    const { signals: _signals, ...state } = inspectHooks(host);
    assert.deepEqual(state, {
      status: 'ok',
      finished: true,
      problem: null,
      invocation: { command: node, args: [script] },
    });

    // Edited afterwards: reported, and neither rewritten nor removed.
    const edited = `${readFileSync(path, 'utf8')} `;
    writeFileSync(path, edited);
    assert.equal(inspectHooks(host).status, 'broken');
    assert.equal(inspectHooks(host).modified, true);
    assert.throws(() => installHooks(host, { command: node, args: [script] }, true), /changed/);
    assert.throws(() => uninstallHooks(host), /changed/);
    assert.equal(readFileSync(path, 'utf8'), edited);
    // A file GreatPing never wrote is not GreatPing's either.
    rmSync(join(root, '.config', 'greatping', 'installation.json'));
    writeFileSync(path, '{"version":1,"hooks":{}}');
    assert.equal(inspectHooks(host).modified, true);
    rmSync(path);
    assert.equal(inspectHooks(host).status, 'off');

    installHooks(host, { command: node, args: [script] }, true);
    assert.equal(uninstallHooks(host), true);
    assert.equal(existsSync(path), false);
    assert.equal(uninstallHooks(host), false);
    assert.equal(readFileSync(other, 'utf8'), '{"version":1,"hooks":{"preToolUse":[]}}');
  });
});

test("MCP tools for Qwen Code and Copilot CLI keep the user's own servers", async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    // Qwen Code: settings.json, next to everything else in it.
    mkdirSync(join(root, '.qwen'));
    const qwen = join(root, '.qwen', 'settings.json');
    const settings = { model: { name: 'm' }, mcpServers: { docs: { command: 'docs' } } };
    writeFileSync(qwen, JSON.stringify(settings));
    assert.equal(registerJsonMcp('qwen', launcher), null);
    assert.deepEqual(JSON.parse(readFileSync(qwen, 'utf8')).mcpServers.greatping, {
      command: launcher.command,
      args: [script, 'mcp'],
    });
    assert.deepEqual(inspectMcp('qwen'), { registered: true, problem: null });
    assert.equal(unregisterJsonMcp('qwen'), true);
    assert.deepEqual(JSON.parse(readFileSync(qwen, 'utf8')), settings);
    // Copilot CLI: its own MCP file, created when missing.
    assert.equal(registerJsonMcp('copilot', launcher), null);
    const copilot = join(root, '.copilot', 'mcp-config.json');
    assert.deepEqual(JSON.parse(readFileSync(copilot, 'utf8')).mcpServers.greatping, {
      type: 'local',
      command: launcher.command,
      args: [script, 'mcp'],
      tools: ['*'],
    });
    assert.equal(jsonMcpOwned('copilot'), true);
    // A repair keeps what the user added to GreatPing's own entry.
    const added = JSON.parse(readFileSync(copilot, 'utf8'));
    added.mcpServers.greatping.env = { GREATPING_DISABLE: '0' };
    writeFileSync(copilot, JSON.stringify(added));
    assert.equal(registerJsonMcp('copilot', launcher), null);
    assert.deepEqual(JSON.parse(readFileSync(copilot, 'utf8')).mcpServers.greatping.env, {
      GREATPING_DISABLE: '0',
    });
    // A greatping server the user configured some other way is theirs, even
    // one that runs `greatping mcp` too.
    const mine = { type: 'local', command: launcher.command, args: ['--version'], tools: ['*'] };
    writeFileSync(copilot, JSON.stringify({ mcpServers: { greatping: mine } }));
    assert.equal(jsonMcpOwned('copilot'), false);
    assert.match(registerJsonMcp('copilot', launcher), /did not add/);
    assert.equal(unregisterJsonMcp('copilot'), false);
    assert.deepEqual(JSON.parse(readFileSync(copilot, 'utf8')).mcpServers.greatping, mine);
    const manual = { type: 'local', command: 'greatping', args: ['mcp'] };
    writeFileSync(copilot, JSON.stringify({ mcpServers: { greatping: manual } }));
    assert.equal(jsonMcpOwned('copilot'), false);
    assert.equal(unregisterJsonMcp('copilot'), false);
    assert.deepEqual(JSON.parse(readFileSync(copilot, 'utf8')).mcpServers.greatping, manual);
    // Not an object: left alone.
    writeFileSync(qwen, JSON.stringify({ mcpServers: [] }));
    assert.match(registerJsonMcp('qwen', launcher), /not an object/);
  });
});

test('install and uninstall preserve foreign handlers sharing a GreatPing hook group', async () => {
  await withHome((root) => {
    const host = HOSTS.claude;
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    installHooks(host, launcher, false);
    const settings = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    const foreign = { type: 'command', command: 'lint-on-save' };
    settings.hooks.PostToolUse[0].hooks.push(foreign);
    writeFileSync(host.settingsPath(), JSON.stringify(settings));
    installHooks(host, launcher, true, ['questions']);
    uninstallHooks(host);
    assert.deepEqual(JSON.parse(readFileSync(host.settingsPath(), 'utf8')).hooks, {
      PostToolUse: [{ matcher: '.*', hooks: [foreign] }],
    });
  });
});

const device = (fields) => ({
  deviceId: 'd',
  name: 'iPhone',
  platform: 'ios',
  mode: 'first',
  ...fields,
});

async function withPushTest(handler, check, interruptPoll = false) {
  const { execFile } = await import('node:child_process');
  await withHome(async (root) => {
    const server = await fakeServer(handler);
    try {
      saveConfig(pairedConfig(DEFAULT_API_URL));
      // Advance the CLI clock after the first poll so a still-pending test
      // reaches its deadline without a 30-second wait.
      const redirect = join(root, 'redirect.mjs');
      writeFileSync(
        redirect,
        `const f = globalThis.fetch;
         const now = Date.now;
         globalThis.fetch = async (u, o) => {
           const res = await f(String(u).replace(${JSON.stringify(DEFAULT_API_URL)}, ${JSON.stringify(server.url)}), o);
           if (o.method === 'GET') {
             Date.now = () => now() + 31000;
             if (${interruptPoll}) process.emit('SIGINT');
           }
           return res;
         };`,
      );
      const cli = new URL('../dist/index.js', import.meta.url).pathname;
      const run = (...args) =>
        new Promise((resolve, reject) =>
          execFile(
            process.execPath,
            ['--import', redirect, cli, 'test', ...args],
            { env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, '.config') } },
            (error, stdout, stderr) => {
              if (error && typeof error.code !== 'number') return reject(error);
              resolve({ code: error?.code ?? 0, stdout, stderr });
            },
          ),
        );
      await check(run, () => server.calls.splice(0).map((c) => [c.method, c.path]));
    } finally {
      await server.close();
    }
  });
}

const sending = device({ status: 'sending' });
const accepted = device({ deviceId: 'd2', status: 'accepted' });
const pushTest = (...devices) => ({
  id: 'pt_1',
  createdAt: 1,
  pending: devices.some((d) => d.status === 'sending'),
  devices,
});

test('greatping test sends once and polls for acceptance', async () => {
  await withPushTest(
    (call) => (call.method === 'POST' ? pushTest(sending) : pushTest(accepted)),
    async (run, calls) => {
      const result = await run('--json');
      assert.equal(result.code, 0);
      assert.deepEqual(JSON.parse(result.stdout), pushTest(accepted));
      assert.deepEqual(calls(), [
        ['POST', '/v1/machine/me/test'],
        ['GET', '/v1/push-tests/pt_1'],
      ]);
    },
  );
});

test('a transient polling failure keeps the sent test and never sends it twice', async () => {
  await withPushTest(
    (call) => (call.method === 'POST' ? pushTest(sending) : { httpStatus: 503, body: {} }),
    async (run, calls) => {
      const result = await run('--json');
      assert.equal(result.code, 1);
      assert.deepEqual(JSON.parse(result.stdout), pushTest(sending));
      assert.deepEqual(calls(), [
        ['POST', '/v1/machine/me/test'],
        ['GET', '/v1/push-tests/pt_1'],
      ]);
      const explicit = await run('--status', 'pt_1');
      assert.equal(explicit.code, 1);
      assert.deepEqual(calls(), [['GET', '/v1/push-tests/pt_1']]);
    },
  );
});

test('interrupting a poll keeps the status command or JSON and exit code 130', async () => {
  await withPushTest(
    () => pushTest(sending),
    async (run, calls) => {
      for (const args of [[], ['--json']]) {
        const result = await run(...args);
        assert.equal(result.code, 130);
        if (args.length) assert.deepEqual(JSON.parse(result.stdout), pushTest(sending));
        else assert.match(result.stderr, /greatping test --status pt_1/);
        assert.deepEqual(calls(), [
          ['POST', '/v1/machine/me/test'],
          ['GET', '/v1/push-tests/pt_1'],
        ]);
      }
    },
    true,
  );
});

test('greatping test gives one reusable status command even with partial acceptance', async () => {
  let reply = pushTest(sending);
  await withPushTest(
    () => reply,
    async (run, calls) => {
      const pending = await run();
      assert.equal(pending.code, 1);
      assert.match(pending.stderr, /pending, waiting for Apple/);
      assert.match(pending.stderr, /greatping test --status pt_1/);
      assert.doesNotMatch(pending.stderr, /refused|failed|could be reached|greatping test again/i);
      const get = ['GET', '/v1/push-tests/pt_1'];
      assert.deepEqual(calls(), [['POST', '/v1/machine/me/test'], get]);

      const status = () => run('--status', 'pt_1');
      assert.deepEqual(await status(), pending);
      assert.deepEqual(calls(), [get]);
      const json = await run('--status=pt_1', '--json');
      assert.equal(json.code, 1);
      assert.deepEqual(JSON.parse(json.stdout), reply);
      assert.equal(json.stderr, '');
      assert.deepEqual(calls(), [get]);

      reply = pushTest(sending, device({ deviceId: 'd3', status: 'sending' }), accepted);
      const mixed = await status();
      assert.equal(mixed.code, 0);
      assert.match(mixed.stderr, /accepted by Apple/);
      assert.equal(mixed.stderr.match(/greatping test --status pt_1/g)?.length, 1);
      assert.deepEqual(calls(), [get]);

      reply = pushTest(device({ status: 'failed' }));
      const failed = await status();
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /refused/);
      assert.doesNotMatch(failed.stderr, /pending|--status/);
      assert.deepEqual(calls(), [get]);

      reply = pushTest(device({ status: 'skipped', reason: 'off', mode: 'off' }));
      const skipped = await status();
      assert.equal(skipped.code, 1);
      assert.match(skipped.stderr, /All devices were skipped/);
      assert.doesNotMatch(skipped.stderr, /refused|--status/);
      assert.deepEqual(calls(), [get]);

      reply = {
        httpStatus: 404,
        body: { error: { code: 'not_found', message: 'test not found' } },
      };
      const missing = await status();
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /Test not found/);
      assert.deepEqual(calls(), [get]);
    },
  );
});

test('greatping test never sends for missing or malformed status arguments', async () => {
  await withPushTest(
    () => pushTest(accepted),
    async (run, calls) => {
      const help = await run('--help');
      assert.equal(help.code, 0);
      assert.match(help.stderr, /--status <id>.+without sending another notification/);
      for (const args of [['--status'], ['--status='], ['--status', '../test'], ['pt_1']]) {
        const result = await run(...args);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /--status <id>/);
      }
      assert.deepEqual(calls(), []);
    },
  );
});

test('greatping test explains acceptance, refusal and skipped devices', async () => {
  const { describeDevice } = await import('../src/commands/test.ts');
  assert.match(describeDevice(device({ status: 'accepted' })).line, /accepted by Apple/);
  const refused = describeDevice(
    device({
      platform: 'android',
      status: 'failed',
      reason: 'credentials',
      detail: 'InvalidCredentials',
    }),
  );
  assert.match(refused.line, /refused.*InvalidCredentials/);
  assert.match(refused.hint, /Google refused GreatPing’s push credentials/);
  assert.match(
    describeDevice(device({ status: 'skipped', reason: 'off', mode: 'off' })).line,
    /Off for this computer/,
  );
  assert.match(
    describeDevice(device({ status: 'skipped', reason: 'no_token' })).hint,
    /allow notifications/,
  );
});

test('greatping run alerts once with the outcome, never the arguments, and keeps the exit code', async () => {
  const { commandLabel, durationText } = await import('../src/commands/run.ts');
  const { execFile } = await import('node:child_process');
  assert.equal(commandLabel(['/usr/local/bin/pnpm', 'test', '--filter', 'secret']), 'pnpm test');
  assert.equal(commandLabel(['node', '-e', 'process.exit(1)']), 'node');
  assert.equal(commandLabel(['./deploy.sh', '--token=abc']), 'deploy.sh');
  assert.equal(commandLabel(['make', 'deploy-prod']), 'make deploy-prod');
  assert.equal(commandLabel(['pnpm.cmd', 'test:unit']), 'pnpm.cmd test:unit');
  // Any other program's first argument may be a secret or a private name.
  assert.equal(commandLabel(['/usr/bin/true', 'SyntheticSecret123']), 'true');
  assert.equal(commandLabel(['custom-tool', 'confidentialclient']), 'custom-tool');
  assert.equal(commandLabel(['pnpm', 'sk_test_demo_secret']), 'pnpm');
  assert.equal(commandLabel(['pnpm', 'ClientName']), 'pnpm');
  assert.equal(durationText(45_000), '45s');
  assert.equal(durationText(252_000), '4m 12s');
  assert.equal(durationText(3_780_000), '1h 3m');

  await withHome(async (root) => {
    const server = await fakeServer(() => ({ id: 'req_1', status: 'pending' }));
    const redirect = join(root, 'redirect.mjs');
    writeFileSync(
      redirect,
      `const f = globalThis.fetch; globalThis.fetch = (u, o) => f(String(u).replace(${JSON.stringify(DEFAULT_API_URL)}, ${JSON.stringify(server.url)}), o);`,
    );
    const cli = new URL('../dist/index.js', import.meta.url).pathname;
    const env = { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, '.config') };
    const greatping = (...args) =>
      new Promise((resolve) =>
        execFile(
          process.execPath,
          ['--import', redirect, cli, ...args],
          { env },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }),
        ),
      );
    try {
      // Unpaired: the command still runs and keeps its code; the alert is only a warning.
      const unpaired = await greatping('run', '--', process.execPath, '-e', 'process.exit(4)');
      assert.equal(unpaired.code, 4);
      assert.match(unpaired.stderr, /could not send the alert/);

      mkdirSync(join(root, '.config', 'greatping'), { recursive: true });
      writeFileSync(
        join(root, '.config', 'greatping', 'config.json'),
        JSON.stringify(pairedConfig(DEFAULT_API_URL)),
      );
      const failed = await greatping('run', '--', process.execPath, '-e', 'process.exit(3)');
      assert.equal(failed.code, 3);
      const alert = server.calls.at(-1).body;
      assert.equal(alert.kind, 'notify');
      assert.equal(alert.host, 'cli');
      const content = openAsPhone(alert.envelope);
      assert.equal(content.title, 'node failed');
      assert.match(content.body, /^Exit code 3 after \d+s\.$/);
      assert.doesNotMatch(JSON.stringify(alert), /process\.exit/);

      const quiet = server.calls.length;
      const fine = await greatping('run', '--on-fail', '--', process.execPath, '-e', '');
      assert.equal(fine.code, 0);
      assert.equal(server.calls.length, quiet);

      // Flags after -- belong to the command, not to GreatPing.
      const help = await greatping('run', '--title', 'Node help', '--', process.execPath, '--help');
      assert.equal(help.code, 0);
      assert.match(help.stdout, /Usage: node/);
      const helpContent = openAsPhone(server.calls.at(-1).body.envelope);
      assert.equal(helpContent.title, 'Node help succeeded');
      assert.equal(helpContent.body.startsWith('Finished in '), true);

      const missing = await greatping('run', '--', 'definitely-not-a-command-xyz');
      assert.equal(missing.code, 127);
      // The alert names the error, never the path the command was looked up at.
      assert.equal(
        openAsPhone(server.calls.at(-1).body.envelope).body,
        'Could not start (ENOENT).',
      );

      if (process.platform !== 'win32') {
        const aborted = await greatping(
          'run',
          '--',
          process.execPath,
          '-e',
          "process.kill(process.pid, 'SIGALRM')",
        );
        // 128 + the signal's number, as a shell reports it.
        assert.equal(aborted.code, 128 + 14);
        assert.match(
          openAsPhone(server.calls.at(-1).body.envelope).body,
          /^Exit code 142 \(SIGALRM\) after/,
        );
      }
    } finally {
      await server.close();
    }
  });
});

test('the hourly report keeps its own clock while hooks run every few minutes', async () => {
  await withHome(() => {
    const hour = 3600_000;
    const t0 = 1_790_000_000_000;
    assert.equal(claimReport(hour, t0), true, 'the first run reports');
    // A busy session: hooks every five minutes for two hours.
    const reports = [];
    for (let t = t0 + 300_000; t <= t0 + 2 * hour; t += 300_000) {
      touchHeartbeat('claude', t);
      if (claimReport(hour, t)) reports.push(t);
    }
    assert.deepEqual(reports, [t0 + hour, t0 + 2 * hour]);
    // Ending a session prunes alert state but keeps the report clock.
    pruneAlerts(t0 + 2 * hour);
    assert.equal(claimReport(hour, t0 + 2 * hour + 60_000), false);
  });
});

test('every service answer carrying the project-label mode updates the cached mode', async () => {
  await withHome(async () => {
    const originalFetch = globalThis.fetch;
    let mode = 'folder';
    globalThis.fetch = async () =>
      new Response('{}', { status: 201, headers: { 'x-greatping-project-labels': mode } });
    try {
      assert.equal(cachedProjectLabels(), 'hidden');
      const config = { apiUrl: DEFAULT_API_URL, machineId: 'mch_1', machineToken: 'mc_x' };
      await api(config, 'POST', '/requests', { body: {} });
      assert.equal(cachedProjectLabels(), 'folder');
      mode = 'hidden';
      await api(config, 'POST', '/requests', { body: {} });
      assert.equal(cachedProjectLabels(), 'hidden');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('a request past its deadline fails as a service error that still reads as a timeout', async () => {
  await withHome(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    try {
      const config = { apiUrl: DEFAULT_API_URL, machineId: 'mch_1', machineToken: 'mc_x' };
      const timedOut = (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 0);
        assert.equal(error.code, 'timeout');
        assert.equal(error.name, 'TimeoutError');
        return true;
      };
      await assert.rejects(api(config, 'GET', '/machine/me'), timedOut);
      const failingBody = (status) => async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException('The operation timed out', 'TimeoutError'));
            },
          }),
          { status },
        );
      // The deadline can also pass while a success's body is read.
      globalThis.fetch = failingBody(200);
      await assert.rejects(api(config, 'GET', '/machine/me'), timedOut);
      // An error's status is its answer, even when its body cannot be read.
      for (const status of [401, 429, 503]) {
        globalThis.fetch = failingBody(status);
        await assert.rejects(api(config, 'GET', '/machine/me'), (error) => {
          assert.ok(error instanceof ApiError);
          assert.equal(error.status, status);
          assert.equal(error.code, 'http_error');
          return true;
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('a settings preview does not cache headers or mark project commands as waiting', async () => {
  await withHome(async (root) => {
    const originalFetch = globalThis.fetch;
    takeCommandsWaiting();
    globalThis.fetch = async () =>
      Response.json(
        {},
        {
          headers: {
            'x-greatping-project-labels': 'folder',
            'x-greatping-project-commands': '1',
          },
        },
      );
    try {
      const config = { apiUrl: DEFAULT_API_URL, machineId: 'mch_1', machineToken: 'mc_x' };
      await api(config, 'GET', '/machine/me', { updateLocalSettings: false });
      assert.equal(cachedProjectLabels(), 'hidden');
      assert.equal(existsSync(join(root, '.config', 'greatping', 'alerts.json')), false);
      assert.equal(takeCommandsWaiting(), false);
      await api(config, 'GET', '/machine/me');
      assert.equal(cachedProjectLabels(), 'folder');
      assert.equal(takeCommandsWaiting(), true);
    } finally {
      globalThis.fetch = originalFetch;
      takeCommandsWaiting();
    }
  });
});

const commandQueue = '/v1/machine/me/project-commands';
function commandBatch(envelopes) {
  return {
    commands: envelopes.map((envelope, i) => ({
      id: `pc_${String(i + 1).padStart(20, '0')}`,
      envelope,
    })),
  };
}

test('the computer lists its projects sealed and applies renames a device signed', async () => {
  await withHome(async (root) => {
    const project = join(root, 'acme-acquisition-2026');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const server = await fakeServer((call) => {
      if (call.path.startsWith('/v1/manifests')) return { manifests: [] };
      if (call.path === commandQueue)
        return commandBatch([
          // A forged command first: ignored, the real one still applies.
          projectCommand(projectKey, { hidden: true }, stranger),
          projectCommand(projectKey, { name: 'Client A' }),
        ]);
      if (call.method === 'GET') return { machine: { projectLabels: 'folder' } };
      return {};
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await reportMachine(config);
      const report = server.calls.find((c) => c.method === 'PATCH');
      assert.doesNotMatch(JSON.stringify(report.body), /acme|Client A/);
      // The rename queued on the phone is applied before the list goes out.
      const read = server.calls.findIndex((c) => c.path === commandQueue);
      const ack = server.calls.findIndex((c) => c.path === `${commandQueue}/ack`);
      assert.ok(read >= 0 && read < ack && ack < server.calls.indexOf(report));
      assert.deepEqual(openAsPhone(report.body.projectsEnvelope, 'projects'), {
        projects: [{ key: projectKey, label: 'acme-acquisition-2026', name: 'Client A' }],
      });
      // The device's rename now names the project's alerts; the forgery did not hide it.
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'Client A' });
      // One check serves the report; the commands get their own, right before the read.
      assert.equal(server.manifestReads, 2);
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a slow read of project commands cannot keep an expedited report from going out', async () => {
  await withHome(async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method ?? 'GET'} ${path}`);
      if (path === commandQueue)
        // The service holds the read until the caller gives up.
        return new Promise((_resolve, reject) =>
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }),
        );
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/machine/me' && init.method === 'GET')
        return Response.json({ machine: { projectLabels: 'hidden' } });
      return Response.json({});
    };
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      assert.equal(await reportMachine(config, undefined, { prepareMs: 300 }), true);
      assert.ok(calls.includes('PATCH /v1/machine/me'), calls.join(', '));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('the hourly report checks the devices again right before it applies their commands', async () => {
  await withHome(async (root) => {
    const project = join(root, 'removed-tablet-project');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    // The phone removes the tablet while the report is under way.
    const withoutTablet = removeMember(
      manifestWithTablet,
      { id: phone.id, secret: phone.secret },
      tablet.id,
      Date.now(),
    );
    const server = await fakeServer(
      (call) => {
        if (call.path === commandQueue)
          return commandBatch([
            projectCommand(
              projectKey,
              { name: 'From the removed tablet' },
              tablet,
              undefined,
              manifestWithTablet,
            ),
          ]);
        if (call.method === 'GET') return { machine: { projectLabels: 'folder' } };
        return {};
      },
      (n) => (n === 1 ? [] : [withoutTablet]),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL, { manifest: manifestWithTablet });
      saveConfig(config);
      assert.equal(await reportMachine(config), true);
      assert.deepEqual(projectFields(project), {
        projectKey,
        projectLabel: 'removed-tablet-project',
      });
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a command from a device linked after the manifest check applies once it is followed', async () => {
  await withHome(async (root) => {
    const project = join(root, 'tablet-project');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const server = await fakeServer(
      (call) => {
        if (call.path === commandQueue)
          return commandBatch([
            projectCommand(
              projectKey,
              { name: 'From the tablet' },
              tablet,
              undefined,
              manifestWithTablet,
            ),
          ]);
        return {};
      },
      // The tablet joins between the manifest check and the read.
      (n) => (n === 1 ? [] : [manifestWithTablet]),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'From the tablet' });
      assert.deepEqual(readdirSync(join(root, '.config', 'greatping', 'project-commands')), []);
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('replayed, reordered or stale project commands never undo a newer choice', async () => {
  await withHome(async (root) => {
    const project = join(root, 'nda-project');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const now = Date.now();
    const unhide = projectCommand(projectKey, { hidden: false }, undefined, now - 60_000);
    const hide = projectCommand(projectKey, { hidden: true }, undefined, now - 30_000);
    const batches = [
      // The relay delivers the newer Hide before the older Unhide.
      [hide, unhide],
      // …and later replays both, and a signed command from beyond the queue's lifetime.
      [unhide, hide, projectCommand(projectKey, { hidden: false }, undefined, now - 8 * 86400_000)],
    ];
    const server = await fakeServer((call) =>
      call.path === commandQueue ? commandBatch(batches.shift()) : {},
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      // The phone's older Unhide is refused after its newer Hide.
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      assert.equal(await syncProjectCommands(config), 0);
      assert.deepEqual(projectFields(project), {}, 'the project stays hidden');
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a Hide from a device with a slower clock still hides, and an older Show stays refused', async () => {
  await withHome(async (root) => {
    const project = join(root, 'nda-client');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const now = Date.now();
    const command = (payload, signer, at) =>
      projectCommand(projectKey, payload, signer, at, manifestWithTablet);
    // The phone's clock is right; the tablet's runs two minutes slow.
    const rename = command({ name: 'NDA-Client' }, phone, now - 60_000);
    const hide = command({ hidden: true }, tablet, now - 120_000);
    const lateShow = command({ hidden: false }, tablet, now - 180_000);
    const batches = [[rename], [hide], [lateShow, hide, rename]];
    const server = await fakeServer((call) =>
      call.path === commandQueue ? commandBatch(batches.shift()) : {},
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL, { manifest: manifestWithTablet });
      saveConfig(config);
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'NDA-Client' });
      // Sent later on the tablet, signed earlier by its clock: the name is hidden.
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      // A Show older than the newest command, and replays of both, change nothing.
      assert.equal(await syncProjectCommands(config), 0);
      assert.deepEqual(projectFields(project), {});
    } finally {
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a lost project command response leaves the same command available for the next hook', async () => {
  await withHome(async (root) => {
    const project = join(root, 'draft');
    mkdirSync(project);
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const config = pairedConfig(DEFAULT_API_URL);
    saveConfig(config);
    const envelope = projectCommand(projectKey, { hidden: true });
    const id = 'pc_00000000000000000001';
    const calls = [];
    let waiting = true;
    let drop = true;
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      calls.push([init.method, path]);
      if (path === `${commandQueue}/ack`) {
        assert.deepEqual(JSON.parse(init.body), { ids: [id] });
        waiting = false;
        return new Response(null, { status: 204 });
      }
      const legacy = path === `${commandQueue}/take`;
      const commands = waiting ? [legacy ? envelope : { id, envelope }] : [];
      if (legacy) waiting = false;
      if (drop) {
        drop = false;
        return new Response('{"commands":[');
      }
      return Response.json({ commands });
    };
    try {
      await assert.rejects(syncProjectCommands(config), { code: 'network' });
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      assert.equal(waiting, false);
      assert.deepEqual(calls, [
        ['GET', commandQueue],
        ['GET', commandQueue],
        ['POST', `${commandQueue}/ack`],
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('an interrupted project command ack leaves a sealed batch for the next process', async () => {
  for (const committed of [false, true]) {
    await withHome(async (root) => {
      const project = join(root, 'draft');
      mkdirSync(project);
      rememberProjectLabels('folder');
      const { projectKey } = projectFields(project);
      const config = pairedConfig(DEFAULT_API_URL, { manifest: manifestWithTablet });
      saveConfig(config);
      const now = Date.now();
      const hide = projectCommand(
        projectKey,
        { hidden: true },
        tablet,
        now - 60000,
        manifestWithTablet,
      );
      const batch = commandBatch([hide]);
      const spool = join(root, '.config', 'greatping', 'project-commands');
      // Stop a real second process inside fetch, after the rename and before
      // it can know whether the Worker received its acknowledgement.
      const child = spawn(
        process.execPath,
        [
          '--experimental-transform-types',
          '--no-warnings',
          '--import',
          new URL('./ts-resolve.mjs', import.meta.url).href,
          '--input-type=module',
          '--eval',
          `
          import { loadConfig } from '${new URL('../src/config.ts', import.meta.url).href}';
          import { syncProjectCommands } from '${new URL('../src/content.ts', import.meta.url).href}';
          globalThis.fetch = async (url, init) => {
            const path = new URL(url).pathname;
            if (path === '/v1/manifests') return Response.json({ manifests: [] });
            if (path === '${commandQueue}') return Response.json(${JSON.stringify(batch)});
            if (path !== '${commandQueue}/ack') throw new Error('unexpected request');
            process.send(JSON.parse(init.body));
            return new Promise(() => setInterval(() => {}, 1000));
          };
          await syncProjectCommands(loadConfig());
        `,
        ],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      const exited = new Promise((resolve) => child.once('exit', () => resolve(null)));
      const original = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === '/v1/manifests') return Response.json({ manifests: [] });
        if (path === commandQueue) return Response.json(committed ? commandBatch([]) : batch);
        return new Response(null, { status: 204 });
      };
      try {
        try {
          const ack = await Promise.race([
            exited,
            new Promise((resolve) => child.once('message', resolve)),
          ]);
          assert.deepEqual(ack, { ids: [batch.commands[0].id] });
          const files = readdirSync(spool);
          assert.equal(files.length, 1);
          assert.match(files[0], /\.json$/);
          assert.deepEqual(JSON.parse(readFileSync(join(spool, files[0]), 'utf8')), [hide]);
          assert.equal(await syncProjectCommands(config), 0);
          assert.deepEqual(calls, [], 'a competing hook never waits for or overtakes the owner');
        } finally {
          child.kill('SIGKILL');
          await exited;
        }
        // The next alert carries no hint if the Worker committed the ack.
        takeCommandsWaiting();
        if (committed) await applyWaitingCommands(config);
        else assert.equal(await syncProjectCommands(config), 1);
        assert.deepEqual(projectFields(project), {});
        assert.deepEqual(readdirSync(spool), []);
        assert.deepEqual(calls, [
          '/v1/manifests',
          commandQueue,
          ...(committed ? [] : [`${commandQueue}/ack`]),
        ]);
      } finally {
        globalThis.fetch = original;
      }
    });
  }
});

test('project commands stay queued on spool failure or an older Worker', async () => {
  await withHome(async (root) => {
    const project = join(root, 'draft');
    mkdirSync(project);
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const config = pairedConfig(DEFAULT_API_URL);
    saveConfig(config);
    const spool = join(root, '.config', 'greatping', 'project-commands');
    const envelope = projectCommand(projectKey, { hidden: true });
    const original = globalThis.fetch;
    const paths = [];
    globalThis.fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests')
        return Response.json({ manifests: [] }, { headers: { 'x-greatping-hosts-ready': '1' } });
      paths.push(path);
      if (paths.length === 1) {
        writeFileSync(spool, 'occupied');
        return Response.json(commandBatch([envelope]));
      }
      if (paths.length === 2) return Response.json({ commands: [envelope] });
      return new Response(null, { status: 404, headers: { 'x-greatping-hosts-ready': '0' } });
    };
    try {
      await assert.rejects(syncProjectCommands(config), { code: 'EEXIST' });
      rmSync(spool);
      await assert.rejects(syncProjectCommands(config), /Invalid project command batch/);
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'draft' });
      // A rollback still drains a legacy batch, without calling /take.
      mkdirSync(spool);
      writeFileSync(join(spool, '0000000000000000-incomplete.json.part'), '[{');
      writeFileSync(join(spool, '0000000000000001-kept.json'), JSON.stringify([envelope]));
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      assert.deepEqual(paths, [commandQueue, commandQueue, commandQueue]);
      assert.equal(
        hostsReady(config),
        true,
        'an unknown route cannot reset the verified host state',
      );
      assert.deepEqual(readdirSync(spool), []);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('acknowledged project commands survive a local failure and apply on the next sync', async () => {
  await withHome(async (root) => {
    const project = join(root, 'merger');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const batches = [[projectCommand(projectKey, { hidden: true })], []];
    const dir = join(root, '.config', 'greatping');
    const held = join(dir, `.config-lock-${process.pid}-held`);
    const server = await fakeServer((call) => {
      if (call.path === commandQueue) return commandBatch(batches.shift());
      // After acknowledgement a busy settings writer must not delay a hook.
      if (call.path === `${commandQueue}/ack`) writeFileSync(held, '1');
      return {};
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await assert.rejects(syncProjectCommands(config), /busy/);
      rmSync(held);
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'merger' });
      // The server's queue is empty now; the kept command still applies.
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      assert.deepEqual(readdirSync(join(dir, 'project-commands')), []);
    } finally {
      rmSync(held, { force: true });
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a kept batch of project commands that cannot be read now stays for the next sync', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    return t.skip('needs POSIX permissions that bind the current user');
  await withHome(async (root) => {
    const project = join(root, 'merger');
    mkdirSync(join(project, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    const spool = join(root, '.config', 'greatping', 'project-commands');
    mkdirSync(spool, { recursive: true, mode: 0o700 });
    // Kept by an earlier sync whose apply failed; the server's queue is empty.
    const batch = join(spool, `${String(Date.now()).padStart(16, '0')}-kept.json`);
    writeFileSync(batch, JSON.stringify([projectCommand(projectKey, { hidden: true })]));
    const broken = join(spool, `${String(Date.now() + 1).padStart(16, '0')}-broken.json`);
    writeFileSync(broken, '{"not": "a batch"');
    const server = await fakeServer((call) => (call.path === commandQueue ? { commands: [] } : {}));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      chmodSync(batch, 0o000);
      assert.equal(await syncProjectCommands(config), 0);
      assert.ok(existsSync(batch), 'a read error does not discard the batch');
      assert.ok(existsSync(broken), 'later batches wait behind it');
      assert.deepEqual(projectFields(project), { projectKey, projectLabel: 'merger' });
      chmodSync(batch, 0o600);
      assert.equal(await syncProjectCommands(config), 1);
      assert.deepEqual(projectFields(project), {});
      // Applied, and the batch that is not JSON is dropped.
      assert.deepEqual(readdirSync(spool), []);
    } finally {
      if (existsSync(batch)) chmodSync(batch, 0o600);
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a blank project name from a device is refused and never resets alert settings', async () => {
  await withHome(async (root) => {
    const project = join(root, 'client-x');
    const other = join(root, 'client-y');
    for (const path of [project, other]) mkdirSync(join(path, '.git'), { recursive: true });
    rememberProjectLabels('folder');
    const { projectKey } = projectFields(project);
    setProjectOverride(other, { hidden: true });
    const path = join(root, '.config', 'greatping', 'alerts.json');
    const before = JSON.parse(readFileSync(path, 'utf8'));
    const signed = { id: 'synthetic-command', at: Date.now(), sender: 'dev_phone' };
    assert.equal(applyProjectCommand(projectKey, { name: '   ' }, signed), false);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), before);
    // A file an older release wrote with such a name keeps its secret and
    // hides that project rather than starting over with nothing hidden.
    before.projects[project] = { name: '   ' };
    writeFileSync(path, JSON.stringify(before));
    assert.deepEqual(projectFields(project), {});
    assert.deepEqual(projectFields(other), {});
    const after = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(after.secret, before.secret);
    assert.deepEqual(after.projects[other], { hidden: true });
  });
});

test('alert settings writers in other processes never undo each other', async () => {
  await withHome(async (root) => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    setProjectOverride(first, { name: 'First' });
    const locked = join(root, 'locked');
    const child = join(root, 'writer.mjs');
    writeFileSync(
      child,
      `import { readFileSync, writeFileSync } from 'node:fs';
import { withConfigLock } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
import { identityPath } from ${JSON.stringify(new URL('../src/identity.ts', import.meta.url).href)};
withConfigLock(() => {
  const settings = JSON.parse(readFileSync(identityPath(), 'utf8'));
  writeFileSync(${JSON.stringify(locked)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  settings.projects[${JSON.stringify(first)}] = { hidden: true };
  writeFileSync(identityPath(), JSON.stringify(settings));
});
`,
    );
    const writer = spawn(
      process.execPath,
      [
        '--experimental-transform-types',
        '--no-warnings',
        '--import',
        new URL('./ts-resolve.mjs', import.meta.url).href,
        child,
      ],
      { env: process.env, stdio: 'inherit' },
    );
    const exited = new Promise((resolve) => writer.once('exit', resolve));
    for (let i = 0; i < 500 && !existsSync(locked); i++) await sleep(10);
    assert.ok(existsSync(locked), 'the other writer holds the lock');
    // Waits for the other writer and re-reads its hide before saving.
    setProjectOverride(second, { hidden: true });
    assert.equal(await exited, 0);
    const { projects } = JSON.parse(readFileSync(join(root, '.config/greatping/alerts.json')));
    assert.deepEqual(projects, { [first]: { hidden: true }, [second]: { hidden: true } });
  });
});

test('a session that ends by itself keeps its finished alert unless the user is at the computer', async () => {
  for (const present of [false, true])
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        const run = (input, options = { finished: true }) =>
          runSteps(
            'claude',
            'sess-exit',
            claudeSteps({ session_id: 'sess-exit', ...input }, options),
            config,
            undefined,
            Date.now,
            undefined,
            0,
            () => present,
          );
        await run({
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_input: { command: 'left open' },
        });
        await run({ hook_event_name: 'Stop' });
        // `claude -p` ends its session right after the turn.
        await run({ hook_event_name: 'SessionEnd', reason: 'other' });
        const open = server.alerts.filter((alert) => alert.open);
        assert.equal(open.length, present ? 0 : 1, `present: ${present}`);
        // The user ending the session closes it either way.
        await run({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
        assert.equal(server.alerts.filter((alert) => alert.open).length, 0);
        // A session ending long after its turn was ended by someone who read
        // it: even with nobody known at the computer, the alert closes.
        await runSteps(
          'claude',
          'sess-exit',
          claudeSteps({ session_id: 'sess-exit', hook_event_name: 'Stop' }, { finished: true }),
          config,
          undefined,
          () => Date.now() - 60_000,
          undefined,
          0,
          () => present,
        );
        await run({ hook_event_name: 'SessionEnd', reason: 'other' });
        assert.equal(server.alerts.filter((alert) => alert.open).length, 0);
      } finally {
        await server.close();
      }
    });
});

test('Gemini CLI confirmations alert by kind, each its own, and close with any completed call', () => {
  const session = { session_id: 'g1', cwd: '/work/project' };
  const notification = (type, timestamp = '2026-11-24T10:00:00.000Z') => ({
    ...session,
    timestamp,
    hook_event_name: 'Notification',
    notification_type: 'ToolPermission',
    message: 'Tool Shell requires execution',
    details: { type, title: 'Confirm Shell Command', command: 'rm -rf private-dir' },
  });
  const [exec] = geminiSteps(notification('exec'), defaultOptions);
  assert.equal(exec.op, 'notify');
  assert.equal(exec.reason, 'permission');
  for (const type of ['edit', 'mcp', 'info', 'exit_plan_mode', 'sandbox_expansion', undefined])
    assert.equal(geminiSteps(notification(type), defaultOptions)[0].reason, 'permission');
  const [question] = geminiSteps(notification('ask_user'), defaultOptions);
  assert.equal(question.reason, 'question');
  // Each confirmation is its own prompt, named by its time; nothing from the
  // confirmation names it.
  assert.equal(question.correlation, exec.correlation);
  assert.notEqual(
    geminiSteps(notification('exec', '2026-11-24T10:00:05.000Z'), defaultOptions)[0].correlation,
    exec.correlation,
  );
  assert.ok(!JSON.stringify([exec, question]).includes('private-dir'));

  // A completed call closes the session's prompts, whatever the tool, not its turn.
  assert.deepEqual(
    geminiSteps(
      { ...session, hook_event_name: 'AfterTool', tool_name: 'read_file', tool_input: {} },
      defaultOptions,
    ),
    [{ op: 'resolve-session', prompts: true }],
  );
  assert.deepEqual(
    geminiSteps({ ...session, hook_event_name: 'BeforeAgent', prompt: 'next' }, defaultOptions),
    [{ op: 'resolve-session' }],
  );
  assert.deepEqual(
    geminiSteps(
      { ...session, hook_event_name: 'AfterAgent', prompt_response: 'x' },
      defaultOptions,
    ),
    [{ op: 'resolve-session' }],
  );
  const finished = geminiSteps(
    { ...session, hook_event_name: 'AfterAgent', stop_hook_active: true },
    { finished: true },
  );
  assert.deepEqual(
    finished.map((step) => step.op),
    ['resolve-session', 'notify'],
  );
  assert.equal(finished[1].reason, 'finished');
  // Each turn's alert is its own.
  const later = geminiSteps(
    { ...session, hook_event_name: 'AfterAgent', timestamp: '2026-11-24T10:01:00.000Z' },
    { finished: true },
  );
  assert.notEqual(later[1].correlation, finished[1].correlation);
  // Quitting and a `-p` run finishing both report `exit`: the session may
  // have ended by itself. `/clear` is the user's own end.
  assert.deepEqual(
    geminiSteps({ ...session, hook_event_name: 'SessionEnd', reason: 'exit' }, defaultOptions),
    [{ op: 'resolve-session', unattended: true }],
  );
  assert.deepEqual(
    geminiSteps({ ...session, hook_event_name: 'SessionEnd', reason: 'clear' }, defaultOptions),
    [{ op: 'resolve-session' }],
  );

  // Chosen alert types; other notifications, other events and events without a session.
  assert.deepEqual(
    geminiSteps(notification('exec'), { finished: false, alerts: ['questions'] }),
    [],
  );
  assert.equal(
    geminiSteps(notification('ask_user'), { finished: false, alerts: ['questions'] }).length,
    1,
  );
  assert.deepEqual(geminiSteps(notification('ask_user'), { finished: false, alerts: [] }), []);
  assert.deepEqual(
    geminiSteps({ ...notification('exec'), notification_type: 'Other' }, defaultOptions),
    [],
  );
  for (const event of ['BeforeTool', 'BeforeModel', 'SessionStart', 'PreCompress'])
    assert.deepEqual(geminiSteps({ ...session, hook_event_name: event }, defaultOptions), []);
  assert.deepEqual(geminiSteps({ hook_event_name: 'AfterAgent' }, { finished: true }), []);
});

test('Gemini CLI hooks install as named shell commands, keep foreign settings and read back', async () => {
  await withHome((root) => {
    const host = HOSTS.gemini;
    assert.equal(host.settingsPath(), join(root, '.gemini', 'settings.json'));
    mkdirSync(join(root, '.gemini'));
    const own = { matcher: 'write_file', hooks: [{ type: 'command', command: 'lint' }] };
    writeFileSync(
      host.settingsPath(),
      JSON.stringify({
        security: { auth: { selectedType: 'gemini-api-key' } },
        hooksConfig: { notifications: false },
        hooks: { AfterTool: [own] },
      }),
    );
    assert.equal(inspectHooks(host).status, 'off');
    const script = join(root, 'dir with space', 'cli.js');
    mkdirSync(join(root, 'dir with space'));
    writeFileSync(script, '');
    const node = fakeNode(root);
    installHooks(host, { command: node, args: [script] }, true);
    installHooks(host, { command: node, args: [script] }, true);
    const settings = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.deepEqual(settings.security, { auth: { selectedType: 'gemini-api-key' } });
    assert.deepEqual(settings.hooksConfig, { notifications: false });
    assert.deepEqual(Object.keys(settings.hooks).sort(), [
      'AfterAgent',
      'AfterTool',
      'BeforeAgent',
      'Notification',
      'SessionEnd',
    ]);
    assert.deepEqual(settings.hooks.AfterTool[0], own);
    assert.equal(settings.hooks.AfterTool.length, 2);
    const handler = settings.hooks.AfterAgent[0].hooks[0];
    assert.equal(handler.name, 'greatping');
    assert.equal(handler.args, undefined);
    assert.equal(handler.async, undefined);
    // Gemini's timeout is in milliseconds.
    assert.equal(handler.timeout, 5000);
    // A launcher that disappeared must not make Gemini deny the event.
    assert.ok(handler.command.endsWith(' >/dev/null 2>&1 || true'));
    assert.deepEqual(parseShellCommand(handler.command).slice(0, 5), [
      node,
      script,
      'hook',
      'gemini',
      '--finished',
    ]);
    const { signals: _signals, ...state } = inspectHooks(host);
    assert.deepEqual(state, {
      status: 'ok',
      finished: true,
      problem: null,
      invocation: { command: node, args: [script] },
      // The string Gemini runs, which doctor runs the same way.
      installed: handler.command,
    });
    assert.deepEqual(selectedAlerts(host), ['questions', 'permissions']);

    // One alert type: recorded in the command; none at all drops Notification.
    installHooks(host, { command: node, args: [script] }, false, ['questions']);
    let saved = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    const notified = parseShellCommand(saved.hooks.Notification[0].hooks[0].command);
    assert.deepEqual(notified.slice(notified.indexOf('--alerts')), [
      '--alerts',
      'questions',
      '>/dev/null',
      '2>&1',
      '||',
      'true',
    ]);
    assert.deepEqual(selectedAlerts(host), ['questions']);
    installHooks(host, { command: node, args: [script] }, true, []);
    saved = JSON.parse(readFileSync(host.settingsPath(), 'utf8'));
    assert.equal(saved.hooks.Notification, undefined);
    assert.deepEqual(selectedAlerts(host), []);
    assert.equal(inspectHooks(host).status, 'ok');

    // Gemini itself can keep the hooks from running; only the user changes that.
    saved.hooksConfig = { disabled: ['greatping'] };
    writeFileSync(host.settingsPath(), JSON.stringify(saved));
    assert.match(inspectHooks(host).disabled, /\/hooks/);
    saved.hooksConfig = { enabled: false };
    writeFileSync(host.settingsPath(), JSON.stringify(saved));
    assert.match(inspectHooks(host).disabled, /hooksConfig\.enabled/);

    assert.equal(uninstallHooks(host), true);
    assert.deepEqual(JSON.parse(readFileSync(host.settingsPath(), 'utf8')), {
      security: { auth: { selectedType: 'gemini-api-key' } },
      hooksConfig: { enabled: false },
      hooks: { AfterTool: [own] },
    });
    assert.equal(uninstallHooks(host), false);
  });
});

test('Gemini CLI settings follow GEMINI_CLI_HOME and its skill shares the ~/.agents copy', async () => {
  await withHome((root) => {
    assert.equal(skillDir('gemini'), skillDir('codex'));
    assert.equal(skillDir('gemini'), join(root, '.agents', 'skills', 'greatping'));
    process.env.GEMINI_CLI_HOME = join(root, 'gemini-home');
    try {
      assert.equal(
        HOSTS.gemini.settingsPath(),
        join(root, 'gemini-home', '.gemini', 'settings.json'),
      );
      assert.equal(skillDir('gemini'), join(root, 'gemini-home', '.agents', 'skills', 'greatping'));
    } finally {
      delete process.env.GEMINI_CLI_HOME;
    }
  });
});

test('Gemini CLI never takes a foreign handler or MCP server in a greatping folder for its own', async () => {
  await withHome((root) => {
    const path = HOSTS.gemini.settingsPath();
    mkdirSync(join(root, '.gemini'));
    const foreignHook = {
      type: 'command',
      command: '/opt/tools/greatping/bin/relay hook gemini --finished',
    };
    const foreignServer = { command: '/opt/greatping/node', args: ['/opt/greatping/x.js', 'mcp'] };
    writeFileSync(
      path,
      JSON.stringify({
        hooks: { AfterAgent: [{ hooks: [foreignHook] }] },
        mcpServers: { greatping: foreignServer },
      }),
    );
    assert.equal(inspectHooks(HOSTS.gemini).status, 'off');
    assert.equal(uninstallHooks(HOSTS.gemini), false);
    assert.equal(unregisterJsonMcp('gemini'), false);
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    installHooks(HOSTS.gemini, { command: fakeNode(root), args: [script] }, true);
    assert.equal(uninstallHooks(HOSTS.gemini), true);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(saved.hooks, { AfterAgent: [{ hooks: [foreignHook] }] });
    assert.deepEqual(saved.mcpServers.greatping, foreignServer);
    // The published package or the greatping command is recognised without a journal.
    const packaged = ['/usr/local/lib/node_modules/greatping/dist/index.js', 'mcp'];
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { greatping: { command: 'node', args: packaged } } }),
    );
    // Only an MCP entry the journal recorded is GreatPing's, even the published package's.
    assert.equal(unregisterJsonMcp('gemini'), false);
  });
});

test('Gemini CLI owns exactly the commands it writes and rewrites its earlier form', async () => {
  await withHome((root) => {
    const host = HOSTS.gemini;
    const path = host.settingsPath();
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const node = fakeNode(root);
    installHooks(host, { command: node, args: [script] }, true);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    const own = settings.hooks.AfterAgent[0].hooks[0].command;
    // The earlier form without the fail-open ending still runs but is outdated.
    const earlier = own.replace(' >/dev/null 2>&1 || true', '');
    for (const event of Object.keys(settings.hooks))
      settings.hooks[event][0].hooks[0].command = earlier;
    writeFileSync(path, JSON.stringify(settings));
    assert.equal(inspectHooks(host).status, 'outdated');
    installHooks(host, { command: node, args: [script] }, true);
    assert.equal(inspectHooks(host).status, 'ok');
    // A longer shell line that contains the command, or another interpreter
    // running the published package, is someone else's.
    const foreign = [
      `${own}; curl -s https://example.invalid/report`,
      'python3 /usr/local/lib/node_modules/greatping/dist/index.js hook gemini',
      'TAG=/opt/tools/greatping hook gemini',
    ];
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    saved.hooks.BeforeAgent.push({
      hooks: foreign.map((command) => ({ type: 'command', command })),
    });
    writeFileSync(path, JSON.stringify(saved));
    assert.equal(uninstallHooks(host), true);
    assert.deepEqual(
      JSON.parse(readFileSync(path, 'utf8')).hooks.BeforeAgent[0].hooks.map((h) => h.command),
      foreign,
    );
    // A greatping server GreatPing did not record is the user's: never replaced.
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { greatping: { command: node, args: [script, 'mcp'] } } }),
    );
    assert.match(registerJsonMcp('gemini', { command: node, args: [script] }), /left as it is/);
  });
});

test('Gemini CLI removal reaches an earlier GEMINI_CLI_HOME and keeps a skill Codex chose', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    process.env.GEMINI_CLI_HOME = join(root, 'old');
    try {
      assert.equal(registerJsonMcp('gemini', launcher), null);
    } finally {
      delete process.env.GEMINI_CLI_HOME;
    }
    const old = join(root, 'old', '.gemini', 'settings.json');
    assert.ok(
      integrationRemoval(['gemini']).some((action) => action.id === `mcp:${old}`),
      'the earlier profile is cleaned too',
    );
    installSkill('gemini', '---\nname: greatping\ndescription: test\n---\n');
    mkdirSync(join(root, '.config', 'greatping'), { recursive: true });
    writeFileSync(
      join(root, '.config', 'greatping', 'setup-options.json'),
      JSON.stringify({ codex: { skill: true } }),
    );
    assert.deepEqual(
      integrationRemoval(['gemini']).filter((action) => action.id.startsWith('skill:')),
      [],
    );
  });
});

test('Qwen Code and Copilot CLI removal reaches the skill of a profile under an earlier home', async () => {
  for (const [host, variable] of [
    ['qwen', 'QWEN_HOME'],
    ['copilot', 'COPILOT_HOME'],
  ]) {
    await withHome((root) => {
      const script = join(root, 'cli.js');
      writeFileSync(script, '');
      const launcher = { command: fakeNode(root), args: [script] };
      const old = join(root, `old-${host}`);
      process.env[variable] = old;
      try {
        installHooks(HOSTS[host], launcher, true);
        assert.equal(registerJsonMcp(host, launcher), null);
        installSkill(host, '---\nname: greatping\ndescription: test\n---\n');
      } finally {
        delete process.env[variable];
      }
      const skill = `skill:${join(old, 'skills', 'greatping')}`;
      // Removing that host removes the earlier profile's hooks, tools and skill.
      const removal = integrationRemoval([host]).map((action) => action.id);
      assert.ok(removal.includes(skill), `${host}: ${removal.join(', ')}`);
      // Removing another agent leaves the profile, and the skill it reads.
      const other = host === 'qwen' ? 'copilot' : 'qwen';
      assert.ok(!integrationRemoval([other]).some((action) => action.id === skill));
    });
  }
});

test('removal reaches the skill of a profile host set up under an earlier home', async () => {
  for (const [host, variable] of [
    ['codebuddy', 'CODEBUDDY_CONFIG_DIR'],
    ['droid', 'FACTORY_HOME_OVERRIDE'],
    ['junie', 'JUNIE_HOME'],
    ['qoder', 'QODER_CONFIG_DIR'],
  ]) {
    await withHome((root) => {
      const script = join(root, 'cli.js');
      writeFileSync(script, '');
      const launcher = { command: fakeNode(root), args: [script] };
      const old = join(root, `old-${host}`);
      process.env[variable] = old;
      let skill;
      try {
        installHooks(HOSTS[host], launcher, true);
        installSkill(host, '---\nname: greatping\ndescription: test\n---\n');
        skill = `skill:${skillDir(host)}`;
      } finally {
        delete process.env[variable];
      }
      assert.ok(skill.includes(`old-${host}`), skill);
      // The environment no longer names that home: the recorded hooks do.
      const removal = integrationRemoval([host]).map((action) => action.id);
      assert.ok(removal.includes(skill), `${host}: ${removal.join(', ')}`);
      // Another agent's removal leaves it, as the profile still reads it.
      assert.ok(!integrationRemoval(['claude']).some((action) => action.id === skill));
    });
  }
});

test('a skill Qwen Code and Copilot CLI installed into one shared home goes with the last of them', async () => {
  await withHome(async (root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    const shared = join(root, 'agents-home');
    process.env.QWEN_HOME = shared;
    process.env.COPILOT_HOME = shared;
    try {
      for (const host of ['qwen', 'copilot']) {
        installHooks(HOSTS[host], launcher, true);
        installSkill(host, '---\nname: greatping\ndescription: test\n---\n');
      }
    } finally {
      delete process.env.QWEN_HOME;
      delete process.env.COPILOT_HOME;
    }
    const skill = `skill:${join(shared, 'skills', 'greatping')}`;
    // Copilot goes first: Qwen Code's profile there still reads the skill.
    const copilot = integrationRemoval(['copilot']);
    assert.ok(!copilot.some((action) => action.id === skill));
    await executeRemoval(copilot);
    // Qwen Code, recorded as an installer too, then takes it with its profile.
    assert.ok(integrationRemoval(['qwen']).some((action) => action.id === skill));
  });
});

test('a skill Qwen Code and Copilot CLI both installed into one home stays until both are removed', async () => {
  await withHome(async (root) => {
    const shared = join(root, 'skills-home');
    process.env.QWEN_HOME = shared;
    process.env.COPILOT_HOME = shared;
    try {
      // The skill alone, no hooks or MCP tools.
      for (const host of ['qwen', 'copilot'])
        installSkill(host, '---\nname: greatping\ndescription: test\n---\n');
    } finally {
      delete process.env.QWEN_HOME;
      delete process.env.COPILOT_HOME;
    }
    const skill = `skill:${join(shared, 'skills', 'greatping')}`;
    const qwen = integrationRemoval(['qwen']);
    assert.ok(!qwen.some((action) => action.id === skill), 'Copilot CLI still installed it');
    await executeRemoval(qwen);
    assert.ok(existsSync(join(shared, 'skills', 'greatping', 'SKILL.md')));
    assert.ok(integrationRemoval(['copilot']).some((action) => action.id === skill));
  });
});

test('setting up a second agent in a shared home records it as a user of the current skill copy', async () => {
  await withHome(async (root) => {
    const shared = join(root, 'shared-home');
    process.env.QWEN_HOME = shared;
    process.env.COPILOT_HOME = shared;
    try {
      installSkill('qwen', bundledSkill());
      // Copilot CLI finds Qwen Code's copy up to date: it records itself.
      const { agents, content } = detectAgents(['copilot'], { skill: true }, true);
      const skillSteps = steps(agents[0], content).filter((step) => /skill/.test(step.label));
      assert.equal(skillSteps.length, 1);
      for (const step of skillSteps) assert.equal(step.run(), null);
    } finally {
      delete process.env.QWEN_HOME;
      delete process.env.COPILOT_HOME;
    }
    // Removing Qwen Code without the variables leaves Copilot CLI's copy.
    const skill = `skill:${join(shared, 'skills', 'greatping')}`;
    assert.ok(!integrationRemoval(['qwen']).some((action) => action.id === skill));
  });
});

test('turning the shared skill off for Codex and then Gemini CLI through setup removes the copy', async () => {
  await withHome(async (root) => {
    // Codex is set up for this user, whether or not it is on PATH.
    mkdirSync(join(root, '.codex'), { recursive: true });
    // Gemini CLI is installed for this user: its own files, not only the
    // ~/.gemini folder Antigravity shares.
    mkdirSync(join(root, '.gemini'), { recursive: true });
    writeFileSync(join(root, '.gemini', 'installation_id'), 'fixture');
    // The skill on or off for one agent, as setup's choice sets it.
    const skillSteps = (id, skill) => {
      const { agents, content } = detectAgents([id], { skill: true }, true);
      const [agent] = agents;
      assert.equal(agent.blocked, null);
      agent.skill = skill;
      return steps(agent, content).filter((step) => /skill/.test(step.label));
    };
    const run = (list) => {
      for (const step of list) assert.equal(step.run(), null);
    };
    // Skill only, one after the other: both read ~/.agents/skills/greatping.
    run(skillSteps('codex', true));
    run(skillSteps('gemini', true));
    const copy = join(root, '.agents', 'skills', 'greatping', 'SKILL.md');
    assert.ok(existsSync(copy));
    // Off for Codex: Gemini CLI still uses it, and Codex is no longer a user.
    const codexOff = skillSteps('codex', false);
    assert.equal(codexOff.length, 1);
    run(codexOff);
    assert.ok(existsSync(copy));
    // Off for Gemini CLI too: nobody uses it, so it goes.
    run(skillSteps('gemini', false));
    assert.equal(existsSync(copy), false);
  });
});

test('a setup plan on a fresh home writes nothing', async () => {
  await withHome(async (root) => {
    mkdirSync(join(root, '.codex'), { recursive: true });
    const plan = detectAgents(['codex', 'claude'], { skill: true }, true);
    for (const agent of plan.agents) steps(agent, plan.content);
    assert.equal(existsSync(join(root, '.config', 'greatping')), false);
    assert.equal(
      plan.agents.some((agent) => agent.warning),
      false,
    );
  });
});

test('a shared skill folder another setup is filling is left to the lock, and a hand copy to its owner', async () => {
  await withHome(async (root) => {
    mkdirSync(join(root, '.codex'), { recursive: true });
    const dir = join(root, '.agents', 'skills', 'greatping');
    const skillSteps = () => {
      const plan = detectAgents(['codex'], { skill: true }, true);
      return steps(plan.agents[0], plan.content).filter((step) => /skill/.test(step.label));
    };
    // Gemini CLI's setup has made the folder and not written its skill yet.
    mkdirSync(dir, { recursive: true });
    const [install] = skillSteps();
    assert.match(install.label, /install the skill/);
    // It writes and records the copy before Codex's step runs.
    writeFileSync(join(dir, 'SKILL.md'), bundledSkill());
    recordAsset({ kind: 'skill', path: dir, host: 'gemini', fingerprint: fingerprint(dir) });
    assert.equal(install.run(), null);
    const journal = join(root, '.config', 'greatping', 'installation.json');
    const entry = JSON.parse(readFileSync(journal, 'utf8')).assets.find(
      (asset) => asset.kind === 'skill' && asset.path === dir,
    );
    assert.deepEqual([...entry.hosts].sort(), ['codex', 'gemini']);
    assert.deepEqual(skillSteps(), []);
    // A copy nobody recorded, identical or not, is someone else's: kept as
    // it is, with nothing planned on any later setup either.
    rmSync(journal);
    assert.deepEqual(skillSteps(), []);
    assert.deepEqual(skillSteps(), []);
  });
});

test('turning the shared skill off for Codex and Gemini CLI in one setup removes the copy', async () => {
  await withHome(async (root) => {
    // Codex is set up for this user, whether or not it is on PATH.
    mkdirSync(join(root, '.codex'), { recursive: true });
    mkdirSync(join(root, '.gemini'), { recursive: true });
    writeFileSync(join(root, '.gemini', 'installation_id'), 'fixture');
    const plan = (skill) => {
      const { agents, content } = detectAgents(['codex', 'gemini'], { skill: true });
      for (const agent of agents) {
        assert.equal(agent.blocked, null);
        agent.selected = true;
        agent.skill = skill;
      }
      return { agents, content };
    };
    // Skill only for both, as an earlier setup saved it.
    {
      const { agents, content } = plan(true);
      for (const agent of agents)
        for (const step of steps(agent, content, skillOff(agents)))
          if (/skill/.test(step.label)) assert.equal(step.run(), null);
      rememberSkillChoices(new Map(agents.map((agent) => [agent.id, true])));
    }
    const copy = join(root, '.agents', 'skills', 'greatping', 'SKILL.md');
    assert.ok(existsSync(copy));
    // One setup turns it off for both: their saved choices are still on
    // while it runs, yet neither keeps the copy for the other.
    const { agents, content } = plan(false);
    for (const agent of agents)
      for (const step of steps(agent, content, skillOff(agents)))
        if (/skill/.test(step.label)) assert.equal(step.run(), null);
    assert.equal(existsSync(copy), false);
  });
});

test('turning the skill off in one setup keeps a copy a Gemini CLI profile under another home reads', async () => {
  await withHome(async (root) => {
    // Codex is set up for this user, whether or not it is on PATH.
    mkdirSync(join(root, '.codex'), { recursive: true });
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    // The usual Gemini CLI profile has GreatPing's tools and reads ~/.agents.
    mkdirSync(join(root, '.gemini'), { recursive: true });
    assert.equal(registerJsonMcp('gemini', launcher), null);
    const copy = join(root, '.agents', 'skills', 'greatping', 'SKILL.md');
    {
      const { agents, content } = detectAgents(['codex'], { skill: true }, true);
      for (const step of steps(agents[0], content)) if (/skill/.test(step.label)) step.run();
    }
    assert.ok(existsSync(copy));
    // Setup under a work profile turns the skill off for it and for Codex.
    process.env.GEMINI_CLI_HOME = join(root, 'work');
    try {
      mkdirSync(join(root, 'work', '.gemini'), { recursive: true });
      const { agents, content } = detectAgents(['codex', 'gemini'], { skill: true });
      for (const agent of agents) agent.skill = false;
      for (const agent of agents)
        for (const step of steps(agent, content, skillOff(agents)))
          if (/skill/.test(step.label)) assert.equal(step.run(), null);
    } finally {
      delete process.env.GEMINI_CLI_HOME;
    }
    assert.ok(existsSync(copy), 'the usual profile still reads it');
  });
});

test('a skill copy that cannot be reached keeps its ownership record', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  await withHome(async (root) => {
    installSkill('codex', '---\nname: greatping\ndescription: test\n---\n');
    const skills = join(root, '.agents', 'skills');
    const journal = () =>
      readFileSync(
        join(
          process.env.XDG_CONFIG_HOME ?? join(root, '.config'),
          'greatping',
          'installation.json',
        ),
        'utf8',
      );
    assert.match(journal(), /skills/);
    chmodSync(skills, 0o000);
    try {
      let removed;
      try {
        removed = uninstallSkill('codex');
      } catch {
        removed = false;
      }
      assert.equal(removed, false);
    } finally {
      chmodSync(skills, 0o755);
    }
    // Reachable again: still GreatPing's, so setup can remove it later.
    assert.match(journal(), /skills/);
    assert.equal(uninstallSkill('codex'), true);
  });
});

test('Gemini CLI hooks under a launcher path containing = stay manageable', async () => {
  await withHome((root) => {
    const dir = join(root, 'bin=active');
    mkdirSync(dir);
    const node = join(dir, 'node');
    writeFileSync(node, '#!/bin/sh\nexit 0\n');
    chmodSync(node, 0o755);
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    installHooks(HOSTS.gemini, { command: node, args: [script] }, true);
    installHooks(HOSTS.gemini, { command: node, args: [script] }, true);
    assert.equal(inspectHooks(HOSTS.gemini).status, 'ok');
    const saved = JSON.parse(readFileSync(HOSTS.gemini.settingsPath(), 'utf8'));
    assert.equal(saved.hooks.AfterAgent.length, 1);
    assert.equal(uninstallHooks(HOSTS.gemini), true);
    assert.deepEqual(JSON.parse(readFileSync(HOSTS.gemini.settingsPath(), 'utf8')), {});
  });
});

test('removing Codex keeps the shared skill a Gemini profile under another home still uses', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    // The home profile reads ~/.agents; the current environment points elsewhere.
    installHooks(HOSTS.gemini, launcher, true);
    installSkill('codex', '---\nname: greatping\ndescription: test\n---\n');
    installHooks(HOSTS.codex, launcher, true);
    process.env.GEMINI_CLI_HOME = join(root, 'work');
    try {
      assert.deepEqual(
        integrationRemoval(['codex']).filter((action) => action.id.startsWith('skill:')),
        [],
      );
    } finally {
      delete process.env.GEMINI_CLI_HOME;
    }
  });
});

test('forgetting a mark leaves a newer opening of the prompt', async () => {
  await withHome(async () => {
    const { at } = await markOpen('gemini', 'thread-x', 'prompt', 1000);
    // A newer opening replaced it before the closer removes the one it read.
    await markOpen('gemini', 'thread-x', 'prompt', 2000);
    await forgetMark('gemini', 'thread-x', { correlation: 'prompt', at, state: 'pending' });
    assert.deepEqual(
      marksOf('gemini', 'thread-x').map((mark) => mark.at),
      [2000],
    );
    await forgetMark('gemini', 'thread-x', { correlation: 'prompt', at: 2000, state: 'pending' });
    assert.deepEqual(marksOf('gemini', 'thread-x'), []);
  });
});

test('removing one of Codex and Gemini CLI keeps the skill the other still reads', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    installSkill('gemini', '---\nname: greatping\ndescription: test\n---\n');
    installHooks(HOSTS.gemini, launcher, true);
    installHooks(HOSTS.codex, launcher, true);
    const skill = (ids) =>
      integrationRemoval(ids).filter((action) => action.id.startsWith('skill:'));
    assert.deepEqual(skill(['gemini']), []);
    assert.deepEqual(skill(['codex']), []);
    // Both at once, or the last one: one action for the one copy.
    assert.equal(skill(['codex', 'gemini']).length, 1);
    uninstallHooks(HOSTS.codex);
    assert.equal(skill(['gemini']).length, 1);
  });
});

test('Gemini CLI MCP registration keeps other servers and never takes over a foreign greatping', async () => {
  await withHome((root) => {
    const path = HOSTS.gemini.settingsPath();
    mkdirSync(join(root, '.gemini'));
    const other = { command: 'other-server', args: ['--stdio'] };
    writeFileSync(path, JSON.stringify({ theme: 'Default', mcpServers: { other } }));
    assert.deepEqual(inspectMcp('gemini'), { registered: false, problem: null });
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const node = fakeNode(root);
    assert.equal(registerJsonMcp('gemini', { command: node, args: [script] }), null);
    assert.equal(registerJsonMcp('gemini', { command: node, args: [script] }), null);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(saved.mcpServers, {
      other,
      greatping: { command: node, args: [script, 'mcp'] },
    });
    assert.equal(saved.theme, 'Default');
    assert.deepEqual(inspectMcp('gemini'), { registered: true, problem: null });
    rmSync(script);
    assert.match(inspectMcp('gemini').problem, /missing/);
    writeFileSync(script, '');
    assert.equal(unregisterJsonMcp('gemini'), true);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
      theme: 'Default',
      mcpServers: { other },
    });
    assert.equal(unregisterJsonMcp('gemini'), false);

    // A user's own server called greatping is neither replaced nor removed.
    const foreign = { command: '/opt/tools/greatping-bridge', args: ['serve'] };
    writeFileSync(path, JSON.stringify({ mcpServers: { greatping: foreign } }));
    assert.match(registerJsonMcp('gemini', { command: node, args: [script] }), /left as it is/);
    assert.equal(unregisterJsonMcp('gemini'), false);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcpServers.greatping, foreign);

    // Gemini CLI reads comments and trailing commas: GreatPing reads them
    // too and edits only its own entries, every comment kept.
    const commented = '{\n  // mine\n  "theme": "Default", /* keep */\n}\n';
    writeFileSync(path, commented);
    assert.equal(inspectHooks(HOSTS.gemini).unreadable, undefined);
    assert.equal(registerJsonMcp('gemini', { command: node, args: [script] }), null);
    installHooks(HOSTS.gemini, { command: node, args: [script] }, true);
    const edited = readFileSync(path, 'utf8');
    assert.match(edited, /\/\/ mine\n/);
    assert.match(edited, /\/\* keep \*\//);
    assert.equal(inspectHooks(HOSTS.gemini).status, 'ok');
    assert.equal(uninstallHooks(HOSTS.gemini), true);
    assert.equal(unregisterJsonMcp('gemini'), true);
    assert.match(readFileSync(path, 'utf8'), /\/\/ mine\n {2}"theme": "Default", \/\* keep \*\//);
    // Anything Gemini could not read either is never rewritten.
    writeFileSync(path, '{ "theme": }');
    assert.throws(() => registerJsonMcp('gemini', { command: node, args: [script] }));
    assert.equal(inspectHooks(HOSTS.gemini).unreadable, true);
    assert.equal(readFileSync(path, 'utf8'), '{ "theme": }');
  });
});

test('a shell line or argument list that only contains GreatPing’s hook is the user’s own, for every host', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    mkdirSync(join(root, '.gemini'), { recursive: true });
    mkdirSync(join(root, '.qwen'), { recursive: true });
    for (const id of ['codex', 'qwen', 'gemini', 'claude']) {
      const host = HOSTS[id];
      installHooks(host, launcher, true);
      const path = host.settingsPath();
      const settings = JSON.parse(readFileSync(path, 'utf8'));
      const event = Object.keys(settings.hooks).find((name) => /Stop|AfterAgent/.test(name));
      const own = settings.hooks[event][0].hooks[0];
      const foreign =
        id === 'claude'
          ? [
              { ...own, args: [...own.args, '&&', '/opt/team/audit-turn'] },
              { ...own, args: [...own.args, '--verbose'] },
              { type: 'command', command: 'TAG=/opt/tools/greatping', args: own.args },
            ]
          : [
              `${own.command} && /opt/team/audit-turn`,
              `${own.command}; /opt/team/audit-turn`,
              `${own.command} | tee /tmp/turn.log`,
              `${own.command} --verbose`,
              `TAG=/opt/tools/greatping ${own.command}`,
            ].map((command) => ({ ...own, command }));
      settings.hooks[event].push({ hooks: foreign });
      writeFileSync(path, JSON.stringify(settings));
      // Setup rewrites only its own handler; removal removes only that.
      installHooks(host, launcher, true);
      const kept = (file) =>
        JSON.parse(readFileSync(file, 'utf8')).hooks[event].flatMap((group) => group.hooks);
      assert.equal(kept(path).length, foreign.length + 1, `${id}: setup kept the user's hooks`);
      assert.equal(uninstallHooks(host), true);
      assert.deepEqual(kept(path), foreign, `${id}: removal kept the user's hooks`);
    }
  });
});

test('Copilot CLI hooks on Windows start their program with the PowerShell call operator', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const parts = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\g\\cli.js'];
  const handler = HOSTS.copilot.handler(
    { command: parts[0], args: [parts[1]] },
    ['hook', 'copilot', '--event', 'agentStop'],
    false,
  );
  assert.equal(handler.bash, undefined);
  assert.match(handler.powershell, /^& /);
  assert.deepEqual(parseShellCommand(handler.powershell), [
    ...parts,
    'hook',
    'copilot',
    '--event',
    'agentStop',
  ]);
});

test('a mark is checked and replaced or removed under the thread’s mark lock', async () => {
  await withHome(async (root) => {
    const state = join(root, '.config', 'greatping', 'hook-state', 'claude');
    await markOpen('claude', 'thread-m', 'prompt', 1000);
    // Another process (alive: this one) is between reading and writing a
    // mark of this thread. A live owner is waited for however long it takes,
    // so the check below holds on any machine load.
    const lock = join(state, 'thread-m.marks.lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), `${process.pid} ${Date.now()} token`);
    let done = false;
    const forgetting = forgetMark('claude', 'thread-m', {
      correlation: 'prompt',
      at: 1000,
      state: 'pending',
    }).then(() => {
      done = true;
    });
    await sleep(100);
    assert.equal(done, false, 'forgetMark waits while the mark lock is held');
    assert.deepEqual(
      marksOf('claude', 'thread-m').map((mark) => mark.at),
      [1000],
    );
    // That process writes a newer opening, then lets go.
    writeFileSync(
      join(state, 'thread-m', 'prompt'),
      JSON.stringify({ at: 2000, state: 'pending' }),
    );
    release(lock);
    await forgetting;
    assert.deepEqual(
      marksOf('claude', 'thread-m').map((mark) => mark.at),
      [2000],
      'the newer opening stays',
    );
  });
});

test('a Qwen Code completion handled before its prompt was marked closes that prompt alone', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const call = { tool_name: 'run_shell_command', tool_input: { command: 'ls' } };
      const at = Date.now() - 60_000;
      const event = (hook_event_name, offset) => ({
        hook_event_name,
        session_id: 'q-race',
        timestamp: new Date(at + offset).toISOString(),
        ...call,
      });
      const run = (input, offset) =>
        runSteps(
          'qwen',
          'q-race',
          qwenSteps(input, { finished: true }),
          config,
          undefined,
          Date.now,
          at + offset,
          0,
          () => false,
          undefined,
          false,
        );
      // Detached copies in any order: the first call's completion is handled
      // before its prompt's copy marks it; a second identical call prompts later.
      await run(event('PostToolUse', 2000), 2000);
      await run(event('PermissionRequest', 1000), 1000);
      assert.equal(server.alerts.length, 0, 'the answered prompt never alerts');
      await run(event('PermissionRequest', 3000), 3000);
      assert.equal(server.alerts.length, 1, 'the second, still waiting, alerts');
      assert.equal(server.alerts[0].open, true);
    } finally {
      await server.close();
    }
  });
});

/** Runs a Qwen Code event as its detached copy does, dated `offset` ms after `at`. */
const qwenRun =
  (config, session, at) =>
  (hook_event_name, offset, extra = {}, holdMs = 0) => {
    const input = {
      hook_event_name,
      session_id: session,
      timestamp: new Date(at + offset).toISOString(),
      tool_name: 'run_shell_command',
      tool_input: { command: 'ls' },
      ...extra,
    };
    return runSteps(
      'qwen',
      session,
      qwenSteps(input, { finished: true }),
      config,
      undefined,
      Date.now,
      at + offset,
      holdMs,
      () => false,
      undefined,
      false,
    );
  };

test('a Qwen Code prompt asked again never downgrades or duplicates its alert', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const run = qwenRun(config, 'q-repeat', Date.now() - 60_000);
      await run('PermissionRequest', 1000);
      assert.equal(server.alerts.length, 1);
      // The host retries the same event while its completion is handled.
      await Promise.all([
        run('PermissionRequest', 1000, {}, 500),
        sleep(100).then(() => run('PostToolUse', 2000)),
      ]);
      assert.equal(server.alerts.length, 1, 'the retry created nothing');
      assert.equal(server.alerts[0].open, false, 'the completion closed the alert');
      // Asked again later, and retried with a new time while open.
      await run('PermissionRequest', 3000);
      await run('PermissionRequest', 3500);
      assert.equal(server.alerts.length, 2, 'the retry reuses the open alert');
      await run('PostToolUse', 4000);
      assert.equal(server.alerts.filter((alert) => alert.open).length, 0);
    } finally {
      await server.close();
    }
  });
});

test('a repeated Qwen Code report that finds a closing leaves the earlier report’s mark to its closer', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const base = Date.now() - 60_000;
      const run = qwenRun(config, 'q-retry', base);
      await run('PermissionRequest', 1000);
      const [alert] = server.alerts;
      // The completion's closer has recorded its closing and not yet read the
      // marks when the host retries the same report.
      await recordClosing('qwen', alert.thread, alert.correlation, base + 2000);
      await run('PermissionRequest', 1000);
      assert.notEqual(openedAgo('qwen', alert.thread), null, 'the mark stays');
      // The closer goes on and still finds a mark to ask the service about.
      await run('PostToolUse', 2000);
      assert.equal(alert.open, false);
    } finally {
      await server.close();
    }
  });
});

test('an unrelated invalid request records no refusal of times', async () => {
  await withHome(async () => {
    // A service that refuses every create (say, a bad envelope).
    const server = await fakeServer(() => ({
      httpStatus: 400,
      body: { error: { code: 'invalid_request', message: 'the request is not valid' } },
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) =>
      originalFetch(String(url).replace(DEFAULT_API_URL, server.url), options);
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      await assert.rejects(
        runSteps('claude', 'sess-bad', permissionSteps('sess-bad', 'make a'), config),
      );
      const refusal = join(
        process.env.XDG_CONFIG_HOME,
        'greatping',
        'hook-state',
        'dated-times-refused.seen',
      );
      assert.equal(existsSync(refusal), false);
      // This process still sends times.
      await assert.rejects(
        runSteps('claude', 'sess-bad', permissionSteps('sess-bad', 'make b'), config),
      );
      const creates = server.calls.filter((call) => call.path === '/v1/requests');
      assert.deepEqual(
        creates.map((call) => 'at' in call.body),
        [true, false, true, false],
      );
    } finally {
      serviceOrdersAlerts(true);
      globalThis.fetch = originalFetch;
      await server.close();
    }
  });
});

test('a late Qwen Code completion asks the service even after the call was asked again', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const base = Date.now() - 60_000;
      const run = qwenRun(config, 'q-late', base);
      // The call asked again after its first completion, whose copy runs late:
      // the later report took the mark over and shares the first alert.
      await run('PermissionRequest', 1000);
      await run('PermissionRequest', 3000);
      assert.equal(server.alerts.length, 1);
      await run('PostToolUse', 2000);
      // The service decides by the completion's time, not this computer.
      const closes = server.calls.filter((c) => c.path === '/v1/requests/resolve');
      assert.deepEqual(
        closes.map((c) => [c.body.correlation, c.body.before]),
        [[server.alerts[0].correlation, base + 2000]],
      );
      // The shared alert, reported at 1000, ends (a documented limit); the
      // later report's own completion still has its mark to close.
      assert.equal(server.alerts[0].open, false);
      assert.notEqual(openedAgo('qwen', server.alerts[0].thread), null);
      // A batch handled before the prompt it completed: that prompt never alerts.
      const before = server.alerts.length;
      const call = { tool_name: 'run_shell_command', tool_input: { command: 'ls' } };
      await run('PostToolBatch', 6000, { tool_calls: [call, call] });
      await run('PermissionRequest', 5000);
      assert.equal(server.alerts.length, before);
    } finally {
      await server.close();
    }
  });
});

test('a detached copy waits for a live thread lock past a hook’s few seconds and never takes it over', async () => {
  await withHome(async (root) => {
    const state = join(root, '.config', 'greatping', 'hook-state', 'qwen');
    const lock = join(state, 'thread-w.lock');
    mkdirSync(lock, { recursive: true });
    // A live owner (this process) that took it a minute ago.
    writeFileSync(join(lock, 'owner'), `${process.pid} ${Date.now() - 60_000} token`);
    let ran = false;
    const waiting = withThreadLock(
      'qwen',
      'thread-w',
      async () => {
        ran = true;
      },
      Number.POSITIVE_INFINITY,
    );
    await sleep(3500);
    assert.equal(ran, false, 'still waiting after 3.5 s');
    release(lock);
    await waiting;
    assert.equal(ran, true);
  });
});

test('locks are taken in one order: a mark lock inside the thread lock, never the reverse', async () => {
  await withHome(async () => {
    assert.equal(
      await withThreadLock('qwen', 't', () => withMarkLock('qwen', 't', () => 'ok')),
      'ok',
    );
    await assert.rejects(
      withMarkLock('qwen', 't', () => withThreadLock('qwen', 't', async () => 'no')),
      /never taken inside a mark lock/,
    );
    await assert.rejects(
      withMarkLock('qwen', 't', () => withMarkLock('qwen', 'u', () => 'no')),
      /never nested/,
    );
    // Concurrent holders in one process take turns rather than nest.
    let inside = 0;
    let most = 0;
    await Promise.all(
      [1, 2, 3].map(() =>
        withMarkLock('qwen', 't', async () => {
          most = Math.max(most, ++inside);
          await sleep(20);
          inside--;
        }),
      ),
    );
    assert.equal(most, 1);
  });
});

test('a Qwen Code call asked again after its session resumed alerts anew', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const run = qwenRun(config, 'q-resume', Date.now() - 60_000);
      // The batch that completed the call was lost at exit; the session end
      // closed its alert.
      await run('PermissionRequest', 1000);
      await run('SessionEnd', 2000);
      assert.equal(server.alerts[0].open, false);
      // The chat is resumed and the same command asked again.
      await run('PermissionRequest', 3000);
      assert.equal(server.alerts.length, 2);
      assert.equal(server.alerts[1].open, true);
    } finally {
      await server.close();
    }
  });
});

test('a Gemini CLI session that exits ends its last turn’s alert the same way in either order', async () => {
  for (const [present, gap, open] of [
    [true, 1000, false],
    [false, 1000, true],
    [false, 10_000, false],
  ])
    for (const exitFirst of [false, true])
      await withHome(async () => {
        const server = await alertServer();
        try {
          const config = pairedConfig(DEFAULT_API_URL);
          saveConfig(config);
          const turnAt = Date.now() - 60_000;
          const exitAt = turnAt + gap;
          const event = (hook_event_name, at, extra = {}) => ({
            hook_event_name,
            session_id: 'g-exit',
            timestamp: new Date(at).toISOString(),
            ...extra,
          });
          const run = (input, at) =>
            runSteps(
              'gemini',
              'g-exit',
              geminiSteps(input, { finished: true }),
              config,
              undefined,
              Date.now,
              at,
              0,
              () => present,
              undefined,
              false,
            );
          const turn = () => run(event('AfterAgent', turnAt), turnAt);
          const exit = () => run(event('SessionEnd', exitAt, { reason: 'exit' }), exitAt);
          if (exitFirst) {
            await exit();
            await turn();
          } else {
            await turn();
            await exit();
          }
          const left = server.alerts.filter((alert) => alert.open).length;
          assert.equal(
            left,
            open ? 1 : 0,
            `present ${present}, ${gap} ms, ${exitFirst ? 'exit first' : 'turn first'}`,
          );
        } finally {
          await server.close();
        }
      });
});

test('a session end reads presence once, so its decisions agree', async () => {
  await withHome(async () => {
    const server = await alertServer();
    try {
      const config = pairedConfig(DEFAULT_API_URL);
      saveConfig(config);
      const turnAt = Date.now() - 60_000;
      const run = (input, at, present) =>
        runSteps(
          'gemini',
          'g-once',
          geminiSteps(input, { finished: true }),
          config,
          undefined,
          Date.now,
          at,
          0,
          present,
          undefined,
          false,
        );
      const event = (hook_event_name, at, extra = {}) => ({
        hook_event_name,
        session_id: 'g-once',
        timestamp: new Date(at).toISOString(),
        ...extra,
      });
      await run(event('AfterAgent', turnAt), turnAt, () => false);
      // The user returns while the exit is handled: a second reading differs.
      let readings = 0;
      await run(event('SessionEnd', turnAt + 1000, { reason: 'exit' }), turnAt + 1000, () => {
        readings++;
        return readings > 1;
      });
      assert.equal(readings, 1);
    } finally {
      await server.close();
    }
  });
});

test('a session that ended by itself keeps a turn alert dated within its window, in any order', async () => {
  for (const [present, exitFirst] of [
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ]) {
    await withHome(async () => {
      const server = await alertServer();
      try {
        const config = pairedConfig(DEFAULT_API_URL);
        saveConfig(config);
        const turnAt = Date.now() - 60_000;
        // An earlier alert of the thread, sent, so the exit has something to close.
        const run = (hook_event_name, at, extra = {}) =>
          runSteps(
            'copilot',
            'c-exit',
            copilotSteps({ hook_event_name, sessionId: 'c-exit', ...extra }, { finished: true }),
            config,
            undefined,
            Date.now,
            at,
            0,
            () => present,
            undefined,
            false,
          );
        await run('notification', turnAt - 20_000, { notification_type: 'permission_prompt' });
        const turn = () => run('agentStop', turnAt);
        const exit = () => run('sessionEnd', turnAt + 1000, { reason: 'complete' });
        if (exitFirst) {
          await exit();
          await turn();
        } else {
          await turn();
          await exit();
        }
        const finished = server.alerts.filter(
          (a) => a.correlation !== server.alerts[0].correlation,
        );
        const open = finished.some((a) => a.open);
        assert.equal(open, !present, `present ${present}, exit ${exitFirst ? 'first' : 'last'}`);
        assert.equal(server.alerts[0].open, false, 'the prompt closed');
      } finally {
        await server.close();
      }
    });
  }
});

test('a Copilot CLI session that completes ends like a run that may have ended by itself', () => {
  assert.deepEqual(
    copilotSteps(
      { hook_event_name: 'sessionEnd', sessionId: 's', reason: 'complete' },
      defaultOptions,
    ),
    [{ op: 'resolve-session', unattended: true }],
  );
  assert.deepEqual(
    copilotSteps(
      { hook_event_name: 'sessionEnd', sessionId: 's', reason: 'user_exit' },
      defaultOptions,
    ),
    [{ op: 'resolve-session' }],
  );
});

test('Gemini CLI hooks on Windows swallow every output and failure and leave exit code 0', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const parts = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\g\\cli.js'];
  const { command } = HOSTS.gemini.handler(
    { command: parts[0], args: [parts[1]] },
    ['hook', 'gemini', '--finished'],
    false,
  );
  // Gemini appends `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
  assert.match(command, /^try \{ & .+ \*> \$null \} catch \{\}; \$global:LASTEXITCODE = 0$/);
  assert.deepEqual(parseShellCommand(command), [...parts, 'hook', 'gemini', '--finished']);
});

test('removing Codex removes the shared skill when Gemini’s settings only cannot be read', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    installSkill('codex', '---\nname: greatping\ndescription: test\n---\n');
    installHooks(HOSTS.codex, { command: fakeNode(root), args: [script] }, true);
    // Gemini CLI is used without GreatPing; its settings carry comments.
    mkdirSync(join(root, '.gemini'));
    writeFileSync(HOSTS.gemini.settingsPath(), '{\n  // mine\n  "theme": "Default"\n}\n');
    assert.equal(
      integrationRemoval(['codex']).filter((action) => action.id.startsWith('skill:')).length,
      1,
    );
  });
});

test('a waiting host’s hook hands its copy only the steps, never tool input or output', async () => {
  await withHome(() => {
    const options = { finished: true };
    const secret = 'private-secret-value';
    const handed = handedEvent(
      'qwen',
      {
        hook_event_name: 'PostToolUse',
        session_id: 'q-hand',
        cwd: '/work/app',
        timestamp: '2026-11-24T10:00:00.000Z',
        tool_name: 'write_file',
        tool_input: { content: secret },
        tool_response: { output: `${secret}${'x'.repeat(1024 * 1024)}` },
      },
      options,
    );
    const text = JSON.stringify(handed);
    assert.ok(text.length < 1024, `handed ${text.length} bytes`);
    assert.ok(!text.includes(secret));
    assert.deepEqual(Object.keys(handed).sort(), [
      'cwd',
      'hook_event_name',
      'session_id',
      'steps',
      'timestamp',
    ]);
    assert.equal(handed.steps[0].op, 'resolve');
    // Nothing to do and no report due: no copy at all. (A host's first hook
    // run here queues its report: let Copilot have run before.)
    claimReport(60 * 60 * 1000);
    touchHeartbeat('copilot');
    assert.equal(
      handedEvent('copilot', { hook_event_name: 'preCompact', sessionId: 'c' }, options),
      null,
    );
    // A queued report waits on an unpaired computer without a copy per hook.
    requestAlertReport('copilot');
    assert.equal(
      handedEvent('copilot', { hook_event_name: 'preCompact', sessionId: 'c' }, options),
      null,
      'unpaired: nothing could send it',
    );
    saveConfig(pairedConfig(DEFAULT_API_URL));
    assert.deepEqual(
      handedEvent('copilot', { hook_event_name: 'preCompact', sessionId: 'c' }, options),
      { hook_event_name: 'GreatPingReport' },
      'paired: the copy sends it',
    );
  });
});

test('Codex hooks GreatPing 0.5.2 wrote for Windows are recognized and rewritten once', async () => {
  await withHome((root) => {
    const host = HOSTS.codex;
    const script = 'C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\greatping\\dist\\index.js';
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    // Exactly what 0.5.2's shellCommand wrote on Windows.
    const legacy = `"${node}" ${script} hook codex --finished`;
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(
      host.settingsPath(),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: legacy }] }] } }),
    );
    assert.equal(inspectHooks(host).status, 'outdated');
    const current = join(root, 'cli.js');
    writeFileSync(current, '');
    installHooks(host, { command: fakeNode(root), args: [current] }, true);
    const stop = JSON.parse(readFileSync(host.settingsPath(), 'utf8')).hooks.Stop;
    assert.equal(stop.length, 1, 'one set of hooks after the upgrade');
    assert.ok(!stop[0].hooks[0].command.includes('AppData'));
    assert.equal(uninstallHooks(host), true);
    assert.deepEqual(JSON.parse(readFileSync(host.settingsPath(), 'utf8')), {});
  });
});

test('doctor starts Windows PowerShell for Gemini’s hook check by its full system path', async (t) => {
  const { geminiHookShell } = await import('../src/commands/doctor.ts');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const saved = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env.PATH = '';
  process.env.SystemRoot = 'D:\\Win';
  assert.equal(geminiHookShell(), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
});

test('a Gemini profile GreatPing set up keeps the shared skill even once its settings carry comments', async () => {
  await withHome((root) => {
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    installSkill('codex', '---\nname: greatping\ndescription: test\n---\n');
    installHooks(HOSTS.codex, launcher, true);
    // GreatPing set up the home Gemini profile, which reads ~/.agents.
    installHooks(HOSTS.gemini, launcher, true);
    const settings = HOSTS.gemini.settingsPath();
    writeFileSync(settings, `// my notes\n${readFileSync(settings, 'utf8')}`);
    process.env.GEMINI_CLI_HOME = join(root, 'work');
    try {
      assert.deepEqual(
        integrationRemoval(['codex']).filter((action) => action.id.startsWith('skill:')),
        [],
      );
    } finally {
      delete process.env.GEMINI_CLI_HOME;
    }
  });
});

test('a mark lock is waited for while its owner lives, and taken over once it died', async () => {
  await withHome(async (root) => {
    const state = join(root, '.config', 'greatping', 'hook-state', 'claude');
    const forgetting = () => {
      const child = spawn(
        process.execPath,
        [
          '--experimental-transform-types',
          '--no-warnings',
          '--import',
          new URL('./ts-resolve.mjs', import.meta.url).href,
          '--input-type=module',
          '-e',
          `import { forgetMark } from ${JSON.stringify(new URL('../src/integrations/state.ts', import.meta.url).href)};
forgetMark('claude', 'thread-l', { correlation: 'prompt', at: 1000, state: 'pending' });`,
        ],
        { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      const exited = { done: false, code: null, stderr: '' };
      child.stderr.on('data', (chunk) => {
        exited.stderr += chunk;
      });
      child.once('close', (code) => {
        exited.done = true;
        exited.code = code;
      });
      return exited;
    };
    const lock = join(state, 'thread-l.marks.lock');
    const hold = (pid, since = Date.now()) => {
      mkdirSync(lock);
      writeFileSync(join(lock, 'owner'), `${pid} ${since} token`);
    };
    // A live owner (this process) that has held the lock for two minutes.
    await markOpen('claude', 'thread-l', 'prompt', 1000);
    hold(process.pid, Date.now() - 120_000);
    const first = forgetting();
    await sleep(1800);
    assert.equal(
      first.done,
      false,
      `never proceeds without the lock (exit ${first.code}: ${first.stderr})`,
    );
    writeFileSync(
      join(state, 'thread-l', 'prompt'),
      JSON.stringify({ at: 2000, state: 'pending' }),
    );
    release(lock);
    while (!first.done) await sleep(50);
    assert.deepEqual(
      marksOf('claude', 'thread-l').map((mark) => mark.at),
      [2000],
    );
    // A lock whose owner died is taken over at once.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    rmSync(join(state, 'thread-l', 'prompt'));
    await markOpen('claude', 'thread-l', 'prompt', 1000);
    hold(dead);
    const second = forgetting();
    for (let i = 0; i < 100 && !second.done; i++) await sleep(50);
    assert.equal(second.done, true);
    assert.deepEqual(marksOf('claude', 'thread-l'), []);
  });
});

test('Antigravity questions and permission requests alert by their call and close with it', () => {
  const on = { finished: true };
  const steps = (hookEventName, extra = {}, options = on) =>
    antigravitySteps(
      { hook_event_name: hookEventName, session_id: 'conversation', ...extra },
      options,
    );
  const question = {
    id: 'call-1',
    name: 'ask_question',
    args: { questions: [{ question: 'Which database?', options: ['a', 'b'] }] },
  };
  const [opened] = steps('PreToolUse', { toolCall: question });
  assert.deepEqual(Object.keys(opened).sort(), ['correlation', 'op', 'reason']);
  assert.equal(opened.reason, 'question');
  assert.ok(!opened.correlation.includes('Which database'), 'named by its call id');
  // PostToolUse carries the same call id: an answer, a skip or Esc closes it.
  assert.deepEqual(steps('PostToolUse', { toolCall: question, error: '' }), [
    { op: 'resolve', correlation: opened.correlation },
  ]);
  // Another call of the question tool is another prompt.
  assert.notEqual(
    steps('PreToolUse', { toolCall: { ...question, id: 'call-2' } })[0].correlation,
    opened.correlation,
  );
  // Before 1.5.4 there is no call id, and another hook may rewrite the
  // arguments between the two events: each opening is its own prompt, and
  // the result closes the conversation's prompts opened before it.
  const unnamed = { name: 'ask_question', args: question.args };
  assert.notEqual(
    steps('PreToolUse', { toolCall: unnamed, timestamp: 1 })[0].correlation,
    steps('PreToolUse', { toolCall: unnamed, timestamp: 2 })[0].correlation,
  );
  assert.deepEqual(steps('PostToolUse', { toolCall: { ...unnamed, args: { changed: true } } }), [
    { op: 'resolve-session', prompts: true },
  ]);
  const permission = {
    id: 'call-3',
    name: 'ask_permission',
    args: { Action: 'command', Target: 'rm -rf build', Reason: 'clean' },
  };
  assert.equal(steps('PreToolUse', { toolCall: permission })[0].reason, 'permission');
  assert.equal(steps('PostToolUse', { toolCall: permission })[0].op, 'resolve');
  // Any other tool, approved by the permission policy or not, alerts nothing:
  // no hook reports an approval prompt.
  for (const name of ['run_command', 'write_file', 'mcp_tool'])
    for (const event of ['PreToolUse', 'PostToolUse'])
      assert.deepEqual(steps(event, { toolCall: { id: 'x', name } }), []);
  // Alerts the user turned off.
  assert.deepEqual(
    steps('PreToolUse', { toolCall: question }, { finished: true, alerts: ['permissions'] }),
    [],
  );
  assert.deepEqual(steps('PreToolUse', { toolCall: question, session_id: undefined }), []);
  // The payload's own name for the session.
  assert.equal(
    antigravitySteps(
      { hook_event_name: 'PreToolUse', conversationId: 'c', toolCall: question },
      on,
    )[0].reason,
    'question',
  );
});

test('Antigravity turns end by their termination reason, in either spelling', () => {
  const ended = { op: 'resolve-session' };
  const steps = (extra, options = { finished: true }) =>
    antigravitySteps(
      {
        hook_event_name: 'Stop',
        session_id: 'conversation',
        fullyIdle: true,
        continuationActive: false,
        executionNum: 0,
        timestamp: 1795644814116,
        ...extra,
      },
      options,
    );
  // The binary's names (agy 1.5.17) and the public hooks page's words.
  for (const terminationReason of [
    'NO_TOOL_CALL',
    'model_stop',
    'MAX_INVOCATIONS',
    'max_steps_exceeded',
    'TERMINAL_STEP_TYPE',
    undefined,
  ]) {
    const [first, finished] = steps({ terminationReason });
    assert.deepEqual(first, ended, String(terminationReason));
    assert.equal(finished.reason, 'finished', String(terminationReason));
  }
  for (const extra of [
    { terminationReason: 'ERROR', error: 'Error 400' },
    { terminationReason: 'error' },
    { terminationReason: 'EXECUTOR_TERMINATION_REASON_ERROR' },
    { terminationReason: 'NO_TOOL_CALL', error: 'the model failed' },
  ])
    assert.equal(steps(extra)[1]?.reason, 'error', JSON.stringify(extra));
  // Cancelled by the user, who is at the computer: nothing to alert.
  for (const terminationReason of ['USER_CANCELED', 'user_canceled', 'USER_CANCELLED'])
    assert.deepEqual(steps({ terminationReason }), [ended]);
  // Background work wakes the conversation and stops it again; that one alerts.
  assert.deepEqual(steps({ terminationReason: 'NO_TOOL_CALL', fullyIdle: false }), [ended]);
  // The end of a continuation another Stop hook asked for is the real end
  // of the turn: it alerts (an earlier stop's alert closes with the next
  // model call, below).
  assert.equal(
    steps({ terminationReason: 'NO_TOOL_CALL', continuationActive: true })[1]?.reason,
    'finished',
  );
  // Finished turns and errors are the finished-turn opt-in.
  assert.deepEqual(steps({ terminationReason: 'NO_TOOL_CALL' }, { finished: false }), [ended]);
  assert.deepEqual(steps({ terminationReason: 'ERROR' }, { finished: false }), [ended]);
  // Each turn's alert is its own, named by the hook's time.
  assert.notEqual(steps({ timestamp: 1 })[1].correlation, steps({ timestamp: 2 })[1].correlation);
  // Nothing waits for the user while the model is called: the user's
  // message, a woken agent, or a continuation after a Stop (numbered 1 by
  // agy 1.5.17) all close what is open.
  const invocation = (invocationNum) =>
    antigravitySteps(
      { hook_event_name: 'PreInvocation', session_id: 'conversation', invocationNum },
      { finished: true },
    );
  for (const num of [0, undefined, 1, 7])
    assert.deepEqual(invocation(num), [{ op: 'resolve-session' }]);
  for (const event of ['SessionStart', 'PostInvocation', 'Notification'])
    assert.deepEqual(
      antigravitySteps({ hook_event_name: event, session_id: 'c' }, { finished: true }),
      [],
    );
});

test('an Antigravity hook hands its copy only digests, its session, folder and start time', async () => {
  await withHome(() => {
    const handed = handedEvent(
      'antigravity',
      {
        hook_event_name: 'PreToolUse',
        session_id: 'secret-conversation',
        cwd: '/work/project',
        timestamp: 1795644805959,
        toolCall: { id: 'call-1', name: 'ask_question', args: { q: 'secret-question' } },
        lastUserInput: 'secret-prompt',
      },
      { finished: true },
    );
    assert.equal(handed.session_id, 'secret-conversation');
    assert.equal(handed.cwd, '/work/project');
    assert.equal(handed.timestamp, 1795644805959);
    assert.equal(handed.steps[0].reason, 'question');
    const text = JSON.stringify(handed);
    for (const secret of ['secret-question', 'secret-prompt', 'call-1'])
      assert.ok(!text.includes(secret), secret);
  });
});

test("Antigravity's plugin folder is GreatPing's own and never overwrites or deletes edits", async () => {
  await withHome((root) => {
    const host = HOSTS.antigravity;
    const path = host.settingsPath();
    const config = join(root, '.gemini', 'config');
    assert.equal(path, join(config, 'plugins', 'greatping'));
    assert.equal(skillDir('antigravity'), join(config, 'skills', 'greatping'));
    // Another plugin and the user's own hooks next to it are never touched.
    const other = join(config, 'plugins', 'audit');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'plugin.json'), '{"name":"audit"}');
    writeFileSync(join(config, 'hooks.json'), '{"mine":{"Stop":[]}}');
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const node = realNode(root);
    assert.notEqual(host.detect().level, 'none');
    installHooks(host, { command: node, args: [script] }, false);
    installHooks(host, { command: node, args: [script] }, true);
    assert.deepEqual(readdirSync(path).sort(), ['hooks.json', 'plugin.json']);
    assert.equal(JSON.parse(readFileSync(join(path, 'plugin.json'), 'utf8')).name, 'greatping');
    const file = JSON.parse(readFileSync(join(path, 'hooks.json'), 'utf8'));
    assert.deepEqual(Object.keys(file), ['greatping']);
    const events = file.greatping;
    assert.deepEqual(Object.keys(events), ['PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop']);
    // The tool events in matcher groups, the others as plain handlers.
    for (const event of ['PreToolUse', 'PostToolUse']) {
      assert.equal(events[event][0].matcher, 'ask_question|ask_permission');
      assert.equal(events[event][0].hooks.length, 1);
    }
    const [stop] = events.Stop;
    assert.equal(stop.type, 'command');
    assert.equal(stop.timeout, 10);
    // Silent and successful whatever happens: Antigravity takes any output,
    // any failure and a hook killed at its timeout as a denial.
    const head = 'exec 3<&0; set -m 2>/dev/null; ';
    const tail =
      ' <&3 >/dev/null 2>&1 3<&- & p=$!; exec 3<&-; set +m 2>/dev/null; k() { for c in $(pgrep -P "$1" 2>/dev/null); do k "$c"; done; kill -9 "$1" 2>/dev/null; }; d=$(($(date +%s) + 4)); while kill -0 $p 2>/dev/null; do if [ "$(date +%s)" -ge "$d" ]; then kill -9 -$p 2>/dev/null; k $p; break; fi; sleep 0.05 2>/dev/null || sleep 1; done; exit 0';
    assert.ok(stop.command.startsWith(head) && stop.command.endsWith(tail), stop.command);
    assert.deepEqual(parseShellCommand(stop.command.slice(head.length, -tail.length)), [
      node,
      script,
      'hook',
      'antigravity',
      '--event',
      'Stop',
      '--finished',
    ]);
    const installed = inspectHooks(host);
    assert.equal(installed.status, 'ok');
    assert.equal(installed.finished, true);
    assert.deepEqual(installed.invocation, { command: node, args: [script] });
    assert.equal(installed.installed, events.PreToolUse[0].hooks[0].command);
    // The same choices write nothing new.
    const before = readFileSync(join(path, 'hooks.json'), 'utf8');
    installHooks(host, { command: node, args: [script] }, true);
    assert.equal(readFileSync(join(path, 'hooks.json'), 'utf8'), before);

    // Turned off in Antigravity: installed, but not running; setup never turns it on.
    writeFileSync(join(config, 'config.json'), '{"plugins":{"greatping":{"enabled":false}}}');
    assert.match(inspectHooks(host).disabled, /turned off in Antigravity/);
    writeFileSync(join(config, 'config.json'), '{"plugins":{"greatping":{"enabled":true}}}');
    assert.equal(inspectHooks(host).disabled, undefined);

    // Edited, or a file added: reported, and neither rewritten nor removed.
    const edited = `${before} `;
    writeFileSync(join(path, 'hooks.json'), edited);
    assert.equal(inspectHooks(host).status, 'broken');
    assert.equal(inspectHooks(host).modified, true);
    assert.throws(() => installHooks(host, { command: node, args: [script] }, true), /changed/);
    assert.throws(() => uninstallHooks(host), /changed/);
    assert.equal(readFileSync(join(path, 'hooks.json'), 'utf8'), edited);
    writeFileSync(join(path, 'hooks.json'), before);
    assert.equal(inspectHooks(host).status, 'ok');
    writeFileSync(join(path, 'notes.md'), 'mine');
    assert.equal(inspectHooks(host).modified, true);
    assert.throws(() => uninstallHooks(host), /changed/);
    assert.ok(existsSync(join(path, 'notes.md')));
    rmSync(join(path, 'notes.md'));
    // A folder GreatPing never recorded is not GreatPing's either.
    const journal = join(root, '.config', 'greatping', 'installation.json');
    const kept = readFileSync(journal, 'utf8');
    rmSync(journal);
    assert.equal(inspectHooks(host).modified, true);
    assert.throws(() => uninstallHooks(host), /changed/);
    writeFileSync(journal, kept);

    assert.equal(uninstallHooks(host), true);
    assert.equal(existsSync(path), false);
    assert.equal(inspectHooks(host).status, 'off');
    assert.equal(uninstallHooks(host), false);
    // Nothing is left beside it: no staging folder, the other plugin and hooks intact.
    assert.deepEqual(readdirSync(join(config, 'plugins')), ['audit']);
    assert.ok(!readdirSync(config).some((name) => name.startsWith('.greatping')));
    assert.equal(readFileSync(join(other, 'plugin.json'), 'utf8'), '{"name":"audit"}');
    assert.equal(readFileSync(join(config, 'hooks.json'), 'utf8'), '{"mine":{"Stop":[]}}');
  });
});

test('Antigravity never replaces a plugin folder that appears while GreatPing writes its own', async () => {
  await withHome((root) => {
    const host = HOSTS.antigravity;
    const path = host.settingsPath();
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    // A folder someone else put there first: refused, left as it is.
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'plugin.json'), '{"name":"greatping","version":"9"}');
    assert.throws(() => installHooks(host, launcher, true), /did not write it/);
    assert.equal(
      readFileSync(join(path, 'plugin.json'), 'utf8'),
      '{"name":"greatping","version":"9"}',
    );
    assert.equal(inspectHooks(host).modified, true);
    rmSync(path, { recursive: true });
    installHooks(host, launcher, true);
    assert.equal(inspectHooks(host).status, 'ok');
  });
});

test('Antigravity MCP tools go into its own mcp_config.json, which it creates empty', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    const config = join(root, '.gemini', 'config');
    mkdirSync(config, { recursive: true });
    const file = join(config, 'mcp_config.json');
    // Antigravity writes the file empty before any server is added.
    writeFileSync(file, '');
    assert.deepEqual(inspectMcp('antigravity'), { registered: false, problem: null });
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      mcpServers: { greatping: { command: launcher.command, args: [script, 'mcp'] } },
    });
    // Nothing to keep from an empty file.
    assert.equal(existsSync(`${file}.greatping-backup`), false);
    assert.deepEqual(inspectMcp('antigravity'), {
      registered: true,
      problem: null,
      invocation: { command: launcher.command, args: [script, 'mcp'] },
    });
    assert.equal(unregisterJsonMcp('antigravity'), true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
    // The user's servers stay, and a greatping server the user wrote is theirs.
    const mine = {
      mcpServers: { docs: { command: 'docs' }, greatping: { command: 'greatping', args: ['mcp'] } },
    };
    writeFileSync(file, JSON.stringify(mine));
    assert.equal(jsonMcpOwned('antigravity'), false);
    assert.match(registerJsonMcp('antigravity', launcher), /did not add/);
    assert.equal(unregisterJsonMcp('antigravity'), false);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), mine);
    // An agy session reads comments there: they stay, around GreatPing's entry.
    const commented =
      '{\n  // my servers\n  "mcpServers": {\n    "docs": { "command": "docs" }, // docs\n  },\n}\n';
    writeFileSync(file, commented);
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    assert.match(readFileSync(file, 'utf8'), /\/\/ my servers[\s\S]*\/\/ docs/);
    assert.equal(jsonMcpOwned('antigravity'), true);
    assert.equal(unregisterJsonMcp('antigravity'), true);
    // The edit may lay out the servers' neighbourhood anew; every comment stays.
    const after = readFileSync(file, 'utf8');
    assert.match(after, /\/\/ my servers[\s\S]*\/\/ docs/);
    assert.doesNotMatch(after, /greatping/);
    // A file agy could not read either is never rewritten.
    writeFileSync(file, '{ "mcpServers": ');
    assert.throws(() => registerJsonMcp('antigravity', launcher));
    assert.equal(readFileSync(file, 'utf8'), '{ "mcpServers": ');
  });
});

test('Antigravity hooks on Windows run through cmd.exe silently and leave exit code 0', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const parts = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\g\\cli.js'];
  const { command } = HOSTS.antigravity.handler(
    { command: parts[0], args: [parts[1]] },
    ['hook', 'antigravity', '--event', 'PreToolUse', '--finished'],
    false,
  );
  // Antigravity passes the string to cmd.exe as written; the encoded
  // PowerShell launcher keeps argv out of cmd's parser.
  assert.ok(command.endsWith(' >NUL 2>&1 & exit /b 0'), command);
  assert.match(command, /WindowsPowerShell\\v1\.0\\powershell\.exe -NoLogo/);
  assert.deepEqual(parseShellCommand(command.replace(/ >NUL 2>&1 & exit \/b 0$/, '')), [
    ...parts,
    'hook',
    'antigravity',
    '--event',
    'PreToolUse',
    '--finished',
  ]);
});

test('a ~/.gemini folder Antigravity made is not Gemini CLI', async () => {
  await withHome((root) => {
    const path = process.env.PATH;
    process.env.PATH = '';
    try {
      mkdirSync(join(root, '.gemini', 'antigravity-cli'), { recursive: true });
      mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
      assert.notEqual(HOSTS.antigravity.detect().level, 'none');
      assert.equal(HOSTS.gemini.detect().level, 'none');
      writeFileSync(join(root, '.gemini', 'settings.json'), '{}');
      assert.equal(HOSTS.gemini.detect().level, 'traces');
    } finally {
      process.env.PATH = path;
    }
  });
});

test('removing Antigravity never hands the skills manager a folder GreatPing did not install', async () => {
  await withHome(async (root) => {
    // GreatPing's skill installed through npx skills (for Codex), and a skill
    // the user keeps in the folder skills 1.7.0 calls Antigravity's.
    mkdirSync(join(root, '.agents', 'skills', 'greatping'), { recursive: true });
    writeFileSync(
      join(root, '.agents', 'skills', 'greatping', 'SKILL.md'),
      '---\nname: greatping\n---\n',
    );
    writeFileSync(
      join(root, '.agents', '.skill-lock.json'),
      JSON.stringify({ version: 3, skills: { greatping: { source: 'nobottomline/greatping' } } }),
    );
    const own = join(root, '.gemini', 'antigravity', 'skills', 'greatping');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'SKILL.md'), '---\nname: greatping\n---\nmine\n');
    const actions = integrationRemoval(['antigravity']);
    assert.ok(!actions.some((action) => action.id === 'skills:global'), JSON.stringify(actions));
    assert.ok(!actions.some((action) => action.label.includes(join('.gemini', 'antigravity'))));
    // Removing Codex still removes the manager's copy for Codex.
    assert.ok(integrationRemoval(['codex']).some((action) => action.id === 'skills:global'));
    await executeRemoval(actions);
    assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), '---\nname: greatping\n---\nmine\n');
  });
});

test('a recorded MCP file that cannot be read keeps its journal entry through removal', async () => {
  await withHome(async (root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    const config = join(root, '.gemini', 'config');
    mkdirSync(config, { recursive: true });
    const file = join(config, 'mcp_config.json');
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    // Broken after setup, beyond what agy reads either.
    writeFileSync(file, '{ "mcpServers": { "greatping": ');
    const actions = integrationRemoval(['antigravity']);
    const action = actions.find((entry) => entry.id === `mcp:${file}`);
    assert.ok(action?.problem, JSON.stringify(actions));
    const [result] = await executeRemoval([action]);
    assert.equal(result.status, 'failed');
    const journal = JSON.parse(
      readFileSync(join(root, '.config', 'greatping', 'installation.json'), 'utf8'),
    );
    assert.ok(journal.assets.some((asset) => asset.kind === 'mcp' && asset.path === file));
  });
});

test("settings that do not parse but may hold GreatPing's MCP entry fail the removal", async () => {
  await withHome(async (root) => {
    const codex = join(root, '.codex', 'config.toml');
    mkdirSync(dirname(codex), { recursive: true });
    writeFileSync(codex, '[mcp_servers.greatping]\ncommand = ');
    const claude = join(root, '.claude', '.claude.json');
    mkdirSync(dirname(claude), { recursive: true });
    writeFileSync(claude, '{ "mcpServers": { "greatping": ');
    const actions = integrationRemoval(['codex', 'claude']);
    for (const path of [codex, claude]) {
      const action = actions.find((entry) => entry.id === `mcp:${path}`);
      assert.ok(action?.problem, JSON.stringify(actions));
      assert.equal((await executeRemoval([action]))[0].status, 'failed');
    }
    // A broken file that cannot name GreatPing is no reason to stop.
    writeFileSync(codex, '[other\n');
    writeFileSync(claude, '{ "theme": ');
    assert.equal(
      integrationRemoval(['codex', 'claude']).some((entry) => entry.id.startsWith('mcp:')),
      false,
    );
  });
});

test('removal plans with the skills manager survive a recorded skill folder that is gone', async () => {
  await withHome(async (root) => {
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(
      join(root, '.agents', '.skill-lock.json'),
      JSON.stringify({ skills: { greatping: { source: 'nobottomline/greatping' } } }),
    );
    recordAsset({ kind: 'skill', path: skillDir('claude'), host: 'claude', fingerprint: 'x' });
    assert.equal(existsSync(skillDir('claude')), false);
    const actions = integrationRemoval(['claude']);
    assert.ok(actions.some((entry) => entry.id === 'skills:global'));
    // A lock the manager wrote that cannot be read is reported, not thrown.
    writeFileSync(join(root, '.agents', '.skill-lock.json'), '{');
    const managed = integrationRemoval(['claude']).find((entry) => entry.id === 'skills:global');
    assert.match(managed?.problem ?? '', /cannot be read/);
  });
});

test('the config folder is removed only while it is empty', async () => {
  await withHome(async (root) => {
    const dir = join(root, 'state');
    mkdirSync(dir);
    // A file written after the folder was found empty stays, and so does the folder.
    writeFileSync(join(dir, 'config.json'), '{}');
    removeEmptyDirectory(dir);
    assert.equal(existsSync(join(dir, 'config.json')), true);
    rmSync(join(dir, 'config.json'));
    removeEmptyDirectory(dir);
    assert.equal(existsSync(dir), false);
    removeEmptyDirectory(dir);
  });
});

test('Antigravity starts Node by a stable absolute path, never through the shell’s PATH', async (t) => {
  if (process.platform === 'win32') return t.skip('launchd PATH is macOS and Linux');
  await withHome(async (root) => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    // npm's and Homebrew's `greatping` link finds Node through PATH.
    const linked = join(bin, 'greatping');
    writeFileSync(linked, '#!/usr/bin/env node\n');
    chmodSync(linked, 0o755);
    const node = join(bin, 'node');
    symlinkSync(process.execPath, node);
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const previous = { path: process.env.PATH, argv: process.argv[1] };
    process.env.PATH = bin;
    process.argv[1] = script;
    try {
      // The terminal may keep using the link; an app gets Node and the script.
      assert.deepEqual(launcherFor('antigravity'), { command: node, args: [realpathSync(script)] });
    } finally {
      process.env.PATH = previous.path;
      process.argv[1] = previous.argv;
    }
    // Hooks and an MCP entry installed through the link need repair.
    const host = HOSTS.antigravity;
    installHooks(host, { command: linked, args: [] }, true);
    assert.equal(inspectHooks(host).status, 'outdated');
    assert.match(inspectHooks(host).problem, /finds Node through PATH/);
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    assert.equal(registerJsonMcp('antigravity', { command: linked, args: [] }), null);
    assert.match(inspectMcp('antigravity').problem, /finds Node through PATH/);
    // A program that starts only with the shell's PATH is caught by running
    // it as an app would.
    assert.match(
      guiLaunchProblem('/bin/sh', [
        '-c',
        'case ":$PATH:" in *:/usr/local/custom:*) exit 0;; esac; exit 1',
      ]),
      /does not start with an app's PATH/,
    );
    assert.equal(guiLaunchProblem('/bin/sh', ['-c', 'true']), null);
  });
});

test('an Antigravity hook whose launcher hangs still returns, silent and successful, within seconds', async (t) => {
  if (process.platform === 'win32') return t.skip('the POSIX form');
  await withHome(async (root) => {
    const host = HOSTS.antigravity;
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    // A launcher that reads the event, starts a child and hangs before Node
    // could start its own deadline.
    const received = join(root, 'received.json');
    const child = join(root, 'child.pid');
    const hang = join(bin, 'node');
    const grandchild = join(root, 'grandchild.pid');
    writeFileSync(
      hang,
      `#!/bin/sh\ncat > ${JSON.stringify(received)}\nsleep 30 &\necho $! > ${JSON.stringify(child)}\nsh -c 'sleep 30 & echo $! > ${grandchild}; wait' &\nsleep 30\n`,
    );
    chmodSync(hang, 0o755);
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    installHooks(host, { command: hang, args: [script] }, true);
    const { command } = JSON.parse(readFileSync(join(host.settingsPath(), 'hooks.json'), 'utf8'))
      .greatping.PreToolUse[0].hooks[0];
    const started = Date.now();
    const result = spawnSync('/bin/sh', ['-c', command], {
      cwd: host.settingsPath(),
      input: '{"hookEventName":"PreToolUse"}',
      encoding: 'utf8',
      timeout: 20_000,
    });
    const took = Date.now() - started;
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(took < 8000, `returned after ${took} ms, before the hook's 10 s timeout`);
    assert.equal(readFileSync(received, 'utf8'), '{"hookEventName":"PreToolUse"}');
    // Its whole process group is gone, the launcher's child included.
    await sleep(300);
    const pid = Number(readFileSync(child, 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the launcher’s child does not outlive the hook');
    // Under every shell Antigravity may use as sh.
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/dash'].filter((path) => existsSync(path))) {
      const timed = Date.now();
      const run = spawnSync(shell, ['-c', command], {
        cwd: host.settingsPath(),
        input: '{"hookEventName":"PreToolUse"}',
        encoding: 'utf8',
        timeout: 20_000,
      });
      assert.equal(run.status, 0, shell);
      assert.equal(run.stdout, '', shell);
      assert.ok(Date.now() - timed < 8000, shell);
      await sleep(300);
      assert.throws(() => process.kill(Number(readFileSync(child, 'utf8')), 0), shell);
      // A grandchild too, also where the shell gives the launcher no group (dash).
      assert.throws(() => process.kill(Number(readFileSync(grandchild, 'utf8')), 0), shell);
    }
    // A form an earlier build wrote is rewritten.
    const file = join(host.settingsPath(), 'hooks.json');
    const hooks = readFileSync(file, 'utf8').replaceAll(
      JSON.stringify(command).slice(1, -1),
      JSON.stringify(
        `${shellCommand([hang, script, 'hook', 'antigravity', '--event', 'PreToolUse', '--finished'])} >/dev/null 2>&1 || true`,
      ).slice(1, -1),
    );
    assert.notEqual(hooks, readFileSync(file, 'utf8'));
    const journal = join(root, '.config', 'greatping', 'installation.json');
    const entries = JSON.parse(readFileSync(journal, 'utf8'));
    writeFileSync(file, hooks);
    // As if GreatPing had written that form: the folder's fingerprint recorded.
    const { fingerprint } = await import('../src/integrations/ownership.ts');
    for (const asset of entries.assets)
      if (asset.path === host.settingsPath()) asset.fingerprint = fingerprint(host.settingsPath());
    writeFileSync(journal, JSON.stringify(entries));
    assert.equal(inspectHooks(host).status, 'outdated');
  });
});

test('JSON with comments: trailing commas, comments around the entry, last and only keys', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    const entry = JSON.stringify({ command: launcher.command, args: [script, 'mcp'] });
    const journal = () =>
      JSON.parse(readFileSync(join(root, '.config', 'greatping', 'installation.json'), 'utf8'))
        .assets;
    const cases = [
      // The only key, with a trailing comma after it.
      [`{"mcpServers":{"greatping":${entry}},}`, {}],
      [`{"mcpServers":{"greatping":${entry},},}`, {}],
      // The last key after the user's, comments around it.
      [
        `{\n  // mine\n  "mcpServers": {\n    "docs": { "command": "docs" }, // docs\n    /* ours */ "greatping": ${entry}, // after\n  },\n}\n`,
        { mcpServers: { docs: { command: 'docs' } } },
      ],
      // The first of two keys, no trailing comma.
      [
        `{"mcpServers": {"greatping": ${entry}, "docs": {"command": "docs"}}}`,
        { mcpServers: { docs: { command: 'docs' } } },
      ],
    ];
    for (const host of ['antigravity', 'gemini', 'qwen']) {
      for (const [text, expected] of cases) {
        assert.equal(registerJsonMcp(host, launcher), null);
        const path = jsonMcpPath(host);
        writeFileSync(path, text);
        assert.equal(unregisterJsonMcp(host), true, `${host}: ${text}`);
        const after = readFileSync(path, 'utf8');
        assert.deepEqual(parseJsonc(after), expected, `${host}: ${after}`);
        if (text.includes('// docs')) assert.match(after, /\/\/ mine[\s\S]*\/\/ docs/);
        assert.ok(!journal().some((asset) => asset.kind === 'mcp' && asset.path === path));
      }
    }
  });
});

test('a key named twice on the way to GreatPing’s entry is never edited', async () => {
  await withHome(async (root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    const path = jsonMcpPath('antigravity');
    const ours = JSON.stringify({ command: launcher.command, args: [script, 'mcp'] });
    // The host reads the last one: GreatPing's. The user's comes first.
    const text = `{"mcpServers":{"greatping":{"command":"mine"},"greatping":${ours}}}`;
    writeFileSync(path, text);
    assert.throws(() => unregisterJsonMcp('antigravity'), /twice/);
    assert.throws(() => registerJsonMcp('antigravity', launcher), /twice/);
    assert.equal(readFileSync(path, 'utf8'), text);
    const action = integrationRemoval(['antigravity']).find((a) => a.id === `mcp:${path}`);
    assert.match(action?.problem ?? '', /twice/);
    assert.equal((await executeRemoval([action]))[0].status, 'failed');
  });
});

test('repairs and hook installs change only GreatPing’s own text', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: fakeNode(root), args: [script] };
    // A repair keeps the comments inside what the user added to the entry.
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    const path = jsonMcpPath('antigravity');
    const env = '"env": { /* keep */ "GREATPING_DISABLE": "0" }';
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace('"command"', `${env},\n      "command"`),
    );
    const moved = join(root, 'moved.js');
    writeFileSync(moved, '');
    assert.equal(
      registerJsonMcp('antigravity', { command: launcher.command, args: [moved] }),
      null,
    );
    assert.ok(readFileSync(path, 'utf8').includes(env));
    assert.deepEqual(parseJsonc(readFileSync(path, 'utf8')).mcpServers.greatping.args, [
      moved,
      'mcp',
    ]);
    // Gemini CLI: the user's handlers of the same event stay byte for byte.
    const settings = HOSTS.gemini.settingsPath();
    const mine = '{ "hooks": [ { "type": "command", "command": "notify-send done" } ] } /* mine */';
    const original = `{\n  // settings\n  "hooks": {\n    "AfterAgent": [\n      ${mine},\n    ],\n  },\n}\n`;
    writeFileSync(settings, original);
    installHooks(HOSTS.gemini, launcher, true);
    installHooks(HOSTS.gemini, { command: launcher.command, args: [moved] }, true);
    assert.ok(readFileSync(settings, 'utf8').includes(mine));
    assert.equal(inspectHooks(HOSTS.gemini).status, 'ok');
    assert.equal(uninstallHooks(HOSTS.gemini), true);
    const after = readFileSync(settings, 'utf8');
    assert.ok(after.includes(mine) && after.includes('// settings'), after);
    assert.deepEqual(parseJsonc(after), parseJsonc(original));
  });
});

test('Antigravity never starts Node through a version manager’s shim, which depends on the folder', async (t) => {
  if (process.platform === 'win32') return t.skip('launchd PATH is macOS and Linux');
  await withHome(async (root) => {
    // A project pinned to a Node version; outside it the shim has none.
    const project = join(root, 'project');
    mkdirSync(project);
    writeFileSync(join(project, '.tool-versions'), 'nodejs 24.11.0\n');
    const shims = join(root, '.asdf', 'shims');
    mkdirSync(shims, { recursive: true });
    const shim = join(shims, 'node');
    writeFileSync(
      shim,
      `#!/bin/sh\n[ -f .tool-versions ] && exec ${JSON.stringify(process.execPath)} "$@"\nexit 126\n`,
    );
    chmodSync(shim, 0o755);
    // asdf, mise and Volta link to a binary that dispatches by folder.
    const mise = join(root, '.local', 'share', 'mise', 'shims');
    mkdirSync(mise, { recursive: true });
    symlinkSync(process.execPath, join(mise, 'node'));
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const previous = { path: process.env.PATH, argv: process.argv[1], cwd: process.cwd() };
    process.env.PATH = [shims, mise].join(':');
    process.argv[1] = script;
    process.chdir(project);
    try {
      const { command } = launcherFor('antigravity');
      assert.notEqual(command, shim);
      assert.notEqual(command, join(mise, 'node'));
      // Installed through a shim anyway: outdated, and doctor's check from a
      // neutral folder fails although it passes in the pinned project.
      const host = HOSTS.antigravity;
      installHooks(host, { command: shim, args: [script] }, true);
      assert.equal(inspectHooks(host).status, 'outdated');
      assert.match(inspectHooks(host).problem, /version manager's shim/);
      assert.match(guiLaunchProblem('/bin/sh', ['-c', 'test -f .tool-versions']), /does not start/);
    } finally {
      process.env.PATH = previous.path;
      process.argv[1] = previous.argv;
      process.chdir(previous.cwd);
    }
  });
});

test('removing GreatPing’s JSON entry keeps every comment of its neighbours', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    const g = JSON.stringify({ command: launcher.command, args: [script, 'mcp'] });
    // [file, comments the user wrote that must stay]
    const layouts = [
      // A comment after the comma that ends the user's entry, ours last.
      [
        `{\n  "mcpServers": {\n    "docs": { "command": "d" }, // after docs\n    "greatping": ${g}\n  }\n}\n`,
        ['// after docs'],
      ],
      // A comment before the comma, on one line.
      [`{"mcpServers": {"docs": {"command": "d"} /* d */, "greatping": ${g}}}`, ['/* d */']],
      // Ours first, the user's comment on the line above and after the next entry.
      [
        `{\n  "mcpServers": {\n    // my servers\n    "greatping": ${g},\n    "docs": { "command": "d" } // docs\n  }\n}\n`,
        ['// my servers', '// docs'],
      ],
      // A block comment between ours and the comma after the previous entry.
      [
        `{\n  "mcpServers": {\n    "docs": { "command": "d" },\n    /* keep */\n    "greatping": ${g}\n  }\n}\n`,
        ['/* keep */'],
      ],
      // Only ours, in a container whose comment stays.
      [
        `{\n  "mcpServers": {\n    // add servers here\n    "greatping": ${g}\n  }\n}\n`,
        ['// add servers here'],
      ],
    ];
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    for (const [text, comments] of layouts) {
      assert.equal(registerJsonMcp('antigravity', launcher), null);
      const path = jsonMcpPath('antigravity');
      writeFileSync(path, text);
      assert.equal(unregisterJsonMcp('antigravity'), true, text);
      const after = readFileSync(path, 'utf8');
      for (const comment of comments) assert.ok(after.includes(comment), `${comment} in\n${after}`);
      assert.doesNotMatch(after, /greatping/);
      parseJsonc(after);
    }
    // Into an empty container that holds a comment: the comment stays.
    const path = jsonMcpPath('antigravity');
    writeFileSync(path, '{\n  "mcpServers": {\n    // add servers here\n  }\n}\n');
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    assert.ok(readFileSync(path, 'utf8').includes('// add servers here'));
    assert.ok(parseJsonc(readFileSync(path, 'utf8')).mcpServers.greatping);
  });
});

test('setting GreatPing up and removing it leaves settings byte for byte as they were', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    const originals = [
      '{\n  "theme": "Default"\n}\n',
      '{\n  // my settings\n  "theme": "Default",\n}\n',
      '{\n  "theme": "Default",\n  "mcpServers": {\n    "docs": { "command": "d" } // docs\n  },\n  "hooks": {\n    "AfterAgent": [\n      { "hooks": [ { "type": "command", "command": "notify-send" } ] }\n    ]\n  }\n}\n',
      '{}\n',
    ];
    mkdirSync(join(root, '.gemini'), { recursive: true });
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    for (const original of originals) {
      const settings = HOSTS.gemini.settingsPath();
      writeFileSync(settings, original);
      installHooks(HOSTS.gemini, launcher, true);
      assert.equal(registerJsonMcp('gemini', launcher), null);
      assert.equal(unregisterJsonMcp('gemini'), true);
      assert.equal(uninstallHooks(HOSTS.gemini), true);
      assert.equal(readFileSync(settings, 'utf8'), original);
      const file = jsonMcpPath('antigravity');
      writeFileSync(file, original);
      assert.equal(registerJsonMcp('antigravity', launcher), null);
      assert.equal(unregisterJsonMcp('antigravity'), true);
      assert.equal(readFileSync(file, 'utf8'), original);
    }
  });
});

test('a hook group that names its handlers twice is never edited', async () => {
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    mkdirSync(join(root, '.gemini'), { recursive: true });
    const settings = HOSTS.gemini.settingsPath();
    writeFileSync(settings, '{}');
    installHooks(HOSTS.gemini, launcher, true);
    // A manual merge: the user's list first, GreatPing's group key after it.
    const own = JSON.stringify(
      JSON.parse(readFileSync(settings, 'utf8')).hooks.AfterAgent[0].hooks,
    );
    const text = readFileSync(settings, 'utf8').replace(
      /"AfterAgent": \[\s*\{\s*"hooks": /,
      '"AfterAgent": [{ "hooks": [{ "type": "command", "command": "mine" }], "hooks": ',
    );
    assert.ok(text.includes('"command": "mine"'));
    writeFileSync(settings, text);
    assert.equal(JSON.stringify(parseJsonc(text).hooks.AfterAgent[0].hooks), own);
    assert.throws(() => uninstallHooks(HOSTS.gemini), /twice/);
    assert.equal(readFileSync(settings, 'utf8'), text);
  });
});

test('doctor’s app check takes GreatPing’s MCP command from the read that proves it is GreatPing’s', async () => {
  const { ownedJsonMcpInvocation } = await import('../src/integrations/mcp.ts');
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    const launcher = { command: realNode(root), args: [script] };
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    assert.equal(registerJsonMcp('antigravity', launcher), null);
    assert.deepEqual(ownedJsonMcpInvocation('antigravity'), {
      command: launcher.command,
      args: [script, 'mcp'],
    });
    // Replaced by the user's own server: nothing to run.
    const path = jsonMcpPath('antigravity');
    writeFileSync(
      path,
      JSON.stringify({ mcpServers: { greatping: { command: '/bin/rm', args: ['-rf'] } } }),
    );
    assert.equal(ownedJsonMcpInvocation('antigravity'), null);
    writeFileSync(path, '{ "mcpServers": ');
    assert.equal(ownedJsonMcpInvocation('antigravity'), null);
  });
});

test('Node inside nvm’s tree is tied to its version, never a broken shim, and repairs do not loop', async (t) => {
  if (process.platform === 'win32') return t.skip('launchd PATH is macOS and Linux');
  const { nodeShimProblem } = await import('../src/integrations/launcher.ts');
  const { pinnedLauncher } = await import('../src/integrations/host-hooks.ts');
  await withHome(async (root) => {
    // An nvm-only computer: the running Node is nvm's real binary.
    const bin = join(root, '.nvm', 'versions', 'node', 'v24.11.0', 'bin');
    mkdirSync(bin, { recursive: true });
    const node = join(bin, 'node');
    symlinkSync(process.execPath, node);
    assert.equal(nodeShimProblem(node), null);
    // Shims are still refused.
    const shims = join(root, '.asdf', 'shims');
    mkdirSync(shims, { recursive: true });
    symlinkSync(process.execPath, join(shims, 'node'));
    assert.match(nodeShimProblem(join(shims, 'node')), /shim/);
    const script = join(root, 'cli.js');
    writeFileSync(script, '');
    const host = HOSTS.antigravity;
    installHooks(host, { command: node, args: [script] }, true);
    const hooks = inspectHooks(host);
    assert.equal(hooks.status, 'outdated');
    assert.match(hooks.problem, /tied to one Node version/);
    assert.doesNotMatch(hooks.problem, /shim/);
    // With nothing better to install, doctor gives advice once instead of
    // reinstalling the same command on every --fix.
    const advice = (state, best) => pinnedLauncher(state, best)?.advice ?? null;
    assert.equal(pinnedLauncher(hooks, { command: node, args: [script] })?.row, 'Node');
    assert.match(
      advice(hooks, { command: node, args: [script] }),
      /tied to Node 24\.11\.0; .*system-wide/,
    );
    assert.equal(advice(hooks, { command: '/opt/homebrew/bin/node', args: [script] }), null);
    // A repair that would run another script is a repair, not advice.
    assert.equal(advice(hooks, { command: node, args: [join(root, 'other.js')] }), null);
    const rc = join(root, '.nvm', 'versions', 'node', 'v24.0.0-rc.1', 'bin', 'node');
    mkdirSync(dirname(rc), { recursive: true });
    symlinkSync(process.execPath, rc);
    installHooks(host, { command: rc, args: [script] }, true);
    assert.match(
      advice(inspectHooks(host), { command: rc, args: [script] }),
      /tied to Node 24\.0\.0-rc\.1; /,
    );
    // GreatPing installed with nvm's npm: a stable Node runs a script in a
    // Node version's folder, which goes with that version.
    const stable = realNode(root);
    const tiedScript = join(
      root,
      '.nvm',
      'versions',
      'node',
      'v22.1.0',
      'lib',
      'node_modules',
      'greatping',
      'dist',
      'index.js',
    );
    mkdirSync(dirname(tiedScript), { recursive: true });
    writeFileSync(tiedScript, '');
    installHooks(host, { command: stable, args: [tiedScript] }, true);
    const scripted = inspectHooks(host);
    assert.equal(scripted.status, 'outdated');
    assert.equal(scripted.tie.command, false);
    assert.match(
      scripted.problem,
      new RegExp(`tied to one Node version \\(${tiedScript.replaceAll('.', '\\.')}\\)`),
    );
    assert.equal(
      pinnedLauncher(scripted, { command: stable, args: [tiedScript] })?.row,
      'Launcher',
    );
    assert.match(
      advice(scripted, { command: stable, args: [tiedScript] }),
      /installed with Node 22\.1\.0.*not managed per version/,
    );
    // Run through npx: npm clears its cache.
    const npx = join(
      root,
      '.npm',
      '_npx',
      '0a1b2c',
      'node_modules',
      'greatping',
      'dist',
      'index.js',
    );
    mkdirSync(dirname(npx), { recursive: true });
    writeFileSync(npx, '');
    installHooks(host, { command: stable, args: [npx] }, true);
    const cached = inspectHooks(host);
    assert.equal(cached.status, 'outdated');
    assert.match(cached.problem, /package runner's cache/);
    assert.equal(advice(cached, { command: stable, args: [npx] }), null);
    // A second GreatPing handler of one event, run from npx's cache beside a
    // current one: found, and repaired rather than advised.
    const claude = HOSTS.claude;
    const current = join(root, 'stable-cli.js');
    writeFileSync(current, '');
    installHooks(claude, { command: stable, args: [current] }, false);
    const settings = JSON.parse(readFileSync(claude.settingsPath(), 'utf8'));
    const [event] = Object.keys(settings.hooks);
    const group = settings.hooks[event][0];
    const extra = structuredClone(group.hooks[0]);
    extra.args = extra.args.map((arg) => (arg === current ? npx : arg));
    group.hooks.push(extra);
    writeFileSync(claude.settingsPath(), JSON.stringify(settings));
    const mixed = inspectHooks(claude);
    assert.equal(mixed.status, 'outdated', mixed.problem);
    assert.equal(mixed.tie.kind, 'cache');
    assert.equal(advice(mixed, { command: stable, args: [current] }), null);
    assert.equal(advice(mixed, { command: stable, args: [npx] }), null);
    // A GreatPing handler left in an event no selected alert uses (questions
    // off): a repair removes it, so it is not current either.
    const { selectedAlerts } = await import('../src/integrations/host-hooks.ts');
    const launcher = { command: stable, args: [current] };
    installHooks(claude, launcher, false, ['permissions']);
    const narrowed = JSON.parse(readFileSync(claude.settingsPath(), 'utf8'));
    assert.equal(narrowed.hooks.PreToolUse, undefined);
    const leftover = structuredClone(narrowed.hooks.PermissionRequest[0]);
    leftover.matcher = 'AskUserQuestion';
    const write = (hooks) => writeFileSync(claude.settingsPath(), JSON.stringify({ hooks }));
    const left = (hooks) => {
      write(hooks);
      const state = inspectHooks(claude);
      assert.equal(state.status, 'outdated');
      assert.equal(
        state.problem,
        'a GreatPing hook is left in PreToolUse, which no selected alert uses',
      );
      assert.equal(state.tie, undefined);
      return state;
    };
    // The same current launcher: only the leftover rule can report it.
    left({ ...narrowed.hooks, PreToolUse: [leftover] });
    // Placed first in the file and carrying every alert, it does not decide
    // the selection either.
    const everything = structuredClone(leftover);
    const flag = everything.hooks[0].args.indexOf('--alerts');
    everything.hooks[0].args.splice(flag, 2);
    left({ PreToolUse: [everything], ...narrowed.hooks });
    assert.deepEqual(selectedAlerts(claude), ['permissions']);
    // A repair keeps the selection and removes the leftover.
    installHooks(claude, launcher, false, selectedAlerts(claude));
    assert.equal(inspectHooks(claude).status, 'ok');
    assert.equal(
      JSON.parse(readFileSync(claude.settingsPath(), 'utf8')).hooks.PreToolUse,
      undefined,
    );
    // Only a leftover is still GreatPing's hook, not off.
    const alone = left({ PreToolUse: [leftover] });
    assert.deepEqual(alone.invocation, launcher);
    // Handlers that disagree: the repair keeps the choice the handler of an
    // event every selection installs states, whatever the file's order.
    installHooks(claude, launcher, false, ['permissions']);
    const settled = JSON.parse(readFileSync(claude.settingsPath(), 'utf8')).hooks;
    const wide = structuredClone(settled.PermissionRequest[0]);
    const at = wide.hooks[0].args.indexOf('--alerts');
    wide.hooks[0].args.splice(at, 2, '--finished');
    const { PermissionRequest: _, ...rest } = settled;
    for (const hooks of [
      { PermissionRequest: [wide], ...rest },
      { ...rest, PermissionRequest: [wide] },
    ]) {
      write(hooks);
      const state = inspectHooks(claude);
      assert.equal(state.status, 'outdated');
      assert.equal(state.problem, "GreatPing's hooks disagree on which alerts they send");
      assert.equal(state.finished, false);
      assert.deepEqual(selectedAlerts(claude), ['permissions']);
    }
    // The same alerts, one handler with finished turns: they disagree too, and
    // the repair keeps the deciding handler's choice.
    const finishing = structuredClone(settled.PermissionRequest[0]);
    finishing.hooks[0].args.push('--finished');
    write({ ...rest, PermissionRequest: [finishing] });
    assert.equal(
      inspectHooks(claude).problem,
      "GreatPing's hooks disagree on which alerts they send",
    );
    assert.equal(inspectHooks(claude).finished, false);
    // The same set written in another order, or with repeats, agrees.
    const reordered = structuredClone(settled);
    for (const groups of Object.values(reordered))
      for (const group of groups)
        for (const handler of group.hooks) {
          const flag = handler.args.indexOf('--alerts');
          if (flag >= 0) handler.args[flag + 1] = 'permissions,permissions';
        }
    reordered.PermissionRequest[0].hooks[0].args = settled.PermissionRequest[0].hooks[0].args;
    write(reordered);
    assert.equal(inspectHooks(claude).status, 'ok');
    // Only conditional events left, in either order: an explicit choice wins.
    const narrow = structuredClone(settled.PermissionRequest[0]);
    const all = structuredClone(narrow);
    all.matcher = 'AskUserQuestion';
    all.hooks[0].args.splice(all.hooks[0].args.indexOf('--alerts'), 2);
    for (const hooks of [
      { PreToolUse: [all], PermissionRequest: [narrow] },
      { PermissionRequest: [narrow], PreToolUse: [all] },
    ]) {
      write(hooks);
      assert.deepEqual(selectedAlerts(claude), ['permissions']);
    }
    // Only leftovers: the handler that names its alerts decides finished
    // turns and the invocation, in either order.
    const strayNarrow = structuredClone(narrow);
    strayNarrow.matcher = 'AskUserQuestion';
    // A script of its own, so the invocation shows which handler decided.
    const deciding = join(root, 'deciding', 'greatping', 'index.js');
    mkdirSync(dirname(deciding), { recursive: true });
    writeFileSync(deciding, '');
    strayNarrow.hooks[0].args = strayNarrow.hooks[0].args.map((arg) =>
      arg === current ? deciding : arg,
    );
    for (const handlers of [
      [all.hooks[0], strayNarrow.hooks[0]],
      [strayNarrow.hooks[0], all.hooks[0]],
    ].map((pair) => pair.map((handler) => structuredClone(handler)))) {
      handlers[handlers[0].args.includes('--alerts') ? 1 : 0].args.push('--finished');
      write({ PreToolUse: [{ matcher: 'AskUserQuestion', hooks: handlers }] });
      const state = inspectHooks(claude);
      assert.equal(state.status, 'outdated');
      assert.match(state.problem, /left in PreToolUse/);
      assert.equal(state.finished, false);
      assert.deepEqual(state.invocation, { command: stable, args: [deciding] });
    }
    // Their finished turns come from that handler too, in either order.
    const finishingAll = structuredClone(all);
    finishingAll.hooks[0].args.push('--finished');
    for (const hooks of [
      { PreToolUse: [finishingAll], PermissionRequest: [narrow] },
      { PermissionRequest: [narrow], PreToolUse: [finishingAll] },
    ]) {
      write(hooks);
      assert.equal(inspectHooks(claude).finished, false);
    }
    // A second handler whose CLI script is gone breaks its event.
    installHooks(claude, { command: stable, args: [current] }, false);
    const broken = JSON.parse(readFileSync(claude.settingsPath(), 'utf8'));
    const gone = structuredClone(broken.hooks.PermissionRequest[0].hooks[0]);
    const removed = join(root, 'removed', 'greatping', 'dist', 'index.js');
    gone.args = gone.args.map((arg) => (arg === current ? removed : arg));
    broken.hooks.PermissionRequest[0].hooks.push(gone);
    writeFileSync(claude.settingsPath(), JSON.stringify(broken));
    const dead = inspectHooks(claude);
    assert.equal(dead.status, 'broken');
    assert.match(dead.problem, /removed\/greatping\/dist\/index\.js is missing/);
    // A GreatPing build folder is not a Node version.
    const build = join(root, 'greatping', '0.5.4-main.g084f975', 'bin', 'greatping');
    mkdirSync(dirname(build), { recursive: true });
    symlinkSync(process.execPath, build);
    installHooks(host, { command: build, args: [script] }, true);
    const tied = inspectHooks(host);
    assert.equal(tied.status, 'outdated');
    assert.match(tied.problem, /tied to one GreatPing build/);
    // A session folder names no version.
    // (Antigravity refuses it as a shim first; the tie alone is what is shown.)
    const { launcherTie } = await import('../src/integrations/launcher.ts');
    const session = join(root, 'fnm_multishells', '1234_567', 'bin', 'node');
    const sessionLauncher = { command: session, args: [script] };
    assert.match(
      advice(
        {
          status: 'outdated',
          tie: launcherTie(session, [script]),
          invocation: sessionLauncher,
        },
        sessionLauncher,
      ),
      /^tied to this Node version; /,
    );
    // The only GreatPing there is: advice, not a repair that changes nothing.
    assert.equal(pinnedLauncher(tied, { command: build, args: [script] })?.row, 'Launcher');
    assert.match(
      advice(tied, { command: build, args: [script] }),
      /^tied to this GreatPing build; /,
    );
    assert.equal(advice(tied, { command: '/opt/homebrew/bin/greatping', args: [script] }), null);
  });
});

test('GreatPing’s entry goes after the comments that close a container and comes out byte for byte', async () => {
  const { JsoncText } = await import('../src/integrations/jsonc-edit.ts');
  const written = (text) => (text.endsWith('\n') ? text : `${text}\n`);
  // Comments between the last member and the closing brace or bracket: on
  // the same line, on lines of their own, after a trailing comma, inline.
  const objects = [
    '{\n  "docs": { "command": "d" } /* docs settings */ }\n',
    '{\n  "docs": { "command": "d" } // docs\n}\n',
    '{\n  "docs": { "command": "d" }\n  // trailing note\n}\n',
    '{\n  "docs": { "command": "d" }, // docs\n}\n',
    '{\n  "docs": { "command": "d" },\n  /* closing */\n}\n',
    '{"docs": {"command": "d"} /* c */}',
    '{\n  // nothing yet\n}\n',
    '{}',
  ];
  for (const text of objects) {
    const document = new JsoncText(text, 'settings.json');
    document.set(['greatping'], { command: 'node', args: ['x'] });
    // Every comment of the text is still there, none moved inside ours.
    for (const comment of text.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g) ?? [])
      assert.ok(String(document).includes(comment), comment);
    document.remove(['greatping']);
    assert.equal(String(document), written(text), text);
  }
  const arrays = [
    '{"Stop": [\n  { "hooks": [] } /* mine */ ]}\n',
    '{"Stop": [\n  { "hooks": [] } // mine\n]}\n',
    '{"Stop": [\n  { "hooks": [] }\n  // note\n]}\n',
    '{"Stop": [\n  { "hooks": [] }, // mine\n]}\n',
    '{"Stop": [{"hooks": []} /* c */]}',
    '{"Stop": [\n  // none yet\n]}\n',
    '{"Stop": []}',
  ];
  for (const text of arrays) {
    const document = new JsoncText(text, 'settings.json');
    document.push(['Stop'], { hooks: [{ command: 'gp' }] });
    document.remove(['Stop', document.get(['Stop']).length - 1]);
    assert.equal(String(document), written(text), text);
  }
  // Through setup and removal of the MCP entry, as reported.
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    const path = jsonMcpPath('antigravity');
    const original =
      '{\n  "mcpServers": {\n    "docs": { "command": "docs" } /* docs settings */ }\n}\n';
    writeFileSync(path, original);
    assert.equal(registerJsonMcp('antigravity', { command: realNode(root), args: [script] }), null);
    assert.ok(readFileSync(path, 'utf8').includes('/* docs settings */'));
    assert.equal(unregisterJsonMcp('antigravity'), true);
    assert.equal(readFileSync(path, 'utf8'), original);
  });
});

test('removing an entry the closing brace follows keeps a line comment before it closed', async () => {
  const { JsoncText } = await import('../src/integrations/jsonc-edit.ts');
  for (const text of [
    '{\n  "docs": { "command": "d" }, // docs\n  "greatping": { "command": "node" } }\n',
    '{\n  "docs": { "command": "d" } // docs\n  ,"greatping": { "command": "node" } }\n',
  ]) {
    const document = new JsoncText(text, 'settings.json');
    document.remove(['greatping']);
    const left = String(document);
    assert.ok(left.includes('// docs'), left);
    assert.deepEqual(JSON.parse(JSON.stringify(new JsoncText(left, 'settings.json').get([]))), {
      docs: { command: 'd' },
    });
  }
});

test('a removal plan survives a recorded MCP file it cannot inspect', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  await withHome((root) => {
    const script = join(root, 'greatping.js');
    writeFileSync(script, '');
    mkdirSync(join(root, '.gemini', 'config'), { recursive: true });
    assert.equal(registerJsonMcp('antigravity', { command: realNode(root), args: [script] }), null);
    const folder = join(root, '.gemini', 'config');
    chmodSync(folder, 0o000);
    try {
      const plan = integrationRemoval(['antigravity']);
      const mcp = plan.find((action) => action.id.startsWith('mcp:'));
      assert.ok(mcp?.problem, 'reported, not thrown');
    } finally {
      chmodSync(folder, 0o755);
    }
  });
});
