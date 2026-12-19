import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reportMachineBodySchema } from '@greatping/protocol';
import { detectAgents } from '../src/commands/setup-flow.ts';
import { findHostCommand } from '../src/integrations/detection.ts';
import { HOSTS, installHooks } from '../src/integrations/host-hooks.ts';
import { inspectHost, sharedSkill, toHostIntegration } from '../src/integrations/index.ts';
import { registerJsonMcp } from '../src/integrations/mcp.ts';
import { canConfirmOpenCodeVersion } from '../src/integrations/native-adapters.ts';
import { bundledSkill, installSkill, skillDir } from '../src/integrations/skill.ts';
import { recordAlert } from '../src/integrations/state.ts';
import { currentDescription } from '../src/report.ts';
import './fixtures/isolated-hosts.mjs';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const isolatedHosts = new URL('./fixtures/isolated-hosts.mjs', import.meta.url).href;
const posix = process.platform !== 'win32';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-agent-report-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
    PATH: bin,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    GEMINI_CLI_HOME: home,
    QWEN_HOME: join(home, '.qwen'),
    COPILOT_HOME: join(home, '.copilot'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    NODE_OPTIONS: `--import=${isolatedHosts}`,
    CI: '1',
    NO_COLOR: '1',
  };
  mkdirSync(home);
  mkdirSync(bin);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const executable = (command, dir = bin) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, posix ? command : `${command}.exe`);
    writeFileSync(path, '', { mode: 0o755 });
    return path;
  };
  return { root, home, env, bin, run, executable };
}

function description() {
  const value = currentDescription();
  assert.deepEqual(reportMachineBodySchema.parse(value), value);
  return value;
}

test('Copilot runtime leftovers are selectable traces, not installed or reported', (t) => {
  const { home, env, bin, run, executable } = fixture(t);
  const cache = join(home, 'Library', 'Caches', 'copilot', 'pkg', 'fake-runtime');
  const runtime = executable('copilot', cache);
  assert.deepEqual(inspectHost('copilot').detection, { level: 'traces', path: join(cache, '..') });
  mkdirSync(join(env.COPILOT_HOME, 'logs'), { recursive: true });
  mkdirSync(join(env.COPILOT_HOME, 'ide'));
  // Even with the runtime's own folder on PATH, it is not an installation.
  process.env.PATH = [cache, bin].join(delimiter);

  assert.deepEqual(inspectHost('copilot').detection, { level: 'traces', path: env.COPILOT_HOME });
  const setup = detectAgents(['copilot'], { skill: true }).agents;
  assert.equal(setup.length, 1);
  assert.equal(setup[0].selected, false);
  assert.equal(setup[0].blocked, null);
  assert.equal(detectAgents(['copilot'], { skill: true }, true).agents[0].selected, true);
  assert.deepEqual(description().hosts, []);
  assert.deepEqual(description().availableHosts, []);
  assert.doesNotMatch(run('status').stderr, /Copilot/);
  assert.doesNotMatch(run('doctor').stderr, /Copilot/);
  const skipped = run('setup', '--yes');
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stderr, /Only ~.*\.copilot was found, no copilot command/);
  assert.equal(existsSync(HOSTS.copilot.settingsPath()), false);
  assert.equal(existsSync(join(env.COPILOT_HOME, 'mcp-config.json')), false);
  assert.equal(existsSync(skillDir('copilot')), false);

  // A command on PATH that links into the runtime cache is an installation.
  if (posix) {
    symlinkSync(runtime, join(bin, 'copilot'));
    assert.equal(inspectHost('copilot').detection.level, 'installed');
    rmSync(join(bin, 'copilot'));
  }
  const command = executable('copilot');
  assert.deepEqual(inspectHost('copilot').detection, { level: 'installed', path: command });
  assert.equal(detectAgents(['copilot'], { skill: true }).agents[0].selected, true);
  assert.deepEqual(description().hosts, []);
  assert.deepEqual(description().availableHosts, ['copilot']);
  assert.match(run('doctor').stderr, /Copilot CLI\n\s+Alerts\s+not set up/);

  rmSync(command);
  const explicit = run('setup', 'copilot', '--yes');
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(existsSync(HOSTS.copilot.settingsPath()), true);
  assert.equal(detectAgents(['copilot'], { skill: true }).agents[0].selected, true);
  assert.deepEqual(
    description().hosts.map(({ id }) => id),
    ['copilot'],
  );
  assert.deepEqual(description().availableHosts, []);
  const doctor = run('doctor', '--fix');
  assert.match(
    doctor.stderr,
    /Copilot CLI: GreatPing is set up, but no copilot command was found \(only ~.*\.copilot\)\. If you no longer use it, run greatping setup copilot --remove/,
  );
  // Advice, not a failure: the host may run from somewhere GreatPing cannot see.
  assert.match(doctor.stderr, /Also to check:\n\s+• Copilot CLI: GreatPing is set up/);
  assert.match(doctor.stderr, /1 problem found:\n\s+• This computer is not paired/);
  assert.equal(existsSync(HOSTS.copilot.settingsPath()), true);
});

test('a host set up without its program is reported as not installed', (t) => {
  const { env, run } = fixture(t);
  mkdirSync(join(env.COPILOT_HOME, 'logs'), { recursive: true });
  const explicit = run('setup', 'copilot', '--yes');
  assert.equal(explicit.status, 0, explicit.stderr);
  const [copilot] = description().hosts;
  assert.equal(copilot.id, 'copilot');
  assert.equal(copilot.hooks, 'ok');
  assert.equal(copilot.installed, false);
  assert.equal(reportMachineBodySchema.parse(description()).hosts[0].installed, false);
  assert.match(run('doctor').stderr, /no copilot command was found/);
});

test('GUI PATH detection uses executable files and supported app bundles', (t) => {
  const { home, executable } = fixture(t);
  const location = join(home, '.opencode', 'bin');
  mkdirSync(location, { recursive: true });
  assert.equal(inspectHost('opencode').detection.level, 'none');
  const opencode = executable('opencode', location);
  assert.deepEqual(inspectHost('opencode').detection, { level: 'installed', path: opencode });
  const claude = executable('claude', join(home, '.local', 'bin'));
  assert.deepEqual(inspectHost('claude').detection, { level: 'installed', path: claude });
  if (process.platform !== 'darwin') return;
  const apps = join(home, 'Applications');
  const cursor = join(apps, 'Cursor.app');
  mkdirSync(cursor, { recursive: true });
  assert.equal(inspectHost('cursor').detection.level, 'none');
  const cursorContents = join(cursor, 'Contents');
  const cursorBin = join(cursorContents, 'MacOS');
  // A folder left behind without its launcher is not an installed app.
  mkdirSync(cursorBin, { recursive: true });
  writeFileSync(join(cursorContents, 'Info.plist'), '<plist><dict/></plist>');
  assert.equal(inspectHost('cursor').detection.level, 'none');
  writeFileSync(join(cursorBin, 'Cursor'), 'not executable', { mode: 0o644 });
  assert.equal(inspectHost('cursor').detection.level, 'none');
  rmSync(join(cursorBin, 'Cursor'));
  const cursorLauncher = executable('Cursor', cursorBin);
  assert.equal(inspectHost('cursor').detection.level, 'installed');
  rmSync(cursorLauncher);
  for (const name of ['Antigravity', 'Codex', 'Cursor', 'Claude']) {
    const contents = join(apps, `${name}.app`, 'Contents');
    const executableName = `${name}-launcher`;
    mkdirSync(contents, { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), '<plist><dict/></plist>');
    if (name === 'Cursor') assert.equal(inspectHost('cursor').detection.level, 'none');
    executable(executableName, join(contents, 'MacOS'));
  }
  rmSync(claude);
  assert.deepEqual(description().availableHosts, ['codex', 'antigravity', 'opencode', 'cursor']);
  assert.equal(inspectHost('claude').detection.level, 'none');
});

test('a Windows package shim cannot confirm an OpenCode major from a leftover package', (t) => {
  const { bin } = fixture(t);
  const packagePath = (name) => join(bin, 'node_modules', name);
  for (const name of ['opencode-ai', '@opencode/cli']) {
    const dir = packagePath(name);
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name, bin: { opencode: 'bin/opencode.exe' } }),
    );
    writeFileSync(join(dir, 'bin', 'opencode.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0]), {
      mode: 0o755,
    });
  }
  writeFileSync(
    join(bin, 'opencode.cmd'),
    '"%~dp0node_modules\\@opencode\\cli\\bin\\opencode.exe" %*',
    {
      mode: 0o755,
    },
  );
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const extensions = process.env.PATHEXT;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATHEXT = '.exe;.cmd';
    assert.equal(findHostCommand('opencode'), join(bin, 'opencode.cmd'));
    assert.equal(canConfirmOpenCodeVersion(), false);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (extensions === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = extensions;
  }
});

test('only journal-named hosts get credit for a shared skill', (t) => {
  const { home, env, executable } = fixture(t);
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  assert.equal(inspectHost('gemini').detection.level, 'none');
  assert.equal(inspectHost('antigravity').detection.level, 'traces');
  const skill = skillDir('codex');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), 'name: greatping\n');
  assert.deepEqual(description().hosts, []);
  rmSync(skill, { recursive: true });
  installSkill('codex');
  assert.deepEqual(
    description().hosts.map(({ id }) => id),
    ['codex'],
  );
  assert.deepEqual(description().availableHosts, []);
  executable('gemini');
  assert.deepEqual(description().availableHosts, ['gemini-cli']);

  // A malformed foreign Gemini settings file is not a GreatPing hook.
  writeFileSync(HOSTS.gemini.settingsPath(), '{');
  assert.deepEqual(
    description().hosts.map(({ id }) => id),
    ['codex'],
  );
  process.env.COPILOT_HOME = env.QWEN_HOME;
  assert.equal(sharedSkill('copilot'), true);
  installSkill('qwen');
  assert.deepEqual(
    description().hosts.map(({ id }) => id),
    ['codex', 'qwen-code'],
  );
  installSkill('copilot');
  assert.equal(inspectHost('copilot').skill, true);
  // A shared folder without the skill configures nothing, recorded or not.
  rmSync(join(skill, 'SKILL.md'));
  assert.equal(inspectHost('codex').configured, false);
  assert.equal(
    description().hosts.some(({ id }) => id === 'codex'),
    false,
  );
  rmSync(skill, { recursive: true });
  assert.equal(inspectHost('codex').configured, false);
});

test('a skill in a host’s own folder counts without a journal record', (t) => {
  fixture(t);
  // Put there by npx skills, an older CLI or by hand: GreatPing's journal
  // has no record of it.
  const own = skillDir('claude');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'SKILL.md'), bundledSkill());
  assert.equal(sharedSkill('claude'), false);
  assert.equal(inspectHost('claude').skill, true);
  assert.equal(inspectHost('claude').configured, true);
  const [claude] = description().hosts;
  assert.equal(claude.id, 'claude-code');
  assert.equal(claude.skill, true);
  // A skill alone connects no alerts.
  assert.equal(claude.integration, undefined);
});

test('a journal-owned asset cannot supply installed evidence', (t) => {
  const { executable } = fixture(t);
  const path = executable('copilot');
  const journal = join(process.env.XDG_CONFIG_HOME, 'greatping');
  mkdirSync(journal, { recursive: true });
  writeFileSync(
    join(journal, 'installation.json'),
    JSON.stringify({ version: 1, assets: [{ kind: 'hooks', host: 'copilot', path }] }),
  );
  assert.equal(inspectHost('copilot').detection.level, 'none');
  assert.deepEqual(description().availableHosts, []);
});

test('reports the alert reasons actually wired by direct hooks, disabled state and latest attempt', (t) => {
  const { home } = fixture(t);
  const launcher = { command: process.execPath, args: [] };
  const expected = {
    claude: ['question', 'permission', 'input', 'finished', 'error'],
    codex: ['question', 'finished'],
    gemini: ['question', 'permission', 'finished'],
    qwen: ['question', 'permission', 'finished', 'error'],
    copilot: ['permission', 'input', 'finished'],
    antigravity: ['question', 'permission', 'finished', 'error'],
  };
  for (const [id, supported] of Object.entries(expected)) {
    installHooks(HOSTS[id], launcher, true);
    const report = toHostIntegration(inspectHost(id));
    assert.equal(report.hooks, 'ok', id);
    assert.equal(report.integration, id === 'antigravity' ? 'plugin' : 'hooks', id);
    assert.equal(report.finished, true, id);
    assert.equal(report.disabled, false, id);
    assert.equal(report.lastAlert, null, id);
    assert.deepEqual(
      Object.entries(report.coverage)
        .filter(([, state]) => state === 'on')
        .map(([reason]) => reason),
      supported,
      id,
    );
    for (const [reason, state] of Object.entries(report.coverage)) {
      if (!supported.includes(reason)) assert.equal(state, 'unsupported', `${id} ${reason}`);
    }
  }

  installHooks(HOSTS.claude, launcher, false, ['questions']);
  let report = toHostIntegration(inspectHost('claude'));
  assert.deepEqual(report.coverage, {
    question: 'on',
    permission: 'off',
    input: 'off',
    finished: 'off',
    error: 'off',
  });
  // Outdated hooks only cover the events that still exist.
  const claudeFile = HOSTS.claude.settingsPath();
  const settings = JSON.parse(readFileSync(claudeFile, 'utf8'));
  delete settings.hooks.PreToolUse;
  writeFileSync(claudeFile, JSON.stringify(settings));
  assert.equal(toHostIntegration(inspectHost('claude')).coverage.question, 'off');

  const geminiFile = HOSTS.gemini.settingsPath();
  const gemini = JSON.parse(readFileSync(geminiFile, 'utf8'));
  writeFileSync(
    geminiFile,
    JSON.stringify({ ...gemini, hooksConfig: { disabled: ['greatping'] } }),
  );
  for (const [id, file] of [
    ['gemini', geminiFile],
    ['antigravity', join(home, '.gemini', 'config', 'config.json')],
  ]) {
    if (id === 'antigravity') writeFileSync(file, '{"plugins":{"greatping":{"enabled":false}}}');
    report = toHostIntegration(inspectHost(id));
    assert.equal(report.disabled, true, id);
    assert.equal(report.hooks, 'broken', id);
    assert.equal(report.coverage.question, 'off', id);
    assert.equal(report.coverage.input, 'unsupported', id);
  }

  assert.equal(registerJsonMcp('copilot', { command: join(home, 'gone'), args: [] }), null);
  recordAlert('copilot', 'timeout');
  report = description().hosts.find(({ id }) => id === 'copilot');
  assert.equal(report.mcpState, 'broken');
  assert.equal(report.mcp, false);
  assert.deepEqual(report.lastAlert, {
    at: inspectHost('copilot').lastAlert.at,
    outcome: 'failed',
    problem: 'timeout',
  });
  assert.doesNotMatch(JSON.stringify(report), /gone|greatping-agent-report-/);
});
