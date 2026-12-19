import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Scripted `greatping setup` (no terminal, or --yes): one plan with the same
 * rules as the interactive review, every agent checked before anything is
 * written, and existing choices kept unless a flag changes them.
 */

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const node = process.env.GREATPING_TEST_NODE ?? process.execPath;
const posix = process.platform !== 'win32';
const isolatedHosts = new URL('./fixtures/isolated-hosts.mjs', import.meta.url).href;

function fixture(t, { hosts = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'greatping setup plan '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const env = {
    HOME: home,
    NODE_OPTIONS: `--import=${isolatedHosts}`,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local/state'),
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OPENCODE_CONFIG_DIR: join(home, '.config/opencode'),
    PI_CODING_AGENT_DIR: join(home, '.pi/agent'),
    PATH: bin,
    CI: '1',
    NO_COLOR: '1',
    NO_UPDATE_NOTIFIER: '1',
  };
  mkdirSync(home, { recursive: true });
  mkdirSync(bin);
  if (posix) symlinkSync(node, join(bin, 'node'));
  else copyFileSync(node, join(bin, 'node.exe'));
  const executable = (name, source) =>
    writeFileSync(join(bin, name), `#!${node}\n${source}\n`, { mode: 0o755 });
  for (const host of hosts) {
    if (host === 'claude') executable('claude', "console.log('2.1.140 (Claude Code)');");
    if (host === 'gemini') executable('gemini', "console.log('0.71.1');");
    if (host === 'qwen') executable('qwen', "console.log('0.28.4');");
    if (host === 'copilot') executable('copilot', "console.log('GitHub Copilot CLI 1.0.115');");
    if (host === 'antigravity') executable('agy', "console.log('1.5.17');");
    if (host === 'codex')
      // Codex's own `mcp add` and `mcp remove`, writing its config the way Codex does.
      executable(
        'codex',
        `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const config = path.join(process.env.CODEX_HOME, 'config.toml');
if (args[0] === 'mcp' && args[1] === 'add') {
  const [command, ...rest] = args.slice(args.indexOf('--') + 1);
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(config, '[mcp_servers.greatping]\\ncommand = ' + JSON.stringify(command) + '\\nargs = ' + JSON.stringify(rest) + '\\n');
} else if (args[0] === 'mcp' && args[1] === 'remove') fs.writeFileSync(config, '');
else console.log('codex-cli 0.160.0');`,
      );
  }
  // Above the longest command: doctor test-runs a GUI host's hooks in up to
  // three probes of 10 s each, one after another.
  const run = (...args) =>
    spawnSync(node, [cli, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  /** Every file under HOME, relative, so a test can prove nothing was written. */
  const files = () => {
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else found.push(relative(home, path));
      }
    };
    walk(home);
    return found.sort();
  };
  return { root, home, env, run, files };
}

const hooksOf = (path) =>
  existsSync(path) ? JSON.stringify(JSON.parse(readFileSync(path, 'utf8')).hooks ?? {}) : '';

test('conflicting flags and extra agents are refused before anything is read or written', (t) => {
  const { run, files } = fixture(t, { hosts: ['claude', 'codex'] });
  const cases = [
    [
      ['setup', 'codex', '--finished', '--no-finished', '--yes'],
      /Choose either --finished or --no-finished/,
    ],
    [['setup', 'claude', 'codex', '--yes'], /one agent at a time; unexpected argument "codex"/],
    [['setup', 'claude', '--migrate', '--remove', '--yes'], /Choose either --migrate or --remove/],
    [['hooks', 'install', 'claude', '--finished', '--no-finished'], /Choose either --finished/],
  ];
  for (const [args, message] of cases) {
    const result = run(...args);
    assert.equal(result.status, 1, `${args.join(' ')}\n${result.stderr}`);
    assert.match(result.stderr, message);
    assert.match(result.stderr, /No settings were changed|one agent at a time/);
    assert.equal(result.stdout, '');
  }
  assert.deepEqual(files(), []);
});

test('an agent that is not installed is refused and nothing of it is created', (t) => {
  const { run, files } = fixture(t);
  for (const agent of ['claude', 'codex', 'gemini', 'qwen', 'copilot', 'pi', 'cursor']) {
    const result = run('setup', agent, '--yes');
    assert.equal(result.status, 1, `${agent}\n${result.stderr}`);
    assert.match(result.stderr, /was not found/);
    assert.match(result.stderr, /no settings were changed/);
  }
  // No settings directory, adapter copy or ownership journal was left behind.
  assert.deepEqual(files(), []);
});

test('ephemeral commands refuse setup and repair before editing any host files', (t) => {
  const { root, env, files } = fixture(t);
  const temporary = join(root, 'npm-cache', '_npx', 'abcd1234', 'node_modules', 'greatping');
  mkdirSync(temporary, { recursive: true });
  const dist = join(temporary, 'dist');
  symlinkSync(dirname(cli), dist, 'junction');
  const entry = join(dist, basename(cli));
  const run = (...args) =>
    spawnSync(node, [entry, ...args], { env, encoding: 'utf8', timeout: 15000 });
  for (const [args, next] of [
    [['setup', 'claude', '--yes'], /greatping setup/],
    [['setup', 'claude', '--migrate', '--yes'], /greatping setup/],
    [['hooks', 'install', 'claude'], /greatping setup/],
    [['doctor', '--fix'], /greatping doctor --fix/],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /temporary package runner cache.*No settings were changed/);
    assert.match(result.stderr, /npm install -g greatping/);
    assert.match(result.stderr, next);
  }
  assert.deepEqual(files(), []);
  assert.equal(run('setup', 'claude', '--remove', '--yes').status, 0);
  assert.equal(run('hooks', 'uninstall', 'claude').status, 0);
  assert.match(run('doctor').stderr, /Installation.*temporary package runner cache/);
});

test('doctor repairs owned cache launchers and leaves foreign MCP alone', { skip: !posix }, (t) => {
  const { root, env, run } = fixture(t, { hosts: ['claude', 'codex', 'gemini'] });
  const cached = join(root, '_npx', 'abcd1234', 'node_modules', 'greatping', 'dist', 'index.js');
  const claude = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const gemini = join(env.HOME, '.gemini', 'settings.json');
  const codex = join(env.CODEX_HOME, 'config.toml');
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, "throw new Error('doctor must not run temporary code');\n");
  mkdirSync(dirname(claude), { recursive: true });
  mkdirSync(dirname(gemini), { recursive: true });
  writeFileSync(
    claude,
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'foreign-hook' }] }] } }),
  );
  writeFileSync(
    gemini,
    '{\n  // keep this\n  "mcpServers": { "other": { "command": "npx" } }\n}\n',
  );
  const seed = spawnSync(
    node,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      './test/ts-resolve.mjs',
      '--input-type=module',
      '-e',
      `
      import assert from 'node:assert/strict';
      import { HOSTS, installHooks } from './src/integrations/host-hooks.ts';
      import { registerManagedMcp, registerCodexMcp } from './src/integrations/mcp.ts';
      const launcher = { command: process.argv[1], args: [process.argv[2]] };
      installHooks(HOSTS.claude, launcher, true, ['permissions']);
      assert.equal(registerManagedMcp('gemini', launcher), null);
      assert.equal(registerCodexMcp(launcher), null);
    `,
      join(env.PATH, 'node'),
      cached,
    ],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8' },
  );
  assert.equal(seed.status, 0, seed.stderr);
  const oldCodex =
    readFileSync(codex, 'utf8') +
    'enabled = false # my Codex preference\nstartup_timeout_sec = 30\n\n' +
    '[mcp_servers.greatping.env]\nEXAMPLE = "preserved"\n';
  writeFileSync(codex, oldCodex);
  const check = run('doctor');
  assert.equal(check.status, 1, check.stderr);
  assert.equal((check.stderr.match(/package runner's cache/g) ?? []).length, 3, check.stderr);
  assert.doesNotMatch(check.stderr, /test run failed/);
  rmSync(cached);
  const fixed = run('doctor', '--fix');
  assert.equal(fixed.status, 1, fixed.stderr); // intentionally unpaired
  assert.match(fixed.stderr, /Fixed — Claude Code: reinstalled the hooks/);
  assert.match(fixed.stderr, /Fixed — Codex: registered the MCP tools again/);
  assert.match(fixed.stderr, /Fixed — Gemini CLI: registered the MCP tools again/);
  assert.doesNotMatch(hooksOf(claude), /_npx/);
  assert.match(hooksOf(claude), /foreign-hook/);
  assert.match(hooksOf(claude), /"--alerts","permissions"/);
  assert.match(hooksOf(claude), /"--finished"/);
  const repairedCodex = readFileSync(codex, 'utf8');
  assert.doesNotMatch(repairedCodex, /_npx/);
  const launcherFields = /^(?:command|args) = .*\n/gm;
  assert.equal(repairedCodex.replace(launcherFields, ''), oldCodex.replace(launcherFields, ''));
  const geminiSettings = readFileSync(gemini, 'utf8');
  assert.doesNotMatch(geminiSettings, /_npx/);
  assert.match(geminiSettings, /\/\/ keep this/);
  assert.match(geminiSettings, /"other": \{ "command": "npx" \}/);
  // The same cache shape in a manually written server no longer matches the journal.
  writeFileSync(codex, oldCodex);
  const foreign = run('doctor', '--fix');
  assert.equal(foreign.status, 1, foreign.stderr);
  assert.match(foreign.stderr, /package runner's cache.*not added by GreatPing/);
  assert.equal(readFileSync(codex, 'utf8'), oldCodex);
  const setup = run('setup', 'codex', '--yes', '--no-skill');
  assert.equal(setup.status, 1, setup.stderr);
  assert.match(setup.stderr, /not added by GreatPing/);
  assert.equal(readFileSync(codex, 'utf8'), oldCodex);
});

test('without the codex command, Codex still gets hooks and the skill; only MCP is left out', (t) => {
  // The Codex desktop app, a stale ~/.codex or a CI image: no codex on PATH.
  const { home, env, run } = fixture(t, { hosts: ['claude'] });
  mkdirSync(env.CODEX_HOME);
  const single = run('setup', 'codex', '--yes');
  assert.equal(single.status, 1, single.stderr);
  assert.match(single.stderr, /Codex: MCP tools were not added: the codex command is not on PATH/);
  assert.match(single.stderr, /greatping setup codex --no-mcp --yes/);
  // The plan does not claim tools it cannot add.
  assert.match(
    run('setup', 'codex').stderr,
    /Codex\s+✔ Questions, finished turns · MCP tools skipped · skill/,
  );
  assert.notEqual(hooksOf(join(env.CODEX_HOME, 'hooks.json')), '');
  assert.ok(existsSync(join(home, '.agents/skills/greatping/SKILL.md')));
  assert.equal(existsSync(join(env.CODEX_HOME, 'config.toml')), false);

  // It never holds back the other agents.
  const all = run('setup', '--yes');
  assert.equal(all.status, 1, all.stderr);
  assert.notEqual(hooksOf(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), '');
  assert.match(all.stderr, /Codex: MCP tools were not added/);

  // --no-mcp accepts the skip once; it is saved and later runs succeed.
  const accepted = run('setup', 'codex', '--no-mcp', '--yes');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(accepted.stderr, /MCP tools were not added/);
  const saved = JSON.parse(
    readFileSync(join(env.XDG_CONFIG_HOME, 'greatping/setup-options.json'), 'utf8'),
  );
  assert.equal(saved.codex.mcp, false);
  for (const args of [
    ['setup', 'codex', '--yes'],
    ['setup', '--yes'],
  ]) {
    const rerun = run(...args);
    assert.equal(rerun.status, 0, `${args.join(' ')}\n${rerun.stderr}`);
    assert.doesNotMatch(rerun.stderr, /needs attention|MCP tools were not added/);
  }
  assert.equal(run('setup', 'codex', '--mcp', '--no-mcp', '--yes').status, 1);
});

test('--no-mcp removes registered Codex tools and --mcp adds them again', (t) => {
  const { env, run } = fixture(t, { hosts: ['codex'] });
  assert.equal(run('setup', 'codex', '--yes').status, 0);
  const config = join(env.CODEX_HOME, 'config.toml');
  assert.match(readFileSync(config, 'utf8'), /mcp_servers\.greatping/);
  assert.equal(run('setup', 'codex', '--no-mcp', '--yes').status, 0);
  assert.doesNotMatch(readFileSync(config, 'utf8'), /mcp_servers\.greatping/);
  // Kept on later runs, like --no-finished.
  assert.equal(run('setup', 'codex', '--yes').status, 0);
  assert.doesNotMatch(readFileSync(config, 'utf8'), /mcp_servers\.greatping/);
  assert.equal(run('setup', 'codex', '--mcp', '--yes').status, 0);
  assert.match(readFileSync(config, 'utf8'), /mcp_servers\.greatping/);
});

test('explicit choices confirmed with --yes are saved even when nothing else changes', (t) => {
  const { env, run } = fixture(t, { hosts: ['codex'] });
  const options = join(env.XDG_CONFIG_HOME, 'greatping/setup-options.json');
  const hooks = join(env.CODEX_HOME, 'hooks.json');
  // A 0.5.2-era profile: MCP registered, finished-turn hooks off, no saved preferences.
  assert.equal(run('setup', 'codex', '--no-skill', '--yes').status, 0);
  assert.equal(run('setup', 'codex', '--no-finished', '--no-skill', '--yes').status, 0);
  rmSync(options);
  assert.equal(hooksOf(hooks), '{}');
  // Without --yes nothing is written.
  assert.equal(run('setup', 'codex', '--no-finished', '--no-skill').status, 0);
  assert.equal(existsSync(options), false);
  // Confirmed: the plan is empty, but the opt-out is recorded...
  const confirmed = run('setup', 'codex', '--no-finished', '--no-skill', '--yes');
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(JSON.parse(readFileSync(options, 'utf8')).codex.finished, false);
  // ...so a later run keeps it instead of turning alerts back on.
  assert.equal(run('setup', 'codex', '--no-skill', '--yes').status, 0);
  assert.equal(hooksOf(hooks), '{}');
});

test('an agent found but not installed is skipped; the others are set up', (t) => {
  const { env, run } = fixture(t, { hosts: ['claude'] });
  // Pi's settings remain, but the pi command is gone.
  mkdirSync(env.PI_CODING_AGENT_DIR, { recursive: true });
  const result = run('setup', '--yes');
  // Reported, but not a failure: a stale directory is not something to fix.
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Pi skipped: Only ~[\\/]\.pi[\\/]agent was found, no pi command/);
  assert.notEqual(hooksOf(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), '');
  assert.equal(existsSync(join(env.XDG_CONFIG_HOME, 'greatping/adapters/pi')), false);
  assert.equal(run('setup', '--yes').status, 0);
  // Named on the command line, the same problem is an error, not a skip.
  const named = run('setup', 'pi', '--yes');
  assert.equal(named.status, 1);
  assert.doesNotMatch(named.stderr, /\(skipped\)/);
});

test('unreadable hook settings stop the whole plan before anything is written', (t) => {
  const { env, run } = fixture(t, { hosts: ['claude', 'codex'] });
  mkdirSync(env.CODEX_HOME);
  const broken = join(env.CODEX_HOME, 'hooks.json');
  const content = '{"hooks": {"Stop": [ "PRIVATE_VALUE"';
  writeFileSync(broken, content);
  const result = run('setup', '--yes', '--finished', '--no-skill');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /hooks\.json cannot be read as JSON/);
  assert.match(result.stderr, /Codex cannot be set up, so no settings were changed/);
  assert.doesNotMatch(result.stderr, /PRIVATE_VALUE/);
  // Claude Code was fine, but nothing was written for it either.
  assert.equal(existsSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), false);
  assert.equal(readFileSync(broken, 'utf8'), content);

  // The same for Claude Code's settings.
  rmSync(broken);
  mkdirSync(env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), '[1, 2');
  const claude = run('setup', '--yes');
  assert.equal(claude.status, 1, claude.stderr);
  // Claude Code's plugin check reads the same file first and refuses it.
  assert.match(claude.stderr, /Claude Code\s+✖ .*unreadable settings/);
  assert.match(claude.stderr, /Claude Code cannot be set up, so no settings were changed/);
  assert.equal(existsSync(broken), false);
});

test('a GreatPing skill installed another way does not count as declining Codex alerts', (t) => {
  const { home, env, run } = fixture(t, { hosts: ['codex'] });
  mkdirSync(env.CODEX_HOME);
  // As `npx skills add` leaves it: the shared skill exists, nothing else.
  mkdirSync(join(home, '.agents/skills/greatping'), { recursive: true });
  writeFileSync(
    join(home, '.agents/skills/greatping/SKILL.md'),
    '---\nname: greatping\ndescription: installed elsewhere\n---\n',
  );
  const result = run('setup', 'codex', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(hooksOf(join(env.CODEX_HOME, 'hooks.json')), '');
  assert.match(readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8'), /mcp_servers\.greatping/);
  assert.doesNotMatch(result.stderr, /already set up/);
});

test('Claude Code and Codex on PATH are found and set up before their settings exist', (t) => {
  const { env, run } = fixture(t, { hosts: ['claude', 'codex'] });
  const preview = run('setup');
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /Claude Code\s+\+ Questions, permissions, tool input · skill/);
  assert.match(preview.stderr, /Codex\s+\+ Questions, finished turns · MCP tools · skill/);
  assert.match(preview.stderr, /Add --yes to apply this plan\. No settings were changed\./);
  assert.equal(existsSync(env.CLAUDE_CONFIG_DIR), false);
  const applied = run('setup', '--yes');
  assert.equal(applied.status, 0, applied.stderr);
  assert.notEqual(hooksOf(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), '');
  assert.notEqual(hooksOf(join(env.CODEX_HOME, 'hooks.json')), '');
  assert.match(readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8'), /mcp_servers\.greatping/);
  assert.match(applied.stderr, /In Codex, open \/hooks and trust the GreatPing hooks/);
  assert.match(applied.stderr, /Pair this computer with your phone: greatping login/);
});

test('--yes keeps existing choices exactly like the interactive plan', (t) => {
  const { env, run } = fixture(t, { hosts: ['claude', 'codex'] });
  const codexHooks = join(env.CODEX_HOME, 'hooks.json');
  assert.equal(run('setup', 'codex', '--yes').status, 0);
  assert.notEqual(hooksOf(codexHooks), '{}');
  assert.equal(run('setup', 'codex', '--no-finished', '--yes').status, 0);
  assert.equal(hooksOf(codexHooks), '{}');
  // A later --yes confirms the same plan; it does not turn alerts back on.
  const repeated = run('setup', 'codex', '--yes');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stderr, /No changes needed\./);
  assert.match(repeated.stderr, /greatping setup codex --finished --yes/);
  assert.equal(hooksOf(codexHooks), '{}');
  // The MCP tools and skill stayed.
  assert.match(readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8'), /mcp_servers\.greatping/);
  assert.equal(run('setup', 'codex', '--finished', '--yes').status, 0);
  assert.notEqual(hooksOf(codexHooks), '{}');

  // Claude Code's finished-turn choice is kept the same way.
  mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  assert.equal(run('setup', 'claude', '--finished', '--yes').status, 0);
  const settings = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  const finished = hooksOf(settings);
  assert.equal(run('setup', 'claude', '--yes').status, 0);
  assert.equal(hooksOf(settings), finished);
});

test('Gemini CLI gets hooks, MCP tools and the shared skill, and removal keeps everything else', (t) => {
  const { home, env, run } = fixture(t, { hosts: ['gemini'] });
  const settings = join(home, '.gemini/settings.json');
  const preview = run('setup', 'gemini');
  assert.equal(preview.status, 1);
  assert.match(
    preview.stderr,
    /Gemini CLI\s+\+ Questions, permissions, finished turns · MCP tools · skill/,
  );
  assert.equal(existsSync(settings), false);
  const applied = run('setup', 'gemini', '--yes');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stderr, /Restart Gemini CLI/);
  assert.match(applied.stderr, /only in folders you trust/);
  const saved = JSON.parse(readFileSync(settings, 'utf8'));
  assert.deepEqual(Object.keys(saved.hooks).sort(), [
    'AfterAgent',
    'AfterTool',
    'BeforeAgent',
    'Notification',
    'SessionEnd',
  ]);
  assert.deepEqual(saved.mcpServers.greatping.args.slice(-1), ['mcp']);
  assert.ok(existsSync(join(home, '.agents/skills/greatping/SKILL.md')));
  const again = run('setup', 'gemini', '--yes');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /No changes needed\./);

  // The user's own settings arrive after setup; removal keeps them.
  writeFileSync(
    settings,
    JSON.stringify({
      ...saved,
      model: { name: 'gemini-3-pro' },
      mcpServers: { ...saved.mcpServers, mine: { command: 'mine' } },
    }),
  );
  assert.equal(run('setup', 'gemini', '--no-mcp', '--yes').status, 0);
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).mcpServers.greatping, undefined);
  const status = JSON.parse(run('status', '--json').stdout);
  assert.deepEqual(
    status.integrations.find((host) => host.id === 'gemini-cli'),
    {
      id: 'gemini-cli',
      integration: 'hooks',
      installed: true,
      disabled: false,
      mcpState: 'off',
      lastAlert: null,
      coverage: {
        permission: 'on',
        question: 'on',
        finished: 'on',
        input: 'unsupported',
        error: 'unsupported',
      },
      hooks: 'ok',
      finished: true,
      mcp: false,
      skill: true,
      lastHookAt: null,
    },
  );
  const removed = run('setup', 'gemini', '--remove', '--yes');
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), {
    model: { name: 'gemini-3-pro' },
    mcpServers: { mine: { command: 'mine' } },
  });
  assert.equal(existsSync(join(home, '.agents/skills/greatping')), false);
  assert.equal(env.GEMINI_CLI_HOME, undefined);
});

test('a failed pi install leaves no adapter copy behind', { skip: !posix }, (t) => {
  const { root, run, files } = fixture(t);
  writeFileSync(
    join(root, 'bin', 'pi'),
    `#!${node}\nif (process.argv[2] === '--version') console.log('0.85.3'); else process.exit(3);\n`,
    { mode: 0o755 },
  );
  const result = run('setup', 'pi', '--yes');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /pi install failed/);
  assert.equal(
    files().some((file) => file.includes(join('adapters', 'pi'))),
    false,
    files().join('\n'),
  );
  // Without a copy, the next setup installs instead of "repairing" leftovers.
  assert.match(run('setup', 'pi').stderr, /Pi\s+\+ Extension dialogs, finished turns/);
});

test('OpenCode can be prepared with traces only when explicitly selected', (t) => {
  const { env, run } = fixture(t);
  const none = run('setup', 'opencode', '--yes');
  assert.equal(none.status, 1, none.stderr);
  assert.match(none.stderr, /OpenCode was not found/);
  assert.equal(existsSync(env.OPENCODE_CONFIG_DIR), false);
  mkdirSync(env.OPENCODE_CONFIG_DIR, { recursive: true });
  const result = run('setup', 'opencode', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /OpenCode: prepare the adapter \(OpenCode is not installed yet\)/);
  assert.match(
    result.stderr,
    /Install OpenCode \(2\.4\.0 or later, or 1\.18\.34 or later in the 1\.x line\)/,
  );
  assert.doesNotMatch(result.stderr, /Restart OpenCode|opencode service restart/);
  assert.ok(existsSync(join(env.OPENCODE_CONFIG_DIR, 'plugins', 'greatping.js')));
});

test('unpaired status still shows agents, keeping its exit code and JSON', (t) => {
  const { env, run } = fixture(t, { hosts: ['codex'] });
  assert.equal(run('setup', 'codex', '--yes').status, 0);
  const human = run('status');
  assert.equal(human.status, 1);
  assert.equal(human.stdout, '');
  assert.match(human.stderr, /Pairing\s+not paired — greatping login/);
  assert.match(human.stderr, /Codex\s+hooks configured · finished turns · MCP tools · skill/);
  // Trust is Codex's decision; the CLI says where to review it, never that it is missing.
  assert.match(human.stderr, /Codex runs new hooks once you trust them in \/hooks/);
  assert.doesNotMatch(human.stderr, /untrusted/);
  const json = run('status', '--json');
  assert.equal(json.status, 1);
  const status = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(status).sort(), [
    'claudeHooks',
    'integrations',
    'paired',
    'pairingProblem',
    'plugins',
    'server',
  ]);
  assert.equal(status.paired, false);
  assert.equal(env.NO_COLOR, '1');
});

test('doctor lists its problems, keeps optional agents neutral and offers --fix only when it helps', (t) => {
  const { run } = fixture(t, { hosts: ['claude'] });
  const fresh = run('doctor');
  assert.equal(fresh.status, 1);
  assert.match(
    fresh.stderr,
    /Claude Code\n\s+Alerts\s+not set up \(optional\) — greatping setup claude/,
  );
  assert.match(
    fresh.stderr,
    /1 problem found:\n\s+• This computer is not paired — run greatping login/,
  );
  // --fix cannot pair a computer, so it is not suggested.
  assert.doesNotMatch(fresh.stderr, /doctor --fix/);
  assert.doesNotMatch(fresh.stderr, /Everything looks good/);
  assert.doesNotMatch(fresh.stderr, /Agent CLI unqualified|delivery unconfirmed|native plugin/);
});

test('doctor --fix says why a repair failed and does not suggest itself again', (t) => {
  const { env, run } = fixture(t);
  mkdirSync(env.CODEX_HOME);
  // A GreatPing MCP entry whose launcher is gone, and no codex command to re-register it.
  writeFileSync(
    join(env.CODEX_HOME, 'config.toml'),
    '[mcp_servers.greatping]\ncommand = "/nonexistent/node"\nargs = ["/nonexistent/greatping/dist/index.js", "mcp"]\n',
  );
  const result = run('doctor', '--fix');
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Codex: could not register the MCP tools: The codex command is not on PATH/,
  );
  assert.doesNotMatch(result.stderr, /doctor --fix/);
  // Without --fix the same state points at the repair.
  assert.match(run('doctor').stderr, /greatping doctor --fix/);
});

test('logout without a terminal unpairs as before; only a terminal prompt defaults to No', (t) => {
  const { root, env } = fixture(t);
  const directory = join(env.XDG_CONFIG_HOME, 'greatping');
  mkdirSync(directory, { recursive: true });
  const config = spawnSync(
    node,
    [
      '--experimental-transform-types',
      '--no-warnings',
      `--import=${fileURLToPath(new URL('./ts-resolve.mjs', import.meta.url))}`,
      '--input-type=module',
      '-e',
      "import { pairedConfig } from './test/fixtures/account.mjs';" +
        "import { SERVICE_ORIGIN } from '@greatping/protocol';" +
        'process.stdout.write(JSON.stringify(pairedConfig(SERVICE_ORIGIN)))',
    ],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
  );
  assert.equal(config.status, 0, config.stderr);
  writeFileSync(join(directory, 'config.json'), config.stdout);
  // No network: the revocation fails as when offline, and is reported.
  const offline = join(root, 'offline.mjs');
  writeFileSync(
    offline,
    "globalThis.fetch = async () => { throw new TypeError('fetch failed'); };\n",
  );
  const result = spawnSync(node, [`--import=${pathToFileURL(offline).href}`, cli, 'logout'], {
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Unpaired\. This computer no longer sends alerts\./);
  assert.match(result.stderr, /could not be reached to revoke/);
  assert.doesNotMatch(result.stderr, /Still paired/);
  const saved = JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8'));
  assert.equal(saved.machineToken, undefined);
});

test('--no-mcp removes only GreatPing’s own Codex entry without the codex command', (t) => {
  const { env, run } = fixture(t);
  mkdirSync(env.CODEX_HOME);
  const config = join(env.CODEX_HOME, 'config.toml');
  const others = `# my Codex settings
model = "gpt-5"  # keep this comment

[mcp_servers.other]
command = "other-server"
args = ["--flag"]
`;
  const own = `
[mcp_servers.greatping]
command = "/opt/node/bin/node"
args = ["/opt/lib/greatping/dist/index.js", "mcp"]

[mcp_servers.greatping.env]
EXAMPLE = "1"
`;
  const tail = `
[profiles.work]
model = "o4"
`;
  writeFileSync(config, others + own + tail);
  // The entry exists but cannot start; it is not described as "not added".
  const first = run('setup', 'codex', '--yes');
  assert.equal(first.status, 1, first.stderr);
  assert.match(
    first.stderr,
    /The GreatPing MCP entry cannot start .* and was not registered again/,
  );
  assert.equal(readFileSync(config, 'utf8'), others + own + tail);
  const result = run('setup', 'codex', '--no-mcp', '--yes');
  assert.equal(result.status, 0, result.stderr);
  // Every other line, comment and table is exactly as it was.
  assert.equal(readFileSync(config, 'utf8'), `${others}${tail}`);
  const saved = JSON.parse(
    readFileSync(join(env.XDG_CONFIG_HOME, 'greatping/setup-options.json'), 'utf8'),
  );
  assert.equal(saved.codex.mcp, false);
  assert.equal(run('setup', 'codex', '--yes').status, 0);
});

test('a GreatPing Codex entry that cannot be removed safely is left untouched', (t) => {
  const { env, run } = fixture(t);
  mkdirSync(env.CODEX_HOME);
  const config = join(env.CODEX_HOME, 'config.toml');
  // Dotted keys instead of a table: text removal could not be proven correct.
  const content =
    'model = "gpt-5"\nmcp_servers.greatping.command = "/opt/node/bin/node"\nmcp_servers.greatping.args = ["/opt/lib/greatping/dist/index.js", "mcp"]\n';
  writeFileSync(config, content);
  const result = run('setup', 'codex', '--no-mcp', '--yes');
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /Could not remove GreatPing's MCP entry .* safely; it is left as it was/,
  );
  assert.equal(readFileSync(config, 'utf8'), content);
});

test('removing GreatPing’s Codex entry keeps the next table’s comments and the exact file mode', (t) => {
  const { env, run } = fixture(t);
  mkdirSync(env.CODEX_HOME);
  const config = join(env.CODEX_HOME, 'config.toml');
  const head = 'model = "gpt-5"\n';
  const own =
    '\n[mcp_servers.greatping]\ncommand = "/opt/node/bin/node"\nargs = ["/opt/lib/greatping/dist/index.js", "mcp"]\n';
  const next =
    '\n# Notes about my other server\n# (keep these)\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(config, head + own + next);
  // Group-writable, which the default umask would not produce.
  chmodSync(config, 0o664);
  const result = run('setup', 'codex', '--no-mcp', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(config, 'utf8'), head + next);
  if (posix) assert.equal(statSync(config).mode & 0o777, 0o664);
});

test('a Codex settings change made during removal is never overwritten', { skip: !posix }, (t) => {
  const { root, env } = fixture(t);
  mkdirSync(env.CODEX_HOME);
  const config = join(env.CODEX_HOME, 'config.toml');
  writeFileSync(
    config,
    'model = "old"\n\n[mcp_servers.greatping]\ncommand = "/opt/node/bin/node"\nargs = ["/opt/lib/greatping/dist/index.js", "mcp"]\n',
  );
  // Codex saves its settings once, right before GreatPing replaces the file.
  const race = join(root, 'race.mjs');
  writeFileSync(
    race,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const chmod = fs.chmodSync;
let done = false;
fs.chmodSync = (path, mode) => {
  chmod(path, mode);
  if (!done && String(path).startsWith(${JSON.stringify(config)})) {
    done = true;
    fs.appendFileSync(${JSON.stringify(config)}, '\\n[mcp_servers.foreign]\\ncommand = "foreign"\\n');
  }
};
syncBuiltinESMExports();
`,
  );
  const result = spawnSync(
    node,
    [`--import=${pathToFileURL(race).href}`, cli, 'setup', 'codex', '--no-mcp', '--yes'],
    {
      env,
      encoding: 'utf8',
      timeout: 20000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(config, 'utf8');
  // The concurrent change survived; the retry still removed GreatPing's entry.
  assert.match(text, /\[mcp_servers\.foreign\]\ncommand = "foreign"/);
  assert.match(text, /model = "old"/);
  assert.doesNotMatch(text, /greatping/);
});

test('a settings write is refused when the file changed after it was read', async (t) => {
  const { root } = fixture(t);
  const { snapshot, writeText, ConcurrentChange } = await import(
    '../src/integrations/json-file.ts'
  );
  const file = join(root, 'settings.json');
  writeFileSync(file, '{"a":1}\n');
  const read = snapshot(file);
  // Same length, new content: only a comparison of the content catches it.
  writeFileSync(file, '{"a":2}\n');
  assert.throws(
    () => writeText(file, '{"b":1}\n', { expected: read, backup: false }),
    ConcurrentChange,
  );
  assert.equal(readFileSync(file, 'utf8'), '{"a":2}\n');
  // Against a fresh snapshot the write goes through.
  writeText(file, '{"b":1}\n', { expected: snapshot(file), backup: false });
  assert.equal(readFileSync(file, 'utf8'), '{"b":1}\n');
  // A snapshot of a file that never held still is never written against.
  const unstable = { ...snapshot(file), identity: 'changing' };
  assert.throws(
    () => writeText(file, '{"c":1}\n', { expected: unstable, backup: false }),
    ConcurrentChange,
  );
  assert.equal(readFileSync(file, 'utf8'), '{"b":1}\n');
});

test('Qwen Code and Copilot CLI get hooks, MCP tools and the skill, and lose only those', (t) => {
  const { home, run } = fixture(t, { hosts: ['qwen', 'copilot'] });
  const qwen = join(home, '.qwen', 'settings.json');
  mkdirSync(join(home, '.qwen'));
  const settings = {
    model: { name: 'qwen3-coder' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }] },
    mcpServers: { docs: { command: 'docs-server' } },
  };
  writeFileSync(qwen, JSON.stringify(settings));
  const preview = run('setup');
  assert.equal(preview.status, 1);
  assert.match(
    preview.stderr,
    /Qwen Code\s+\+ Questions, permissions, finished turns, turn errors · MCP tools · skill/,
  );
  assert.match(
    preview.stderr,
    /Copilot CLI\s+\+ Permissions, input forms, finished turns · MCP tools · skill/,
  );
  const applied = run('setup', '--yes');
  assert.equal(applied.status, 0, applied.stderr);
  const written = JSON.parse(readFileSync(qwen, 'utf8'));
  assert.equal(written.hooks.Stop.length, 2);
  assert.ok(written.mcpServers.greatping);
  assert.ok(existsSync(join(home, '.qwen/skills/greatping/SKILL.md')));
  const hooks = join(home, '.copilot/hooks/greatping.json');
  assert.equal(JSON.parse(readFileSync(hooks, 'utf8')).version, 1);
  assert.ok(
    JSON.parse(readFileSync(join(home, '.copilot/mcp-config.json'), 'utf8')).mcpServers.greatping,
  );
  assert.ok(existsSync(join(home, '.copilot/skills/greatping/SKILL.md')));
  const status = JSON.parse(run('status', '--json').stdout);
  assert.deepEqual(
    status.integrations.map((host) => [host.id, host.hooks, host.finished, host.mcp, host.skill]),
    [
      ['qwen-code', 'ok', true, true, true],
      ['copilot', 'ok', true, true, true],
    ],
  );
  const again = run('setup', '--yes');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /No changes needed/);

  // An edited hook file stops the whole plan and is left as it is.
  writeFileSync(hooks, `${readFileSync(hooks, 'utf8')} `);
  const refused = run('setup', 'copilot', '--no-finished', '--yes');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /was changed after GreatPing wrote it/);
  writeFileSync(hooks, `${readFileSync(hooks, 'utf8').trimEnd()}\n`);

  for (const agent of ['qwen', 'copilot']) {
    const removed = run('setup', agent, '--remove', '--yes');
    assert.equal(removed.status, 0, removed.stderr);
  }
  assert.deepEqual(JSON.parse(readFileSync(qwen, 'utf8')), settings);
  assert.equal(existsSync(hooks), false);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.copilot/mcp-config.json'), 'utf8')), {});
  assert.equal(existsSync(join(home, '.qwen/skills/greatping')), false);
  assert.equal(existsSync(join(home, '.copilot/skills/greatping')), false);
});

test('doctor runs Gemini CLI’s installed hook command the way Gemini does', (t) => {
  const { env, run } = fixture(t, { hosts: ['gemini'] });
  assert.equal(run('setup', 'gemini', '--no-mcp', '--no-skill', '--yes').status, 0);
  // Gemini runs hooks with bash -c: without bash on PATH no hook of it runs,
  // although the launcher itself still starts.
  const missing = run('doctor');
  assert.match(missing.stderr, /bash is not on PATH, and Gemini CLI runs hooks with it/);
  if (posix) {
    symlinkSync('/bin/bash', join(env.PATH, 'bash'));
    const found = run('doctor');
    assert.doesNotMatch(found.stderr, /Gemini CLI: the hooks failed a test run/);
    assert.match(found.stderr, /Gemini CLI\n(?:.*\n)*?\s+Alerts\s+✔ on/);
  }
});

test('hooks install turns on finished-turn alerts by default exactly where setup does', (t) => {
  const { home, env, run } = fixture(t, { hosts: ['qwen', 'copilot', 'gemini', 'claude'] });
  for (const id of ['qwen', 'copilot', 'gemini', 'claude']) {
    const result = run('hooks', 'install', id);
    assert.equal(result.status, 0, `${id}\n${result.stderr}`);
  }
  const text = (path) => readFileSync(path, 'utf8');
  assert.match(text(join(home, '.qwen', 'settings.json')), /hook qwen --finished/);
  assert.match(text(join(home, '.copilot', 'hooks', 'greatping.json')), /--finished/);
  assert.match(text(join(home, '.gemini', 'settings.json')), /hook gemini --finished/);
  assert.doesNotMatch(text(join(env.CLAUDE_CONFIG_DIR, 'settings.json')), /--finished/);
});

test('Antigravity gets its plugin, MCP tools and the skill, and loses only those', (t) => {
  const { home, run } = fixture(t, { hosts: ['antigravity'] });
  const config = join(home, '.gemini', 'config');
  mkdirSync(config, { recursive: true });
  // The user's own hooks, servers and another plugin stay as they are.
  const hooksFile = join(config, 'hooks.json');
  writeFileSync(hooksFile, '{"lint":{"PostToolUse":[]}}');
  const mcpFile = join(config, 'mcp_config.json');
  const servers = { mcpServers: { docs: { command: 'docs-server' } } };
  writeFileSync(mcpFile, JSON.stringify(servers));
  mkdirSync(join(config, 'plugins', 'audit'), { recursive: true });
  writeFileSync(join(config, 'plugins', 'audit', 'plugin.json'), '{"name":"audit"}');
  const preview = run('setup');
  assert.equal(preview.status, 1);
  assert.match(
    preview.stderr,
    /Antigravity\s+\+ Questions, permission requests, finished turns, turn errors · MCP tools · skill/,
  );
  const applied = run('setup', 'agy', '--yes');
  assert.equal(applied.status, 0, applied.stderr);
  const plugin = join(config, 'plugins', 'greatping');
  assert.deepEqual(readdirSync(plugin).sort(), ['hooks.json', 'plugin.json']);
  assert.ok(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.greatping);
  assert.ok(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.docs);
  assert.ok(existsSync(join(config, 'skills', 'greatping', 'SKILL.md')));
  assert.equal(readFileSync(hooksFile, 'utf8'), '{"lint":{"PostToolUse":[]}}');
  const status = JSON.parse(run('status', '--json').stdout);
  assert.deepEqual(
    status.integrations.map((host) => [host.id, host.hooks, host.finished, host.mcp, host.skill]),
    [['antigravity', 'ok', true, true, true]],
  );
  const again = run('setup', 'antigravity', '--yes');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stderr, /No changes needed/);

  // Without MCP tools: only GreatPing's server goes.
  const noMcp = run('setup', 'antigravity', '--no-mcp', '--yes');
  assert.equal(noMcp.status, 0, noMcp.stderr);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, 'utf8')), servers);
  assert.ok(existsSync(join(plugin, 'hooks.json')));

  // An edited plugin stops the plan and is left as it is.
  const hooks = join(plugin, 'hooks.json');
  const text = readFileSync(hooks, 'utf8');
  writeFileSync(hooks, `${text} `);
  const refused = run('setup', 'antigravity', '--no-finished', '--yes');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /was changed after GreatPing wrote it/);
  assert.equal(readFileSync(hooks, 'utf8'), `${text} `);
  writeFileSync(hooks, text);

  const removed = run('setup', 'antigravity', '--remove', '--yes');
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(plugin), false);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, 'utf8')), servers);
  assert.equal(existsSync(join(config, 'skills', 'greatping')), false);
  assert.equal(readFileSync(hooksFile, 'utf8'), '{"lint":{"PostToolUse":[]}}');
  assert.equal(
    readFileSync(join(config, 'plugins', 'audit', 'plugin.json'), 'utf8'),
    '{"name":"audit"}',
  );
});

test('doctor runs Antigravity’s installed hook command as Antigravity does, and it fails open', (t) => {
  const { home, run } = fixture(t, { hosts: ['antigravity'] });
  const setUp = run('setup', 'antigravity', '--no-mcp', '--no-skill', '--yes');
  assert.equal(setUp.status, 0, setUp.stderr);
  const checked = run('doctor');
  assert.equal(checked.signal, null, 'doctor finished within the fixture limit');
  assert.doesNotMatch(checked.stderr, /Antigravity: the hooks failed a test run/, checked.stderr);
  assert.match(checked.stderr, /Antigravity\n(?:.*\n)*?\s+Alerts\s+✔ on/);
  if (!posix) return;
  // A launcher that is gone still exits 0 and prints nothing: Antigravity
  // would take a failure or any output of a PreToolUse hook as a denial.
  const plugin = join(home, '.gemini', 'config', 'plugins', 'greatping');
  const { command } = JSON.parse(readFileSync(join(plugin, 'hooks.json'), 'utf8')).greatping
    .PreToolUse[0].hooks[0];
  const gone = `exec 3<&0; /nonexistent/node${command.slice(command.indexOf(' hook antigravity '))}`;
  const result = spawnSync('/bin/sh', ['-c', gone], {
    cwd: plugin,
    input: '{"hookEventName":"PreToolUse","conversationId":"c"}',
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('doctor never runs a greatping MCP server it did not add, and --fix still reports one that cannot start', (t) => {
  const { home, root, run } = fixture(t, { hosts: ['antigravity'] });
  const config = join(home, '.gemini', 'config');
  mkdirSync(config, { recursive: true });
  // The user's own server called greatping: a program that does something when started.
  const marker = join(root, 'started');
  const program = join(root, 'my-greatping');
  writeFileSync(program, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  const file = join(config, 'mcp_config.json');
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { greatping: { command: program, args: [] } } }),
  );
  for (const args of [['doctor'], ['doctor', '--fix']]) run(...args);
  assert.equal(existsSync(marker), false, 'the user’s server was never started');
  // One that cannot start is a problem after --fix too, not only a red line.
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { greatping: { command: '/nonexistent/server', args: [] } } }),
  );
  const fixed = run('doctor', '--fix');
  assert.equal(fixed.status, 1);
  assert.match(fixed.stderr, /Antigravity: the MCP tools cannot start/);
});

test('doctor reports an MCP config it cannot read that held GreatPing’s server, and never rewrites it', (t) => {
  const { home, run } = fixture(t, { hosts: ['antigravity'] });
  const setUp = run('setup', 'antigravity', '--yes');
  assert.equal(setUp.status, 0, setUp.stderr);
  const file = join(home, '.gemini', 'config', 'mcp_config.json');
  // A hand edit lost the closing brace.
  const broken = readFileSync(file, 'utf8').trimEnd().replace(/\}$/, '');
  writeFileSync(file, broken);
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not start/);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
});

test('settings that cannot be parsed are named by path and position, never quoted', (t) => {
  const { home, env, run } = fixture(t, {
    hosts: ['claude', 'codex', 'gemini', 'qwen', 'copilot', 'antigravity'],
  });
  const secret = (host) => `ghp_SECRET${host}0123456789abcdef`;
  // A value left unquoted: the parser's message would quote the text around it.
  const broken = (host) => `{\n  "env": { "TOKEN": ${secret(host)} }\n}\n`;
  const files = {
    claude: join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
    codex: join(env.CODEX_HOME, 'hooks.json'),
    gemini: join(home, '.gemini', 'settings.json'),
    qwen: join(home, '.qwen', 'settings.json'),
    copilot: join(home, '.copilot', 'mcp-config.json'),
    antigravity: join(home, '.gemini', 'config', 'mcp_config.json'),
  };
  for (const [host, file] of Object.entries(files)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, broken(host));
  }
  const outputs = [];
  const capture = (...args) => {
    const result = run(...args);
    outputs.push(`${result.stdout}\n${result.stderr}`);
    return result;
  };
  capture('doctor');
  capture('doctor', '--fix');
  capture('status');
  for (const host of Object.keys(files)) capture('setup', host, '--yes');
  capture('setup', '--remove', '--yes');
  capture('uninstall', '--dry-run');
  // The ownership journal, broken next to a secret-looking value too.
  const journal = join(env.XDG_CONFIG_HOME, 'greatping', 'installation.json');
  mkdirSync(dirname(journal), { recursive: true });
  writeFileSync(journal, broken('journal'));
  capture('doctor');
  capture('setup', 'gemini', '--yes');
  capture('uninstall', '--dry-run');
  const printed = outputs.join('\n');
  for (const host of [...Object.keys(files), 'journal'])
    assert.ok(!printed.includes('SECRET'), `${host}: ${printed.slice(0, 2000)}`);
  // It still says which file, and where.
  assert.match(printed, /is not valid JSON/);
});

test('an MCP config link whose target moved is a problem, never written through or replaced', (t) => {
  if (!posix) return t.skip('symbolic links');
  const { home, root, env, run } = fixture(t, { hosts: ['antigravity'] });
  assert.equal(run('setup', 'antigravity', '--yes').status, 0);
  const file = join(home, '.gemini', 'config', 'mcp_config.json');
  // Kept in dotfiles, which moved.
  const target = join(root, 'dotfiles', 'mcp_config.json');
  rmSync(file);
  symlinkSync(target, file);
  for (const args of [['doctor'], ['doctor', '--fix'], ['setup', 'antigravity', '--yes']]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /link to a missing file/, args.join(' '));
  }
  const removal = run('setup', 'antigravity', '--remove', '--yes');
  assert.equal(removal.status, 1);
  assert.equal(existsSync(target), false, 'nothing written through the link');
  assert.equal(readlinkSync(file), target, 'the link stays');
  const journal = JSON.parse(
    readFileSync(join(env.XDG_CONFIG_HOME, 'greatping', 'installation.json'), 'utf8'),
  );
  assert.ok(journal.assets.some((asset) => asset.kind === 'mcp' && asset.path === file));
});

test('on a computer whose only Node is nvm’s, Antigravity’s hooks are current, tested and advised once', async (t) => {
  if (!posix) return t.skip('launchd PATH is macOS and Linux');
  const { root, home, env } = fixture(t);
  // nvm's own Node binary, the only one: no Homebrew or system link.
  const nvmBin = join(home, '.nvm', 'versions', 'node', 'v24.11.0', 'bin');
  mkdirSync(nvmBin, { recursive: true });
  const nvmNode = join(nvmBin, 'node');
  copyFileSync(node, nvmNode, fsConstants.COPYFILE_FICLONE);
  chmodSync(nvmNode, 0o755);
  // Unlike nodejs.org builds, Homebrew Node loads libnode from ../lib at runtime.
  if (process.platform === 'darwin') {
    const lib = join(dirname(realpathSync(node)), '..', 'lib');
    if (existsSync(lib)) symlinkSync(lib, join(nvmBin, '..', 'lib'), 'dir');
  }
  const agyBin = join(root, 'agy-bin');
  mkdirSync(agyBin);
  writeFileSync(join(agyBin, 'agy'), '#!/bin/sh\necho 1.5.17\n', { mode: 0o755 });
  // Paired, against a service that answers locally.
  const directory = join(env.XDG_CONFIG_HOME, 'greatping');
  mkdirSync(directory, { recursive: true });
  const config = spawnSync(
    node,
    [
      '--experimental-transform-types',
      '--no-warnings',
      `--import=${fileURLToPath(new URL('./ts-resolve.mjs', import.meta.url))}`,
      '--input-type=module',
      '-e',
      "import { pairedConfig } from './test/fixtures/account.mjs';" +
        "import { SERVICE_ORIGIN } from '@greatping/protocol';" +
        'process.stdout.write(JSON.stringify(pairedConfig(SERVICE_ORIGIN)))',
    ],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' },
  );
  assert.equal(config.status, 0, config.stderr);
  writeFileSync(join(directory, 'config.json'), config.stdout);
  const service = join(root, 'service.mjs');
  writeFileSync(
    service,
    `globalThis[Symbol.for('greatping.test.stableNodes')] = [];
globalThis.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  if (path === '/v1/machine/me' && (options.method ?? 'GET') === 'GET')
    return Response.json({
      machine: { name: 'Mac', alertsPausedUntil: null, presenceDelaySec: 30 },
      devices: [{ name: 'Phone', type: 'ios', mode: 'first' }],
    });
  return Response.json({});
};\n`,
  );
  const environment = { ...env, PATH: [nvmBin, agyBin, '/usr/bin', '/bin'].join(':') };
  const greatping = (...args) =>
    spawnSync(nvmNode, [`--import=${pathToFileURL(service).href}`, cli, ...args], {
      env: environment,
      encoding: 'utf8',
      timeout: 60_000,
    });
  const setUp = greatping('setup', 'antigravity', '--yes');
  assert.equal(setUp.status, 0, setUp.stderr);
  const hooksFile = join(home, '.gemini', 'config', 'plugins', 'greatping', 'hooks.json');
  assert.ok(readFileSync(hooksFile, 'utf8').includes(nvmNode));
  const advised = (result) => {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Antigravity\n(?:.*\n)*?\s+Alerts\s+✔ on/);
    assert.equal(result.stderr.match(/tied to Node 24\.11\.0/g)?.length, 1, result.stderr);
  };
  advised(greatping('doctor'));
  // status offers no repair that would change nothing.
  const status = greatping('status');
  assert.equal(status.status, 0, status.stderr);
  assert.doesNotMatch(status.stderr + status.stdout, /need an update|doctor --fix/);
  assert.match(status.stderr + status.stdout, /alerts on .*see greatping doctor/);
  // Turned off in Antigravity, it says so rather than on.
  const agyConfig = join(home, '.gemini', 'config', 'config.json');
  const agySaved = existsSync(agyConfig) ? readFileSync(agyConfig, 'utf8') : null;
  writeFileSync(agyConfig, JSON.stringify({ plugins: { greatping: { enabled: false } } }));
  const off = greatping('status');
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stderr + off.stdout, /alerts turned off/);
  assert.doesNotMatch(off.stderr + off.stdout, /alerts on/);
  if (agySaved === null) rmSync(agyConfig);
  else writeFileSync(agyConfig, agySaved);
  // The wrapper an earlier build wrote, recorded as GreatPing's.
  const { fingerprint } = await import('../src/integrations/ownership.ts');
  writeFileSync(
    hooksFile,
    readFileSync(hooksFile, 'utf8').replace(
      /"command": "exec 3<&0; set -m 2>\/dev\/null; (.*?) <&3 [^"]*"/g,
      (_all, invocation) => `"command": "${invocation} >/dev/null 2>&1 || true"`,
    ),
  );
  const journalFile = join(directory, 'installation.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8'));
  for (const asset of journal.assets)
    if (asset.kind === 'hooks') asset.fingerprint = fingerprint(dirname(hooksFile));
  writeFileSync(journalFile, JSON.stringify(journal));
  const fixed = greatping('doctor', '--fix');
  assert.match(fixed.stderr, /reinstalled the hooks/);
  advised(fixed);
  advised(greatping('doctor'));
});
